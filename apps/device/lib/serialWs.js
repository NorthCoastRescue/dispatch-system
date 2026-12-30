/**
 * RS232 现场客户端 WebSocket 接入服务（WSS）。
 *
 * 协议：客户端连接 /device/serial/ws 后，首条消息必须是 auth（client_no + token）；
 * 认证成功后服务端推送配置，客户端上报串口实例状态/心跳/数据帧，服务端按绑定与解析模板入库并 ACK。
 *
 * 安全与可靠性：
 * - 不信任客户端声明的 device_id/organization_id，一律用认证客户端 + 绑定表解析正式设备；
 * - 单客户端仅保留一个有效连接（重复登录替换旧连接），避免重复消费者；
 * - 数据帧按 sequence_id 去重并 ACK；同一连接内串行处理，失败返回可重试 nack；
 * - 全局 RS232 开关/客户端状态/绑定开关/设备组织/解析模板均在入库前复核。
 */
'use strict';

const crypto = require('crypto');
const { getCorePool } = require('../../_shared/db');
const audit = require('./audit');
const serialClients = require('./serialClients');
const serialStore = require('./serialStore');
const parsers = require('./parsers');

const WS_PATH = '/device/serial/ws';
const AUTH_TIMEOUT_MS = 10000;
const IDLE_TIMEOUT_MS = 90000;
const MAX_CONNECTIONS = 500;
const MAX_MESSAGE_BYTES = 512 * 1024;
const MAX_RAW_TEXT_BYTES = 131072;
const MAX_RAW_HEX_CHARS = 262144;

const state = {
    attached: false,
    server: null,
    wss: null,
    upgradeHandler: null,
    connections: new Map(),
    idleTimer: null
};

function nowIso() {
    return new Date().toISOString();
}

function safeSend(ws, obj) {
    if (!ws || ws.readyState !== 1) return false;
    try {
        ws.send(JSON.stringify(obj));
        return true;
    } catch (_) {
        return false;
    }
}

function dbTime(date) {
    if (!date) return null;
    const d = new Date(date);
    if (!Number.isFinite(d.getTime())) return null;
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
        + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function isoOrNull(v) {
    if (v == null || v === '') return null;
    const d = new Date(v);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function printableText(buf) {
    if (!Buffer.isBuffer(buf) || !buf.length) return null;
    const sample = buf.length > 1024 ? buf.subarray(0, 1024) : buf;
    for (const b of sample) {
        if (b === 9 || b === 10 || b === 13) continue;
        if (b < 32 || b > 126) return null;
    }
    return buf.toString('utf8').trim();
}

function remoteIp(req) {
    return (req && req.socket && req.socket.remoteAddress)
        || (req && req.headers && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim())
        || '';
}

function clientMeta(req, body) {
    const b = body || {};
    return {
        ip: remoteIp(req).slice(0, 64),
        client_version: String(b.client_version || '').slice(0, 64),
        os: String(b.os || '').slice(0, 16),
        hostname: String(b.hostname || '').slice(0, 128)
    };
}

async function loadLinkForClient(db, clientId, instanceId) {
    const [rows] = await db.query(
        `SELECT l.*, d.id AS device_pk, d.device_no, d.name AS device_name, d.status AS device_status,
                d.access_protocol, d.branch_id AS d_branch_id, d.site_id AS d_site_id, d.agency_id AS d_agency_id,
                c.client_no, c.status AS client_status,
                c.branch_id AS c_branch_id, c.site_id AS c_site_id, c.agency_id AS c_agency_id,
                b.parser_id, p.id AS p_id, p.status AS parser_status
           FROM device_serial_links l
           JOIN devices d ON d.id=l.device_id
           JOIN device_clients c ON c.id=l.client_id
           LEFT JOIN device_parser_bindings b ON b.device_id=d.id AND b.enabled=1
           LEFT JOIN device_parsers p ON p.id=b.parser_id
          WHERE l.client_id=? AND l.instance_id=? LIMIT 1`,
        [Number(clientId), String(instanceId || '')]
    );
    return rows[0] || null;
}

function admissionError(link, globalEnabled) {
    if (!link) return 'instance_unbound';
    if (!globalEnabled) return 'service_disabled';
    if (String(link.client_status || '') !== 'enabled') return 'client_disabled';
    if (Number(link.enabled) !== 1) return 'binding_disabled';
    if (String(link.device_status || '') !== 'enabled') return 'device_disabled';
    if (String(link.access_protocol || '') !== 'rs232') return 'protocol_mismatch';
    const sameOrg = Number(link.c_branch_id || 0) === Number(link.d_branch_id || 0)
        && Number(link.c_site_id || 0) === Number(link.d_site_id || 0)
        && Number(link.c_agency_id || 0) === Number(link.d_agency_id || 0);
    if (!sameOrg) return 'org_mismatch';
    if (link.p_id == null) return 'parser_unbound';
    if (String(link.parser_status || '') !== 'active') return 'parser_disabled';
    return '';
}

function decodeRawFrame(payload, protocolType) {
    const fmt = String(payload.data_format || '').trim().toLowerCase()
        || (protocolType === 'binary' ? 'hex' : (protocolType === 'json' ? 'json' : 'text'));
    if (['hex', 'text', 'json'].indexOf(fmt) === -1) {
        return { ok: false, reason: 'invalid_data_format', dataFormat: fmt };
    }
    const raw = payload.raw_data;
    if (typeof raw !== 'string' || !raw.length) return { ok: false, reason: 'empty_payload', dataFormat: fmt };
    if (fmt === 'hex') {
        if (raw.length > MAX_RAW_HEX_CHARS) return { ok: false, reason: 'payload_too_large', dataFormat: fmt };
        const clean = raw.replace(/\s+/g, '');
        if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length % 2 !== 0) {
            return { ok: false, reason: 'invalid_hex', dataFormat: fmt };
        }
        const buffer = Buffer.from(clean, 'hex');
        if (buffer.length > MAX_RAW_TEXT_BYTES) return { ok: false, reason: 'payload_too_large', dataFormat: fmt };
        return {
            ok: true,
            dataFormat: fmt,
            inputEncoding: 'hex',
            rawInput: clean,
            buffer,
            rawText: printableText(buffer),
            byteLength: buffer.length
        };
    }
    const buffer = Buffer.from(raw, 'utf8');
    if (buffer.length > MAX_RAW_TEXT_BYTES) return { ok: false, reason: 'payload_too_large', dataFormat: fmt };
    return {
        ok: true,
        dataFormat: fmt,
        inputEncoding: undefined,
        rawInput: raw,
        buffer,
        rawText: fmt === 'text' || fmt === 'json' ? raw : null,
        byteLength: buffer.length
    };
}

async function handleData(db, conn, payload, ws) {
    const seqRaw = payload.sequence_id != null ? String(payload.sequence_id).trim() : '';
    const seq = seqRaw.slice(0, 64);
    const ack = (status, extra) => safeSend(ws, Object.assign({
        type: status === 'error' ? 'nack' : 'ack',
        sequence_id: seq,
        status,
        server_time: nowIso()
    }, extra || {}));
    if (!seq) {
        ack('rejected', { reason: 'missing_sequence_id' });
        return;
    }
    const instanceId = String(payload.instance_id || '').slice(0, 64);
    if (!instanceId) {
        ack('rejected', { reason: 'missing_instance_id' });
        return;
    }
    const link = await loadLinkForClient(db, conn.clientId, instanceId);
    if (!link) {
        conn.rejectedCount += 1;
        ack('rejected', { reason: 'instance_unbound' });
        return;
    }
    const gs = await serialStore.globalSettings();
    const bad = admissionError(link, gs.enabled);
    if (bad) {
        conn.rejectedCount += 1;
        await serialStore.writeSerialLog(db, {
            deviceId: link.device_id, deviceNo: link.device_no, clientId: conn.clientId,
            instanceId, portName: link.port_name, sequenceId: seq, direction: 'rx',
            protocolType: String(payload.protocol_type || '').slice(0, 16) || null,
            buffer: Buffer.alloc(0), byteLength: 0, status: 'rejected', reason: bad,
            measurementAt: dbTime(payload.measurement_timestamp), collectedAt: dbTime(payload.collection_timestamp)
        }).catch(() => {});
        ack('rejected', { reason: bad });
        return;
    }
    let dup;
    try {
        const [dupRows] = await db.query(
            `SELECT status, reason, points_inserted FROM device_serial_logs
              WHERE client_id=? AND instance_id=? AND sequence_id=? LIMIT 1`,
            [conn.clientId, instanceId, seq]
        );
        dup = dupRows[0] || null;
    } catch (err) {
        dup = null;
    }
    if (dup) {
        conn.duplicateCount += 1;
        ack('duplicate', {
            reason: 'duplicate_sequence',
            original_status: dup.status || 'received',
            original_reason: dup.reason || '',
            points_inserted: Number(dup.points_inserted) || 0
        });
        return;
    }
    const protocolType = String(payload.protocol_type || 'text').slice(0, 16);
    const decoded = decodeRawFrame(payload, protocolType);
    if (!decoded.ok) {
        await serialStore.writeSerialLog(db, {
            deviceId: link.device_id, deviceNo: link.device_no, clientId: conn.clientId,
            instanceId, portName: link.port_name, sequenceId: seq, direction: 'rx',
            protocolType, buffer: Buffer.alloc(0), byteLength: 0, status: 'rejected', reason: decoded.reason,
            measurementAt: dbTime(payload.measurement_timestamp), collectedAt: dbTime(payload.collection_timestamp)
        }).catch(() => {});
        conn.rejectedCount += 1;
        ack('rejected', { reason: decoded.reason });
        return;
    }
    let result;
    try {
        result = await parsers.ingestMessage(link.device_no, decoded.rawInput, {
            source: 'rs232',
            receivedAt: new Date(),
            inputEncoding: decoded.inputEncoding,
            measurementTimestamp: payload.measurement_timestamp || null,
            scene: link.scene || '',
            jobType: link.job_type || ''
        });
    } catch (err) {
        ack('error', { reason: 'ingest_error', message: String(err && err.message ? err.message : err).slice(0, 120) });
        return;
    }
    const ok = !!(result && result.allowed);
    const reason = ok ? ''
        : ((result && result.error && result.error.code) || (result && result.reason) || 'rejected');
    const logStatus = ok ? 'ingested'
        : ((result && result.reason === 'parse_failed') ? 'parse_failed' : 'rejected');
    try {
        await serialStore.writeSerialLog(db, {
            deviceId: link.device_id, deviceNo: link.device_no, clientId: conn.clientId,
            instanceId, portName: link.port_name, sequenceId: seq, direction: 'rx',
            protocolType, buffer: decoded.buffer, rawText: decoded.rawText,
            byteLength: decoded.byteLength, status: logStatus, reason,
            parserId: result && result.parser_id,
            pointsInserted: result && result.points_inserted,
            measurementAt: dbTime(payload.measurement_timestamp),
            collectedAt: dbTime(payload.collection_timestamp)
        });
    } catch (_) { /* 日志失败不改变入库结果 */ }
    try {
        await db.query(
            `UPDATE device_serial_links SET last_data_at=NOW(), last_seen_at=NOW() WHERE id=?`,
            [Number(link.id)]
        );
    } catch (_) { /* ignore */ }
    if (ok) conn.ingestedCount += 1; else conn.rejectedCount += 1;
    ack(ok ? 'ok' : 'rejected', {
        reason: reason || undefined,
        points_inserted: ok ? (Number(result && result.points_inserted) || 0) : 0,
        position_saved: ok ? (Number(result && result.position_saved) || 0) : 0
    });
}

function handleMessage(db, ws, conn, raw) {
    let msg;
    try {
        msg = JSON.parse(String(raw));
    } catch (_) {
        safeSend(ws, { type: 'error', code: 'invalid_json', message: '消息必须是 JSON' });
        return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        safeSend(ws, { type: 'error', code: 'invalid_message', message: '消息必须是 JSON 对象' });
        return;
    }
    conn.lastSeen = Date.now();
    const type = String(msg.type || '').trim();
    if (!conn.authenticated) {
        if (type !== 'auth') {
            safeSend(ws, { type: 'auth_error', code: 'auth_required', message: '请先发送 auth 认证消息' });
            return;
        }
        conn.chain = conn.chain.then(() => handleAuth(db, ws, conn, msg)).catch((err) => {
            console.warn('[serial-ws] auth:', err && err.message ? err.message : err);
            safeSend(ws, { type: 'auth_error', code: 'auth_error', message: '认证失败' });
            try { ws.close(4401, 'auth error'); } catch (_) { /* ignore */ }
        });
        return;
    }
    if (type === 'ping') {
        safeSend(ws, { type: 'pong', ts: msg.ts != null ? msg.ts : null, server_time: nowIso() });
        return;
    }
    if (type === 'status' || type === 'instances') {
        conn.chain = conn.chain.then(() => handleStatus(db, ws, conn, msg)).catch((err) => {
            console.warn('[serial-ws] status:', err && err.message ? err.message : err);
            safeSend(ws, { type: 'status_ack', ok: false, message: '状态上报处理失败' });
        });
        return;
    }
    if (type === 'data') {
        conn.chain = conn.chain.then(() => {
            if (state.connections.get(conn.clientNo) !== conn) return null;
            return handleData(db, conn, msg, ws);
        }).catch((err) => {
            console.warn('[serial-ws] data:', err && err.message ? err.message : err);
            safeSend(ws, { type: 'nack', sequence_id: msg.sequence_id == null ? null : String(msg.sequence_id), reason: 'internal_error', server_time: nowIso() });
        });
        return;
    }
    if (type === 'config_request') {
        conn.chain = conn.chain.then(() => sendConfig(db, ws, conn)).catch(() => {});
        return;
    }
    if (type === 'config_ack') {
        conn.configAckAt = nowIso();
        conn.configVersion = String(msg.config_version || conn.configVersion || '');
        return;
    }
    if (type === 'hello') {
        conn.chain = conn.chain.then(() => serialClients.touchClient(db, { id: conn.clientId }, clientMeta(conn.req, msg))).catch(() => {});
        return;
    }
    safeSend(ws, { type: 'error', code: 'unknown_type', message: '未知消息类型: ' + type.slice(0, 32) });
}

async function handleAuth(db, ws, conn, msg) {
    if (state.connections.get(conn.clientNo || '') === conn) return;
    const auth = await serialClients.getClientForAuth(db, msg.client_no, msg.token);
    if (!auth.ok) {
        conn.failedAuth += 1;
        safeSend(ws, { type: 'auth_error', code: auth.code, message: auth.message });
        try { ws.close(4401, auth.code); } catch (_) { /* ignore */ }
        return;
    }
    const client = auth.client;
    if (conn.replaced) return;
    const old = state.connections.get(client.client_no);
    if (old && old.ws !== ws) {
        old.replaced = true;
        try { old.ws.close(4001, 'replaced'); } catch (_) { /* ignore */ }
        state.connections.delete(client.client_no);
    }
    conn.authenticated = true;
    conn.clientId = Number(client.id);
    conn.clientNo = client.client_no;
    if (conn.authTimer) {
        clearTimeout(conn.authTimer);
        conn.authTimer = null;
    }
    state.connections.set(client.client_no, conn);
    const meta = clientMeta(conn.req, msg);
    await serialClients.touchClient(db, client, meta);
    const cfg = await serialClients.clientConfig(db, client);
    conn.configVersion = cfg.config_version;
    safeSend(ws, {
        type: 'auth_ok',
        protocol_version: 1,
        client: {
            client_no: client.client_no,
            name: client.name || '',
            status: client.status,
            branch_id: client.branch_id == null ? null : Number(client.branch_id),
            site_id: client.site_id == null ? null : Number(client.site_id),
            agency_id: client.agency_id == null ? null : Number(client.agency_id)
        },
        heartbeat_sec: 15,
        server_time: nowIso(),
        config: cfg
    });
}

async function sendConfig(db, ws, conn) {
    const client = await serialClients.getClientByNo(db, conn.clientNo);
    if (!client || client.status !== 'enabled') {
        safeSend(ws, { type: 'config_error', code: 'client_not_enabled', message: '客户端状态不可用' });
        return null;
    }
    const cfg = await serialClients.clientConfig(db, client);
    conn.configVersion = cfg.config_version;
    safeSend(ws, { type: 'config', config: cfg, server_time: nowIso() });
    return cfg;
}

async function handleStatus(db, ws, conn, msg) {
    if (state.connections.get(conn.clientNo) !== conn) return;
    const clientRow = await serialClients.getClientByNo(db, conn.clientNo);
    if (!clientRow || clientRow.status !== 'enabled') {
        safeSend(ws, { type: 'auth_error', code: 'client_disabled', message: '客户端已停用' });
        try { ws.close(4403, 'client disabled'); } catch (_) { /* ignore */ }
        return;
    }
    const instances = Array.isArray(msg.serial_instances) ? msg.serial_instances
        : (Array.isArray(msg.instances) ? msg.instances : []);
    const res = await serialClients.upsertInstances(db, clientRow, instances, clientMeta(conn.req, msg));
    if (conn.lastTouch < Date.now() - 15000) {
        conn.lastTouch = Date.now();
        await serialClients.touchClient(db, clientRow, clientMeta(conn.req, msg));
    }
    safeSend(ws, {
        type: 'status_ack',
        ok: true,
        accepted: res.accepted,
        errors: res.errors,
        config_version: conn.configVersion,
        server_time: nowIso()
    });
    if (msg.config_version && String(msg.config_version) !== String(conn.configVersion || '')) {
        await sendConfig(db, ws, conn);
    }
}

function attach(server) {
    if (state.attached || !server) return state.wss;
    const { WebSocketServer } = require('ws');
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
    state.wss = wss;
    state.server = server;
    state.upgradeHandler = (req, socket, head) => {
        let pathname = '';
        try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (_) { pathname = ''; }
        if (pathname !== WS_PATH) return;
        if (state.connections.size >= MAX_CONNECTIONS) {
            try {
                socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
                socket.destroy();
            } catch (_) { /* ignore */ }
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit('connection', ws, req);
        });
    };
    server.on('upgrade', state.upgradeHandler);
    wss.on('connection', (ws, req) => {
        const conn = {
            ws,
            req,
            authenticated: false,
            replaced: false,
            clientId: null,
            clientNo: '',
            lastSeen: Date.now(),
            lastTouch: 0,
            chain: Promise.resolve(),
            configVersion: '',
            configAckAt: null,
            failedAuth: 0,
            ingestedCount: 0,
            rejectedCount: 0,
            duplicateCount: 0,
            authTimer: null,
            idleTimer: null,
            connectedAt: Date.now()
        };
        conn.authTimer = setTimeout(() => {
            if (!conn.authenticated) {
                safeSend(ws, { type: 'auth_error', code: 'auth_timeout', message: '认证超时' });
                try { ws.close(4408, 'auth timeout'); } catch (_) { /* ignore */ }
            }
        }, AUTH_TIMEOUT_MS);
        if (conn.authTimer.unref) conn.authTimer.unref();
        ws.on('message', (raw) => {
            if (state.connections.get(conn.clientNo) === conn || !conn.authenticated) {
                handleMessage(getCorePool(), ws, conn, raw);
            }
        });
        ws.on('close', () => {
            if (conn.authTimer) clearTimeout(conn.authTimer);
            if (conn.clientNo && state.connections.get(conn.clientNo) === conn) {
                state.connections.delete(conn.clientNo);
            }
        });
        ws.on('error', (err) => {
            console.warn('[serial-ws] ws error:', err && err.message ? err.message : err);
        });
    });
    state.idleTimer = setInterval(() => {
        const now = Date.now();
        for (const conn of state.connections.values()) {
            if (now - conn.lastSeen > IDLE_TIMEOUT_MS) {
                try { conn.ws.close(4408, 'idle timeout'); } catch (_) { /* ignore */ }
            }
        }
    }, 15000);
    if (state.idleTimer.unref) state.idleTimer.unref();
    state.attached = true;
    return wss;
}

function isOnline(clientNo) {
    const c = state.connections.get(String(clientNo || ''));
    return !!(c && c.authenticated && c.ws && c.ws.readyState === 1);
}

function onlineClientNos() {
    return new Set(Array.from(state.connections.values())
        .filter((c) => c.authenticated && c.ws && c.ws.readyState === 1)
        .map((c) => c.clientNo));
}

function closeClient(clientNo, code, reason) {
    const c = state.connections.get(String(clientNo || ''));
    if (!c) return false;
    try { c.ws.close(code || 4003, reason || 'closed by administrator'); } catch (_) { /* ignore */ }
    state.connections.delete(String(clientNo));
    return true;
}

async function pushConfig(clientNo) {
    const conn = state.connections.get(String(clientNo || ''));
    if (!conn || !conn.authenticated || conn.ws.readyState !== 1) {
        return { pushed: false, online: false, reason: 'client_offline' };
    }
    const db = getCorePool();
    const cfg = await sendConfig(db, conn.ws, conn);
    return { pushed: !!cfg, online: true, config_version: cfg ? cfg.config_version : '' };
}

function stats() {
    let authenticated = 0;
    for (const c of state.connections.values()) if (c.authenticated) authenticated += 1;
    return {
        total_connections: state.connections.size,
        authorized_clients: authenticated,
        attached: state.attached,
        path: WS_PATH
    };
}

async function shutdown() {
    if (state.idleTimer) clearInterval(state.idleTimer);
    state.idleTimer = null;
    for (const conn of Array.from(state.connections.values())) {
        if (conn.authTimer) clearTimeout(conn.authTimer);
        try { conn.ws.close(1001, 'server shutdown'); } catch (_) { /* ignore */ }
    }
    state.connections.clear();
    if (state.server && state.upgradeHandler) {
        try { state.server.removeListener('upgrade', state.upgradeHandler); } catch (_) { /* ignore */ }
    }
    state.upgradeHandler = null;
    if (state.wss) {
        try { state.wss.close(); } catch (_) { /* ignore */ }
    }
    state.wss = null;
    state.attached = false;
}

module.exports = {
    WS_PATH,
    attach,
    shutdown,
    isOnline,
    onlineClientNos,
    closeClient,
    pushConfig,
    stats,
    _private: { admissionError, decodeRawFrame, handleData, loadLinkForClient, state }
};
