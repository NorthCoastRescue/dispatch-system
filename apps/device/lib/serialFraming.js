/**
 * RS232 流式分帧（纯逻辑，可单测）：处理分片、多帧粘连、帧头帧尾、固定长度与超时帧。
 *
 * feed(chunk) 返回 { frames: Buffer[], errors: [{ reason, data_hex?, bytes? }] }。
 * errors 中的原始数据不直接丢弃：由调用方写入串口原始数据日志。
 */
'use strict';

const serialParse = require('./serialParse');

const MAX_BUFFER_BYTES = serialParse.LIMITS.maxBufferBytes;
const MAX_ERROR_DATA = 512;

function errorOf(reason, bytes, data) {
    const out = { reason, bytes };
    if (data && data.length) out.data_hex = Buffer.from(data).subarray(0, MAX_ERROR_DATA).toString('hex');
    return out;
}

class FrameSplitter {
    constructor(frameConfig) {
        this.cfg = serialParse.normalizeFrameConfig(frameConfig);
        this.maxFrame = this.cfg.max_frame_bytes || 4096;
        this.mode = this.cfg.mode;
        this.buffer = Buffer.alloc(0);
        if (this.mode === 'delimiter') {
            this.delimiter = this.cfg.delimiter_hex
                ? Buffer.from(this.cfg.delimiter_hex, 'hex')
                : Buffer.from(this.cfg.delimiter || '\n', 'utf8');
        }
        if (this.mode === 'header_footer') {
            this.header = Buffer.from(this.cfg.header_hex, 'hex');
            this.footer = Buffer.from(this.cfg.footer_hex, 'hex');
        }
    }

    feed(chunk) {
        const frames = [];
        const errors = [];
        if (!chunk || !chunk.length) return { frames, errors };
        if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
        if (this.buffer.length > MAX_BUFFER_BYTES) {
            errors.push(errorOf('buffer_exceeded', this.buffer.length, this.buffer.subarray(0, this.maxFrame)));
            this.buffer = Buffer.alloc(0);
            return { frames, errors };
        }
        if (this.mode === 'timeout') {
            if (this.buffer.length > this.maxFrame) {
                errors.push(errorOf('frame_too_large', this.buffer.length, this.buffer.subarray(0, this.maxFrame)));
                this.buffer = Buffer.alloc(0);
            }
            return { frames, errors };
        }
        if (this.mode === 'json_stream') {
            while (this.buffer.length) {
                while (this.buffer.length && [9, 10, 13, 32].indexOf(this.buffer[0]) !== -1) {
                    this.buffer = this.buffer.subarray(1);
                }
                if (!this.buffer.length) break;
                const first = this.buffer[0];
                if (first !== 0x7B && first !== 0x5B) {
                    let nextIdx = -1;
                    for (let i = 0; i < this.buffer.length; i += 1) {
                        if (this.buffer[i] === 0x7B || this.buffer[i] === 0x5B) { nextIdx = i; break; }
                    }
                    if (nextIdx === -1) {
                        errors.push(errorOf('invalid_frame', this.buffer.length, this.buffer.subarray(0, MAX_ERROR_DATA)));
                        this.buffer = Buffer.alloc(0);
                        break;
                    }
                    const drop = this.buffer.subarray(0, nextIdx);
                    errors.push(errorOf('noise_discarded', drop.length, drop.subarray(0, MAX_ERROR_DATA)));
                    this.buffer = this.buffer.subarray(nextIdx);
                    continue;
                }
                let depth = 0;
                let inString = false;
                let escaped = false;
                let endIdx = -1;
                for (let i = 0; i < this.buffer.length; i += 1) {
                    const b = this.buffer[i];
                    if (inString) {
                        if (escaped) escaped = false;
                        else if (b === 0x5C) escaped = true;
                        else if (b === 0x22) inString = false;
                        continue;
                    }
                    if (b === 0x22) { inString = true; continue; }
                    if (b === 0x7B || b === 0x5B) depth += 1;
                    else if (b === 0x7D || b === 0x5D) {
                        depth -= 1;
                        if (depth === 0) { endIdx = i; break; }
                    }
                }
                if (endIdx === -1) {
                    if (this.buffer.length > this.maxFrame) {
                        errors.push(errorOf('frame_too_large', this.buffer.length, this.buffer.subarray(0, this.maxFrame)));
                        this.buffer = Buffer.alloc(0);
                    }
                    break;
                }
                const frame = this.buffer.subarray(0, endIdx + 1);
                this.buffer = this.buffer.subarray(endIdx + 1);
                if (frame.length > this.maxFrame) {
                    errors.push(errorOf('frame_too_large', frame.length, frame.subarray(0, this.maxFrame)));
                } else {
                    frames.push(Buffer.from(frame));
                }
            }
            return { frames, errors };
        }
        if (this.mode === 'length_field') {
            const off = this.cfg.length_offset || 0;
            const lenBytes = this.cfg.length_bytes || 2;
            const need = off + lenBytes;
            while (this.buffer.length >= need) {
                let total = 0;
                if (lenBytes === 1) total = this.buffer[off];
                else if (lenBytes === 2) {
                    total = this.cfg.length_endian === 'big' ? this.buffer.readUInt16BE(off) : this.buffer.readUInt16LE(off);
                } else {
                    total = this.cfg.length_endian === 'big' ? this.buffer.readUInt32BE(off) : this.buffer.readUInt32LE(off);
                }
                if (!Number.isInteger(total) || total < need || total > this.maxFrame) {
                    errors.push(errorOf('invalid_frame', this.buffer.length, this.buffer.subarray(0, Math.min(this.buffer.length, MAX_ERROR_DATA))));
                    this.buffer = this.buffer.subarray(1);
                    continue;
                }
                if (this.buffer.length < total) break;
                frames.push(Buffer.from(this.buffer.subarray(0, total)));
                this.buffer = this.buffer.subarray(total);
            }
            return { frames, errors };
        }
        if (this.mode === 'fixed') {
            const len = this.cfg.length || 0;
            while (len > 0 && this.buffer.length >= len) {
                frames.push(Buffer.from(this.buffer.subarray(0, len)));
                this.buffer = this.buffer.subarray(len);
            }
            return { frames, errors };
        }
        if (this.mode === 'delimiter') {
            const delim = this.delimiter;
            while (delim.length && this.buffer.length) {
                const idx = this.buffer.indexOf(delim);
                if (idx === -1) break;
                const include = this.cfg.include_delimiter === true;
                const frame = include ? this.buffer.subarray(0, idx + delim.length) : this.buffer.subarray(0, idx);
                this.buffer = this.buffer.subarray(idx + delim.length);
                if (frame.length > this.maxFrame) {
                    errors.push(errorOf('frame_too_large', frame.length, frame.subarray(0, this.maxFrame)));
                } else if (frame.length > 0) {
                    frames.push(Buffer.from(frame));
                }
            }
            if (this.buffer.length > this.maxFrame) {
                errors.push(errorOf('frame_too_large', this.buffer.length, this.buffer.subarray(0, this.maxFrame)));
                const keep = Math.max(delim.length - 1, 0);
                this.buffer = keep ? this.buffer.subarray(this.buffer.length - keep) : Buffer.alloc(0);
            }
            return { frames, errors };
        }
        if (this.mode === 'header_footer') {
            const header = this.header;
            const footer = this.footer;
            const overlap = Math.max(header.length - 1, 0);
            while (header.length && footer.length && this.buffer.length) {
                const start = this.buffer.indexOf(header);
                if (start === -1) {
                    if (this.buffer.length > overlap) {
                        const drop = overlap ? this.buffer.subarray(0, this.buffer.length - overlap) : this.buffer;
                        if (drop.length) errors.push(errorOf('noise_discarded', drop.length, drop.subarray(0, MAX_ERROR_DATA)));
                        this.buffer = overlap ? this.buffer.subarray(this.buffer.length - overlap) : Buffer.alloc(0);
                    }
                    break;
                }
                if (start > 0) {
                    const drop = this.buffer.subarray(0, start);
                    errors.push(errorOf('noise_discarded', drop.length, drop.subarray(0, MAX_ERROR_DATA)));
                    this.buffer = this.buffer.subarray(start);
                }
                const end = this.buffer.indexOf(footer, header.length);
                if (end === -1) {
                    if (this.buffer.length > this.maxFrame + footer.length) {
                        errors.push(errorOf('frame_too_large', this.buffer.length, this.buffer.subarray(0, this.maxFrame)));
                        this.buffer = this.buffer.subarray(header.length);
                        continue;
                    }
                    break;
                }
                const total = end + footer.length;
                const frame = this.buffer.subarray(0, total);
                this.buffer = this.buffer.subarray(total);
                if (frame.length > this.maxFrame) {
                    errors.push(errorOf('frame_too_large', frame.length, frame.subarray(0, this.maxFrame)));
                } else {
                    frames.push(Buffer.from(frame));
                }
            }
            return { frames, errors };
        }
        return { frames, errors };
    }

    /** 超时模式把当前缓冲区作为一帧；其他模式返回剩余字节（不完整帧）。 */
    flush() {
        const frames = [];
        const errors = [];
        if (!this.buffer.length) return { frames, errors };
        if (this.mode === 'timeout') {
            if (this.buffer.length > this.maxFrame) {
                errors.push(errorOf('frame_too_large', this.buffer.length, this.buffer.subarray(0, this.maxFrame)));
            } else {
                frames.push(Buffer.from(this.buffer));
            }
        } else if (this.mode === 'fixed' || this.mode === 'header_footer'
            || this.mode === 'length_field' || this.mode === 'json_stream') {
            const data = this.buffer;
            if (data.length) errors.push(errorOf('incomplete_frame', data.length, data.subarray(0, this.maxFrame)));
        } else if (this.buffer.length) {
            // delimiter：末尾无分隔符的残余数据
            errors.push(errorOf('incomplete_frame', this.buffer.length, this.buffer.subarray(0, this.maxFrame)));
        }
        this.buffer = Buffer.alloc(0);
        return { frames, errors };
    }

    pendingBytes() {
        return this.buffer.length;
    }
}

module.exports = { FrameSplitter, MAX_BUFFER_BYTES };
