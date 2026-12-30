/**
 * RS232 串口配置与原始日志数据访问。
 *
 * - 串口配置挂在正式设备档案 device_serial_links（一台设备一条）；
 * - 系统默认参数仅来自系统设置，作为新配置默认值，不覆盖设备已明确保存的参数；
 * - 复用 device.manage / device.view / device.data.view 权限与设备组织范围；
 * - 审计写入 device_admin_logs。
 */
'use strict';

const { getCorePool, withTransaction } = require('../../_shared/db');
const permissions = require('../../_shared/permissions');
const { loadSettings } = require('../../_shared/systemSettings');
const { deviceInScope } = require('./scope');
const audit = require('./audit');
const platform = require('./serialPlatform');

const MAX_LOG_HEX_CHARS = 4096;
const MAX_LOG_TEXT_CHARS = 1024;

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

function trimStr(v, max) {
    const s = String(v == null ? '' : v).trim();
    return s ? s.slice(0, max) : '';
}

function parseJsonColumn(value) {
    if (value == null) return null;
    if (typeof value === 'string') {
        try { return JSON.parse(value); } catch (_) { return null; }
    }
    return value;
}

function paramsFromSettings(settings) {
    const bag = (settings && settings.device_access) || {};
    return {
        baud_rate: Number(bag.rs232_default_baud_rate || platform.DEFAULT_PARAMS.baud_rate) || 9600,
        data_bits: Number(bag.rs232_default_data_bits || platform.DEFAULT_PARAMS.data_bits) || 8,
        stop_bits: Number(bag.rs232_default_stop_bits || platform.DEFAULT_PARAMS.stop_bits) || 1,
        parity: String(bag.rs232_default_parity || platform.DEFAULT_PARAMS.parity),
        flow_control: String(bag.rs232_default_flow_control || platform.DEFAULT_PARAMS.flow_control),
        receive_timeout_ms: Number(bag.rs232_default_receive_timeout_ms || platform.DEFAULT_PARAMS.receive_timeout_ms) || 200,
        write_timeout_ms: platform.DEFAULT_PARAMS.write_timeout_ms,
        buffer_limit_bytes: platform.DEFAULT_PARAMS.buffer_limit_bytes,
        auto_reconnect: platform.normalizeBool(bag.rs232_default_auto_reconnect, true) !== false,
        reconnect_interval_ms: Number(bag.rs232_default_reconnect_interval_ms || platform.DEFAULT_PARAMS.reconnect_interval_ms) || 5000
    };
}

function normalizeStoredParams(raw, defaults) {
    const parsed = parseJsonColumn(raw) || {};
    const merged = Object.assign({}, defaults || platform.DEFAULT_PARAMS, parsed);
    const v = platform.validateParams(merged, { base: merged });
    return v.ok ? v.params : merged;
}

async function globalSettings() {
    let settings = null;
    try { settings = await loadSettings(); } catch (_) { settings = null; }
    const bag = (settings && settings.device_access) || {};
    const defaults = paramsFromSettings(settings);
    const validatedDefaults = platform.validateParams(defaults, { base: platform.DEFAULT_PARAMS });
    const retention = Number(bag.rs232_log_retention_days || 7);
    return {
        enabled: String(bag.rs232_enabled || '0') === '1',
        defaults: validatedDefaults.ok ? validatedDefaults.params : defaults,
        log_retention_days: Number.isFinite(retention) && retention >= 1 ? Math.min(Math.floor(retention), 365) : 7
    };
}

async function findDevice(db, deviceNo) {
    const [rows] = await db.query(
        `SELECT id, device_no, name, device_type, access_protocol, status,
                branch_id, site_id, agency_id, is_shared
           FROM devices WHERE device_no=? LIMIT 1`,
        [String(deviceNo || '').slice(0, 100)]
    );
    return rows[0] || null;
}

async function requireDeviceForUser(db, user, code, deviceNo) {
    const device = await findDevice(db, deviceNo);
    if (!device) throw httpError(404, '设备不存在');
    if (!deviceInScope(user, code, device, permissions)) {
        throw httpError(403, code === 'device.manage' ? '无权维护该设备串口配置' : '无权查看该设备数据');
    }
    return device;
}

async function getLinkRowByDeviceId(db, deviceId) {
    const [rows] = await db.query(
        `SELECT l.*, c.client_no
           FROM device_serial_links l
           LEFT JOIN device_clients c ON c.id=l.client_id
          WHERE l.device_id=? LIMIT 1`,
        [Number(deviceId) || 0]
    );
    return rows[0] || null;
}

function mapLink(row, device, defaults) {
    if (!row) return null;
    return {
        id: Number(row.id),
        device_id: device ? Number(device.id) : Number(row.device_id),
        device_no: device ? device.device_no : undefined,
        mode: row.client_id == null ? 'server' : 'client',
        client_id: row.client_id == null ? null : Number(row.client_id),
        client_no: row.client_no || '',
        instance_id: row.instance_id || '',
        port_name: row.port_name,
        params: normalizeStoredParams(row.serial_params_json, defaults),
        enabled: Number(row.enabled) === 1,
        last_status: row.last_status || 'unknown',
        last_error: row.last_error || '',
        last_connected_at: row.last_connected_at || null,
        last_seen_at: row.last_seen_at || null,
        last_data_at: row.last_data_at || null,
        scene: row.scene || '',
        job_type: row.job_type || '',
        created_by: row.created_by || '',
        updated_by: row.updated_by || '',
        created_at: row.created_at || null,
        updated_at: row.updated_at || null
    };
}

function linkSummary(device, row, defaults) {
    if (!row) return null;
    const mapped = mapLink(row, device, defaults);
    return {
        port_name: mapped.port_name,
        params: mapped.params,
        enabled: mapped.enabled,
        last_status: mapped.last_status,
        last_error: mapped.last_error
    };
}

async function getDeviceSerial(user, deviceNo) {
    const db = getCorePool();
    const device = await requireDeviceForUser(db, user, 'device.view', deviceNo);
    const gs = await globalSettings();
    const row = await getLinkRowByDeviceId(db, device.id);
    return {
        device_no: device.device_no,
        device_protocol: device.access_protocol || '',
        device_status: device.status || '',
        global_enabled: gs.enabled,
        platform: platform.platformInfo(),
        defaults: gs.defaults,
        config: mapLink(row, device, gs.defaults)
    };
}

function paramInputFromBody(body) {
    const b = body || {};
    const out = {};
    ['baud_rate', 'data_bits', 'stop_bits', 'parity', 'flow_control', 'receive_timeout_ms', 'auto_reconnect', 'reconnect_interval_ms']
        .forEach((k) => {
            if (Object.prototype.hasOwnProperty.call(b, k) && b[k] !== undefined) out[k] = b[k];
        });
    return out;
}

async function saveDeviceSerial(user, deviceNo, body, ctx) {
    const db = getCorePool();
    const device = await requireDeviceForUser(db, user, 'device.manage', deviceNo);
    if (String(device.access_protocol || '') !== 'rs232') {
        throw httpError(400, '仅接入协议为 RS232 的设备可配置串口连接');
    }
    const gs = await globalSettings();
    const existing = await getLinkRowByDeviceId(db, device.id);
    if (existing && existing.client_id != null) {
        throw httpError(409, '该设备通过现场客户端串口接入，请在「现场客户端与串口绑定」中维护');
    }
    const existingParams = existing ? normalizeStoredParams(existing.serial_params_json, gs.defaults) : null;
    const baseParams = existingParams || gs.defaults;
    const rawPort = body && body.port_name !== undefined ? body.port_name : (existing ? existing.port_name : '');
    const portCheck = platform.validatePortName(rawPort, process.platform);
    if (!portCheck.ok) throw httpError(400, portCheck.message);
    const portName = portCheck.port_name;
    const inputParams = Object.assign({}, paramInputFromBody(body));
    const validated = platform.validateParams(inputParams, { base: baseParams });
    if (!validated.ok) throw httpError(400, '串口参数无效：' + validated.errors.join('；'));
    const enabled = body && body.enabled !== undefined
        ? platform.normalizeBool(body.enabled, true)
        : (existing ? Number(existing.enabled) === 1 : true);
    if (enabled === null) throw httpError(400, '启用状态无效');
    if (enabled) {
        const [dups] = await db.query(
            `SELECT l.device_id, d.device_no
               FROM device_serial_links l
               JOIN devices d ON d.id=l.device_id
              WHERE l.port_name=? AND l.enabled=1 AND l.device_id<>?
              LIMIT 1`,
            [portName, device.id]
        );
        if (dups.length) {
            throw httpError(409, '串口 ' + portName + ' 已被设备 ' + (dups[0].device_no || ('#' + dups[0].device_id)) + ' 占用');
        }
        // 运行时占用保护：端口被其他设备连接实例占用时拒绝绑定
        try {
            const manager = require('./serialManager');
            const occupant = manager.occupantOf(portName, device.device_no);
            if (occupant) {
                throw httpError(409, '串口 ' + portName + ' 当前被设备 ' + occupant + ' 的连接占用');
            }
        } catch (err) {
            if (!err || !err.expose) { /* 管理器不可用时由保存后重载上报 */ }
            else throw err;
        }
    }
    const actor = user && user.username ? String(user.username).slice(0, 64) : null;
    const beforeSummary = existing ? linkSummary(device, existing, gs.defaults) : null;
    const afterSummary = {
        port_name: portName,
        params: validated.params,
        enabled,
        last_status: existing ? existing.last_status : 'unknown',
        last_error: existing ? existing.last_error || '' : ''
    };
    await withTransaction(async (conn) => {
        if (existing) {
            await conn.query(
                `UPDATE device_serial_links
                    SET port_name=?, serial_params_json=CAST(? AS JSON), enabled=?, updated_by=?
                  WHERE id=?`,
                [portName, JSON.stringify(validated.params), enabled ? 1 : 0, actor, existing.id]
            );
        } else {
            await conn.query(
                `INSERT INTO device_serial_links
                    (device_id, port_name, serial_params_json, enabled, last_status, created_by, updated_by)
                 VALUES (?, ?, CAST(? AS JSON), ?, 'unknown', ?, ?)`,
                [device.id, portName, JSON.stringify(validated.params), enabled ? 1 : 0, actor, actor]
            );
        }
        await audit.writeAudit(conn, {
            deviceNo: device.device_no,
            action: existing ? 'serial.update' : 'serial.bind',
            actor: user,
            before: beforeSummary,
            after: afterSummary,
            ctx
        });
    });
    const saved = await getDeviceSerial(user, deviceNo);
    try {
        const manager = require('./serialManager');
        await manager.syncDevice(deviceNo);
    } catch (_) { /* 运行时同步失败不阻断配置保存，状态由管理器记录 */ }
    return saved;
}

async function deleteDeviceSerial(user, deviceNo, ctx) {
    const db = getCorePool();
    const device = await requireDeviceForUser(db, user, 'device.manage', deviceNo);
    const existing = await getLinkRowByDeviceId(db, device.id);
    if (!existing) throw httpError(404, '设备未配置串口连接');
    const gs = await globalSettings();
    await withTransaction(async (conn) => {
        await conn.query('DELETE FROM device_serial_links WHERE device_id=?', [device.id]);
        await audit.writeAudit(conn, {
            deviceNo: device.device_no,
            action: 'serial.unbind',
            actor: user,
            before: linkSummary(device, existing, gs.defaults),
            after: null,
            ctx
        });
    });
    try {
        const manager = require('./serialManager');
        await manager.syncDevice(deviceNo);
    } catch (_) { /* ignore */ }
    if (existing.client_id != null) {
        try {
            const serialWs = require('./serialWs');
            await serialWs.pushConfig(existing.client_no || '');
        } catch (_) { /* 客户端离线不影响解绑结果 */ }
    }
    return {
        device_no: device.device_no,
        unbound: true,
        mode: existing.client_id == null ? 'server' : 'client',
        client_no: existing.client_no || ''
    };
}

function truncateLogRaw(buffer, rawText) {
    const hex = Buffer.isBuffer(buffer) ? buffer.toString('hex') : '';
    const rawTruncated = hex.length > MAX_LOG_HEX_CHARS;
    const rawHex = rawTruncated ? hex.slice(0, MAX_LOG_HEX_CHARS) : hex;
    let text = rawText == null ? null : String(rawText);
    if (text && text.length > MAX_LOG_TEXT_CHARS) text = text.slice(0, MAX_LOG_TEXT_CHARS);
    return {
        raw_hex: rawHex,
        raw_text: text,
        raw_truncated: rawTruncated ? 1 : 0,
        byte_length: Buffer.isBuffer(buffer) ? buffer.length : 0
    };
}

async function writeSerialLog(db, entry) {
    const e = entry || {};
    const raw = truncateLogRaw(e.buffer, e.rawText);
    await db.query(
        `INSERT INTO device_serial_logs
            (device_id, device_no, client_id, instance_id, port_name, sequence_id, direction,
             protocol_type, raw_hex, raw_text, byte_length, raw_truncated, status, reason,
             parser_id, points_inserted, measurement_at, collected_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
            e.deviceId == null ? null : Number(e.deviceId),
            String(e.deviceNo || '').slice(0, 100),
            e.clientId == null ? null : Number(e.clientId),
            e.instanceId ? String(e.instanceId).slice(0, 64) : null,
            String(e.portName || '').slice(0, 128),
            e.sequenceId ? String(e.sequenceId).slice(0, 64) : null,
            e.direction === 'tx' ? 'tx' : 'rx',
            e.protocolType ? String(e.protocolType).slice(0, 16) : null,
            raw.raw_hex,
            raw.raw_text,
            Number(e.byteLength != null ? e.byteLength : raw.byte_length) || 0,
            raw.raw_truncated,
            String(e.status || 'received').slice(0, 32),
            e.reason ? String(e.reason).slice(0, 64) : null,
            e.parserId == null ? null : Number(e.parserId),
            Number(e.pointsInserted) || 0,
            e.measurementAt || null,
            e.collectedAt || null
        ]
    );
}

async function listDeviceSerialLogs(user, deviceNo, query) {
    const db = getCorePool();
    const device = await requireDeviceForUser(db, user, 'device.data.view', deviceNo);
    const q = query || {};
    const where = ['device_no=?'];
    const params = [device.device_no];
    if (q.direction === 'rx' || q.direction === 'tx') {
        where.push('direction=?');
        params.push(q.direction);
    }
    if (q.status) {
        where.push('status=?');
        params.push(trimStr(q.status, 32));
    }
    const page = Math.max(Number(q.page) || 1, 1);
    const size = Math.min(Math.max(Number(q.size) || 20, 1), 100);
    const [[countRow]] = await db.query(
        `SELECT COUNT(*) AS c FROM device_serial_logs WHERE ${where.join(' AND ')}`, params
    );
    const [rows] = await db.query(
        `SELECT id, device_id, device_no, port_name, direction, raw_hex, raw_text, byte_length,
                raw_truncated, status, reason, parser_id, points_inserted, created_at
           FROM device_serial_logs
          WHERE ${where.join(' AND ')}
          ORDER BY id DESC LIMIT ? OFFSET ?`,
        params.concat([size, (page - 1) * size])
    );
    return {
        items: rows.map((r) => ({
            id: Number(r.id),
            device_no: r.device_no,
            port_name: r.port_name,
            direction: r.direction,
            raw_hex: r.raw_hex || '',
            raw_text: r.raw_text || '',
            byte_length: Number(r.byte_length) || 0,
            raw_truncated: Number(r.raw_truncated) === 1,
            status: r.status || '',
            reason: r.reason || '',
            parser_id: r.parser_id == null ? null : Number(r.parser_id),
            points_inserted: Number(r.points_inserted) || 0,
            created_at: r.created_at
        })),
        total: Number(countRow.c) || 0,
        page,
        size
    };
}

async function loadRuntimeLinks(db) {
    const gs = await globalSettings();
    const [rows] = await db.query(
        `SELECT l.id, l.device_id, l.client_id, l.instance_id, l.port_name, l.serial_params_json, l.enabled, l.last_status, l.last_error,
                d.device_no, d.name AS device_name, d.access_protocol, d.status AS device_status,
                d.branch_id, d.site_id, d.agency_id, d.is_shared,
                b.parser_id, p.id AS p_id, p.parser_key, p.version AS parser_version, p.format AS parser_format,
                p.status AS parser_status, p.schema_json, p.mapping_json
           FROM device_serial_links l
           JOIN devices d ON d.id=l.device_id
           LEFT JOIN device_parser_bindings b ON b.device_id=d.id AND b.enabled=1
           LEFT JOIN device_parsers p ON p.id=b.parser_id
          WHERE l.client_id IS NULL
          ORDER BY l.id`
    );
    return {
        settings: gs,
        links: rows.map((r) => ({
            link_id: Number(r.id),
            device_id: Number(r.device_id),
            device_no: r.device_no,
            device_name: r.device_name || r.device_no,
            port_name: r.port_name,
            enabled: Number(r.enabled) === 1,
            last_status: r.last_status || 'unknown',
            device_status: r.device_status || '',
            access_protocol: r.access_protocol || '',
            params: normalizeStoredParams(r.serial_params_json, gs.defaults),
            parser_id: r.p_id == null ? null : Number(r.p_id),
            parser_status: r.parser_status || '',
            parser_format: r.parser_format || 'json',
            parser_key: r.parser_key || '',
            parser_version: r.parser_version == null ? null : Number(r.parser_version),
            template: r.p_id == null ? null : {
                format: r.parser_format || 'json',
                schema: parseJsonColumn(r.schema_json) || {},
                mapping: parseJsonColumn(r.mapping_json) || {}
            }
        }))
    };
}

async function listSerialLinks() {
    const db = getCorePool();
    const gs = await globalSettings();
    const [rows] = await db.query(
        `SELECT l.id, l.device_id, l.client_id, l.instance_id, l.port_name, l.serial_params_json, l.enabled,
                l.last_status, l.last_error, l.last_connected_at, l.last_seen_at, l.last_data_at, l.updated_at,
                c.client_no, c.name AS client_name,
                d.device_no, d.name AS device_name, d.status AS device_status, d.access_protocol
           FROM device_serial_links l
           JOIN devices d ON d.id=l.device_id
           LEFT JOIN device_clients c ON c.id=l.client_id
          ORDER BY l.id`
    );
    return rows.map((r) => ({
        link_id: Number(r.id),
        device_id: Number(r.device_id),
        device_no: r.device_no,
        device_name: r.device_name || r.device_no,
        device_status: r.device_status || '',
        access_protocol: r.access_protocol || '',
        mode: r.client_id == null ? 'server' : 'client',
        client_no: r.client_no || '',
        client_name: r.client_name || '',
        instance_id: r.instance_id || '',
        port_name: r.port_name,
        params: normalizeStoredParams(r.serial_params_json, gs.defaults),
        enabled: Number(r.enabled) === 1,
        last_status: r.last_status || 'unknown',
        last_error: r.last_error || '',
        last_connected_at: r.last_connected_at || null,
        last_seen_at: r.last_seen_at || null,
        last_data_at: r.last_data_at || null,
        updated_at: r.updated_at || null
    }));
}

async function loadDeviceRuntimeConfig(db, deviceNo) {
    const [rows] = await db.query(
        `SELECT l.id, l.device_id, l.client_id, l.instance_id, l.port_name, l.serial_params_json, l.enabled,
                d.device_no, d.name AS device_name, d.access_protocol, d.status AS device_status,
                b.parser_id, p.id AS p_id, p.parser_key, p.version AS parser_version, p.format AS parser_format,
                p.status AS parser_status, p.schema_json, p.mapping_json
           FROM device_serial_links l
           JOIN devices d ON d.id=l.device_id
           LEFT JOIN device_parser_bindings b ON b.device_id=d.id AND b.enabled=1
           LEFT JOIN device_parsers p ON p.id=b.parser_id
          WHERE d.device_no=? LIMIT 1`,
        [String(deviceNo || '').slice(0, 100)]
    );
    if (!rows.length) return null;
    const r = rows[0];
    const gs = await globalSettings();
    return {
        settings: gs,
        link: {
            link_id: Number(r.id),
            device_id: Number(r.device_id),
            device_no: r.device_no,
            device_name: r.device_name || r.device_no,
            port_name: r.port_name,
            params: normalizeStoredParams(r.serial_params_json, gs.defaults),
            enabled: Number(r.enabled) === 1,
            device_status: r.device_status || '',
            access_protocol: r.access_protocol || '',
            parser_id: r.p_id == null ? null : Number(r.p_id),
            parser_status: r.parser_status || '',
            parser_key: r.parser_key || '',
            parser_version: r.parser_version == null ? null : Number(r.parser_version),
            template: r.p_id == null ? null : {
                format: r.parser_format || 'json',
                schema: parseJsonColumn(r.schema_json) || {},
                mapping: parseJsonColumn(r.mapping_json) || {}
            }
        }
    };
}

async function updateLinkStatus(db, deviceId, status, error) {
    try {
        await db.query(
            `UPDATE device_serial_links
                SET last_status=?, last_error=?,
                    last_connected_at = IF(?='connected', NOW(), last_connected_at)
              WHERE device_id=?`,
            [String(status || 'unknown').slice(0, 32), error ? String(error).slice(0, 255) : null, String(status || ''), Number(deviceId) || 0]
        );
    } catch (_) { /* 状态写入失败不影响运行 */ }
}

async function touchLinkSeen(db, deviceId) {
    try {
        await db.query('UPDATE device_serial_links SET last_seen_at=NOW() WHERE device_id=?', [Number(deviceId) || 0]);
    } catch (_) { /* ignore */ }
}

async function pruneLogs(db, days) {
    const d = Number(days);
    if (!Number.isFinite(d) || d < 1) return 0;
    const [res] = await db.query(
        'DELETE FROM device_serial_logs WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY) LIMIT 5000',
        [Math.floor(d)]
    );
    return Number(res && res.affectedRows) || 0;
}

module.exports = {
    httpError,
    globalSettings,
    getDeviceSerial,
    saveDeviceSerial,
    deleteDeviceSerial,
    listDeviceSerialLogs,
    listSerialLinks,
    writeSerialLog,
    loadRuntimeLinks,
    loadDeviceRuntimeConfig,
    updateLinkStatus,
    touchLinkSeen,
    pruneLogs,
    paramInputFromBody,
    _private: { paramsFromSettings, normalizeStoredParams, truncateLogRaw }
};
