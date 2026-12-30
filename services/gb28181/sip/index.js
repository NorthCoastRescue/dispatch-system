/**
 * GB28181 SIP 信令服务（AREON 自有，独立进程）。
 *
 * 责任边界：
 * - 监听 UDP/TCP，处理 REGISTER、MESSAGE(Keepalive)、OPTIONS；
 * - 注册准入一律回调 AREON，AREON 不可用时失败关闭（503）；
 * - 只维护运行态，不建立设备档案；目录/点播/PTZ 在后续阶段实现。
 */
'use strict';

const dgram = require('dgram');
const net = require('net');
const os = require('os');
const crypto = require('crypto');

const config = require('../lib/config');
config.requireServiceKey();

const log = require('../lib/logger').make('sip');
const areon = require('../lib/areon');
const health = require('../lib/health');
const sip = require('./message');
const catalog = require('./catalog');
const record = require('./record');
const ptz = require('./ptz');
const alarm = require('./alarm');
const position = require('./position');
const sdp = require('./sdp');
const guard = require('./guard');
const { Registry } = require('./registry');

const registry = new Registry();
const pendingCatalogs = new Map();
const pendingCatalogByDevice = new Map();
const pendingRecords = new Map();
const pendingAcks = new Map();
const mediaSessions = new Map();
const dialogByCallId = new Map();
const SESSION_TTL_MS = Math.max(30, Number(process.env.GB28181_MEDIA_SESSION_TTL_SEC) || 300) * 1000;
const INVITE_TIMEOUT_MS = 12000;
const MESSAGE_ACK_TIMEOUT_MS = 5000;
const MAX_SESSIONS = 8;
const RECORD_MAX_TOTAL = Math.max(1, Number(process.env.GB28181_RECORD_MAX_TOTAL) || 16);
const RECORD_MAX_PER_DEVICE = Math.max(1, Number(process.env.GB28181_RECORD_MAX_PER_DEVICE) || 2);
const MAX_TCP_CONNECTIONS = Math.max(1, Number(process.env.GB28181_TCP_MAX_CONNECTIONS) || 64);
const MAX_TCP_BUFFER = Math.max(4096, Number(process.env.GB28181_TCP_MAX_BUFFER) || 64 * 1024);
const TCP_IDLE_MS = Math.max(5000, Number(process.env.GB28181_TCP_IDLE_MS) || 30000);
const sipRateLimiter = guard.createRateLimiter({
    windowMs: 60000,
    max: Math.max(10, Number(process.env.GB28181_SIP_RATE_LIMIT) || 600)
});
const registerRateLimiter = guard.createRateLimiter({
    windowMs: 60000,
    max: Math.max(5, Number(process.env.GB28181_REGISTER_RATE_LIMIT) || 30)
});
let tcpConnections = 0;
let sequence = Math.floor(Math.random() * 1000) + 1;
let catalogSn = 0;
let recordSn = 0;
let controlSn = 0;
const counters = {
    register_ok: 0,
    register_reject: 0,
    auth_fail: 0,
    heartbeat: 0,
    unauthorized: 0,
    catalog_ok: 0,
    catalog_fail: 0,
    record_ok: 0,
    record_fail: 0,
    ptz_ok: 0,
    ptz_fail: 0,
    alarm_ok: 0,
    alarm_reject: 0,
    mobile_position_ok: 0,
    mobile_position_reject: 0,
    invite_ok: 0,
    invite_fail: 0,
    bye_ok: 0
};

let runtime = null;
let udpSocket = null;
let tcpServer = null;
let healthServer = null;

function response(req, code, reason, extra = [], body = '') {
    return sip.buildResponse(req, code, reason, extra, body);
}

function dateHeader() {
    return { name: 'Date', value: new Date().toUTCString() };
}

function contactHeaders(req) {
    const contact = sip.getHeader(req, 'contact');
    return contact ? [{ name: 'Contact', value: contact }] : [];
}

function expiresHeaders(req) {
    const expires = sip.getHeader(req, 'expires');
    return expires ? [{ name: 'Expires', value: expires }] : [];
}

function challenge(realm, nonce) {
    return {
        name: 'WWW-Authenticate',
        value: 'Digest realm="' + realm + '", nonce="' + nonce + '", algorithm=MD5, qop="auth"'
    };
}

function safeEqual(a, b) {
    const left = Buffer.from(String(a == null ? '' : a));
    const right = Buffer.from(String(b == null ? '' : b));
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
}

function jsonResponse(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
}

function fallbackLanIp() {
    const nets = os.networkInterfaces();
    const candidates = [];
    Object.keys(nets).forEach((name) => {
        (nets[name] || []).forEach((net) => {
            if (!net || net.internal || net.family !== 'IPv4') return;
            const addr = String(net.address || '');
            if (!addr || addr === '0.0.0.0') return;
            let score = 3;
            if (/^192\.168\./.test(addr)) score = 0;
            else if (/^10\./.test(addr)) score = 1;
            else if (/^172\.(1[6-9]|2\d|3[01])\./.test(addr)) score = 2;
            candidates.push({ addr, score });
        });
    });
    candidates.sort((a, b) => a.score - b.score);
    return candidates[0] ? candidates[0].addr : '';
}

function sipLocalIp() {
    const configured = runtime && runtime.sip_bind_ip;
    if (configured && configured !== '0.0.0.0') return configured;
    try {
        const addr = udpSocket.address().address;
        if (addr && addr !== '0.0.0.0' && addr !== '::') return addr;
    } catch (_) { /* fallback */ }
    return fallbackLanIp() || '127.0.0.1';
}

/** 发送 MANSCDP MESSAGE，返回 Call-ID（用于等待设备 200 OK）。 */
function sendXmlMessage(device, targetId, body, label) {
    const realm = runtime.sip_realm || device.realm || '';
    const serverId = runtime.sip_server_id || '';
    if (!serverId) throw new Error('SIP 服务器编号未配置');
    const localIp = sipLocalIp();
    const port = Number(runtime.sip_port);
    const callId = crypto.randomBytes(8).toString('hex') + '@' + localIp;
    const text = [
        'MESSAGE sip:' + targetId + '@' + realm + ' SIP/2.0',
        'Via: SIP/2.0/UDP ' + localIp + ':' + port + ';rport;branch=z9hG4bK' + crypto.randomBytes(6).toString('hex'),
        'From: <sip:' + serverId + '@' + realm + '>;tag=' + crypto.randomBytes(4).toString('hex'),
        'To: <sip:' + targetId + '@' + realm + '>',
        'Call-ID: ' + callId,
        'CSeq: ' + (++sequence) + ' MESSAGE',
        'Max-Forwards: 70',
        'Content-Type: Application/MANSCDP+xml',
        'Content-Length: ' + Buffer.byteLength(body),
        '',
        body
    ].join('\r\n');
    udpSocket.send(Buffer.from(text, 'utf8'), device.port, device.ip, (err) => {
        if (err) log.warn((label || 'MESSAGE') + '发送失败', targetId, err.message);
    });
    return callId;
}

function sendCatalogQuery(device, sipId, sn) {
    const body = '<?xml version="1.0" encoding="GB2312"?>\r\n'
        + '<Query>\r\n<CmdType>Catalog</CmdType>\r\n<SN>' + sn + '</SN>\r\n'
        + '<DeviceID>' + sipId + '</DeviceID>\r\n</Query>\r\n';
    return sendXmlMessage(device, sipId, body, '目录查询');
}

/** 等待设备的 SIP 200 OK；超时返回 {ok:false, timeout:true}。 */
function waitAck(callId, ms) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            pendingAcks.delete(callId);
            resolve({ ok: false, timeout: true });
        }, ms || MESSAGE_ACK_TIMEOUT_MS);
        pendingAcks.set(callId, (res) => {
            clearTimeout(timer);
            resolve(res);
        });
    });
}

function mediaControlBase() {
    const host = config.pick('GB28181_MEDIA_CONTROL_HOST', '127.0.0.1');
    const port = config.pick('GB28181_MEDIA_HEALTH_PORT', '5971');
    return 'http://' + host + ':' + port;
}

async function mediaCall(pathname, method = 'GET', body) {
    const resp = await fetch(mediaControlBase() + pathname, {
        method,
        headers: {
            'content-type': 'application/json',
            'x-gb28181-service-key': config.serviceKey
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(3000)
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || json.success === false) {
        const err = new Error(json.message || ('媒体服务 ' + resp.status));
        err.status = resp.status;
        throw err;
    }
    return json.data;
}

function sendRaw(text, ip, port) {
    if (!udpSocket) throw new Error('SIP 服务未监听');
    udpSocket.send(Buffer.from(text, 'utf8'), port, ip, (err) => {
        if (err) log.warn('SIP 发送失败', ip + ':' + port, err.message);
    });
}

function headerTag(value) {
    const m = String(value || '').match(/;tag=([^;>\s]+)/i);
    return m ? m[1] : '';
}

/** GB28181 y= 字段：10 位十进制 SSRC 文本。 */
function newSsrc() {
    return '0' + String(crypto.randomInt(1, 1000000000)).padStart(9, '0');
}

function sessionSummary(s) {
    return {
        session_id: s.id,
        sip_device_id: s.sipId,
        channel_id: s.channelId,
        mode: s.mode || 'live',
        state: s.state,
        media_port: s.mediaPort,
        ssrc: s.ssrc,
        codec: s.codec || '',
        started_at: s.startedAt ? new Date(s.startedAt).toISOString() : null
    };
}

function inviteText(s, auth) {
    const uri = 'sip:' + s.channelId + '@' + s.realm;
    const lines = [
        'INVITE ' + uri + ' SIP/2.0',
        'Via: SIP/2.0/UDP ' + s.localIp + ':' + s.localPort + ';rport;branch=z9hG4bK' + crypto.randomBytes(6).toString('hex'),
        'From: <sip:' + runtime.sip_server_id + '@' + s.realm + '>;tag=' + s.fromTag,
        'To: <sip:' + s.channelId + '@' + s.realm + '>',
        'Call-ID: ' + s.callId,
        'CSeq: ' + s.cseq + ' INVITE',
        'Contact: <sip:' + runtime.sip_server_id + '@' + s.localIp + ':' + s.localPort + '>',
        'Max-Forwards: 70',
        'Subject: ' + s.channelId + ':' + s.ssrc + ',' + runtime.sip_server_id + ':0',
        'Content-Type: application/sdp'
    ];
    if (auth) lines.push('Authorization: ' + auth);
    lines.push('Content-Length: ' + Buffer.byteLength(s.sdpOffer), '', s.sdpOffer);
    return lines.join('\r\n');
}

function ackText(s) {
    let to = '<sip:' + s.channelId + '@' + s.realm + '>';
    if (s.toTag) to += ';tag=' + s.toTag;
    return [
        'ACK sip:' + s.channelId + '@' + s.realm + ' SIP/2.0',
        'Via: SIP/2.0/UDP ' + s.localIp + ':' + s.localPort + ';rport;branch=z9hG4bK' + crypto.randomBytes(6).toString('hex'),
        'From: <sip:' + runtime.sip_server_id + '@' + s.realm + '>;tag=' + s.fromTag,
        'To: ' + to,
        'Call-ID: ' + s.callId,
        'CSeq: ' + s.cseq + ' ACK',
        'Max-Forwards: 70',
        'Content-Length: 0',
        '',
        ''
    ].join('\r\n');
}

function byeText(s) {
    let to = '<sip:' + s.channelId + '@' + s.realm + '>';
    if (s.toTag) to += ';tag=' + s.toTag;
    return [
        'BYE sip:' + s.channelId + '@' + s.realm + ' SIP/2.0',
        'Via: SIP/2.0/UDP ' + s.localIp + ':' + s.localPort + ';rport;branch=z9hG4bK' + crypto.randomBytes(6).toString('hex'),
        'From: <sip:' + runtime.sip_server_id + '@' + s.realm + '>;tag=' + s.fromTag,
        'To: ' + to,
        'Call-ID: ' + s.callId,
        'CSeq: ' + (s.cseq + 1) + ' BYE',
        'Max-Forwards: 70',
        'Content-Length: 0',
        '',
        ''
    ].join('\r\n');
}

/** 回放控制：SIP INFO + MANSRTSP（暂停/恢复）。返回报文与应答关联键。 */
function infoText(s, action) {
    let to = '<sip:' + s.channelId + '@' + s.realm + '>';
    if (s.toTag) to += ';tag=' + s.toTag;
    const cseq = ++s.infoCseq;
    const body = action === 'pause'
        ? 'PAUSE RTSP/1.0\r\nCSeq: ' + cseq + '\r\n\r\n'
        : 'PLAY RTSP/1.0\r\nCSeq: ' + cseq + '\r\nRange: npt=now-\r\n\r\n';
    const text = [
        'INFO sip:' + s.channelId + '@' + s.realm + ' SIP/2.0',
        'Via: SIP/2.0/UDP ' + s.localIp + ':' + s.localPort + ';rport;branch=z9hG4bK' + crypto.randomBytes(6).toString('hex'),
        'From: <sip:' + runtime.sip_server_id + '@' + s.realm + '>;tag=' + s.fromTag,
        'To: ' + to,
        'Call-ID: ' + s.callId,
        'CSeq: ' + cseq + ' INFO',
        'Max-Forwards: 70',
        'Content-Type: Application/MANSRTSP',
        'Content-Length: ' + Buffer.byteLength(body),
        '',
        body
    ].join('\r\n');
    return { text, ackKey: s.callId + '#' + cseq };
}

function settle(s, err) {
    const waiter = s.waiter;
    s.waiter = null;
    if (!waiter) return;
    clearTimeout(waiter.timer);
    if (err) return waiter.reject(err);
    waiter.resolve(Object.assign(sessionSummary(s), {
        call_id: s.callId,
        sdp_answer: s.sdpAnswer,
        remote_ip: s.remoteIp,
        remote_port: s.remotePort,
        remote_ssrc: s.remoteSsrc || '',
        payload_type: s.payloadType == null ? null : s.payloadType,
        encoding: s.encoding || ''
    }));
}

async function dropMedia(s) {
    try {
        return await mediaCall('/sessions/' + encodeURIComponent(s.id), 'DELETE');
    } catch (_) {
        return null;
    }
}

async function stopSession(s, reason, sendBye) {
    if (!s || s.state === 'closed') return null;
    if (sendBye && s.state === 'active') {
        try {
            sendRaw(byeText(s), s.deviceIp, s.devicePort);
            counters.bye_ok++;
            log.info('BYE 已发送', s.sipId, s.id);
        } catch (err) {
            log.warn('BYE 发送失败', s.sipId, err.message);
        }
    }
    s.state = 'closed';
    const stats = await dropMedia(s);
    mediaSessions.delete(s.id);
    dialogByCallId.delete(s.callId);
    areon.event({
        event: 'media_stop',
        sip_device_id: s.sipId,
        session_id: s.id,
        channel_id: s.channelId,
        reason,
        stats: stats || null
    }).catch((err) => log.warn('媒体会话事件回写失败', err.message));
    if (s.waiter) settle(s, new Error('会话已结束'));
    log.info('媒体会话关闭', s.id, reason, 'packets=' + (stats ? stats.packets : 0));
    return stats;
}

function failInvite(s, message) {
    counters.invite_fail++;
    log.warn('INVITE 失败', s.sipId, s.channelId, s.mode || 'live', message);
    const err = new Error(message);
    err.status = /超时|未响应/.test(message) ? 504 : 502;
    settle(s, err);
    stopSession(s, 'invite_failed', false).catch(() => {});
}

async function handleInviteControl(req, res, body) {
    if (!config.serviceKey || !safeEqual(req.headers['x-gb28181-service-key'], config.serviceKey)) {
        return jsonResponse(res, 401, { success: false, message: 'GB28181 服务密钥无效' });
    }
    let payload;
    try {
        payload = JSON.parse(body || '{}');
    } catch (_) {
        return jsonResponse(res, 400, { success: false, message: '请求体不是有效 JSON' });
    }
    const sipId = String(payload.sip_device_id || '').trim();
    const channelId = String(payload.channel_id || sipId).trim();
    if (!/^\d{20}$/.test(sipId) || !/^\d{20}$/.test(channelId)) {
        return jsonResponse(res, 400, { success: false, message: 'SIP 编号必须是 20 位数字' });
    }
    const mode = ['playback', 'download'].indexOf(String(payload.mode || '')) !== -1
        ? String(payload.mode) : 'live';
    const startTime = Number(payload.start_time) || 0;
    const endTime = Number(payload.end_time) || 0;
    if (mode !== 'live' && (!(startTime > 0) || !(endTime > startTime))) {
        return jsonResponse(res, 400, { success: false, message: '回放/下载必须提供有效的开始与结束时间' });
    }
    const device = registry.get(sipId);
    if (!device) {
        return jsonResponse(res, 409, { success: false, reason: 'not_registered', message: '设备未注册或注册已过期' });
    }
    if (device.transport !== 'UDP') {
        return jsonResponse(res, 409, { success: false, reason: 'tcp_not_supported', message: '实时点播当前仅支持 UDP 注册设备' });
    }
    if (mediaSessions.size >= MAX_SESSIONS) {
        return jsonResponse(res, 429, { success: false, message: '媒体会话数已达上限' });
    }

    let authz;
    try {
        authz = await areon.authorize({ sip_device_id: sipId, realm: runtime.sip_realm });
    } catch (err) {
        return jsonResponse(res, 503, { success: false, message: '授权服务不可用' });
    }
    if (!authz.allowed || !authz.ha1) {
        registry.forget(sipId);
        return jsonResponse(res, 403, { success: false, message: '设备未授权' });
    }

    const id = crypto.randomBytes(8).toString('hex');
    let media;
    try {
        media = await mediaCall('/sessions', 'POST', {
            session_id: id, sip_device_id: sipId, channel_id: channelId,
            remote_ip: device.ip, mode
        });
    } catch (err) {
        return jsonResponse(res, err.status === 429 ? 429 : 502, {
            success: false, message: '媒体端口分配失败：' + err.message
        });
    }

    const localIp = sipLocalIp();
    const s = {
        id,
        sipId,
        channelId,
        mode,
        startTime,
        endTime,
        ttlMs: mode === 'live' ? SESSION_TTL_MS
            : Math.min(4 * 3600 * 1000, Math.max(SESSION_TTL_MS, (endTime - startTime) * 1000 + 300000)),
        infoCseq: 0,
        realm: runtime.sip_realm || device.realm || '',
        deviceIp: device.ip,
        devicePort: device.port,
        localIp,
        localPort: Number(runtime.sip_port),
        mediaId: media.session_id,
        mediaPort: media.port,
        callId: crypto.randomBytes(8).toString('hex') + '@' + localIp,
        fromTag: crypto.randomBytes(4).toString('hex'),
        toTag: '',
        cseq: ++sequence,
        ssrc: newSsrc(),
        ha1: authz.ha1,
        username: authz.username || sipId,
        state: 'inviting',
        startedAt: Date.now(),
        codec: '',
        sdpAnswer: '',
        remoteIp: '',
        remotePort: 0,
        remoteSsrc: '',
        payloadType: null,
        encoding: '',
        waiter: null
    };
    s.sdpOffer = sdp.buildOffer({
        serverId: runtime.sip_server_id, ip: localIp, port: s.mediaPort, ssrc: s.ssrc,
        mode, startTime, endTime, channelId
    });
    mediaSessions.set(s.id, s);
    dialogByCallId.set(s.callId, s);

    let result;
    try {
        result = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => failInvite(s, '设备未响应 INVITE（超时）'), INVITE_TIMEOUT_MS);
            s.waiter = { resolve, reject, timer };
            try {
                const offer = inviteText(s, null);
                if (process.env.GB28181_SIP_TRACE === '1') log.info('INVITE 请求原文\n' + offer);
                sendRaw(offer, s.deviceIp, s.devicePort);
                log.info('INVITE 已发送', sipId, channelId, 'RTP=' + s.mediaPort, 'SSRC=' + s.ssrc);
            } catch (err) {
                failInvite(s, err.message);
            }
        });
    } catch (err) {
        return jsonResponse(res, err.status || 502, { success: false, message: err.message });
    }
    counters.invite_ok++;
    log.info('INVITE 成功', sipId, 'remote=' + result.remote_ip + ':' + result.remote_port);
    return jsonResponse(res, 200, { success: true, data: result });
}

async function handleByeControl(req, res, body) {
    if (!config.serviceKey || !safeEqual(req.headers['x-gb28181-service-key'], config.serviceKey)) {
        return jsonResponse(res, 401, { success: false, message: 'GB28181 服务密钥无效' });
    }
    let payload;
    try {
        payload = JSON.parse(body || '{}');
    } catch (_) {
        return jsonResponse(res, 400, { success: false, message: '请求体不是有效 JSON' });
    }
    const expectedSipId = String(payload.sip_device_id || '').trim();
    if (!/^\d{20}$/.test(expectedSipId)) {
        return jsonResponse(res, 400, { success: false, message: '缺少合法的 SIP 设备编号' });
    }
    const s = mediaSessions.get(String(payload.session_id || '').trim());
    if (!s) return jsonResponse(res, 404, { success: false, message: '媒体会话不存在' });
    if (String(s.sipId) !== expectedSipId) {
        log.warn('拒绝跨设备停止会话', s.id, s.sipId, '请求设备=' + expectedSipId);
        return jsonResponse(res, 403, { success: false, message: '会话不属于该设备' });
    }
    const stats = await stopSession(s, String(payload.reason || 'user_bye'), true);
    return jsonResponse(res, 200, {
        success: true, data: { session_id: s.id, stats: stats || null }
    });
}

/* ---------------- G5 录像查询 ---------------- */

async function handleRecordQuery(req, res, body) {
    if (!config.serviceKey || !safeEqual(req.headers['x-gb28181-service-key'], config.serviceKey)) {
        return jsonResponse(res, 401, { success: false, message: 'GB28181 服务密钥无效' });
    }
    let payload;
    try {
        payload = JSON.parse(body || '{}');
    } catch (_) {
        return jsonResponse(res, 400, { success: false, message: '请求体不是有效 JSON' });
    }
    const sipId = String(payload.sip_device_id || '').trim();
    const channelId = String(payload.channel_id || sipId).trim();
    if (!/^\d{20}$/.test(sipId) || !/^\d{20}$/.test(channelId)) {
        return jsonResponse(res, 400, { success: false, message: 'SIP 编号必须是 20 位数字' });
    }
    const startTime = String(payload.start_time || '').trim();
    const endTime = String(payload.end_time || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(startTime)
        || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(endTime)
        || startTime >= endTime) {
        return jsonResponse(res, 400, { success: false, message: '开始/结束时间格式无效' });
    }
    const type = ['all', 'time', 'alarm', 'manual'].indexOf(String(payload.type || 'all')) !== -1
        ? String(payload.type || 'all') : 'all';
    const device = registry.get(sipId);
    if (!device) {
        return jsonResponse(res, 409, { success: false, reason: 'not_registered', message: '设备未注册或注册已过期' });
    }
    if (device.transport !== 'UDP') {
        return jsonResponse(res, 409, { success: false, reason: 'tcp_not_supported', message: '录像查询当前仅支持 UDP 注册设备' });
    }
    const authGate = await reauthorizeControl(sipId);
    if (!authGate.ok) {
        return jsonResponse(res, authGate.status, { success: false, message: authGate.message });
    }
    const limit = guard.recordQueryLimit(pendingRecords.keys(), sipId, RECORD_MAX_TOTAL, RECORD_MAX_PER_DEVICE);
    if (!limit.allowed) {
        log.warn('录像查询并发已达上限', sipId, 'total=' + limit.total, 'device=' + limit.device);
        return jsonResponse(res, 429, {
            success: false, reason: 'rate_limited',
            message: '录像查询并发已达上限，请稍后重试'
        });
    }

    const sn = (++recordSn) % 1000000;
    const key = sipId + ':' + channelId + ':' + sn;
    const collector = new record.RecordCollector({ timeoutMs: 15000, idleMs: 5000 });
    pendingRecords.set(key, collector);
    const onClose = () => {
        if (!res.writableEnded) collector.fail('client_closed');
    };
    if (typeof res.once === 'function') res.once('close', onClose);
    try {
        const xml = '<?xml version="1.0" encoding="GB2312"?>\r\n'
            + '<Query>\r\n<CmdType>RecordInfo</CmdType>\r\n<SN>' + sn + '</SN>\r\n'
            + '<DeviceID>' + channelId + '</DeviceID>\r\n'
            + '<StartTime>' + startTime + '</StartTime>\r\n'
            + '<EndTime>' + endTime + '</EndTime>\r\n'
            + '<Type>' + type + '</Type>\r\n</Query>\r\n';
        sendXmlMessage(device, channelId, xml, '录像查询');
        log.info('录像查询已发送', sipId, channelId, 'SN=' + sn, startTime + '~' + endTime);
        const result = await collector.wait();
        if (result.failed || (result.reason === 'timeout' && result.records.length === 0)) {
            counters.record_fail++;
            return jsonResponse(res, result.reason === 'timeout' ? 504 : 502, {
                success: false, reason: result.reason,
                message: result.reason === 'timeout' ? '设备未返回录像目录' : '录像查询失败'
            });
        }
        counters.record_ok++;
        log.info('录像查询完成', sipId, 'records=' + result.records.length
            + ' sum=' + result.sum + ' reason=' + result.reason);
        return jsonResponse(res, 200, {
            success: true,
            data: {
                records: result.records,
                sum: result.sum,
                complete: !!result.complete,
                reason: result.reason,
                elapsed_ms: result.elapsed_ms
            }
        });
    } finally {
        pendingRecords.delete(key);
        if (typeof res.removeListener === 'function') res.removeListener('close', onClose);
    }
}

/* ---------------- G6 云台控制 ---------------- */

async function handleDeviceControl(req, res, body) {
    if (!config.serviceKey || !safeEqual(req.headers['x-gb28181-service-key'], config.serviceKey)) {
        return jsonResponse(res, 401, { success: false, message: 'GB28181 服务密钥无效' });
    }
    let payload;
    try {
        payload = JSON.parse(body || '{}');
    } catch (_) {
        return jsonResponse(res, 400, { success: false, message: '请求体不是有效 JSON' });
    }
    const sipId = String(payload.sip_device_id || '').trim();
    const channelId = String(payload.channel_id || sipId).trim();
    if (!/^\d{20}$/.test(sipId) || !/^\d{20}$/.test(channelId)) {
        return jsonResponse(res, 400, { success: false, message: 'SIP 编号必须是 20 位数字' });
    }
    const ptzCmd = ptz.buildPtzCmd({
        command: payload.command,
        speed: payload.speed,
        preset: payload.preset,
        address: payload.address
    });
    if (!ptzCmd) {
        return jsonResponse(res, 400, { success: false, message: '不支持的云台指令' });
    }
    const device = registry.get(sipId);
    if (!device) {
        return jsonResponse(res, 409, { success: false, reason: 'not_registered', message: '设备未注册或注册已过期' });
    }
    if (device.transport !== 'UDP') {
        return jsonResponse(res, 409, { success: false, reason: 'tcp_not_supported', message: '云台控制当前仅支持 UDP 注册设备' });
    }
    const authGate = await reauthorizeControl(sipId);
    if (!authGate.ok) {
        return jsonResponse(res, authGate.status, { success: false, message: authGate.message });
    }

    const sn = (++controlSn) % 1000000;
    const xml = '<?xml version="1.0" encoding="GB2312"?>\r\n'
        + '<Control>\r\n<CmdType>DeviceControl</CmdType>\r\n<SN>' + sn + '</SN>\r\n'
        + '<DeviceID>' + channelId + '</DeviceID>\r\n'
        + '<PTZCmd>' + ptzCmd + '</PTZCmd>\r\n</Control>\r\n';
    let callId;
    try {
        callId = sendXmlMessage(device, channelId, xml, '云台控制');
    } catch (err) {
        counters.ptz_fail++;
        return jsonResponse(res, 500, { success: false, message: err.message });
    }
    const ack = await waitAck(callId, MESSAGE_ACK_TIMEOUT_MS);
    if (ack.timeout) {
        counters.ptz_fail++;
        return jsonResponse(res, 504, { success: false, reason: 'timeout', message: '设备未响应云台控制' });
    }
    if (!ack.ok) {
        counters.ptz_fail++;
        return jsonResponse(res, 502, {
            success: false, reason: 'rejected',
            message: '设备拒绝云台控制（SIP ' + ack.status + ' ' + (ack.reason || '') + '）'
        });
    }
    counters.ptz_ok++;
    log.info('云台控制已接受', sipId, channelId, payload.command, ptzCmd);
    return jsonResponse(res, 200, {
        success: true, data: { ptz_cmd: ptzCmd, sip_status: ack.status }
    });
}

/* ---------------- G5 回放控制（暂停/恢复） ---------------- */

async function handlePlaybackControl(req, res, body) {
    if (!config.serviceKey || !safeEqual(req.headers['x-gb28181-service-key'], config.serviceKey)) {
        return jsonResponse(res, 401, { success: false, message: 'GB28181 服务密钥无效' });
    }
    let payload;
    try {
        payload = JSON.parse(body || '{}');
    } catch (_) {
        return jsonResponse(res, 400, { success: false, message: '请求体不是有效 JSON' });
    }
    const s = mediaSessions.get(String(payload.session_id || '').trim());
    if (!s) return jsonResponse(res, 404, { success: false, message: '媒体会话不存在' });
    if (s.state !== 'active') return jsonResponse(res, 409, { success: false, message: '会话尚未建立或已结束' });
    if (s.mode !== 'playback') {
        return jsonResponse(res, 400, { success: false, message: '仅历史回放支持暂停/恢复' });
    }
    const action = String(payload.action || '').trim();
    if (action !== 'pause' && action !== 'resume') {
        return jsonResponse(res, 400, { success: false, message: 'action 必须是 pause 或 resume' });
    }
    const info = infoText(s, action);
    const waiter = waitAck(info.ackKey, MESSAGE_ACK_TIMEOUT_MS);
    try {
        sendRaw(info.text, s.deviceIp, s.devicePort);
    } catch (err) {
        pendingAcks.delete(info.ackKey);
        return jsonResponse(res, 500, { success: false, message: err.message });
    }
    const ack = await waiter;
    if (ack.timeout) {
        return jsonResponse(res, 504, { success: false, reason: 'timeout', message: '设备未响应回放控制' });
    }
    if (!ack.ok) {
        return jsonResponse(res, 501, {
            success: false, reason: 'unsupported',
            message: '设备不支持该回放控制（SIP ' + ack.status + ' ' + (ack.reason || '') + '）'
        });
    }
    log.info('回放控制已接受', s.sipId, s.id, action);
    return jsonResponse(res, 200, { success: true, data: { action, sip_status: ack.status } });
}

function handleSessionsControl(req, res) {
    if (!config.serviceKey || !safeEqual(req.headers['x-gb28181-service-key'], config.serviceKey)) {
        return jsonResponse(res, 401, { success: false, message: 'GB28181 服务密钥无效' });
    }
    return jsonResponse(res, 200, {
        success: true, data: [...mediaSessions.values()].map(sessionSummary)
    });
}

async function handleResponse(msg) {
    if (!runtime) return;
    const callId = sip.getHeader(msg, 'call-id');
    const cseqNo = String(sip.getHeader(msg, 'cseq') || '').split(/\s+/)[0];
    const ack = pendingAcks.get(callId) || pendingAcks.get(callId + '#' + cseqNo);
    if (ack) {
        pendingAcks.delete(callId);
        pendingAcks.delete(callId + '#' + cseqNo);
        ack({ ok: msg.statusCode >= 200 && msg.statusCode < 300, status: msg.statusCode, reason: msg.reason });
        return;
    }
    const s = dialogByCallId.get(callId);
    if (!s) return;
    const tag = headerTag(sip.getHeader(msg, 'to'));
    if (tag) s.toTag = tag;
    const cseq = String(sip.getHeader(msg, 'cseq') || '');
    const method = (cseq.split(/\s+/)[1] || '').toUpperCase();

    if (method === 'INVITE') {
        if (msg.statusCode === 401 && s.state === 'inviting' && !s.authSent) {
            sendRaw(ackText(s), s.deviceIp, s.devicePort);
            const ch = sip.parseDigest(sip.getHeader(msg, 'www-authenticate'));
            if (!ch.nonce) return failInvite(s, '设备 401 缺少 nonce');
            s.authSent = true;
            s.cseq++;
            const auth = sip.buildDigestAuthorization({
                username: s.username,
                realm: ch.realm || s.realm,
                nonce: ch.nonce,
                uri: 'sip:' + s.channelId + '@' + s.realm,
                ha1: s.ha1,
                qop: ch.qop || 'auth',
                method: 'INVITE'
            });
            sendRaw(inviteText(s, auth), s.deviceIp, s.devicePort);
            log.info('INVITE 收到 401，已携带 Digest 认证重发', s.sipId);
            return;
        }
        if (msg.statusCode >= 200 && msg.statusCode < 300) {
            if (s.state !== 'inviting') return;
            const ans = sdp.parseAnswer(msg.body);
            if (!ans.port || Number(ans.port) <= 0) {
                return failInvite(s, 'SDP 未提供有效媒体端口');
            }
            s.sdpAnswer = msg.body;
            if (process.env.GB28181_SIP_TRACE === '1') {
                log.info('INVITE 200 OK SDP\n' + String(msg.body || '').replace(/(a=password:)[^\r\n]*/gi, '$1***'));
            }
            s.remoteIp = ans.ip || s.deviceIp;
            s.remotePort = ans.port;
            s.remoteSsrc = ans.ssrc;
            s.payloadType = ans.payload_type;
            s.encoding = ans.encoding;
            s.state = 'active';
            s.startedAt = Date.now();
            sendRaw(ackText(s), s.deviceIp, s.devicePort);
            try {
                await mediaCall('/sessions/' + encodeURIComponent(s.id) + '/remote', 'POST', {
                    remote_ip: s.remoteIp,
                    remote_port: s.remotePort,
                    ssrc: s.remoteSsrc || '',
                    payload_type: s.payloadType == null ? null : s.payloadType,
                    encoding: s.encoding || ''
                });
            } catch (err) {
                log.warn('媒体会话端点更新失败', s.id, err.message);
            }
            settle(s, null);
            log.info('INVITE 200 OK', s.sipId, 'remote=' + s.remoteIp + ':' + s.remotePort,
                'ssrc=' + (s.remoteSsrc || '-'), 'encoding=' + (s.encoding || '-'));
            return;
        }
        if (msg.statusCode >= 300) {
            sendRaw(ackText(s), s.deviceIp, s.devicePort);
            failInvite(s, 'SIP ' + msg.statusCode + ' ' + msg.reason);
        }
        return;
    }
    if (method === 'BYE' && msg.statusCode >= 200 && msg.statusCode < 300) {
        log.info('BYE 200 OK', s.sipId);
    }
}

async function handleByeRequest(msg, ctx) {
    const sipId = sip.uriUser(sip.getHeader(msg, 'from'));
    const callId = sip.getHeader(msg, 'call-id');
    let s = dialogByCallId.get(callId);
    if (!s) {
        const active = [...mediaSessions.values()].filter((item) => item.sipId === sipId && item.state === 'active');
        if (active.length === 1) s = active[0];
    }
    ctx.send(response(msg, 200, 'OK'));
    if (s) {
        log.info('收到设备 BYE', sipId, s.id);
        stopSession(s, 'remote_bye', false).catch((err) => log.warn('BYE 清理失败', err.message));
    }
}

function reconcileSessions() {
    const now = Date.now();
    for (const s of mediaSessions.values()) {
        if (s.state !== 'active') continue;
        const ttlExpired = now - s.startedAt > (s.ttlMs || SESSION_TTL_MS);
        mediaCall('/sessions/' + encodeURIComponent(s.id)).then((m) => {
            if (!m || ['idle', 'timeout', 'closed'].indexOf(m.state) !== -1) {
                stopSession(s, 'media_lost', true).catch(() => {});
                return;
            }
            if (m.video_codec) s.codec = m.video_codec;
            if (!ttlExpired) return;
            if (s.mode === 'live' && Number(m.clients) > 0) return; // 正在观看的直播不因 TTL 中断
            stopSession(s, 'ttl', true).catch(() => {});
        }).catch(() => {
            stopSession(s, 'media_lost', true).catch(() => {});
        });
    }
}


async function handleCatalogControl(req, res, body) {
    const provided = req.headers['x-gb28181-service-key'];
    if (!config.serviceKey || !safeEqual(provided, config.serviceKey)) {
        return jsonResponse(res, 401, { success: false, message: 'GB28181 服务密钥无效' });
    }
    let payload;
    try {
        payload = JSON.parse(body || '{}');
    } catch (_) {
        return jsonResponse(res, 400, { success: false, message: '请求体不是有效 JSON' });
    }
    const sipId = String(payload.sip_device_id || '').trim();
    if (!/^\d{20}$/.test(sipId)) {
        return jsonResponse(res, 400, { success: false, message: 'SIP 设备编号必须是 20 位数字' });
    }
    const device = registry.get(sipId);
    if (!device) {
        return jsonResponse(res, 409, {
            success: false, reason: 'not_registered', message: '设备未注册或注册已过期'
        });
    }
    if (device.transport !== 'UDP') {
        return jsonResponse(res, 409, {
            success: false, reason: 'tcp_not_supported', message: '目录查询当前仅支持 UDP 注册设备'
        });
    }
    const authGate = await reauthorizeControl(sipId);
    if (!authGate.ok) {
        return jsonResponse(res, authGate.status, { success: false, message: authGate.message });
    }

    const sn = (++catalogSn) % 1000000;
    const pendingKey = sipId + ':' + sn;
    if (!guard.acquireDeviceSlot(pendingCatalogByDevice, sipId, pendingKey)) {
        return jsonResponse(res, 429, { success: false, reason: 'rate_limited', message: '该设备目录查询正在进行' });
    }
    const collector = new catalog.CatalogCollector({ timeoutMs: 8000, idleMs: 3000 });
    pendingCatalogs.set(pendingKey, collector);

    try {
        sendCatalogQuery(device, sipId, sn);
        log.info('目录查询已发送', sipId, 'SN=' + sn);
        const result = await collector.wait();
        if (result.failed || (result.reason === 'timeout' && result.channels.length === 0)) {
            counters.catalog_fail++;
            log.warn('目录查询失败', sipId, result.reason);
            return jsonResponse(res, result.reason === 'timeout' ? 504 : 502, {
                success: false,
                reason: result.reason,
                message: result.reason === 'timeout' ? '设备未返回目录' : '目录查询失败'
            });
        }
        try {
            await areon.event({
                event: 'catalog',
                sip_device_id: sipId,
                channels: result.channels,
                sum_num: result.sum,
                complete: !!result.complete
            });
        } catch (err) {
            counters.catalog_fail++;
            log.warn('目录入库失败', sipId, err.message);
            return jsonResponse(res, 502, {
                success: false, reason: 'state_write_failed', message: '目录写入 AREON 失败'
            });
        }
        counters.catalog_ok++;
        log.info('目录同步完成', sipId, 'channels=' + result.channels.length
            + ' sum=' + result.sum + ' complete=' + result.complete + ' reason=' + result.reason);
        return jsonResponse(res, 200, {
            success: true,
            data: {
                channels: result.channels.length,
                sum: result.sum,
                complete: !!result.complete,
                reason: result.reason,
                elapsed_ms: result.elapsed_ms
            }
        });
    } finally {
        pendingCatalogs.delete(pendingKey);
        guard.releaseDeviceSlot(pendingCatalogByDevice, sipId, pendingKey);
    }
}

function requestExpires(req) {
    const raw = sip.getHeader(req, 'expires');
    if (raw) {
        const n = Number(String(raw).split(';')[0].trim());
        if (Number.isFinite(n)) return n;
    }
    const contact = sip.getHeader(req, 'contact');
    const m = String(contact || '').match(/expires\s*=\s*(\d+)/i);
    return m ? Number(m[1]) : null;
}

async function refreshConfig(required) {
    try {
        runtime = await areon.getConfig();
        log.info('配置已加载', JSON.stringify({
            enabled: runtime.enabled,
            sip_port: runtime.sip_port,
            realm: runtime.sip_realm
        }));
    } catch (err) {
        if (required) throw err;
        log.warn('配置刷新失败，沿用上次配置：' + err.message);
    }
}

async function handleRegister(msg, ctx) {
    const sipId = sip.uriUser(sip.getHeader(msg, 'from'));
    if (!sipId) return ctx.send(response(msg, 400, 'Bad Request'));
    if (!registerRateLimiter.allow(String(ctx.address || '') + '|' + sipId)) {
        counters.register_reject++;
        log.warn('注册请求过于频繁', sipId);
        return ctx.send(response(msg, 429, 'Too Many Requests'));
    }

    const expires = requestExpires(msg);
    if (expires == null) return ctx.send(response(msg, 400, 'Bad Request'));

    const authRaw = sip.getHeader(msg, 'authorization');
    const auth = authRaw ? sip.parseDigest(authRaw) : null;

    let authz;
    try {
        authz = await areon.authorize({
            sip_device_id: sipId,
            username: auth && auth.username ? auth.username : sipId,
            realm: runtime.sip_realm,
            source_ip: ctx.address,
            transport: ctx.transport
        });
    } catch (err) {
        log.warn('授权服务不可用，注册失败关闭', sipId, err.message);
        return ctx.send(response(msg, 503, 'Service Unavailable', [
            { name: 'Retry-After', value: '30' }
        ]));
    }

    if (!authz.allowed) {
        counters.register_reject++;
        log.warn('拒绝注册', sipId, authz.reason);
        return ctx.send(response(msg, 403, 'Forbidden'));
    }

    if (!auth) {
        counters.unauthorized++;
        const nonce = registry.issueNonce(sipId, authz.realm);
        return ctx.send(response(msg, 401, 'Unauthorized', [challenge(authz.realm, nonce)]));
    }

    if (!registry.checkNonce(auth.nonce, sipId, authz.realm)) {
        counters.unauthorized++;
        const nonce = registry.issueNonce(sipId, authz.realm);
        return ctx.send(response(msg, 401, 'Unauthorized', [challenge(authz.realm, nonce)]));
    }
    if (!registry.consumeNc(auth.nonce, auth.nc)) {
        counters.unauthorized++;
        log.warn('Digest 重放被拒绝', sipId);
        return ctx.send(response(msg, 401, 'Unauthorized', [
            challenge(authz.realm, registry.issueNonce(sipId, authz.realm))
        ]));
    }

    const verified = sip.verifyDigest(auth, {
        realm: authz.realm,
        ha1: authz.ha1,
        method: 'REGISTER'
    });
    if (!verified.ok) {
        counters.auth_fail++;
        log.warn('Digest 校验失败', sipId, verified.reason, JSON.stringify({
            username: auth.username || '',
            realm: auth.realm || '',
            qop: auth.qop || '',
            nc: auth.nc || '',
            algorithm: auth.algorithm || '',
            uri: auth.uri || '',
            has_cnonce: !!auth.cnonce
        }));
        return ctx.send(response(msg, 403, 'Forbidden'));
    }

    if (expires === 0) {
        registry.forget(sipId);
        try {
            await areon.event({ event: 'offline', sip_device_id: sipId, transport: ctx.transport });
        } catch (err) {
            log.warn('注销状态回写失败', sipId, err.message);
            return ctx.send(response(msg, 503, 'Service Unavailable'));
        }
        log.info('注销成功', sipId);
        return ctx.send(response(msg, 200, 'OK', [
            ...contactHeaders(msg), ...expiresHeaders(msg), dateHeader()
        ]));
    }

    registry.remember(sipId, {
        deviceNo: authz.deviceNo,
        ip: ctx.address,
        port: ctx.port,
        transport: ctx.transport,
        expires
    });

    try {
        await areon.event({
            event: 'register',
            sip_device_id: sipId,
            sip_realm: authz.realm,
            transport: ctx.transport
        });
    } catch (err) {
        log.warn('注册状态回写失败', sipId, err.message);
        return ctx.send(response(msg, 503, 'Service Unavailable'));
    }

    counters.register_ok++;
    log.info('注册成功', sipId, ctx.transport, ctx.address + ':' + ctx.port, 'expires=' + expires);
    return ctx.send(response(msg, 200, 'OK', [
        ...contactHeaders(msg), ...expiresHeaders(msg), dateHeader()
    ]));
}

/** 设备发来的 MESSAGE：必须具备注册态且来源 IP 一致，并回查 AREON 准入（停用/解绑/撤销立即拒绝）。 */
async function ensureDeviceAuthorized(sipId, ctx, label) {
    const known = registry.get(sipId);
    if (!known) {
        log.warn((label || '消息') + '未注册拒绝', sipId);
        return { ok: false, reject: true, reason: 'not_registered' };
    }
    if (!guard.sourceMatches(known.ip, ctx && ctx.address)) {
        log.warn((label || '消息') + '来源 IP 不一致拒绝', sipId);
        return { ok: false, reject: true, reason: 'source_mismatch' };
    }
    let authz;
    try {
        authz = await areon.authorize({
            sip_device_id: sipId,
            username: sipId,
            realm: runtime.sip_realm,
            source_ip: ctx && ctx.address,
            transport: ctx && ctx.transport
        });
    } catch (err) {
        log.warn((label || '消息') + '准入失败关闭', sipId, err.message);
        return { ok: false, unavailable: true };
    }
    if (!authz.allowed) {
        registry.forget(sipId);
        return { ok: false, reject: true, reason: authz.reason };
    }
    return { ok: true, deviceNo: authz.deviceNo };
}

/** 控制类接口下发前再次校验设备授权；撤销凭据/停用后立即失效。 */
async function reauthorizeControl(sipId) {
    try {
        const authz = await areon.authorize({
            sip_device_id: sipId,
            username: sipId,
            realm: runtime.sip_realm
        });
        if (!authz.allowed) {
            registry.forget(sipId);
            return { ok: false, status: 403, message: '设备未授权' };
        }
        return { ok: true };
    } catch (err) {
        log.warn('控制接口授权失败关闭', sipId, err.message);
        return { ok: false, status: 503, message: '授权服务不可用' };
    }
}

async function handleMessage(msg, ctx) {
    const sipId = sip.uriUser(sip.getHeader(msg, 'from'));
    if (!sipId) return ctx.send(response(msg, 400, 'Bad Request'));

    const cmdType = sip.xmlTag(msg.body, 'CmdType').toLowerCase();
    const gate = await ensureDeviceAuthorized(sipId, ctx, '消息');
    if (!gate.ok) {
        if (cmdType === 'alarm') counters.alarm_reject++;
        return ctx.send(response(msg, gate.reject ? 403 : 503,
            gate.reject ? 'Forbidden' : 'Service Unavailable'));
    }
    if (cmdType === 'catalog') {
        ctx.send(response(msg, 200, 'OK'));
        const xml = catalog.decodeXml(msg.bodyBuffer);
        if (process.env.GB28181_CATALOG_TRACE === '1') {
            log.info('目录响应原文', sipId, xml.replace(/\r?\n\s*/g, ''));
        }
        const parsed = catalog.parseCatalog(xml);
        const collector = pendingCatalogs.get(sipId + ':' + parsed.sn);
        if (collector) {
            collector.accept(parsed);
        } else {
            log.warn('收到未匹配的目录响应', sipId, 'SN=' + parsed.sn);
        }
        return undefined;
    }
    if (cmdType === 'recordinfo') {
        ctx.send(response(msg, 200, 'OK'));
        const xml = catalog.decodeXml(msg.bodyBuffer);
        if (process.env.GB28181_RECORD_TRACE === '1') {
            log.info('录像响应原文', sipId, xml.replace(/\r?\n\s*/g, ''));
        }
        const parsed = record.parseRecordInfo(xml);
        let matched = 0;
        for (const [key, collector] of pendingRecords) {
            if (!key.startsWith(sipId + ':') || !key.endsWith(':' + parsed.sn)) continue;
            collector.accept(parsed);
            matched++;
        }
        if (!matched) log.warn('收到未匹配的录像响应', sipId, 'SN=' + parsed.sn);
        return undefined;
    }
    if (cmdType === 'mobileposition') {
        const xml = catalog.decodeXml(msg.bodyBuffer);
        const parsed = position.parseMobilePosition(xml);
        if (!parsed) {
            counters.mobile_position_reject++;
            log.warn('位置报文缺少有效字段', sipId);
            return ctx.send(response(msg, 400, 'Bad Request'));
        }
        try {
            await areon.event({
                event: 'mobile_position',
                sip_device_id: sipId,
                channel_id: parsed.channel_id || sipId,
                position: parsed
            });
        } catch (err) {
            counters.mobile_position_reject++;
            log.warn('位置受理失败', sipId, err.message);
            return ctx.send(response(msg, err.status === 200 ? 403 : 503,
                err.status === 200 ? 'Forbidden' : 'Service Unavailable'));
        }
        counters.mobile_position_ok++;
        return ctx.send(response(msg, 200, 'OK'));
    }
    if (cmdType === 'alarm') {
        const xml = catalog.decodeXml(msg.bodyBuffer);
        const parsed = alarm.parseAlarm(xml);
        if (!parsed) {
            counters.alarm_reject++;
            log.warn('报警报文缺少 AlarmTime', sipId);
            return ctx.send(response(msg, 400, 'Bad Request'));
        }
        try {
            await areon.event({
                event: 'alarm',
                sip_device_id: sipId,
                channel_id: parsed.channel_id || sipId,
                alarm: parsed
            });
        } catch (err) {
            counters.alarm_reject++;
            log.warn('报警受理失败', sipId, err.message);
            return ctx.send(response(msg, err.status === 200 ? 403 : 503,
                err.status === 200 ? 'Forbidden' : 'Service Unavailable'));
        }
        counters.alarm_ok++;
        log.info('报警已受理', sipId, parsed.channel_id, parsed.alarm_priority, parsed.alarm_method);
        return ctx.send(response(msg, 200, 'OK'));
    }
    if (cmdType !== 'keepalive') {
        // 其他 MESSAGE（设备信息等）确认收到，避免设备重发。
        return ctx.send(response(msg, 200, 'OK'));
    }

    registry.touch(sipId, Number(runtime.heartbeat_timeout_sec) || 180);
    counters.heartbeat++;
    ctx.send(response(msg, 200, 'OK'));
    areon.event({ event: 'heartbeat', sip_device_id: sipId }).catch((err) => {
        log.warn('心跳回写失败', sipId, err.message);
    });
    return undefined;
}

async function handle(raw, ctx) {
    let msg;
    try {
        msg = sip.parseMessage(raw);
    } catch (err) {
        log.warn('SIP 报文解析失败', err.message);
        return;
    }
    if (msg.isResponse) {
        try { await handleResponse(msg); } catch (err) {
            log.error('处理 SIP 响应异常', err.message);
        }
        return;
    }

    try {
        if (msg.method === 'ACK') return;
        const ipKey = String((ctx && ctx.address) || 'unknown');
        if (!sipRateLimiter.allow(ipKey)) {
            counters.unauthorized++;
            return ctx.send(response(msg, 429, 'Too Many Requests'));
        }
        if (!runtime) {
            return ctx.send(response(msg, 503, 'Service Unavailable'));
        }
        if (!runtime.enabled) {
            return ctx.send(response(msg, 503, 'Service Unavailable', [
                { name: 'Retry-After', value: '60' }
            ], 'GB28181 disabled'));
        }
        if (msg.method === 'REGISTER') return await handleRegister(msg, ctx);
        if (msg.method === 'MESSAGE') return await handleMessage(msg, ctx);
        if (msg.method === 'BYE') return await handleByeRequest(msg, ctx);
        if (msg.method === 'OPTIONS') return ctx.send(response(msg, 200, 'OK'));
        return ctx.send(response(msg, 405, 'Method Not Allowed'));
    } catch (err) {
        log.error('处理 SIP 请求异常', msg.method, err.message);
        try {
            ctx.send(response(msg, 500, 'Server Internal Error'));
        } catch (_) {
            /* 连接可能已关闭 */
        }
    }
}

function startUdp() {
    const bind = runtime.sip_bind_ip || '0.0.0.0';
    const port = Number(runtime.sip_port);
    udpSocket = dgram.createSocket('udp4');
    udpSocket.on('message', (buf, rinfo) => {
        handle(buf, {
            address: rinfo.address,
            port: rinfo.port,
            transport: 'UDP',
            send: (out) => {
                try {
                    udpSocket.send(out, rinfo.port, rinfo.address, () => {});
                } catch (err) {
                    log.warn('UDP 响应发送失败', err.message);
                }
            }
        });
    });
    udpSocket.on('error', (err) => log.error('UDP 监听错误', err.message));
    udpSocket.bind(port, bind, () => {
        log.info('UDP 监听 ' + bind + ':' + port);
    });
}

function takeTcpMessage(buf) {
    const idx = buf.indexOf('\r\n\r\n');
    if (idx < 0) return null;
    const head = buf.subarray(0, idx).toString('utf8');
    const m = head.match(/content-length\s*:\s*(\d+)/i);
    const len = m ? parseInt(m[1], 10) : 0;
    const total = idx + 4 + len;
    if (buf.length < total) return null;
    return { message: buf.subarray(0, total), rest: buf.subarray(total) };
}

function startTcp() {
    const bind = runtime.sip_bind_ip || '0.0.0.0';
    const port = Number(runtime.sip_port);
    tcpServer = net.createServer((socket) => {
        if (tcpConnections >= MAX_TCP_CONNECTIONS) {
            log.warn('TCP 连接数已达上限，拒绝新连接');
            try { socket.destroy(); } catch (_) { /* ignore */ }
            return;
        }
        tcpConnections++;
        let buffered = Buffer.alloc(0);
        let closed = false;
        const cleanup = () => {
            if (closed) return;
            closed = true;
            tcpConnections = Math.max(0, tcpConnections - 1);
        };
        socket.setTimeout(TCP_IDLE_MS, () => {
            try { socket.destroy(); } catch (_) { /* ignore */ }
        });
        socket.on('close', cleanup);
        socket.on('error', cleanup);
        socket.on('data', (chunk) => {
            if (closed) return;
            buffered = Buffer.concat([buffered, chunk]);
            if (buffered.length > MAX_TCP_BUFFER) {
                log.warn('TCP 报文缓冲超过上限，断开连接');
                try { socket.destroy(); } catch (_) { /* ignore */ }
                return;
            }
            let item = takeTcpMessage(buffered);
            while (item) {
                buffered = item.rest;
                handle(item.message, {
                    address: socket.remoteAddress,
                    port: socket.remotePort,
                    transport: 'TCP',
                    send: (out) => {
                        try {
                            socket.write(out);
                        } catch (err) {
                            log.warn('TCP 响应发送失败', err.message);
                        }
                    }
                });
                item = takeTcpMessage(buffered);
            }
        });
    });
    tcpServer.on('error', (err) => log.error('TCP 监听错误', err.message));
    tcpServer.listen(port, bind, () => {
        log.info('TCP 监听 ' + bind + ':' + port);
    });
}

async function main() {
    await refreshConfig(true);
    if (!runtime.sip_port) {
        log.error('AREON 未配置 SIP 端口，拒绝启动');
        process.exit(1);
    }
    if (!runtime.sip_realm) {
        log.warn('SIP 注册域为空，注册将在授权阶段被拒绝');
    }

    startUdp();
    startTcp();
    healthServer = health.start('sip', config.sipHealthPort, config.healthBind, () => ({
        config: {
            enabled: !!runtime.enabled,
            sip_server_id: runtime.sip_server_id,
            sip_realm: runtime.sip_realm,
            sip_port: runtime.sip_port
        },
        stats: counters,
        devices: registry.size(),
        sessions: [...mediaSessions.values()].map(sessionSummary)
    }), {
        'POST /catalog': handleCatalogControl,
        'POST /invite': handleInviteControl,
        'POST /bye': handleByeControl,
        'POST /record/query': handleRecordQuery,
        'POST /device/control': handleDeviceControl,
        'POST /playback/control': handlePlaybackControl,
        'GET /sessions': handleSessionsControl
    });

    setInterval(() => {
        refreshConfig(false).catch(() => {});
        registry.prune();
    }, 60000).unref();

    setInterval(reconcileSessions, 10000).unref();

    setInterval(() => {
        const timeout = Number(runtime.heartbeat_timeout_sec) || 180;
        areon.sweep(timeout).catch((err) => log.warn('离线清扫失败', err.message));
    }, 60000).unref();
}

async function shutdown(signal) {
    log.info('收到 ' + signal + '，正在停止');
    const pending = [];
    for (const s of mediaSessions.values()) {
        if (s.state === 'active') {
            try { sendRaw(byeText(s), s.deviceIp, s.devicePort); } catch (_) { /* ignore */ }
        }
        pending.push(dropMedia(s));
    }
    try { udpSocket && udpSocket.close(); } catch (_) { /* ignore */ }
    try { tcpServer && tcpServer.close(); } catch (_) { /* ignore */ }
    try { healthServer && healthServer.close(); } catch (_) { /* ignore */ }
    await Promise.allSettled(pending).catch(() => {});
    setTimeout(() => process.exit(0), 200).unref();
}

['SIGINT', 'SIGTERM'].forEach((sig) => process.on(sig, () => shutdown(sig)));

main().catch((err) => {
    log.error('启动失败：' + err.message);
    process.exit(1);
});
