/**
 * GB28181 PS/PES 重组与 H.264 提取。
 *
 * 输入：RTP 负载（已去 RTP 头）。输出：AVCC 格式视频访问单元与 SPS/PPS 初始化信息。
 * shortcut: 一个 PES 视为一帧；跨 PES 的帧切分依赖 PS/PES 起始码，未实现 B 帧重排。
 */
'use strict';

const MAX_BUFFER = 4 * 1024 * 1024;
const PS_IDS = new Set([0xba, 0xbb, 0xbc, 0xbd]);
const VIDEO_IDS = (id) => id >= 0xe0 && id <= 0xef;
const AUDIO_IDS = (id) => id >= 0xc0 && id <= 0xdf;

/** 查找 PS 层起始码（流 ID >= 0xB9），避免把 H.264 NAL 起始码误判为 PES。 */
function findPsStart(buf, from) {
    for (let i = Math.max(0, from || 0); i + 3 < buf.length; i++) {
        if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1 && buf[i + 3] >= 0xb9) return i;
    }
    return -1;
}

function readPts(pes) {
    if (pes.length < 14 || !(pes[7] & 0x80)) return null;
    const b = pes.subarray(9, 14);
    return ((b[0] >> 1) & 0x07) * 1073741824
        + (b[1] << 22) + ((b[2] >> 1) << 15) + (b[3] << 7) + (b[4] >> 1);
}

/** ES 是否以 AUD（访问单元分隔符，NAL type 9）开头，用于识别新的一帧开始。 */
function startsWithAud(es) {
    if (!es || es.length < 5) return false;
    for (let k = 0; k < 4 && k + 4 <= es.length; k++) {
        if (es[k] === 0 && es[k + 1] === 0 && es[k + 2] === 1) return (es[k + 3] & 0x1f) === 9;
        if (es[k] !== 0) return false;
    }
    return false;
}

/** ES 首 NAL 是否为 first_mb_in_slice=0 的片（H.264 帧首片），用于无 PTS/AUD 时识别新帧。 */
function startsWithFirstSlice(es) {
    if (!es || es.length < 6) return false;
    for (let k = 0; k < 4 && k + 5 <= es.length; k++) {
        if (es[k] === 0 && es[k + 1] === 0 && es[k + 2] === 1) {
            const type = es[k + 3] & 0x1f;
            if (type !== 1 && type !== 5) return false;
            // ue(v) 中 first_mb_in_slice=0 编码为比特 1，非 0 以比特 0 开头
            return (es[k + 4] & 0x80) !== 0;
        }
        if (es[k] !== 0) return false;
    }
    return false;
}

function readNals(es) {
    const nals = [];
    for (let i = 0; i + 3 < es.length; i++) {
        if (es[i] !== 0 || es[i + 1] !== 0 || es[i + 2] !== 1) continue;
        let start = i + 3;
        let end = es.length;
        for (let j = start + 1; j + 2 < es.length; j++) {
            if (es[j] === 0 && es[j + 1] === 0 && es[j + 2] === 1) { end = j; break; }
        }
        let tail = end;
        while (tail > start && es[tail - 1] === 0) tail--;
        if (tail > start) nals.push(es.subarray(start, tail));
        i = end - 1;
    }
    return nals;
}

function buildAvcC(sps, pps) {
    const parts = [Buffer.from([1, sps[1], sps[2], sps[3], 0xff, 0xe1])];
    const spsLen = Buffer.alloc(2);
    spsLen.writeUInt16BE(sps.length, 0);
    parts.push(spsLen, sps, Buffer.from([1]));
    const ppsLen = Buffer.alloc(2);
    ppsLen.writeUInt16BE(pps.length, 0);
    parts.push(ppsLen, pps);
    return Buffer.concat(parts);
}

function codecString(sps) {
    const hex = (n) => (n < 16 ? '0' : '') + n.toString(16);
    return 'avc1.' + hex(sps[1]).toUpperCase() + hex(sps[2]).toUpperCase() + hex(sps[3]).toUpperCase();
}

class PsPesParser {
    constructor() {
        this.buffer = Buffer.alloc(0);
        this.sps = null;
        this.pps = null;
        this.lastPts = null;
        this.lastTs = null;
        this.pending = null;
        this.pendingPts = null;
        this.samples = [];
        this.stats = {
            ps_packets: 0,
            pes_packets: 0,
            frames: 0,
            keyframes: 0,
            resync: 0
        };
    }

    get init() {
        if (!this.sps || !this.pps) return null;
        return { codec: codecString(this.sps), description: buildAvcC(this.sps, this.pps) };
    }

    /** 丢包后调用：丢弃不完整 PS 数据，等待下一个 PS 包。 */
    reset() {
        this.buffer = Buffer.alloc(0);
        this.pending = null;
        this.pendingPts = null;
        this.stats.resync++;
    }

    push(payload) {
        this.buffer = Buffer.concat([this.buffer, payload]);
        if (this.buffer.length > MAX_BUFFER) this.reset();

        while (this.buffer.length >= 4) {
            if (!(this.buffer[0] === 0 && this.buffer[1] === 0 && this.buffer[2] === 1)) {
                const at = findPsStart(this.buffer, 0);
                if (at < 0) {
                    this.buffer = this.buffer.subarray(Math.max(0, this.buffer.length - 3));
                    break;
                }
                this.buffer = this.buffer.subarray(at);
                this.stats.resync++;
            }
            const id = this.buffer[3];
            if (id === 0xba) {
                if (this.buffer.length < 14) break;
                const stuffing = this.buffer[13] & 0x07;
                const total = 14 + stuffing;
                if (this.buffer.length < total) break;
                this.stats.ps_packets++;
                this.buffer = this.buffer.subarray(total);
                continue;
            }
            if (this.buffer.length < 6) break;
            const len = this.buffer.readUInt16BE(4);
            const bounded = len > 0;
            if (bounded) {
                const total = 6 + len;
                if (this.buffer.length < total) break;
                this.consume(this.buffer.subarray(0, total), id);
                this.buffer = this.buffer.subarray(total);
                continue;
            }
            // 无界 PES（常见于视频）：到下一个 PS 层起始码为止
            const next = findPsStart(this.buffer, 6);
            if (next < 0) break;
            if (next > 6) this.consume(this.buffer.subarray(0, next), id);
            this.buffer = this.buffer.subarray(next);
        }
        const out = this.samples;
        this.samples = [];
        return out;
    }

    consume(pes, id) {
        if (!VIDEO_IDS(id)) return; // 音频/私有流本阶段不处理
        this.stats.pes_packets++;
        const headerLen = pes.length > 8 ? pes[8] : 0;
        const start = 9 + headerLen;
        if (start >= pes.length) return;
        const es = pes.subarray(start);
        const pts = readPts(pes);
        // 大帧（如 >64KB 的 IDR）会被 PS 复用器拆成多个 PES：只有首个 PES 带 PTS/DTS，
        // 后续 PES 仅承载同一帧的剩余 NAL。按“带 PTS / 以 AUD 开头 / 首片 first_mb=0”切分帧，避免把一帧拆散。
        const newPicture = pts != null || startsWithAud(es) || startsWithFirstSlice(es);
        if (this.pending && newPicture) this.flushPending();
        if (!this.pending) this.pendingPts = pts;
        this.pending = this.pending ? Buffer.concat([this.pending, es]) : Buffer.from(es);
        if (this.pending.length > MAX_BUFFER) {
            this.pending = null;
            this.pendingPts = null;
        }
    }

    flushPending() {
        const es = this.pending;
        const pts = this.pendingPts;
        this.pending = null;
        this.pendingPts = null;
        if (!es || !es.length) return;
        const nals = readNals(es);
        if (!nals.length) return;
        const out = [];
        let key = false;
        for (const nal of nals) {
            const type = nal[0] & 0x1f;
            if (type === 7) this.sps = Buffer.from(nal);
            else if (type === 8) this.pps = Buffer.from(nal);
            else {
                if (type === 5) key = true;
                const head = Buffer.alloc(4);
                head.writeUInt32BE(nal.length, 0);
                out.push(head, nal);
            }
        }
        if (!out.length) return;
        const ts = pts != null ? Math.round(pts * 1000 / 90) : (this.lastTs == null ? 0 : this.lastTs + 40000);
        const delta = this.lastTs != null && ts > this.lastTs ? ts - this.lastTs : 40000;
        this.lastPts = pts;
        this.lastTs = ts;
        this.stats.frames++;
        if (key) this.stats.keyframes++;
        this.samples.push({
            data: Buffer.concat(out),
            timestamp: ts,
            duration: Math.min(Math.max(delta, 1), 100000),
            key,
            pts
        });
    }
}

module.exports = {
    PsPesParser,
    buildAvcC,
    codecString,
    readNals,
    findPsStart
};
