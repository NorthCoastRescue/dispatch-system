/**
 * GB28181 媒体服务（AREON 自有，独立进程）。
 *
 * G4.1：按会话动态分配 RTP 端口，校验 RTP 序列号/SSRC，识别 PS 与视频编码。
 * 不做 PES 重组、转封装与播放地址签发；这些属于后续阶段。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const crypto = require('crypto');

const config = require('../lib/config');
config.requireServiceKey();

const log = require('../lib/logger').make('media');
const areon = require('../lib/areon');
const health = require('../lib/health');
const ps = require('./ps');
const { PsPesParser } = require('./pspes');
const rtpGuard = require('./guard');

const MAX_SESSIONS = 8;
const IDLE_MS = 30000;
const KEEP_CLOSED_MS = 120000;

let runtime = null;
let healthServer = null;
const sessions = new Map();

/** 下载文件目录（PS 原始流），与运行日志分离，可由 GB28181_DOWNLOAD_DIR 覆盖。 */
function downloadDir() {
    const dir = config.pick('GB28181_DOWNLOAD_DIR', '') || path.join(config.root, 'services', 'gb28181', 'data', 'downloads');
    return path.resolve(dir);
}

function downloadFile(sessionId) {
    return path.join(downloadDir(), String(sessionId).replace(/[^A-Za-z0-9_-]/g, '') + '.ps');
}

function safeEqual(a, b) {
    const left = Buffer.from(String(a == null ? '' : a));
    const right = Buffer.from(String(b == null ? '' : b));
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
}

function authorized(req) {
    return !!config.serviceKey && safeEqual(req.headers['x-gb28181-service-key'], config.serviceKey);
}

function json(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
}

function summary(s) {
    return {
        session_id: s.session_id,
        sip_device_id: s.sip_device_id,
        channel_id: s.channel_id,
        mode: s.mode || 'live',
        port: s.port,
        bind: s.bind,
        state: s.state,
        download_bytes: s.download ? s.download.bytes : null,
        download_done: s.download ? !!s.download.done : null,
        download_error: s.download ? (s.download.error || null) : null,
        packets: s.packets,
        bytes: s.bytes,
        lost: s.lost,
        out_of_order: s.out_of_order,
        ssrc: s.ssrc,
        expected_ssrc: s.expected_ssrc || null,
        ssrc_mismatch: s.ssrc_mismatch,
        ssrc_rejected: s.ssrc_rejected || 0,
        payload_type: s.payload_type,
        expected_payload_type: s.expected_payload_type == null ? null : s.expected_payload_type,
        payload_rejected: s.payload_rejected || 0,
        video_codec: s.video_codec,
        audio_codec: s.audio_codec,
        ps_packets: s.ps_packets,
        ps_broken: s.ps_broken,
        rejected_ip: s.rejected_ip,
        negotiated_ip: s.negotiated_ip || null,
        frames: s.frames,
        keyframes: s.keyframes,
        clients: s.clients.size,
        init_ready: !!s.init,
        last_sample_at: s.last_sample_at,
        last_packet_at: s.last_packet_at,
        created_at: new Date(s.created_ms).toISOString()
    };
}

function usedPorts() {
    const used = new Set();
    for (const s of sessions.values()) if (s.socket) used.add(s.port);
    return used;
}

function pickPort() {
    const start = Number(runtime.media_rtp_port_start);
    const end = Number(runtime.media_rtp_port_end);
    const used = usedPorts();
    for (let port = start; port <= end; port++) {
        if (!used.has(port)) return port;
    }
    return 0;
}

function onRtp(s, buf, rinfo) {
    if (buf.length > 65536) {
        s.rtp_invalid++;
        return;
    }
    const source = rtpGuard.checkSource(s, rinfo);
    if (!source.ok) {
        s.rejected_ip++;
        if (s.rejected_ip <= 3) log.warn('RTP 来源被拒绝', s.session_id, rtpGuard.maskIp(rinfo && rinfo.address), source.reason);
        return;
    }
    s.packets++;
    s.bytes += buf.length;
    s.last_packet_at = new Date().toISOString();
    s.last_packet_ms = Date.now();

    const rtp = ps.parseRtp(buf);
    if (!rtp) {
        s.rtp_invalid++;
        return;
    }
    const check = rtpGuard.checkRtp(s, rtp);
    if (!check.ok) {
        if (check.reason === 'ssrc') {
            s.ssrc_mismatch++;
            s.ssrc_rejected = (s.ssrc_rejected || 0) + 1;
            if (s.ssrc_rejected <= 3) log.warn('RTP SSRC 被拒绝', s.session_id, check.reason);
        } else if (check.reason === 'payload_type') {
            s.payload_rejected = (s.payload_rejected || 0) + 1;
            if (s.payload_rejected <= 3) log.warn('RTP PayloadType 被拒绝', s.session_id, check.reason);
        } else {
            s.rtp_invalid++;
        }
        return;
    }
    if (!s.ssrc) {
        s.ssrc = rtp.ssrc;
        if (check.ssrc_mismatch && !s.ssrc_mismatch) {
            s.ssrc_mismatch++;
            log.warn('设备未使用 SDP 协商的 SSRC，锁定实际 RTP SSRC', s.session_id,
                'sdp=' + (s.expected_ssrc || '-'), 'actual=' + rtp.ssrc);
        }
    }
    if (!s.codec_hint) {
        const codec = ps.detectCodec(rtp.payload).video;
        if (codec) {
            s.codec_hint = codec;
            s.video_codec = codec;
            log.info('媒体视频编码识别', s.session_id, codec);
        }
    }

    let lost = 0;
    if (s.last_seq != null) {
        const expected = (s.last_seq + 1) & 0xffff;
        if (rtp.seq !== expected) {
            const diff = (rtp.seq - expected) & 0xffff;
            if (diff < 32768) {
                lost = diff;
                s.lost += diff;
            } else {
                s.out_of_order++;
            }
        }
    }
    s.last_seq = rtp.seq;
    s.payload_type = rtp.payloadType;

    if (s.download) {
        try {
            s.download.stream.write(rtp.payload);
            s.download.bytes += rtp.payload.length;
        } catch (err) {
            s.download.error = err.message;
        }
    }

    if (lost > 0) {
        // 丢包后 PS 数据不连续，丢弃当前重组缓冲，等待下一关键帧
        s.parser.reset();
        s.gop = [];
    }
    if (s.codec_hint && s.codec_hint !== 'H.264') {
        // 当前仅支持 H.264 提取；其他编码不再交给解析器，避免生成无效 init
        if (s.state === 'allocated') s.state = 'receiving';
        return;
    }
    const samples = s.parser.push(rtp.payload);
    s.ps_packets = s.parser.stats.ps_packets;
    s.ps_broken = s.parser.stats.resync;
    if (s.state === 'allocated') s.state = 'receiving';
    if (samples.length) onSamples(s, samples);
}

function frameInit(init) {
    const json = Buffer.from(JSON.stringify({
        codec: init.codec,
        description: init.description.toString('base64')
    }));
    const head = Buffer.alloc(5);
    head.writeUInt32BE(1 + json.length, 0);
    head[4] = 1;
    return Buffer.concat([head, json]);
}

function frameSample(sample) {
    const head = Buffer.alloc(18);
    head.writeUInt32BE(14 + sample.data.length, 0);
    head[4] = 2;
    head.writeBigInt64BE(BigInt(sample.timestamp), 5);
    head.writeUInt32BE(sample.duration, 13);
    head[17] = sample.key ? 1 : 0;
    return Buffer.concat([head, sample.data]);
}

function onSamples(s, samples) {
    const init = s.parser.init;
    if (!init) return;
    if (!s.init) s.init = init;
    s.video_codec = 'H.264';
    if (s.mode === 'download') return; // 下载只落盘，不向浏览器广播
    for (const sample of samples) {
        s.frames++;
        if (sample.key) {
            s.keyframes++;
            s.gop = [];
        } else if (!s.gop.length) {
            s.dropped_no_key++;
            continue; // 首个关键帧前不广播，解码器无法初始化
        }
        const chunk = frameSample(sample);
        s.gop.push(chunk);
        if (s.gop.length > 180) s.gop.splice(0, s.gop.length - 180);
        s.last_sample_at = new Date().toISOString();
        broadcast(s, chunk);
    }
}

function broadcast(s, chunk) {
    for (const client of s.clients) {
        if (client.res.destroyed || client.res.writableEnded) {
            s.clients.delete(client);
            continue;
        }
        try {
            client.res.write(chunk);
        } catch (_) {
            s.clients.delete(client);
            continue;
        }
        if (client.res.writableLength > 2 * 1024 * 1024) {
            try { client.res.destroy(); } catch (_) { /* ignore */ }
            s.clients.delete(client);
        }
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitKeyframe(s, ms) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (s.init && s.gop.length) return true;
        if (!s.socket) return false;
        if (s.codec_hint && s.codec_hint !== 'H.264') return false;
        await sleep(200);
    }
    return false;
}

async function handleStream(req, res) {
    if (!authorized(req)) return json(res, 401, { success: false, message: 'GB28181 服务密钥无效' });
    const s = findSession(req.url);
    if (!s) return json(res, 404, { success: false, message: '会话不存在' });
    if (s.mode === 'download') return json(res, 409, { success: false, message: '下载会话不支持实时预览' });
    if ((s.clients.size + (s.connecting || 0)) >= 4) {
        return json(res, 429, { success: false, message: '该会话观看人数已达上限' });
    }
    s.connecting = (s.connecting || 0) + 1;
    let ready = false;
    try {
        ready = await waitKeyframe(s, 8000);
    } finally {
        s.connecting = Math.max(0, (s.connecting || 0) - 1);
    }
    if (!ready) {
        if (s.codec_hint && s.codec_hint !== 'H.264') {
            return json(res, 503, {
                success: false,
                message: '设备视频编码为 ' + s.codec_hint + '，当前仅支持 H.264，请在摄像机端切换为 H.264 码流'
            });
        }
        return json(res, 503, { success: false, message: '媒体流尚未就绪' });
    }
    res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no'
    });
    res.write(frameInit(s.init));
    for (const chunk of s.gop) res.write(chunk);
    const client = { res };
    s.clients.add(client);
    res.on('close', () => {
        s.clients.delete(client);
        s.last_detach_at = Date.now();
    });
}

/** 下载文件访问：/downloads/<id> 返回状态，/downloads/<id>/file 返回文件。 */
async function handleDownloads(req, res) {
    if (!authorized(req)) return json(res, 401, { success: false, message: 'GB28181 服务密钥无效' });
    const pathname = String(req.url || '').split('?')[0];
    const isFile = pathname.endsWith('/file');
    const id = decodeURIComponent(pathname.replace(/^\/downloads\//, '').replace(/\/file$/, ''));
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
        return json(res, 400, { success: false, message: '下载编号无效' });
    }
    const file = downloadFile(id);
    let stat = null;
    try { stat = fs.statSync(file); } catch (_) { stat = null; }
    if (!isFile) {
        const s = sessions.get(id);
        return json(res, 200, {
            success: true,
            data: {
                session_id: id,
                exists: !!stat,
                size: stat ? stat.size : 0,
                session: s ? summary(s) : null
            }
        });
    }
    if (!stat || !stat.isFile()) return json(res, 404, { success: false, message: '下载文件不存在' });
    res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': stat.size,
        'content-disposition': 'attachment; filename="' + id + '.ps"',
        'cache-control': 'no-store'
    });
    const stream = fs.createReadStream(file);
    res.on('close', () => { try { stream.destroy(); } catch (_) { /* ignore */ } });
    stream.on('error', () => { try { res.destroy(); } catch (_) { /* ignore */ } });
    stream.pipe(res);
    return undefined;
}

function closeSocket(s, state) {
    s.state = state;
    s.closed_ms = Date.now();
    if (s.download && !s.download.done) {
        s.download.done = true;
        try { s.download.stream.end(); } catch (_) { /* ignore */ }
    }
    for (const client of s.clients) {
        try { client.res.end(); } catch (_) { /* ignore */ }
    }
    s.clients.clear();
    try { s.socket && s.socket.close(); } catch (_) { /* ignore */ }
    s.socket = null;
}

async function createSession(payload) {
    if (!runtime || !runtime.enabled) {
        const err = new Error('GB28181 未启用');
        err.status = 503;
        throw err;
    }
    const sessionId = String(payload.session_id || '').trim().slice(0, 64);
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) {
        const err = new Error('session_id 无效');
        err.status = 400;
        throw err;
    }
    if (sessions.has(sessionId)) {
        const err = new Error('会话已存在');
        err.status = 409;
        throw err;
    }
    const activeCount = [...sessions.values()].filter((x) => x.socket).length;
    if (activeCount >= MAX_SESSIONS) {
        const err = new Error('媒体会话数已达上限');
        err.status = 429;
        throw err;
    }
    const mode = ['playback', 'download'].indexOf(String(payload.mode || '')) !== -1
        ? String(payload.mode) : 'live';
    const port = pickPort();
    if (!port) {
        const err = new Error('RTP 端口已用尽');
        err.status = 429;
        throw err;
    }
    const bind = runtime.media_bind_ip || '0.0.0.0';
    const s = {
        session_id: sessionId,
        sip_device_id: String(payload.sip_device_id || '').slice(0, 20),
        channel_id: String(payload.channel_id || '').slice(0, 64),
        mode,
        port,
        bind,
        state: 'allocated',
        packets: 0,
        bytes: 0,
        lost: 0,
        out_of_order: 0,
        ssrc: 0,
        ssrc_mismatch: 0,
        payload_type: null,
        video_codec: '',
        codec_hint: '',
        audio_codec: '',
        ps_packets: 0,
        ps_broken: 0,
        ps_started: false,
        rtp_invalid: 0,
        rejected_ip: 0,
        remote_ip: String(payload.remote_ip || '').slice(0, 64),
        negotiated_ip: '',
        negotiated_port: 0,
        expected_ssrc: null,
        expected_payload_type: null,
        ssrc_rejected: 0,
        payload_rejected: 0,
        parser: new PsPesParser(),
        init: null,
        gop: [],
        clients: new Set(),
        connecting: 0,
        frames: 0,
        keyframes: 0,
        dropped_no_key: 0,
        last_sample_at: null,
        last_seq: null,
        last_packet_at: null,
        last_packet_ms: 0,
        created_ms: Date.now(),
        closed_ms: 0,
        socket: null
    };
    const socket = dgram.createSocket('udp4');
    s.socket = socket;
    socket.on('message', (buf, rinfo) => onRtp(s, buf, rinfo));
    socket.on('error', (err) => log.warn('RTP 监听错误', sessionId, err.message));
    await new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(port, bind, resolve);
    });
    // 级联起流时 ZLM 会瞬间突发整段 GOP，默认 UDP 接收缓冲（Windows 约 64KB）会丢包导致 PS 无法解析
    let rcvbuf = 0;
    try {
        socket.setRecvBufferSize(8 * 1024 * 1024);
        rcvbuf = socket.getRecvBufferSize();
    } catch (err) {
        log.warn('设置 UDP 接收缓冲失败', sessionId, err.message);
    }
    if (mode === 'download') {
        fs.mkdirSync(downloadDir(), { recursive: true });
        const stream = fs.createWriteStream(downloadFile(sessionId));
        s.download = { stream, bytes: 0, done: false, error: null };
        stream.on('error', (err) => { s.download.error = err.message; });
    }
    sessions.set(sessionId, s);
    log.info('媒体会话已分配', sessionId, mode, bind + ':' + port, 'rcvbuf=' + rcvbuf);
    return s;
}

function cleanupLoop() {
    const now = Date.now();
    for (const [id, s] of sessions) {
        if (s.socket) {
            const idleFrom = s.last_packet_ms || s.created_ms;
            if (now - idleFrom > IDLE_MS) {
                const state = s.mode === 'download'
                    ? (s.packets ? 'completed' : 'failed')
                    : (s.last_packet_ms ? 'idle' : 'timeout');
                closeSocket(s, state);
                log.warn('媒体会话超时关闭', id, s.mode || 'live', state);
            }
        } else if (s.closed_ms && now - s.closed_ms > KEEP_CLOSED_MS) {
            sessions.delete(id);
        }
    }
}

function findSession(url) {
    const pathname = String(url || '').split('?')[0];
    const id = pathname.replace(/^\/(?:sessions|stream)\//, '');
    return sessions.get(decodeURIComponent(id)) || null;
}

async function handle(req, res, body) {
    if (!authorized(req)) return json(res, 401, { success: false, message: 'GB28181 服务密钥无效' });
    const pathname = String(req.url || '/').split('?')[0];

    if (req.method === 'POST' && pathname === '/sessions') {
        let payload;
        try { payload = JSON.parse(body || '{}'); } catch (_) {
            return json(res, 400, { success: false, message: '请求体不是有效 JSON' });
        }
        try {
            const s = await createSession(payload);
            return json(res, 200, { success: true, data: summary(s) });
        } catch (err) {
            return json(res, err.status || 500, { success: false, message: err.message });
        }
    }
    if (req.method === 'GET' && pathname === '/sessions') {
        return json(res, 200, { success: true, data: [...sessions.values()].map(summary) });
    }
    if (req.method === 'POST' && /^\/sessions\/[^/]+\/remote$/.test(pathname)) {
        const id = decodeURIComponent(pathname.replace(/^\/sessions\//, '').replace(/\/remote$/, ''));
        const s = sessions.get(id);
        if (!s) return json(res, 404, { success: false, message: '会话不存在' });
        let payload;
        try { payload = JSON.parse(body || '{}'); } catch (_) {
            return json(res, 400, { success: false, message: '请求体不是有效 JSON' });
        }
        if (payload.remote_ip) s.negotiated_ip = String(payload.remote_ip).slice(0, 64);
        if (payload.remote_port) s.negotiated_port = Number(payload.remote_port) || 0;
        if (payload.ssrc) s.expected_ssrc = String(payload.ssrc).trim().slice(0, 32);
        if (payload.payload_type != null && payload.payload_type !== '') {
            s.expected_payload_type = Number(payload.payload_type);
        }
        if (payload.encoding) s.encoding = String(payload.encoding).slice(0, 32);
        log.info('媒体会话端点已更新', s.session_id,
            (s.negotiated_ip || s.remote_ip || '-') + ':' + (s.negotiated_port || '-'),
            'ssrc=' + (s.expected_ssrc || '-'), 'pt=' + (s.expected_payload_type == null ? '-' : s.expected_payload_type));
        return json(res, 200, { success: true, data: summary(s) });
    }
    if (req.method === 'GET' && pathname.startsWith('/sessions/')) {
        const s = findSession(pathname);
        return s ? json(res, 200, { success: true, data: summary(s) })
            : json(res, 404, { success: false, message: '会话不存在' });
    }
    if (req.method === 'DELETE' && pathname.startsWith('/sessions/')) {
        const s = findSession(pathname);
        if (!s) return json(res, 404, { success: false, message: '会话不存在' });
        const data = summary(s);
        if (s.socket) closeSocket(s, 'closed');
        sessions.delete(s.session_id);
        log.info('媒体会话已释放', s.session_id, 'packets=' + data.packets + ' lost=' + data.lost
            + ' frames=' + data.frames + ' keyframes=' + data.keyframes + ' init=' + data.init_ready);
        return json(res, 200, { success: true, data });
    }
    return json(res, 404, { success: false, message: 'not found' });
}

async function refreshConfig(required) {
    try {
        runtime = await areon.getConfig();
    } catch (err) {
        if (required) throw err;
        log.warn('配置刷新失败，沿用上次配置：' + err.message);
    }
}

async function main() {
    await refreshConfig(true);
    const start = Number(runtime.media_rtp_port_start);
    const end = Number(runtime.media_rtp_port_end);
    if (!Number.isFinite(start) || start < 1 || !Number.isFinite(end) || end < start) {
        log.error('AREON 媒体 RTP 端口范围无效，拒绝启动');
        process.exit(1);
    }
    if (!runtime.enabled) log.warn('GB28181 未启用：不分配 RTP 端口');

    healthServer = health.start('media', config.mediaHealthPort, config.healthBind, () => ({
        config: {
            enabled: !!runtime.enabled,
            bind: runtime.media_bind_ip,
            rtp_port_start: start,
            rtp_port_end: end,
            max_sessions: MAX_SESSIONS
        },
        sessions: [...sessions.values()].map(summary)
    }), {
        '* /sessions*': (req, res, body) => handle(req, res, body),
        'GET /downloads/*': (req, res) => handleDownloads(req, res),
        'GET /stream/*': (req, res) => handleStream(req, res)
    });

    setInterval(() => {
        refreshConfig(false).catch(() => {});
    }, 60000).unref();
    setInterval(cleanupLoop, 5000).unref();
}

function shutdown(signal) {
    log.info('收到 ' + signal + '，正在停止');
    for (const s of sessions.values()) {
        try { s.socket && s.socket.close(); } catch (_) { /* ignore */ }
    }
    try { healthServer && healthServer.close(); } catch (_) { /* ignore */ }
    setTimeout(() => process.exit(0), 200).unref();
}

['SIGINT', 'SIGTERM'].forEach((sig) => process.on(sig, () => shutdown(sig)));

main().catch((err) => {
    log.error('启动失败：' + err.message);
    process.exit(1);
});
