/**
 * RS232 声明式串口解析配置（不执行脚本/表达式）。
 *
 * - 帧配置：delimiter / fixed / header_footer / timeout
 * - payload_format：binary / text / hex（十六进制文本）
 * - 字段提取：offset+length 或 text 分隔符 split；支持字节序、符号位、数值类型、比例/偏移换算
 * - 校验：sum8 / xor8 / crc16_modbus / crc16_ccitt_false
 *
 * 所有偏移与长度均相对于完整帧字节（含帧头/帧尾/分隔符）。
 */
'use strict';

const ENCODINGS = ['utf8', 'ascii', 'latin1'];
const PAYLOAD_FORMATS = ['binary', 'text', 'hex'];
const FRAME_MODES = ['delimiter', 'fixed', 'header_footer', 'timeout', 'length_field', 'json_stream'];
const ENDIANS = ['big', 'little'];
const NUMBER_FORMATS = ['int', 'float32', 'float64'];
const CHECKSUM_TYPES = ['sum8', 'xor8', 'crc16_modbus', 'crc16_ccitt_false'];
const LIMITS = {
    maxFrameBytes: 32768,
    maxBufferBytes: 131072,
    maxChecksumOffset: 32768,
    maxFields: 100
};
const RESERVED_KEYS = ['__proto__', 'prototype', 'constructor'];

function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function isHexText(text) {
    return typeof text === 'string' && text.length > 0 && text.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(text);
}

function parseHexBytes(text, maxBytes) {
    if (typeof text !== 'string') return null;
    const clean = text.replace(/[\s:-]/g, '');
    if (!isHexText(clean)) return null;
    const bytes = clean.length / 2;
    if (maxBytes && bytes > maxBytes) return null;
    return { hex: clean.toLowerCase(), buffer: Buffer.from(clean, 'hex'), bytes };
}

function defaultFrameConfig() {
    return {
        mode: 'delimiter',
        delimiter: '\n',
        delimiter_hex: '',
        header_hex: '',
        footer_hex: '',
        length: 0,
        max_frame_bytes: 4096,
        include_delimiter: false
    };
}

function normalizeFrameConfig(cfg) {
    const c = isPlainObject(cfg) ? cfg : {};
    const mode = FRAME_MODES.indexOf(String(c.mode || '')) !== -1 ? String(c.mode) : 'delimiter';
    const max = Number(c.max_frame_bytes);
    const out = {
        mode,
        max_frame_bytes: Number.isInteger(max) && max >= 1 && max <= LIMITS.maxFrameBytes ? max : 4096,
        include_delimiter: c.include_delimiter === true
    };
    if (mode === 'delimiter') {
        if (typeof c.delimiter_hex === 'string' && c.delimiter_hex.trim()) {
            const parsed = parseHexBytes(c.delimiter_hex, 16);
            out.delimiter_hex = parsed ? parsed.hex : '';
            out.delimiter = '';
        } else {
            out.delimiter = typeof c.delimiter === 'string' ? c.delimiter.slice(0, 32) : '\n';
            out.delimiter_hex = '';
        }
    }
    if (mode === 'fixed') out.length = Number.isInteger(Number(c.length)) ? Number(c.length) : 0;
    if (mode === 'header_footer') {
        const h = parseHexBytes(String(c.header_hex || ''), 16);
        const f = parseHexBytes(String(c.footer_hex || ''), 16);
        out.header_hex = h ? h.hex : '';
        out.footer_hex = f ? f.hex : '';
    }
    if (mode === 'length_field') {
        const off = Number(c.length_offset);
        const bytes = Number(c.length_bytes);
        out.length_offset = Number.isInteger(off) && off >= 0 ? off : 0;
        out.length_bytes = [1, 2, 4].indexOf(bytes) !== -1 ? bytes : 2;
        out.length_endian = String(c.length_endian || '') === 'big' ? 'big' : 'little';
    }
    return out;
}

function validateFrameConfig(cfg, label, errors) {
    if (!isPlainObject(cfg)) {
        errors.push(label + ' 必须是对象');
        return null;
    }
    const allowed = {
        mode: 1, delimiter: 1, delimiter_hex: 1, header_hex: 1, footer_hex: 1,
        length: 1, max_frame_bytes: 1, include_delimiter: 1,
        length_offset: 1, length_bytes: 1, length_endian: 1
    };
    Object.keys(cfg).forEach((k) => {
        if (!allowed[k]) errors.push(label + ' 存在未知配置项: ' + k);
    });
    const mode = String(cfg.mode || 'delimiter');
    if (FRAME_MODES.indexOf(mode) === -1) {
        errors.push(label + '.mode 无效: ' + mode);
        return null;
    }
    if (hasOwn(cfg, 'include_delimiter') && typeof cfg.include_delimiter !== 'boolean') {
        errors.push(label + '.include_delimiter 必须是布尔值');
    }
    let max = 4096;
    if (hasOwn(cfg, 'max_frame_bytes')) {
        max = Number(cfg.max_frame_bytes);
        if (!Number.isInteger(max) || max < 1 || max > LIMITS.maxFrameBytes) {
            errors.push(label + '.max_frame_bytes 必须是 1~' + LIMITS.maxFrameBytes + ' 的整数');
            max = 4096;
        }
    }
    if (mode === 'delimiter') {
        const hasText = hasOwn(cfg, 'delimiter') && cfg.delimiter !== '';
        const hasHex = hasOwn(cfg, 'delimiter_hex') && cfg.delimiter_hex !== '';
        if (!hasText && !hasHex) errors.push(label + ' 分隔符模式需要 delimiter 或 delimiter_hex');
        if (hasText && hasHex) errors.push(label + ' delimiter 与 delimiter_hex 只能配置一个');
        if (hasText) {
            if (typeof cfg.delimiter !== 'string' || Buffer.byteLength(cfg.delimiter, 'utf8') > 32) {
                errors.push(label + '.delimiter 必须是不超过 32 字节的字符串');
            }
        }
        if (hasHex && !parseHexBytes(String(cfg.delimiter_hex), 16)) {
            errors.push(label + '.delimiter_hex 必须是 1~16 字节的十六进制字符串');
        }
    } else if (mode === 'fixed') {
        const len = Number(cfg.length);
        if (!Number.isInteger(len) || len < 1 || len > LIMITS.maxFrameBytes) {
            errors.push(label + '.length 必须是 1~' + LIMITS.maxFrameBytes + ' 的整数');
        } else if (len > max) {
            errors.push(label + '.length 不能大于 max_frame_bytes');
        }
    } else if (mode === 'header_footer') {
        const h = parseHexBytes(String(cfg.header_hex || ''), 16);
        const f = parseHexBytes(String(cfg.footer_hex || ''), 16);
        if (!h || h.bytes < 1) errors.push(label + '.header_hex 必须是 1~16 字节的十六进制字符串');
        if (!f || f.bytes < 1) errors.push(label + '.footer_hex 必须是 1~16 字节的十六进制字符串');
        if (h && f && h.bytes + f.bytes > max) {
            errors.push(label + ' 帧头与帧尾长度不能超过 max_frame_bytes');
        }
    } else if (mode === 'length_field') {
        const off = hasOwn(cfg, 'length_offset') ? Number(cfg.length_offset) : 0;
        if (!Number.isInteger(off) || off < 0 || off > LIMITS.maxFrameBytes) {
            errors.push(label + '.length_offset 必须是非负整数');
        }
        const bytes = hasOwn(cfg, 'length_bytes') ? Number(cfg.length_bytes) : 2;
        if ([1, 2, 4].indexOf(bytes) === -1) {
            errors.push(label + '.length_bytes 只能是 1、2 或 4');
        }
        if (hasOwn(cfg, 'length_endian') && ['big', 'little'].indexOf(String(cfg.length_endian)) === -1) {
            errors.push(label + '.length_endian 只能是 big 或 little');
        }
        if (Number.isInteger(off) && [1, 2, 4].indexOf(bytes) !== -1 && off + bytes > max) {
            errors.push(label + ' length_offset+length_bytes 不能超过 max_frame_bytes');
        }
    }
    return normalizeFrameConfig(cfg);
}

function validateChecksumConfig(cfg, label, errors) {
    if (!isPlainObject(cfg)) {
        errors.push(label + ' 必须是对象');
        return null;
    }
    const errorStart = errors.length;
    const allowed = { type: 1, offset: 1, length: 1, range_start: 1, range_end: 1, endian: 1 };
    Object.keys(cfg).forEach((k) => {
        if (!allowed[k]) errors.push(label + ' 存在未知配置项: ' + k);
    });
    const type = String(cfg.type || '');
    if (CHECKSUM_TYPES.indexOf(type) === -1) {
        errors.push(label + '.type 无效: ' + type);
    }
    const offset = Number(cfg.offset);
    if (!Number.isInteger(offset) || offset < 0 || offset > LIMITS.maxChecksumOffset) {
        errors.push(label + '.offset 必须是非负整数');
    }
    const defaultLen = type === 'crc16_modbus' || type === 'crc16_ccitt_false' ? 2 : 1;
    const length = hasOwn(cfg, 'length') ? Number(cfg.length) : defaultLen;
    if (length !== defaultLen) {
        errors.push(label + '.length 与校验类型不匹配，应为 ' + defaultLen);
    }
    const rangeStart = hasOwn(cfg, 'range_start') ? Number(cfg.range_start) : 0;
    if (!Number.isInteger(rangeStart) || rangeStart < 0 || rangeStart > LIMITS.maxFrameBytes) {
        errors.push(label + '.range_start 必须是非负整数');
    }
    let rangeEnd = null;
    if (hasOwn(cfg, 'range_end')) {
        rangeEnd = Number(cfg.range_end);
        if (!Number.isInteger(rangeEnd) || rangeEnd < 0 || rangeEnd > LIMITS.maxFrameBytes) {
            errors.push(label + '.range_end 必须是非负整数');
        } else if (Number.isInteger(rangeStart) && rangeEnd < rangeStart) {
            errors.push(label + '.range_end 不能小于 range_start');
        }
    }
    if (hasOwn(cfg, 'endian') && ENDIANS.indexOf(String(cfg.endian)) === -1) {
        errors.push(label + '.endian 只能是 big 或 little');
    }
    if (errors.length > errorStart) return null;
    return {
        type,
        offset: Number.isInteger(offset) ? offset : 0,
        length: Number.isInteger(length) ? length : defaultLen,
        range_start: rangeStart,
        range_end: rangeEnd,
        endian: hasOwn(cfg, 'endian') ? String(cfg.endian)
            : (type === 'crc16_ccitt_false' ? 'big' : 'little')
    };
}

function validateSerialSchema(schema, errors) {
    const allowed = { payload_format: 1, encoding: 1, frame: 1, checksum: 1, fields: 1, required_metrics: 1 };
    Object.keys(schema).forEach((k) => {
        if (!allowed[k]) errors.push('serial schema 存在未知配置项: ' + k);
    });
    if (hasOwn(schema, 'payload_format') && PAYLOAD_FORMATS.indexOf(String(schema.payload_format)) === -1) {
        errors.push('schema.payload_format 只能是 binary、text 或 hex');
    }
    if (hasOwn(schema, 'encoding') && ENCODINGS.indexOf(String(schema.encoding)) === -1) {
        errors.push('schema.encoding 只能是 utf8、ascii 或 latin1');
    }
    if (hasOwn(schema, 'frame') && schema.frame !== null) {
        validateFrameConfig(schema.frame, 'schema.frame', errors);
    }
    if (hasOwn(schema, 'checksum') && schema.checksum !== null) {
        validateChecksumConfig(schema.checksum, 'schema.checksum', errors);
    }
    if (!isPlainObject(schema.fields)) {
        errors.push('serial schema.fields 必须是对象');
        return;
    }
    const fieldKeys = Object.keys(schema.fields);
    if (!fieldKeys.length) errors.push('serial schema.fields 不能为空');
    if (fieldKeys.length > LIMITS.maxFields) errors.push('schema.fields 数量超过限制');
    const payloadFormat = PAYLOAD_FORMATS.indexOf(String(schema.payload_format)) !== -1
        ? String(schema.payload_format) : 'binary';
    fieldKeys.forEach((key) => {
        const label = 'schema.fields.' + key;
        const def = schema.fields[key];
        if (!isPlainObject(def)) {
            errors.push(label + ' 必须是对象');
            return;
        }
        if (RESERVED_KEYS.indexOf(key) !== -1) errors.push(label + ' 使用禁止字段名');
        const type = def.type;
        if (['string', 'number', 'integer', 'boolean', 'datetime'].indexOf(type) === -1) {
            errors.push(label + '.type 无效: ' + type);
        }
        const hasSplit = hasOwn(def, 'split') && def.split !== null;
        const hasOffset = hasOwn(def, 'offset') || hasOwn(def, 'length');
        if (hasSplit) {
            if (payloadFormat !== 'text') errors.push(label + '.split 仅适用于 payload_format=text');
            if (hasOffset) errors.push(label + ' split 与 offset/length 不能同时配置');
            if (!isPlainObject(def.split)) {
                errors.push(label + '.split 必须是对象');
            } else {
                Object.keys(def.split).forEach((k) => {
                    if (['delimiter', 'index'].indexOf(k) === -1) errors.push(label + '.split 存在未知配置项: ' + k);
                });
                if (typeof def.split.delimiter !== 'string' || !def.split.delimiter || def.split.delimiter.length > 32) {
                    errors.push(label + '.split.delimiter 必须是非空字符串（最长 32）');
                }
                const idx = Number(def.split.index);
                if (!Number.isInteger(idx) || idx < 0 || idx > 1000) {
                    errors.push(label + '.split.index 必须是 0~1000 的整数');
                }
            }
        } else {
            const offset = Number(def.offset);
            const length = Number(def.length);
            if (!Number.isInteger(offset) || offset < 0 || offset > LIMITS.maxFrameBytes) {
                errors.push(label + '.offset 必须是非负整数');
            }
            if (!Number.isInteger(length) || length < 1 || length > LIMITS.maxFrameBytes) {
                errors.push(label + '.length 必须是正整数');
            }
            if (Number.isInteger(offset) && Number.isInteger(length) && offset + length > LIMITS.maxFrameBytes) {
                errors.push(label + ' offset+length 超过帧最大长度');
            }
        }
        if (hasOwn(def, 'endian') && ENDIANS.indexOf(String(def.endian)) === -1) {
            errors.push(label + '.endian 只能是 big 或 little');
        }
        if (hasOwn(def, 'signed') && typeof def.signed !== 'boolean') {
            errors.push(label + '.signed 必须是布尔值');
        }
        if (hasOwn(def, 'number_format') && NUMBER_FORMATS.indexOf(String(def.number_format)) === -1) {
            errors.push(label + '.number_format 只能是 int、float32 或 float64');
        }
        const numeric = type === 'number' || type === 'integer';
        if (hasOwn(def, 'number_format') && !numeric && !(type === 'datetime' || type === 'boolean')) {
            errors.push(label + '.number_format 仅适用于数值/布尔/时间字段');
        }
        if (type === 'integer' && def.number_format && String(def.number_format) !== 'int') {
            errors.push(label + '.type=integer 仅支持 number_format=int');
        }
        if (payloadFormat !== 'text' && (numeric || type === 'boolean' || type === 'datetime')) {
            if (hasOwn(def, 'number_format') || numeric) {
                const fmt = String(def.number_format || 'int');
                const length = Number(def.length);
                if (fmt === 'float32' && length !== 4) errors.push(label + ' float32 长度必须为 4');
                if (fmt === 'float64' && length !== 8) errors.push(label + ' float64 长度必须为 8');
                if (fmt === 'int' && (!Number.isInteger(length) || [1, 2, 4, 8].indexOf(length) === -1)) {
                    errors.push(label + ' int 长度必须为 1、2、4 或 8 字节');
                }
            }
        }
        if (hasOwn(def, 'scale')) {
            const sc = Number(def.scale);
            if (!Number.isFinite(sc) || sc === 0) errors.push(label + '.scale 必须是非零有限数值');
            if (!numeric) errors.push(label + '.scale 仅适用于 number/integer');
        }
        if (hasOwn(def, 'bias')) {
            if (!Number.isFinite(Number(def.bias))) errors.push(label + '.bias 必须是有限数值');
            if (!numeric) errors.push(label + '.bias 仅适用于 number/integer');
        }
        if (hasOwn(def, 'encoding')) {
            if (['utf8', 'ascii', 'latin1', 'hex'].indexOf(String(def.encoding)) === -1) {
                errors.push(label + '.encoding 只能是 utf8、ascii、latin1 或 hex');
            }
            if (type !== 'string') errors.push(label + '.encoding 仅适用于 string 字段');
        }
        if (hasOwn(def, 'trim') && typeof def.trim !== 'boolean') {
            errors.push(label + '.trim 必须是布尔值');
        }
        if (type === 'string' && (payloadFormat === 'binary' || payloadFormat === 'hex')) {
            if (!hasSplit && !(Number.isInteger(Number(def.offset)) && Number.isInteger(Number(def.length)))) {
                errors.push(label + ' 二进制字符串字段需要 offset 与 length');
            }
        }
    });
}

function normalizeSerialFieldDef(def) {
    const d = def || {};
    const out = {
        type: d.type,
        required: d.required === true
    };
    if (hasOwn(d, 'min')) out.min = Number(d.min);
    if (hasOwn(d, 'max')) out.max = Number(d.max);
    if (hasOwn(d, 'enum')) out.enum = d.enum;
    if (isPlainObject(d.split)) {
        out.split = { delimiter: d.split.delimiter, index: Number(d.split.index) || 0 };
    } else {
        out.offset = Number(d.offset) || 0;
        out.length = Number(d.length) || 0;
    }
    if (hasOwn(d, 'endian')) out.endian = String(d.endian);
    if (hasOwn(d, 'signed')) out.signed = d.signed === true;
    if (hasOwn(d, 'number_format')) out.number_format = String(d.number_format);
    if (hasOwn(d, 'scale')) out.scale = Number(d.scale);
    if (hasOwn(d, 'bias')) out.bias = Number(d.bias);
    if (hasOwn(d, 'encoding')) out.encoding = String(d.encoding);
    if (hasOwn(d, 'trim')) out.trim = d.trim !== false;
    return out;
}

function normalizeSerialSchema(schema) {
    const s = schema || {};
    const out = {
        payload_format: PAYLOAD_FORMATS.indexOf(String(s.payload_format)) !== -1 ? String(s.payload_format) : 'binary',
        encoding: ENCODINGS.indexOf(String(s.encoding)) !== -1 ? String(s.encoding) : 'utf8',
        frame: normalizeFrameConfig(s.frame),
        fields: {}
    };
    if (hasOwn(s, 'checksum') && s.checksum !== null) {
        const c = s.checksum;
        const type = String(c.type);
        const defaultLen = type === 'crc16_modbus' || type === 'crc16_ccitt_false' ? 2 : 1;
        out.checksum = {
            type,
            offset: Number(c.offset) || 0,
            length: hasOwn(c, 'length') ? Number(c.length) : defaultLen,
            range_start: hasOwn(c, 'range_start') ? Number(c.range_start) : 0,
            range_end: hasOwn(c, 'range_end') ? Number(c.range_end) : null,
            endian: hasOwn(c, 'endian') ? String(c.endian) : (type === 'crc16_ccitt_false' ? 'big' : 'little')
        };
    }
    if (hasOwn(s, 'required_metrics')) out.required_metrics = s.required_metrics;
    Object.keys(isPlainObject(s.fields) ? s.fields : {}).forEach((key) => {
        out.fields[key] = normalizeSerialFieldDef(s.fields[key]);
    });
    return out;
}

function frameConfigOf(template) {
    const tpl = template || {};
    const schema = isPlainObject(tpl.schema) ? tpl.schema : {};
    if (tpl.format === 'serial') return normalizeFrameConfig(schema.frame);
    if (isPlainObject(schema.serial)) return normalizeFrameConfig(schema.serial);
    return defaultFrameConfig();
}

function crc16Modbus(buf) {
    let crc = 0xFFFF;
    for (const b of buf) {
        crc ^= b;
        for (let i = 0; i < 8; i++) {
            crc = (crc & 1) ? ((crc >> 1) ^ 0xA001) : (crc >> 1);
        }
    }
    return crc & 0xFFFF;
}

function crc16CcittFalse(buf) {
    let crc = 0xFFFF;
    for (const b of buf) {
        crc ^= (b << 8);
        for (let i = 0; i < 8; i++) {
            crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xFFFF) : ((crc << 1) & 0xFFFF);
        }
    }
    return crc & 0xFFFF;
}

function computeChecksum(type, buf) {
    if (type === 'sum8') {
        let sum = 0;
        for (const b of buf) sum = (sum + b) & 0xFF;
        return sum;
    }
    if (type === 'xor8') {
        let x = 0;
        for (const b of buf) x ^= b;
        return x & 0xFF;
    }
    if (type === 'crc16_modbus') return crc16Modbus(buf);
    if (type === 'crc16_ccitt_false') return crc16CcittFalse(buf);
    return null;
}

function verifyChecksum(payload, cfg) {
    if (!cfg) return { ok: true };
    const off = Number(cfg.offset) || 0;
    const len = Number(cfg.length) || 0;
    if (payload.length < off + len) return { ok: false, message: '帧长度不足以包含校验字段' };
    const start = Number(cfg.range_start) || 0;
    let end = cfg.range_end != null ? Number(cfg.range_end) : (off > start ? off : payload.length - len);
    if (end > payload.length) end = payload.length;
    if (end < start) return { ok: false, message: '校验范围无效' };
    const calc = computeChecksum(cfg.type, payload.subarray(start, end));
    if (calc == null) return { ok: false, message: '未知校验类型' };
    const stored = len === 1 ? payload[off]
        : (cfg.endian === 'big' ? payload.readUInt16BE(off) : payload.readUInt16LE(off));
    if (calc !== stored) {
        return { ok: false, message: '校验值不匹配（计算 ' + calc + '，帧内 ' + stored + '）' };
    }
    return { ok: true };
}

function decodePayload(schema, frameBuf) {
    const format = schema.payload_format || 'binary';
    if (format === 'hex') {
        const text = frameBuf.toString('latin1').replace(/\s+/g, '');
        if (!isHexText(text)) return { ok: false, code: 'invalid_hex', message: '十六进制帧内容无效' };
        const payload = Buffer.from(text, 'hex');
        return { ok: true, payload, text: null };
    }
    if (format === 'text') {
        const enc = schema.encoding || 'utf8';
        return { ok: true, payload: frameBuf, text: frameBuf.toString(enc) };
    }
    return { ok: true, payload: frameBuf, text: null };
}

function readNumeric(buf, def) {
    const fmt = String(def.number_format || 'int');
    const signed = def.signed !== false;
    const be = def.endian === 'big';
    if (fmt === 'float32') return be ? buf.readFloatBE(0) : buf.readFloatLE(0);
    if (fmt === 'float64') return be ? buf.readDoubleBE(0) : buf.readDoubleLE(0);
    if (buf.length === 1) return signed ? buf.readInt8(0) : buf.readUInt8(0);
    if (buf.length === 2) return signed ? (be ? buf.readInt16BE(0) : buf.readInt16LE(0)) : (be ? buf.readUInt16BE(0) : buf.readUInt16LE(0));
    if (buf.length === 4) return signed ? (be ? buf.readInt32BE(0) : buf.readInt32LE(0)) : (be ? buf.readUInt32BE(0) : buf.readUInt32LE(0));
    if (buf.length === 8) {
        if (signed) {
            const v = be ? buf.readBigInt64BE(0) : buf.readBigInt64LE(0);
            return Number(v);
        }
        const v = be ? buf.readBigUInt64BE(0) : buf.readBigUInt64LE(0);
        return Number(v);
    }
    return NaN;
}

function parseBoolValue(value) {
    if (typeof value === 'boolean') return { ok: true, value };
    if (value === 1 || value === '1') return { ok: true, value: true };
    if (value === 0 || value === '0') return { ok: true, value: false };
    if (typeof value === 'string') {
        const s = value.trim().toLowerCase();
        if (['true', 'yes', 'on'].indexOf(s) !== -1) return { ok: true, value: true };
        if (['false', 'no', 'off'].indexOf(s) !== -1) return { ok: true, value: false };
    }
    return { ok: false, message: '不是有效布尔值' };
}

function convertTextValue(def, rawText) {
    const text = def.trim === false ? rawText : String(rawText).trim();
    if (def.type === 'string') return { ok: true, value: text };
    if (def.type === 'number' || def.type === 'integer') {
        if (text === '') return { ok: false, message: '不是有效数值' };
        const n = Number(text);
        if (!Number.isFinite(n)) return { ok: false, message: '不是有效数值' };
        const scale = hasOwn(def, 'scale') ? Number(def.scale) : 1;
        const bias = hasOwn(def, 'bias') ? Number(def.bias) : 0;
        let out = n * scale + bias;
        if (scale !== 1 || bias !== 0) out = Math.round(out * 1e9) / 1e9;
        return { ok: true, value: out };
    }
    if (def.type === 'boolean') return parseBoolValue(text);
    if (def.type === 'datetime') return { ok: true, value: text };
    return { ok: false, message: '未知字段类型' };
}

function convertBytesValue(def, buf) {
    const type = def.type;
    if (type === 'string') {
        const enc = String(def.encoding || 'hex');
        let out;
        if (enc === 'hex') out = buf.toString('hex');
        else if (enc === 'ascii') out = buf.toString('ascii');
        else if (enc === 'latin1') out = buf.toString('latin1');
        else out = buf.toString('utf8');
        if (def.trim !== false) {
            out = out.replace(/\0+$/g, '').trim();
        }
        return { ok: true, value: out };
    }
    if (type === 'number' || type === 'integer') {
        const n = readNumeric(buf, def);
        if (!Number.isFinite(n)) return { ok: false, message: '数值字节长度或格式无效' };
        const scale = hasOwn(def, 'scale') ? Number(def.scale) : 1;
        const bias = hasOwn(def, 'bias') ? Number(def.bias) : 0;
        let out = n * scale + bias;
        if (scale !== 1 || bias !== 0) out = Math.round(out * 1e9) / 1e9;
        return { ok: true, value: out };
    }
    if (type === 'boolean') {
        const fmt = String(def.number_format || 'int');
        const n = fmt === 'float32' || fmt === 'float64' ? readNumeric(buf, def) : readNumeric(buf, Object.assign({}, def, { signed: false }));
        if (!Number.isFinite(n)) return { ok: false, message: '布尔字段字节长度无效' };
        return { ok: true, value: n !== 0 };
    }
    if (type === 'datetime') {
        if (def.number_format) {
            const n = readNumeric(buf, def);
            if (!Number.isFinite(n)) return { ok: false, message: '时间字段数值无效' };
            return { ok: true, value: n };
        }
        const enc = String(def.encoding || 'utf8');
        const out = enc === 'ascii' ? buf.toString('ascii') : (enc === 'latin1' ? buf.toString('latin1') : buf.toString('utf8'));
        return { ok: true, value: out.trim() };
    }
    return { ok: false, message: '未知字段类型' };
}

function extractFields(schema, frameBuf) {
    const decoded = decodePayload(schema, frameBuf);
    if (!decoded.ok) return decoded;
    const payload = decoded.payload;
    const checksum = verifyChecksum(payload, schema.checksum);
    if (!checksum.ok) return { ok: false, code: 'checksum_failed', message: checksum.message };
    const format = schema.payload_format || 'binary';
    const text = decoded.text;
    const data = {};
    const fields = isPlainObject(schema.fields) ? schema.fields : {};
    const keys = Object.keys(fields);
    if (keys.length > LIMITS.maxFields) return { ok: false, code: 'invalid_template', message: '字段数量超过限制' };
    for (const key of keys) {
        const def = fields[key];
        let raw;
        if (format === 'text') {
            let segment = null;
            if (isPlainObject(def.split)) {
                const parts = text.split(def.split.delimiter);
                const idx = Number(def.split.index) || 0;
                if (idx < parts.length) segment = parts[idx];
            } else {
                const off = Number(def.offset) || 0;
                const len = Number(def.length) || 0;
                if (off + len <= text.length) segment = text.slice(off, off + len);
            }
            if (segment === null || segment === undefined) {
                if (def.required) return { ok: false, code: 'missing_required_field', message: '缺少必填字段: ' + key };
                continue;
            }
            const conv = convertTextValue(def, segment);
            if (!conv.ok) return { ok: false, code: 'type_convert_failed', message: '字段 ' + key + ': ' + conv.message };
            data[key] = conv.value;
        } else {
            const off = Number(def.offset) || 0;
            const len = Number(def.length) || 0;
            if (off + len > payload.length) {
                if (def.required) return { ok: false, code: 'missing_required_field', message: '帧长度不足，缺少字段: ' + key };
                continue;
            }
            const slice = payload.subarray(off, off + len);
            const conv = convertBytesValue(def, slice);
            if (!conv.ok) return { ok: false, code: 'type_convert_failed', message: '字段 ' + key + ': ' + conv.message };
            data[key] = conv.value;
        }
    }
    return { ok: true, data };
}

module.exports = {
    ENCODINGS,
    PAYLOAD_FORMATS,
    FRAME_MODES,
    ENDIANS,
    NUMBER_FORMATS,
    CHECKSUM_TYPES,
    LIMITS,
    isPlainObject,
    parseHexBytes,
    defaultFrameConfig,
    normalizeFrameConfig,
    validateFrameConfig,
    validateChecksumConfig,
    validateSerialSchema,
    normalizeSerialSchema,
    frameConfigOf,
    computeChecksum,
    verifyChecksum,
    extractFields
};
