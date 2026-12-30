/**
 * RS232 串口连接管理器（服务端原生执行，浏览器不直接访问串口）。
 *
 * - 使用 serialport 支持 Windows COM 与 Linux /dev/tty*；
 * - 同一物理端口同一时刻只允许一个设备连接实例（端口占用表）；
 * - 配置变更/设备停用/删除/解析模板变更后由 reload 同步连接；
 * - 串口接收流经 FrameSplitter 分帧，再进入 parsers.ingestMessage（source=rs232）；
 * - 所有帧（含解析失败、非法帧、超长/限流）写入 device_serial_logs 保留原文；
 * - 连接异常/拔出/打开失败按配置自动重连，指数退避避免重连风暴。
 */
'use strict';

const { getCorePool } = require('../../_shared/db');
const platform = require('./serialPlatform');
const serialParse = require('./serialParse');
const { FrameSplitter } = require('./serialFraming');
const serialStore = require('./serialStore');
const parsers = require('./parsers');

const MAX_SEND_BYTES = 4096;
const MAX_FRAMES_PER_SEC = 200;
const MAX_PENDING_FRAMES = 500;

const state = {
    started: false,
    db: null,
    conns: new Map(),
    portOccupants: new Map(),
    reloadTimer: null,
    pruneTimer: null,
    reloading: false,
    reloadQueued: false
};

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

function portKey(name) {
    return String(name || '').trim().toLowerCase();
}

function classifyError(message) {
    const s = String(message || '').toLowerCase();
    if (/busy|access denied|eacces|ebusy|resource temporarily unavailable|in use|permission|占用/.test(s)) return 'port_busy';
    if (/enoent|not found|cannot find|no such file|does not exist|找不到/.test(s)) return 'port_missing';
    if (/unplug|removed|disconnected|eio|input\/output|device not configured/.test(s)) return 'disconnected';
    return 'error';
}

function printableText(buf) {
    if (!Buffer.isBuffer(buf) || !buf.length) return null;
    const sample = buf.length > 1024 ? buf.subarray(0, 1024) : buf;
    let printable = true;
    for (const b of sample) {
        if (b === 9 || b === 10 || b === 13) continue;
        if (b < 32 || b > 126) { printable = false; break; }
    }
    return printable ? buf.toString('utf8').trim() : null;
}

function setStatus(conn, status, error, force) {
    const errText = error ? String(error).slice(0, 255) : '';
    if (!force && conn.status === status && (conn.lastError || '') === errText) return;
    conn.status = status;
    conn.lastError = errText;
    if (state.db) {
        serialStore.updateLinkStatus(state.db, conn.deviceId, status, errText).catch(() => {});
    }
}

function activeDb() {
    if (!state.db) state.db = getCorePool();
    return state.db;
}

function enqueueTask(conn, fn) {
    if (conn.closed) return;
    if (conn.pending >= MAX_PENDING_FRAMES) {
        conn.dropped = (conn.dropped || 0) + 1;
        const now = Date.now();
        if (now - (conn.overflowLogAt || 0) > 5000) {
            conn.overflowLogAt = now;
            serialStore.writeSerialLog(activeDb(), {
                deviceId: conn.deviceId, deviceNo: conn.deviceNo, portName: conn.portName,
                direction: 'rx', buffer: Buffer.alloc(0), byteLength: conn.dropped,
                status: 'rate_limited', reason: 'queue_overflow'
            }).catch(() => {});
            conn.dropped = 0;
        }
        return;
    }
    conn.pending += 1;
    conn.chain = conn.chain.then(fn).catch((err) => {
        console.warn('[serial]', conn.deviceNo, err && err.message ? err.message : err);
    }).then(() => {
        conn.pending = Math.max(0, conn.pending - 1);
    });
}

function allowFrame(conn) {
    const now = Date.now();
    if (now - conn.rateWindow > 1000) {
        conn.rateWindow = now;
        conn.rateCount = 0;
    }
    if (conn.rateCount >= MAX_FRAMES_PER_SEC) {
        conn.rateDropped = (conn.rateDropped || 0) + 1;
        if (now - (conn.rateDropLog || 0) > 5000) {
            conn.rateDropLog = now;
            const dropped = conn.rateDropped;
            conn.rateDropped = 0;
            enqueueTask(conn, () => serialStore.writeSerialLog(activeDb(), {
                deviceId: conn.deviceId, deviceNo: conn.deviceNo, portName: conn.portName,
                direction: 'rx', buffer: Buffer.alloc(0), byteLength: dropped,
                status: 'rate_limited', reason: 'too_many_frames'
            }));
        }
        return false;
    }
    conn.rateCount += 1;
    return true;
}

function writeFrameError(conn, err) {
    const statusMap = {
        frame_too_large: 'too_large',
        buffer_exceeded: 'too_large',
        noise_discarded: 'noise_discarded',
        incomplete_frame: 'incomplete_frame'
    };
    const buffer = err.data_hex ? Buffer.from(err.data_hex, 'hex') : Buffer.alloc(0);
    enqueueTask(conn, () => serialStore.writeSerialLog(activeDb(), {
        deviceId: conn.deviceId, deviceNo: conn.deviceNo, portName: conn.portName,
        direction: 'rx', buffer, byteLength: err.bytes || buffer.length,
        status: statusMap[err.reason] || 'invalid_frame', reason: err.reason || 'invalid_frame'
    }));
}

async function handleFrame(conn, frame) {
    if (conn.closed) return;
    let result;
    try {
        result = await parsers.ingestMessage(conn.deviceNo, frame, { source: 'rs232', receivedAt: new Date() });
    } catch (err) {
        result = { allowed: false, reason: 'ingest_error', error: { code: 'ingest_error', message: err && err.message ? err.message : String(err) } };
    }
    const ok = !!(result && result.allowed);
    const status = ok ? 'ingested' : ((result && result.reason) || 'rejected');
    let reason = '';
    if (!ok) {
        reason = result && result.error && result.error.code
            ? result.error.code : ((result && result.reason) || 'rejected');
    }
    const rawText = printableText(frame);
    try {
        await serialStore.writeSerialLog(activeDb(), {
            deviceId: conn.deviceId, deviceNo: conn.deviceNo, portName: conn.portName,
            direction: 'rx', buffer: frame, rawText, status, reason,
            parserId: result && result.parser_id, pointsInserted: result && result.points_inserted
        });
    } catch (_) { /* 日志表不可用不影响设备数据 */ }
    conn.lastDataAt = Date.now();
    const now = Date.now();
    if (now - conn.lastSeenWrite > 5000) {
        conn.lastSeenWrite = now;
        serialStore.touchLinkSeen(activeDb(), conn.deviceId).catch(() => {});
    }
}

function handleSplitResult(conn, split) {
    if (!split) return;
    (split.errors || []).forEach((err) => writeFrameError(conn, err));
    (split.frames || []).forEach((frame) => {
        if (!allowFrame(conn)) return;
        enqueueTask(conn, () => handleFrame(conn, frame));
    });
}

function onTimeoutFlush(conn) {
    if (conn.closed) return;
    conn.timeoutTimer = null;
    const split = conn.splitter.flush();
    handleSplitResult(conn, split);
}

function onData(conn, port, chunk) {
    if (conn.closed || conn.port !== port || !conn.splitter) return;
    const split = conn.splitter.feed(chunk);
    handleSplitResult(conn, split);
    if (conn.params && Number(conn.params.receive_timeout_ms) > 0
        && conn.frameMode === 'timeout' && conn.splitter.pendingBytes() > 0) {
        if (conn.timeoutTimer) clearTimeout(conn.timeoutTimer);
        conn.timeoutTimer = setTimeout(() => onTimeoutFlush(conn), Number(conn.params.receive_timeout_ms));
        if (conn.timeoutTimer.unref) conn.timeoutTimer.unref();
    }
}

function clearTimers(conn) {
    if (conn.reconnectTimer) {
        clearTimeout(conn.reconnectTimer);
        conn.reconnectTimer = null;
    }
    if (conn.timeoutTimer) {
        clearTimeout(conn.timeoutTimer);
        conn.timeoutTimer = null;
    }
}

function scheduleReconnect(conn) {
    if (conn.closed || !conn.desired) return;
    if (!conn.params || conn.params.auto_reconnect === false) return;
    if (conn.reconnectTimer) return;
    conn.attempt = (conn.attempt || 0) + 1;
    const base = Number(conn.params.reconnect_interval_ms) || 5000;
    const delay = Math.min(base * Math.pow(2, Math.max(0, conn.attempt - 1)), Math.max(base, 60000));
    conn.reconnects = (conn.reconnects || 0) + 1;
    conn.reconnectTimer = setTimeout(() => {
        conn.reconnectTimer = null;
        if (conn.closed || !conn.desired) return;
        connect(conn);
    }, delay);
    if (conn.reconnectTimer.unref) conn.reconnectTimer.unref();
}

function onPortGone(conn, port, status, error) {
    if (conn.port !== port) return;
    conn.port = null;
    conn.connecting = false;
    if (conn.timeoutTimer) {
        clearTimeout(conn.timeoutTimer);
        conn.timeoutTimer = null;
    }
    try { port.removeAllListeners('data'); port.removeAllListeners('error'); port.removeAllListeners('close'); } catch (_) { /* ignore */ }
    const key = portKey(conn.portName);
    if (state.portOccupants.get(key) === conn.deviceNo) state.portOccupants.delete(key);
    if (conn.splitter && conn.splitter.pendingBytes() > 0) {
        const split = conn.splitter.flush();
        handleSplitResult(conn, split);
    }
    if (conn.closed) return;
    setStatus(conn, status || 'disconnected', error || '');
    scheduleReconnect(conn);
}

function connect(conn) {
    if (conn.closed || !conn.desired || conn.port || conn.connecting) return;
    const info = platform.platformInfo();
    if (!info.supported) {
        setStatus(conn, 'unsupported', info.reason || '当前运行环境不支持串口');
        return;
    }
    const portCheck = platform.validatePortName(conn.portName, process.platform);
    if (!portCheck.ok) {
        setStatus(conn, 'invalid_port', portCheck.message);
        return;
    }
    const key = portKey(portCheck.port_name);
    const occupant = state.portOccupants.get(key);
    if (occupant && occupant !== conn.deviceNo) {
        setStatus(conn, 'port_busy', '串口 ' + portCheck.port_name + ' 已被设备 ' + occupant + ' 占用');
        scheduleReconnect(conn);
        return;
    }
    const sp = platform.loadSerialPort();
    if (!sp) {
        setStatus(conn, 'unsupported', 'serialport 依赖不可用');
        return;
    }
    let port;
    try {
        port = new sp.SerialPort(platform.toSerialPortOptions(portCheck.port_name, conn.params));
    } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        setStatus(conn, classifyError(msg), msg);
        scheduleReconnect(conn);
        return;
    }
    conn.connecting = true;
    conn.port = port;
    conn.splitter = new FrameSplitter(conn.frameCfg);
    conn.frameMode = conn.frameCfg.mode;
    port.on('data', (chunk) => onData(conn, port, chunk));
    port.on('error', (err) => {
        if (conn.port !== port) return;
        const msg = err && err.message ? err.message : String(err);
        conn.lastError = msg;
        if (port.isOpen) {
            try {
                port.close(() => onPortGone(conn, port, classifyError(msg), msg));
            } catch (_) { onPortGone(conn, port, classifyError(msg), msg); }
        } else {
            onPortGone(conn, port, classifyError(msg), msg);
        }
    });
    port.on('close', () => {
        if (conn.port !== port) return;
        const msg = conn.lastError || '连接已关闭';
        onPortGone(conn, port, conn.lastError ? classifyError(msg) : 'disconnected', msg);
    });
    port.open((err) => {
        conn.connecting = false;
        if (conn.closed || conn.port !== port) {
            try { if (port.isOpen) port.close(() => {}); } catch (_) { /* ignore */ }
            return;
        }
        if (err) {
            const msg = err && err.message ? err.message : String(err);
            conn.lastError = msg;
            onPortGone(conn, port, classifyError(msg), msg);
            return;
        }
        state.portOccupants.set(key, conn.deviceNo);
        conn.attempt = 0;
        conn.connectedAt = new Date();
        conn.lastError = '';
        setStatus(conn, 'connected', '', true);
    });
}

async function closePort(port) {
    if (!port) return;
    try { port.removeAllListeners('data'); port.removeAllListeners('error'); port.removeAllListeners('close'); } catch (_) { /* ignore */ }
    if (!port.isOpen) return;
    await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        const timer = setTimeout(finish, 800);
        try {
            port.close(() => { clearTimeout(timer); finish(); });
        } catch (_) { clearTimeout(timer); finish(); }
    });
}

async function stopConnection(conn, reason, status) {
    conn.closed = true;
    conn.desired = false;
    clearTimers(conn);
    const port = conn.port;
    conn.port = null;
    const key = portKey(conn.portName);
    if (state.portOccupants.get(key) === conn.deviceNo) state.portOccupants.delete(key);
    if (port) await closePort(port);
    if (conn.splitter && conn.splitter.pendingBytes() > 0) {
        const split = conn.splitter.flush();
        (split.frames || []).forEach((frame) => {
            try {
                serialStore.writeSerialLog(activeDb(), {
                    deviceId: conn.deviceId, deviceNo: conn.deviceNo, portName: conn.portName,
                    direction: 'rx', buffer: frame, rawText: printableText(frame),
                    status: 'incomplete_frame', reason: reason || 'stopped'
                }).catch(() => {});
            } catch (_) { /* ignore */ }
        });
        (split.errors || []).forEach((err) => writeFrameError(conn, err));
    }
    if (state.conns.get(conn.deviceNo) === conn) state.conns.delete(conn.deviceNo);
    if (status && state.db) {
        try { await serialStore.updateLinkStatus(state.db, conn.deviceId, status, ''); } catch (_) { /* ignore */ }
    }
}

function createConn(link, configKey) {
    return {
        deviceNo: link.device_no,
        deviceName: link.device_name || link.device_no,
        deviceId: link.device_id,
        portName: link.port_name,
        params: link.params,
        frameCfg: serialParse.frameConfigOf(link.template || { format: 'json', schema: {}, mapping: {} }),
        configKey,
        desired: true,
        closed: false,
        connecting: false,
        port: null,
        splitter: null,
        frameMode: '',
        status: 'stopped',
        lastError: '',
        attempt: 0,
        reconnects: 0,
        connectedAt: null,
        lastDataAt: null,
        pending: 0,
        chain: Promise.resolve(),
        rateWindow: 0,
        rateCount: 0,
        rateDropped: 0,
        rateDropLog: 0,
        overflowLogAt: 0,
        lastSeenWrite: 0,
        reconnectTimer: null,
        timeoutTimer: null
    };
}

function configKeyOf(link) {
    const frameCfg = serialParse.frameConfigOf(link.template || { format: 'json', schema: {}, mapping: {} });
    return JSON.stringify({
        port: String(link.port_name || '').trim(),
        params: link.params || {},
        frame: frameCfg
    });
}

async function reload() {
    if (state.reloading) {
        state.reloadQueued = true;
        return;
    }
    state.reloading = true;
    try {
        const db = activeDb();
        const data = await serialStore.loadRuntimeLinks(db);
        const gs = data.settings;
        const desired = new Map();
        for (const link of data.links) {
            const isDesired = gs.enabled && link.enabled && link.device_status === 'enabled' && link.access_protocol === 'rs232';
            if (!isDesired) {
                const status = !gs.enabled ? 'global_disabled'
                    : (!link.enabled ? 'disabled'
                        : (link.device_status !== 'enabled' ? 'device_disabled' : 'protocol_mismatch'));
                const existing = state.conns.get(link.device_no);
                if (existing) await stopConnection(existing, 'config', status);
                else if (link.last_status !== status) {
                    await serialStore.updateLinkStatus(db, link.device_id, status, '').catch(() => {});
                }
                continue;
            }
            const key = configKeyOf(link);
            desired.set(link.device_no, { link, key });
        }
        for (const [deviceNo, conn] of Array.from(state.conns.entries())) {
            const target = desired.get(deviceNo);
            if (!target) {
                await stopConnection(conn, 'removed');
                continue;
            }
            if (conn.configKey !== target.key) {
                await stopConnection(conn, 'replaced');
            }
        }
        for (const [deviceNo, target] of desired.entries()) {
            let conn = state.conns.get(deviceNo);
            if (!conn) {
                conn = createConn(target.link, target.key);
                state.conns.set(deviceNo, conn);
            }
            if (!conn.closed && !conn.port && !conn.connecting && !conn.reconnectTimer) {
                connect(conn);
            }
        }
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
            console.warn('[serial] reload:', err && err.message ? err.message : err);
        }
    } finally {
        state.reloading = false;
        if (state.reloadQueued) {
            state.reloadQueued = false;
            setTimeout(() => reload(), 50);
        }
    }
}

async function pruneSerialLogs() {
    try {
        const db = activeDb();
        const gs = await serialStore.globalSettings();
        await serialStore.pruneLogs(db, gs.log_retention_days);
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
            console.warn('[serial] prune logs:', err && err.message ? err.message : err);
        }
    }
}

function start(db) {
    if (state.started) return;
    state.started = true;
    state.db = db || getCorePool();
    reload();
    state.reloadTimer = setInterval(() => { reload(); }, 20000);
    state.pruneTimer = setInterval(() => { pruneSerialLogs(); }, 3600000);
    if (state.reloadTimer.unref) state.reloadTimer.unref();
    if (state.pruneTimer.unref) state.pruneTimer.unref();
}

async function shutdown() {
    if (state.reloadTimer) clearInterval(state.reloadTimer);
    if (state.pruneTimer) clearInterval(state.pruneTimer);
    state.reloadTimer = null;
    state.pruneTimer = null;
    state.started = false;
    const list = Array.from(state.conns.values());
    await Promise.all(list.map((conn) => stopConnection(conn, 'shutdown')));
}

function occupantOf(portName, excludeDeviceNo) {
    const key = portKey(portName);
    const occupant = state.portOccupants.get(key);
    if (occupant && occupant !== excludeDeviceNo) return occupant;
    return null;
}

async function listPorts() {
    const res = await platform.enumeratePorts();
    return Object.assign({}, res, {
        ports: (res.ports || []).map((p) => Object.assign({}, p, {
            occupied_by: state.portOccupants.get(portKey(p.path)) || ''
        }))
    });
}

async function testPort(portName, params) {
    const pc = platform.validatePortName(portName, process.platform);
    if (!pc.ok) return { ok: false, code: 'invalid_port', message: pc.message };
    const vp = platform.validateParams(params || {}, { base: platform.DEFAULT_PARAMS });
    if (!vp.ok) return { ok: false, code: 'invalid_params', message: vp.errors.join('；') };
    const occ = state.portOccupants.get(portKey(pc.port_name));
    if (occ) return { ok: false, code: 'port_busy', message: '端口当前被设备 ' + occ + ' 的连接占用', port_name: pc.port_name };
    const info = platform.platformInfo();
    if (!info.supported) return { ok: false, code: 'unsupported', message: info.reason || '当前运行环境不支持串口' };
    const sp = platform.loadSerialPort();
    if (!sp) return { ok: false, code: 'unsupported', message: 'serialport 依赖不可用' };
    const startedAt = Date.now();
    return new Promise((resolve) => {
        let port;
        let done = false;
        const finish = (res) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { port.removeAllListeners('error'); } catch (_) { /* ignore */ }
            const end = () => resolve(Object.assign({
                port_name: pc.port_name, elapsed_ms: Date.now() - startedAt
            }, res));
            try {
                if (port && port.isOpen) port.close(() => end());
                else end();
            } catch (_) { end(); }
        };
        const timer = setTimeout(() => finish({ ok: false, code: 'timeout', message: '打开串口超时' }), 5000);
        try {
            port = new sp.SerialPort(platform.toSerialPortOptions(pc.port_name, vp.params));
        } catch (err) {
            const msg = err && err.message ? err.message : String(err);
            finish({ ok: false, code: classifyError(msg), message: msg });
            return;
        }
        port.on('error', (err) => {
            const msg = err && err.message ? err.message : String(err);
            finish({ ok: false, code: classifyError(msg), message: msg });
        });
        port.open((err) => {
            if (err) {
                const msg = err && err.message ? err.message : String(err);
                finish({ ok: false, code: classifyError(msg), message: msg });
                return;
            }
            finish({ ok: true, message: '串口可正常打开' });
        });
    });
}

async function send(deviceNo, buffer) {
    const conn = state.conns.get(String(deviceNo || ''));
    if (!conn || conn.closed || !conn.port || !conn.port.isOpen || conn.status !== 'connected') {
        throw httpError(409, '串口未连接，无法发送');
    }
    if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer || '');
    if (!buffer.length) throw httpError(400, '发送内容不能为空');
    if (buffer.length > MAX_SEND_BYTES) throw httpError(400, '单次发送不能超过 ' + MAX_SEND_BYTES + ' 字节');
    const port = conn.port;
    await new Promise((resolve, reject) => {
        try {
            port.write(buffer, (err) => {
                if (err) return reject(httpError(502, '串口发送失败：' + (err.message || err)));
                if (typeof port.drain === 'function') {
                    port.drain((der) => der ? reject(httpError(502, '串口发送失败：' + (der.message || der))) : resolve());
                } else {
                    resolve();
                }
            });
        } catch (err) {
            reject(httpError(502, '串口发送失败：' + (err.message || err)));
        }
    });
    try {
        await serialStore.writeSerialLog(activeDb(), {
            deviceId: conn.deviceId, deviceNo: conn.deviceNo, portName: conn.portName,
            direction: 'tx', buffer, rawText: printableText(buffer), status: 'sent', reason: ''
        });
    } catch (_) { /* ignore log failure */ }
    return { bytes: buffer.length, port_name: conn.portName };
}

function runtimeOf(deviceNo) {
    const conn = state.conns.get(String(deviceNo || ''));
    if (!conn) return { status: 'stopped', error: '', port_name: '', connected_at: null, last_data_at: null, reconnects: 0, pending_frames: 0 };
    return {
        status: conn.status,
        error: conn.lastError || '',
        port_name: conn.portName,
        connected_at: conn.connectedAt ? conn.connectedAt.toISOString() : null,
        last_data_at: conn.lastDataAt ? new Date(conn.lastDataAt).toISOString() : null,
        reconnects: conn.reconnects || 0,
        pending_frames: conn.pending
    };
}

function activeConnections() {
    return Array.from(state.conns.values()).map((conn) => ({
        device_no: conn.deviceNo,
        device_name: conn.deviceName,
        port_name: conn.portName,
        status: conn.status,
        error: conn.lastError || '',
        connected_at: conn.connectedAt ? conn.connectedAt.toISOString() : null,
        last_data_at: conn.lastDataAt ? new Date(conn.lastDataAt).toISOString() : null,
        reconnects: conn.reconnects || 0
    }));
}

async function forceReconnect(deviceNo) {
    const no = String(deviceNo || '');
    const conn = state.conns.get(no);
    if (conn) await stopConnection(conn, 'replaced');
    await reload();
    return runtimeOf(no);
}

function settingsChanged() {
    return reload();
}

module.exports = {
    MAX_SEND_BYTES,
    start,
    shutdown,
    reload,
    syncDevice: reload,
    forceReconnect,
    settingsChanged,
    pruneSerialLogs,
    listPorts,
    testPort,
    send,
    runtimeOf,
    activeConnections,
    occupantOf,
    _private: { portKey, classifyError, printableText, configKeyOf }
};
