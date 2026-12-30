#!/usr/bin/env node
'use strict';
/**
 * AREON RS232 串口客户端（Linux 控制台版；Windows 请直接双击 areon-serial-client.exe）
 *
 * 直接在终端运行本文件即可显示控制台：首次输入服务端地址与客户端名称自动注册；
 * 命令：status / add / list / test / remove / retry / quit。
 * 直连 AREON HTTPS/WSS，不经过 RabbitMQ/MQTT；数据解析与字段映射由服务端完成。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const WebSocket = require('ws');
const { SerialPort } = require('serialport');

const VERSION = '1.0.0';
const args = process.argv.slice(2);
function argValue(name) {
    for (let i = 0; i < args.length; i += 1) {
        if (args[i] === name && i + 1 < args.length) return args[i + 1];
        if (args[i].startsWith(name + '=')) return args[i].slice(name.length + 1);
    }
    return '';
}
function hasFlag(name) { return args.includes(name); }
const QUIET = hasFlag('--quiet');
function log(msg) { if (!QUIET) console.log('[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + msg); }

function defaultDataDir() {
    if (process.env.AREON_SERIAL_CLIENT_DATA_DIR) return process.env.AREON_SERIAL_CLIENT_DATA_DIR;
    // 便携模式：config.json / credential.token / queue 与程序放在同一目录
    return __dirname;
}
function nowIso() { return new Date().toISOString(); }
function nowMs() { return Date.now(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

class FrameSplitter {
    constructor(cfg) {
        const c = cfg || {};
        this.mode = String(c.mode || 'json_stream');
        this.maxFrame = Number(c.max_frame_bytes) || 4096;
        this.buf = Buffer.alloc(0);
        if (this.mode === 'delimiter') {
            this.delimiter = c.delimiter_hex
                ? Buffer.from(String(c.delimiter_hex).replace(/\s+/g, ''), 'hex')
                : Buffer.from(String(c.delimiter == null ? '\n' : c.delimiter).replace(/\\r/g, '\r').replace(/\\n/g, '\n'), 'utf8');
            if (!this.delimiter.length) this.delimiter = Buffer.from('\n');
            this.includeDelimiter = c.include_delimiter === true;
        }
        if (this.mode === 'fixed') this.fixedLength = Number(c.length) || 0;
        if (this.mode === 'header_footer') {
            this.header = Buffer.from(String(c.header_hex || ''), 'hex');
            this.footer = Buffer.from(String(c.footer_hex || ''), 'hex');
        }
        if (this.mode === 'length_field') {
            this.lengthOffset = Number(c.length_offset) || 0;
            this.lengthBytes = [1, 2, 4].includes(Number(c.length_bytes)) ? Number(c.length_bytes) : 2;
            this.lengthEndian = String(c.length_endian || 'little');
        }
    }

    feed(chunk) {
        const frames = [];
        if (!chunk || !chunk.length) return frames;
        this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
        if (this.buf.length > 256 * 1024) { this.buf = Buffer.alloc(0); return frames; }
        if (this.mode === 'timeout') return frames;
        if (this.mode === 'json_stream') {
            while (this.buf.length) {
                while (this.buf.length && [9, 10, 13, 32].includes(this.buf[0])) this.buf = this.buf.subarray(1);
                if (!this.buf.length) break;
                if (this.buf[0] !== 0x7B && this.buf[0] !== 0x5B) {
                    let next = -1;
                    for (let i = 0; i < this.buf.length; i += 1) if (this.buf[i] === 0x7B || this.buf[i] === 0x5B) { next = i; break; }
                    if (next < 0) { this.buf = Buffer.alloc(0); break; }
                    this.buf = this.buf.subarray(next);
                    continue;
                }
                let depth = 0; let inStr = false; let esc = false; let end = -1;
                for (let i = 0; i < this.buf.length; i += 1) {
                    const b = this.buf[i];
                    if (inStr) {
                        if (esc) esc = false;
                        else if (b === 0x5C) esc = true;
                        else if (b === 0x22) inStr = false;
                        continue;
                    }
                    if (b === 0x22) { inStr = true; continue; }
                    if (b === 0x7B || b === 0x5B) depth += 1;
                    else if (b === 0x7D || b === 0x5D) { depth -= 1; if (depth === 0) { end = i; break; } }
                }
                if (end < 0) { if (this.buf.length > this.maxFrame) this.buf = Buffer.alloc(0); break; }
                const frame = this.buf.subarray(0, end + 1);
                this.buf = this.buf.subarray(end + 1);
                if (frame.length <= this.maxFrame) frames.push(Buffer.from(frame));
            }
        } else if (this.mode === 'delimiter') {
            while (this.buf.length) {
                const idx = this.buf.indexOf(this.delimiter);
                if (idx < 0) break;
                const take = this.includeDelimiter ? idx + this.delimiter.length : idx;
                const frame = this.buf.subarray(0, take);
                this.buf = this.buf.subarray(idx + this.delimiter.length);
                if (frame.length && frame.length <= this.maxFrame) frames.push(Buffer.from(frame));
            }
            if (this.buf.length > this.maxFrame) this.buf = this.buf.subarray(this.buf.length - Math.max(this.delimiter.length - 1, 0));
        } else if (this.mode === 'fixed') {
            while (this.fixedLength > 0 && this.buf.length >= this.fixedLength) {
                frames.push(Buffer.from(this.buf.subarray(0, this.fixedLength)));
                this.buf = this.buf.subarray(this.fixedLength);
            }
        } else if (this.mode === 'header_footer' && this.header.length && this.footer.length) {
            while (this.buf.length) {
                const start = this.buf.indexOf(this.header);
                if (start < 0) { const keep = Math.max(this.header.length - 1, 0); this.buf = keep ? this.buf.subarray(this.buf.length - keep) : Buffer.alloc(0); break; }
                if (start > 0) this.buf = this.buf.subarray(start);
                const end = this.buf.indexOf(this.footer, this.header.length);
                if (end < 0) { if (this.buf.length > this.maxFrame + this.footer.length) this.buf = this.buf.subarray(this.header.length); else break; }
                const total = end + this.footer.length;
                const frame = this.buf.subarray(0, total);
                this.buf = this.buf.subarray(total);
                if (frame.length <= this.maxFrame) frames.push(Buffer.from(frame));
            }
        } else if (this.mode === 'length_field') {
            const need = this.lengthOffset + this.lengthBytes;
            while (this.buf.length >= need) {
                let total = 0;
                if (this.lengthBytes === 1) total = this.buf[this.lengthOffset];
                else if (this.lengthBytes === 2) total = this.lengthEndian === 'big' ? this.buf.readUInt16BE(this.lengthOffset) : this.buf.readUInt16LE(this.lengthOffset);
                else total = this.lengthEndian === 'big' ? this.buf.readUInt32BE(this.lengthOffset) : this.buf.readUInt32LE(this.lengthOffset);
                if (total < need || total > this.maxFrame) { this.buf = this.buf.subarray(1); continue; }
                if (this.buf.length < total) break;
                frames.push(Buffer.from(this.buf.subarray(0, total)));
                this.buf = this.buf.subarray(total);
            }
        }
        return frames;
    }

    flushIdle() {
        if (this.mode === 'timeout' && this.buf.length) {
            const f = this.buf; this.buf = Buffer.alloc(0);
            return f.length <= this.maxFrame ? [Buffer.from(f)] : [];
        }
        this.buf = Buffer.alloc(0);
        return [];
    }
}

function validateServerUrl(url) {
    let u;
    try { u = new URL(url); } catch (_) { return '服务端地址无效'; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '服务端地址只支持 https';
    if (u.protocol === 'http:' && !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)) return '非本机地址必须使用 https';
    return '';
}

class Client {
    constructor(dataDir) {
        this.dir = dataDir;
        this.configPath = path.join(dataDir, 'config.json');
        this.tokenPath = path.join(dataDir, 'credential.token');
        fs.mkdirSync(dataDir, { recursive: true });
        this.queueDir = path.join(dataDir, 'queue');
        fs.mkdirSync(this.queueDir, { recursive: true });
        this.config = this.loadConfig();
        this.token = fs.existsSync(this.tokenPath) ? fs.readFileSync(this.tokenPath, 'utf8').trim() : '';
        this.ws = null;
        this.connected = false;
        this.wsStatus = 'starting';
        this.lastError = '';
        this.configVersion = '';
        this.bindings = new Map();
        this.runners = new Map();
        this.acks = new Map();
        this.inFlight = new Set();
        this.cache = [];
        this.loadCache();
        this.stopped = false;
        this.heartbeatSec = 15;
        this.sendChain = Promise.resolve();
    }

    loadConfig() {
        const def = { server_url: '', tls_verify: true, client_no: '', client_name: '', heartbeat_sec: 15, local_instances: [], cache: { max_frames: 20000, max_bytes: 64 * 1024 * 1024, max_age_hours: 72 }, remote_write_enabled: false };
        if (!fs.existsSync(this.configPath)) return def;
        try {
            const c = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
            return Object.assign(def, c, { local_instances: Array.isArray(c.local_instances) ? c.local_instances : [], cache: Object.assign(def.cache, c.cache || {}) });
        } catch (_) { return def; }
    }

    saveConfig() {
        const tmp = this.configPath + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2), 'utf8');
        fs.renameSync(tmp, this.configPath);
    }

    saveToken(token) {
        this.token = token;
        fs.writeFileSync(this.tokenPath, token, 'utf8');
        try { fs.chmodSync(this.tokenPath, 0o600); } catch (_) {}
    }

    loadCache() {
        try {
            for (const f of fs.readdirSync(this.queueDir)) {
                if (!f.endsWith('.json')) continue;
                try {
                    const item = JSON.parse(fs.readFileSync(path.join(this.queueDir, f), 'utf8'));
                    if (item && item.sequence_id) this.cache.push(item);
                } catch (_) {}
            }
            this.cache.sort((a, b) => a.created_at_ms - b.created_at_ms);
        } catch (_) { this.cache = []; }
    }

    cacheAdd(frame) {
        const maxFrames = Number(this.config.cache.max_frames) || 20000;
        while (this.cache.length >= maxFrames) this.cacheShift();
        this.cache.push(frame);
        try { fs.writeFileSync(path.join(this.queueDir, frame.sequence_id.replace(/[^\w.-]/g, '_') + '.json'), JSON.stringify(frame)); } catch (_) {}
    }

    cacheShift() {
        const f = this.cache.shift();
        if (f) this.cacheRemoveFile(f.sequence_id);
    }

    cacheRemoveFile(seq) {
        try { fs.unlinkSync(path.join(this.queueDir, seq.replace(/[^\w.-]/g, '_') + '.json')); } catch (_) {}
    }

    cacheRemove(seq) {
        const idx = this.cache.findIndex((f) => f.sequence_id === seq);
        if (idx >= 0) this.cache.splice(idx, 1);
        this.cacheRemoveFile(seq);
    }

    async register() {
        try {
            const body = {
                name: this.config.client_name || os.hostname(),
                os: process.platform === 'win32' ? 'windows' : 'linux',
                client_version: VERSION,
                hostname: os.hostname()
            };
            const resp = await fetch(this.config.server_url.replace(/\/$/, '') + '/device/api/serial/register', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
            });
            const json = await resp.json().catch(() => null);
            if (!resp.ok || !json || !json.success) { log('注册失败：' + (json && json.message || resp.status)); return false; }
            this.config.client_no = json.data.client_no;
            this.saveConfig();
            this.saveToken(json.data.token);
            log('注册成功：客户端编号 ' + this.config.client_no + '，状态 ' + json.data.status);
            log('请管理员在 AREON 设备管理 → 现场客户端 中审核授权并分配组织；审核后自动连接。');
            return true;
        } catch (err) {
            log('注册请求失败：' + err.message);
            return false;
        }
    }

    start() {
        this.loop().catch((e) => log('连接循环异常：' + e.message));
        setInterval(() => { this.sendStatus().catch(() => {}); }, 5000);
        setInterval(() => {
            if (!this.stopped) this._sendLoop().catch(() => {});
        }, 500);
        this.syncRunners();
    }

    stop() {
        this.stopped = true;
        for (const r of this.runners.values()) r.stop();
        this.runners.clear();
        try { if (this.ws) this.ws.terminate(); } catch (_) {}
    }

    wsUrl() {
        const u = new URL(this.config.server_url);
        const proto = u.protocol === 'https:' ? 'wss:' : 'ws:';
        return proto + '//' + u.host + u.pathname.replace(/\/$/, '') + '/device/serial/ws';
    }

    async loop() {
        let backoff = 1000;
        while (!this.stopped) {
            if (!this.config.client_no || !this.token) {
                this.wsStatus = 'unregistered';
                await sleep(3000);
                continue;
            }
            try {
                const sock = new WebSocket(this.wsUrl());
                this.ws = sock;
                await new Promise((resolve, reject) => {
                    const t = setTimeout(() => reject(new Error('连接超时')), 10000);
                    sock.once('open', () => { clearTimeout(t); resolve(); });
                    sock.once('error', (e) => { clearTimeout(t); reject(e); });
                });
                sock.send(JSON.stringify({
                    type: 'auth', client_no: this.config.client_no, token: this.token,
                    client_version: VERSION, os: process.platform === 'win32' ? 'windows' : 'linux', hostname: os.hostname()
                }));
                const auth = await this.waitAuth(sock);
                if (!auth || auth.type !== 'auth_ok') {
                    this.wsStatus = auth && auth.code === 'client_pending' ? 'pending_approval' : 'auth_failed';
                    this.lastError = auth ? ((auth.code || '') + ': ' + (auth.message || '')) : '认证超时';
                    log(this.lastError);
                    try { sock.terminate(); } catch (_) {}
                    await sleep(5000);
                    continue;
                }
                backoff = 1000;
                this.connected = true;
                this.wsStatus = 'connected';
                this.lastError = '';
                this.heartbeatSec = Math.min(60, Math.max(5, Number(auth.heartbeat_sec) || 15));
                log('已连接 AREON 服务端：' + this.config.server_url);
                if (auth.config) this.handleConfig(auth.config, true);
                this.sendStatus().catch(() => {});
                this.startPing(sock);
                await this.readLoop(sock);
            } catch (err) {
                if (!this.stopped) { this.lastError = err.message || String(err); log('连接错误：' + this.lastError); }
            }
            this.connected = false;
            if (!this.stopped) {
                this.wsStatus = 'reconnecting';
                await sleep(backoff);
                backoff = Math.min(backoff * 2, 30000);
            }
        }
    }

    waitAuth(sock) {
        return new Promise((resolve) => {
            const timer = setTimeout(() => { sock.removeListener('message', onMsg); resolve(null); }, 12000);
            function onMsg(data) {
                let msg;
                try { msg = JSON.parse(String(data)); } catch (_) { return; }
                if (msg.type === 'auth_ok' || msg.type === 'auth_error') {
                    clearTimeout(timer);
                    sock.removeListener('message', onMsg);
                    resolve(msg);
                }
            }
            sock.on('message', onMsg);
            sock.once('close', () => { clearTimeout(timer); resolve(null); });
            sock.once('error', () => { clearTimeout(timer); resolve(null); });
        });
    }

    startPing(sock) {
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
            if (this.connected && sock.readyState === WebSocket.OPEN) {
                try { sock.send(JSON.stringify({ type: 'ping', ts: nowMs() })); } catch (_) {}
            }
        }, this.heartbeatSec * 1000);
    }

    async readLoop(sock) {
        await new Promise((resolve) => {
            sock.on('message', (data) => {
                let msg;
                try { msg = JSON.parse(String(data)); } catch (_) { return; }
                if (msg.type === 'config' && msg.config) this.handleConfig(msg.config, false);
                else if (msg.type === 'ack' || msg.type === 'nack') {
                    const seq = String(msg.sequence_id || '');
                    const status = msg.status || (msg.type === 'nack' ? 'error' : 'ok');
                    if (this.acks.has(seq)) { const r = this.acks.get(seq); this.acks.delete(seq); r(status + '|' + (msg.reason || '')); }
                    if (['ok', 'duplicate', 'rejected'].includes(status)) this.cacheRemove(seq);
                    this.inFlight.delete(seq);
                    if (status === 'rejected' || status === 'error') log('上传失败 seq=' + seq + ' ' + status + ' ' + (msg.reason || ''));
                } else if (msg.type === 'auth_error') {
                    this.lastError = (msg.code || '') + ': ' + (msg.message || '');
                    try { sock.close(); } catch (_) {}
                } else if (msg.type === 'error') {
                    this.lastError = msg.message || '服务端错误';
                }
            });
            sock.on('close', resolve);
            sock.on('error', resolve);
        });
        if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
        this.connected = false;
        this.wsStatus = 'reconnecting';
        if (!this.stopped) log('服务端连接已断开，正在重连…');
    }

    handleConfig(cfg, initial) {
        this.configVersion = cfg.config_version || '';
        const next = new Map();
        for (const si of (cfg.serial_instances || [])) {
            if (!si || !si.instance_id) continue;
            const item = Object.assign({}, si);
            if (!item.parser) item.parser = {};
            if (!item.parser.frame) item.parser.frame = item.parser.format === 'nmea'
                ? { mode: 'delimiter', delimiter: '\n', max_frame_bytes: 1024 }
                : { mode: 'json_stream', max_frame_bytes: 4096 };
            next.set(item.instance_id, item);
        }
        this.bindings = next;
        this.syncRunners();
        log((initial ? '已获取配置 ' : '收到配置更新 ') + this.configVersion + '（绑定串口 ' + next.size + '）');
        this.sendText(JSON.stringify({ type: 'config_ack', config_version: this.configVersion })).catch(() => {});
    }

    sendText(text) {
        const sock = this.ws;
        if (!sock || sock.readyState !== WebSocket.OPEN) return Promise.reject(new Error('未连接服务端'));
        return new Promise((resolve, reject) => {
            sock.send(text, (err) => err ? reject(err) : resolve());
        });
    }

    syncRunners() {
        for (const [id, runner] of Array.from(this.runners.entries())) {
            const li = this.config.local_instances.find((x) => x.instance_id === id);
            const b = this.bindings.get(id);
            if (!li || !b || !b.enabled || !b.ingest_ready) { runner.stop(); this.runners.delete(id); continue; }
            const key = JSON.stringify([b.port_name || li.port_name, b.params || li.params, b.parser.frame, b.protocol_type, b.device_no]);
            if (runner.key !== key) { runner.stop(); this.runners.delete(id); }
        }
        for (const li of this.config.local_instances) {
            const b = this.bindings.get(li.instance_id);
            if (!b || !b.enabled || !b.ingest_ready || !li.enabled) continue;
            const key = JSON.stringify([b.port_name || li.port_name, b.params || li.params, b.parser.frame, b.protocol_type, b.device_no]);
            if (this.runners.has(li.instance_id)) continue;
            const runner = new SerialRunner(this, li, b, key);
            this.runners.set(li.instance_id, runner);
            runner.start();
        }
    }

    onFrame(li, b, bytes) {
        const fmt = b.protocol_type === 'binary' ? 'hex' : (b.protocol_type === 'json' ? 'json' : 'text');
        const raw = fmt === 'hex' ? Buffer.from(bytes).toString('hex').toUpperCase() : Buffer.from(bytes).toString('utf8').replace(/[\r\n]+$/, '');
        if (!raw) return;
        const seq = b.instance_id + '-' + nowMs() + '-' + crypto.randomBytes(3).toString('hex');
        const frame = {
            sequence_id: seq, instance_id: b.instance_id, device_no: b.device_no || '',
            protocol_type: b.protocol_type || 'text', data_format: fmt, raw_data: raw,
            collection_timestamp: nowIso(), client_timestamp: nowIso(),
            serial_port: b.port_name || li.port_name || '', created_at_ms: nowMs()
        };
        this.cacheAdd(frame);
    }

    async _sendLoop() {
        if (!this.connected) return;
        const pending = this.cache.slice(0, 20);
        for (const f of pending) {
            if (!this.connected || this.stopped) break;
            if (this.inFlight.has(f.sequence_id)) continue;
            this.inFlight.add(f.sequence_id);
            try {
                const ackP = new Promise((resolve) => { this.acks.set(f.sequence_id, resolve); });
                await this.sendText(JSON.stringify({
                    type: 'data', instance_id: f.instance_id, sequence_id: f.sequence_id,
                    protocol_type: f.protocol_type, data_format: f.data_format, raw_data: f.raw_data,
                    collection_timestamp: f.collection_timestamp, client_timestamp: f.client_timestamp,
                    serial_port: f.serial_port, connection_status: 'online'
                }));
                const result = await Promise.race([ackP, sleep(10000).then(() => 'timeout|')]);
                this.acks.delete(f.sequence_id);
                this.inFlight.delete(f.sequence_id);
                if (result === 'timeout|' || result.startsWith('error|') || result.startsWith('nack|')) break;
                if (result.startsWith('ok|') || result.startsWith('duplicate|') || result.startsWith('rejected|')) this.cacheRemove(f.sequence_id);
            } catch (_) {
                this.inFlight.delete(f.sequence_id);
                break;
            }
        }
    }

    async sendStatus() {
        if (!this.connected) return;
        const list = [];
        for (const li of this.config.local_instances) {
            const r = this.runners.get(li.instance_id);
            const b = this.bindings.get(li.instance_id);
            list.push({
                instance_id: li.instance_id,
                port_name: li.port_name || (b && b.port_name) || '',
                params: li.params || {},
                enabled: li.enabled !== false,
                status: r ? r.status : (b && b.enabled && b.ingest_ready ? 'starting' : 'unbound'),
                last_error: r ? r.lastError : '',
                frames_received: r ? r.framesReceived : 0,
                bytes_received: r ? r.bytesReceived : 0,
                reconnects: r ? r.reconnects : 0,
                buffer_count: this.cache.length,
                connected_at: r ? r.connectedAt : undefined,
                last_data_at: r ? r.lastDataAt : undefined
            });
        }
        await this.sendText(JSON.stringify({
            type: 'status', config_version: this.configVersion, client_version: VERSION,
            os: process.platform === 'win32' ? 'windows' : 'linux', hostname: os.hostname(), serial_instances: list
        }));
    }

    printStatus() {
        console.log('客户端: ' + (this.config.client_no || '未注册') + ' / ' + this.config.client_name + ' | 服务端: ' + this.config.server_url);
        console.log('连接状态: ' + this.wsStatus + (this.lastError ? ' | ' + this.lastError : '') + ' | 配置版本: ' + this.configVersion);
        if (!this.config.local_instances.length) { console.log('本地串口: 未配置（输入 add 添加）'); return; }
        for (const li of this.config.local_instances) {
            const r = this.runners.get(li.instance_id);
            const b = this.bindings.get(li.instance_id);
            console.log('  - ' + li.instance_id + ' | ' + li.port_name + ' | ' + (li.params ? li.params.baud_rate : '') +
                ' | ' + (r ? r.status + (r.lastError ? ' (' + r.lastError + ')' : '') : '等待绑定/未采集') +
                ' | 设备: ' + (b && b.device_no ? b.device_no : '未绑定'));
        }
    }
}

class SerialRunner {
    constructor(client, li, binding, key) {
        this.client = client; this.li = li; this.binding = binding; this.key = key;
        this.status = 'connecting'; this.lastError = ''; this.framesReceived = 0; this.bytesReceived = 0; this.reconnects = 0;
        this.connectedAt = ''; this.lastDataAt = ''; this.port = null; this.stopped = false; this.framer = null;
    }

    start() {
        this.run().catch((e) => { this.status = 'error'; this.lastError = e.message; });
    }

    stop() {
        this.stopped = true;
        try { if (this.port) this.port.close(); } catch (_) {}
    }

    async run() {
        const p = Object.assign({}, this.binding.params || this.li.params || {});
        const portName = this.binding.port_name || this.li.port_name;
        let backoff = Math.max(Number(p.reconnect_interval_ms) || 5000, 500);
        while (!this.stopped) {
            try {
                const stopBits = Number(p.stop_bits) === 1.5 ? 1.5 : (Number(p.stop_bits) === 2 ? 2 : 1);
                if (stopBits === 1.5) throw new Error('当前平台不支持 1.5 停止位');
                const opts = {
                    path: portName, baudRate: Number(p.baud_rate) || 9600, dataBits: Number(p.data_bits) || 8,
                    stopBits, parity: String(p.parity || 'none'),
                    rtscts: ['rts_cts', 'hardware'].includes(String(p.flow_control || 'none')),
                    xon: ['xon_xoff', 'software'].includes(String(p.flow_control || 'none')),
                    xoff: ['xon_xoff', 'software'].includes(String(p.flow_control || 'none')),
                    autoOpen: false
                };
                const sp = new SerialPort(opts);
                this.port = sp;
                await new Promise((resolve, reject) => sp.open((err) => err ? reject(err) : resolve()));
                if (this.stopped) { try { sp.close(); } catch (_) {} return; }
                this.status = 'connected'; this.lastError = ''; this.connectedAt = nowIso(); backoff = Math.max(Number(p.reconnect_interval_ms) || 5000, 500);
                log('[' + this.li.instance_id + '] 串口已打开 ' + portName + ' @ ' + (p.baud_rate || 9600));
                this.framer = new FrameSplitter(this.binding.parser.frame);
                await new Promise((resolve) => {
                    sp.on('data', (chunk) => {
                        this.bytesReceived += chunk.length;
                        const frames = this.framer.feed(chunk);
                        for (const f of frames) {
                            this.framesReceived += 1; this.lastDataAt = nowIso();
                            this.client.onFrame(this.li, this.binding, f);
                        }
                    });
                    const onGone = (err) => {
                        if (this.stopped) { resolve(); return; }
                        const msg = err && err.message ? err.message : '串口断开';
                        this.status = /busy|access denied|拒绝访问|占用/i.test(msg) ? 'port_busy' : (/no such|not found|找不到|不存在/i.test(msg) ? 'port_missing' : 'disconnected');
                        this.lastError = msg;
                        resolve();
                    };
                    sp.on('error', onGone);
                    sp.on('close', () => { if (!this.stopped) onGone(new Error('连接已关闭')); });
                });
                try { if (sp.isOpen) sp.close(); } catch (_) {}
                this.port = null;
            } catch (err) {
                const msg = err && err.message ? err.message : String(err);
                this.status = /busy|access denied|拒绝访问|占用/i.test(msg) ? 'port_busy' : (/no such|not found|找不到|不存在/i.test(msg) ? 'port_missing' : 'error');
                this.lastError = msg;
                log('[' + this.li.instance_id + '] 串口异常 ' + portName + ': ' + msg);
            }
            if (this.stopped || p.auto_reconnect === false) break;
            this.reconnects += 1; this.status = 'reconnecting';
            await sleep(backoff);
            backoff = Math.min(backoff * 2, 60000);
        }
    }
}

async function registerIfNeeded(client) {
    if (!client.config.server_url || !client.config.client_name) return;
    if (client.config.client_no && client.token) return;
    if (!(await client.register())) process.exitCode = 2;
}

async function selfTest() {
    let pass = 0; let fail = 0;
    const check = (name, ok) => { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (ok) pass += 1; else fail += 1; };
    const f = new FrameSplitter({ mode: 'json_stream', max_frame_bytes: 4096 });
    const a = f.feed(Buffer.from('{"a":1},{"b":'));
    const b = f.feed(Buffer.from('2}\r\n'));
    check('json_stream 半包/粘包分帧', a.length === 1 && b.length === 1 && a[0].toString() === '{"a":1}' && b[0].toString() === '{"b":2}');
    const fd = new FrameSplitter({ mode: 'delimiter', delimiter: '\n', max_frame_bytes: 1024 });
    const nd = fd.feed(Buffer.from('$GPGGA,1\r\n$GPRMC,2\npart'));
    check('delimiter 多行分帧', nd.length === 2 && nd[0].toString() === '$GPGGA,1\r');
    const fl = new FrameSplitter({ mode: 'length_field', length_offset: 0, length_bytes: 2, length_endian: 'big', max_frame_bytes: 256 });
    check('length_field 分帧', fl.feed(Buffer.from([0, 4, 1, 2])).length === 1);
    check('非回环 http 拒绝', !!validateServerUrl('http://192.168.1.10:12401'));
    check('回环 http 允许', !validateServerUrl('http://127.0.0.1:12401'));
    console.log('SUMMARY ' + pass + '/' + (pass + fail) + ' pass');
    return fail === 0;
}

async function main() {
    if (hasFlag('--help') || hasFlag('-h')) {
        console.log('AREON RS232 串口客户端（Linux 控制台） ' + VERSION);
        console.log('用法：./areon-serial-client.js [--data-dir 目录] [--server URL] [--name 名称] [--add-instance inst-1=/dev/ttyUSB0=9600]');
        console.log('默认数据目录为脚本所在目录（config.json、credential.token、queue 都在同一文件夹）。');
        console.log('直接运行后按控制台提示操作；命令：status / add / list / test / remove / retry / quit');
        return;
    }
    if (hasFlag('--version') || hasFlag('-V')) { console.log('areon-serial-client ' + VERSION); return; }
    if (hasFlag('--self-test')) { const ok = await selfTest(); if (!ok) process.exitCode = 1; return; }
    const dataDir = argValue('--data-dir') || defaultDataDir();
    const client = new Client(dataDir);
    if (argValue('--server')) client.config.server_url = argValue('--server').trim();
    if (argValue('--name')) client.config.client_name = argValue('--name').trim();
    if (!QUIET) console.log('AREON RS232 串口客户端 ' + VERSION + '  |  数据目录: ' + dataDir);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = (prompt, def) => new Promise((resolve) => rl.question(prompt + (def ? '（默认 ' + def + '）' : '') + '：', (v) => resolve((v || '').trim() || def || '')));
    if (!client.config.server_url) client.config.server_url = await ask('请输入 AREON 服务端地址', 'http://127.0.0.1:12401');
    const err = validateServerUrl(client.config.server_url);
    if (err) { console.log('服务端地址无效：' + err); rl.close(); process.exitCode = 1; return; }
    if (!client.config.client_name) client.config.client_name = await ask('请输入客户端名称', os.hostname());
    for (let i = 0; i < args.length; i += 1) {
        let val = '';
        if (args[i] === '--add-instance' && i + 1 < args.length) val = args[i + 1];
        else if (args[i].startsWith('--add-instance=')) val = args[i].slice('--add-instance='.length);
        if (!val) continue;
        const parts = val.split('=');
        const li = {
            instance_id: parts[0] || 'inst-1', port_name: parts[1] || '', label: parts[1] || '', enabled: true,
            params: { baud_rate: Number(parts[2]) || 9600, data_bits: 8, stop_bits: 1, parity: 'none', flow_control: 'none', receive_timeout_ms: 200, write_timeout_ms: 1000, buffer_limit_bytes: 65536, auto_reconnect: true, reconnect_interval_ms: 5000 }
        };
        const idx = client.config.local_instances.findIndex((x) => x.instance_id === li.instance_id);
        if (idx >= 0) client.config.local_instances[idx] = li; else client.config.local_instances.push(li);
    }
    client.saveConfig();
    await registerIfNeeded(client);
    client.start();
    if (!QUIET) {
        console.log('已启动。命令：status 状态 | add 添加串口 | list 列表/串口 | test 测试串口 | remove 删除串口 | retry 刷新 | quit 退出');
        client.printStatus();
    }
    const testSeconds = Number(argValue('--test-seconds')) || 0;
    if (testSeconds > 0) { await sleep(testSeconds * 1000); client.stop(); rl.close(); return; }
    rl.setPrompt('> ');
    rl.prompt();
    for await (const line of rl) {
        const cmd = line.trim().toLowerCase();
        if (cmd === 'quit' || cmd === 'exit') break;
        if (cmd === 'status' || cmd === 's') client.printStatus();
        else if (cmd === 'add' || cmd === 'edit') {
            const li = {
                instance_id: await ask('串口实例 ID', 'inst-1'), port_name: await ask('串口端口', ''),
                label: await ask('备注名称', 'RS232 设备'), enabled: true, params: {
                    baud_rate: Number(await ask('波特率', '9600')) || 9600, data_bits: Number(await ask('数据位', '8')) || 8,
                    stop_bits: Number(await ask('停止位', '1')) || 1, parity: await ask('校验位 none/even/odd/mark/space', 'none'),
                    flow_control: await ask('流控 none/rts_cts/xon_xoff', 'none'), receive_timeout_ms: Number(await ask('读取超时毫秒', '200')) || 200,
                    write_timeout_ms: 1000, buffer_limit_bytes: 65536, auto_reconnect: true, reconnect_interval_ms: Number(await ask('重连间隔毫秒', '5000')) || 5000
                }
            };
            if (li.instance_id && li.port_name) {
                const idx = client.config.local_instances.findIndex((x) => x.instance_id === li.instance_id);
                if (idx >= 0) client.config.local_instances[idx] = li; else client.config.local_instances.push(li);
                client.saveConfig(); client.syncRunners(); client.sendStatus().catch(() => {});
                console.log('已保存本地串口配置。等待管理员在设备管理 → 现场客户端 绑定正式设备后自动采集。');
            }
        } else if (cmd === 'list' || cmd === 'ports') {
            const ports = await SerialPort.list();
            console.log(ports.length ? '本机串口: ' + ports.map((p) => p.path).join(', ') : '未发现串口');
            client.printStatus();
        } else if (cmd === 'test') {
            const port = await ask('测试串口端口', client.config.local_instances[0] ? client.config.local_instances[0].port_name : '');
            try {
                await new Promise((resolve, reject) => {
                    const sp = new SerialPort({ path: port, baudRate: 9600, autoOpen: false });
                    sp.open((e) => { if (e) reject(e); else sp.close(() => resolve()); });
                });
                console.log('串口 ' + port + ' 可正常打开');
            } catch (e) { console.log('串口测试失败：' + e.message); }
        } else if (cmd === 'remove' || cmd === 'del') {
            const id = await ask('要删除的串口实例 ID', '');
            const before = client.config.local_instances.length;
            client.config.local_instances = client.config.local_instances.filter((x) => x.instance_id !== id);
            if (client.config.local_instances.length !== before) { client.saveConfig(); client.syncRunners(); console.log('已删除本地配置（不删除 AREON 设备档案与历史数据）。'); }
            else console.log('未找到该实例');
        } else if (cmd === 'retry') { client.sendStatus().catch(() => {}); console.log('已请求刷新'); }
        else if (cmd === 'help' || cmd === '?') console.log('命令：status / add / list / test / remove / retry / quit');
        else if (cmd) console.log('未知命令，输入 help 查看命令');
        rl.prompt();
    }
    client.stop();
    rl.close();
}

main().catch((err) => { console.error('启动失败：' + (err && err.message ? err.message : err)); process.exit(1); });
