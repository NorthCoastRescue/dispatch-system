/**
 * 设备 JSON 解析模板与标准化（阶段三，纯声明式，不执行任意代码/脚本）。
 *
 * - validateTemplate(schema, mapping)：模板保存前校验 + 规范化 + checksum；
 * - parseMessage(template, raw, options)：校验输入 JSON、声明式字段映射、类型/单位/时间转换；
 * - 任何字段/结构失败整条消息拒绝（不产出部分或伪造标准化数据）。
 */
'use strict';

const crypto = require('crypto');
const serialParse = require('./serialParse');

const LIMITS = {
    messageBytes: 65536,
    templateBytes: 65536,
    depth: 8,
    nodes: 2000,
    arrayItems: 100,
    points: 200,
    mappingFields: 100,
    schemaFields: 100,
    enumValues: 50,
    pathLength: 200,
    pathSegments: 16,
    valueTextLength: 512
};

/** 指标白名单（第一阶段）。字段类型由模板选择，单位可使用下列默认值或模板覆盖。 */
const METRICS = {
    battery_level: { label: '电量', unit: '%' },
    battery_voltage: { label: '电池电压', unit: 'V' },
    temperature: { label: '温度', unit: 'C' },
    humidity: { label: '湿度', unit: '%' },
    pressure: { label: '气压', unit: 'hPa' },
    co_level: { label: '一氧化碳浓度', unit: 'ppm' },
    gas_concentration: { label: '气体浓度', unit: 'ppm' },
    smoke: { label: '烟雾状态', unit: null },
    flame: { label: '火焰状态', unit: null },
    signal_strength: { label: '信号强度', unit: 'dBm' },
    heart_rate: { label: '心率', unit: 'bpm' },
    step_count: { label: '步数', unit: 'count' },
    speed: { label: '速度', unit: 'm/s' },
    altitude: { label: '海拔', unit: 'm' },
    latitude: { label: '纬度', unit: 'deg' },
    longitude: { label: '经度', unit: 'deg' },
    heading: { label: '方向', unit: 'deg' },
    accuracy: { label: '定位精度', unit: 'm' },
    coordinate_system: { label: '坐标系统', unit: null },
    water_level: { label: '水位', unit: 'mm' },
    wind_speed: { label: '风速', unit: 'm/s' },
    people_count: { label: '人数', unit: 'count' },
    device_status: { label: '设备状态', unit: null },
    alarm_status: { label: '报警状态', unit: null },
    event_type: { label: '事件类型', unit: null },
    network_type: { label: '网络类型', unit: null },
    firmware_version: { label: '固件版本', unit: null },
    power_on: { label: '开机状态', unit: null },
    timestamp: { label: '设备时间', unit: null },
    wbgt: { label: '湿球黑球温度指数', unit: 'C' },
    natural_wet_bulb_temperature: { label: '自然湿球温度', unit: 'C' },
    black_globe_temperature: { label: '黑球温度', unit: 'C' },
    dry_bulb_temperature: { label: '干球温度', unit: 'C' },
    wind_direction: { label: '风向', unit: 'deg' },
    rainfall: { label: '降雨量', unit: 'mm' },
    illumination: { label: '光照强度', unit: 'lx' },
    air_quality: { label: '空气质量', unit: null },
    heat_stress_level: { label: '热应激等级', unit: null },
    sensor_status: { label: '传感器状态', unit: null },
    fault_code: { label: '设备故障代码', unit: null },
    satellite_count: { label: '卫星数量', unit: 'count' },
    measurement_timestamp: { label: '测量时间', unit: null },
    fix_quality: { label: '定位质量', unit: null },
    gps_fix_type: { label: '定位类型', unit: null },
    hdop: { label: '水平精度因子', unit: null },
    pdop: { label: '位置精度因子', unit: null },
    vdop: { label: '垂直精度因子', unit: null }
};

// 任务书标准字段名 → AREON 已有同义指标（不重复创建重复指标编码）
const METRIC_ALIASES = {
    relative_humidity: 'humidity',
    air_pressure: 'pressure'
};

function canonicalMetric(metric) {
    const key = String(metric == null ? '' : metric);
    return hasOwn(METRIC_ALIASES, key) ? METRIC_ALIASES[key] : key;
}

const FIELD_TYPES = ['string', 'number', 'integer', 'boolean', 'datetime'];
const SCHEMA_TYPES = FIELD_TYPES.concat(['any']);
const TIME_FORMATS = ['auto', 'unix_s', 'unix_ms', 'iso'];

/** 白名单单位换算（按维度到基准单位再换算，禁止动态表达式）。 */
const UNIT_DIMENSIONS = {
    temperature: {
        C: { to: (v) => v, from: (v) => v },
        F: { to: (v) => (v - 32) * 5 / 9, from: (v) => v * 9 / 5 + 32 },
        K: { to: (v) => v - 273.15, from: (v) => v + 273.15 }
    },
    length: {
        mm: { to: (v) => v * 0.001, from: (v) => v * 1000 },
        cm: { to: (v) => v * 0.01, from: (v) => v * 100 },
        m: { to: (v) => v, from: (v) => v },
        km: { to: (v) => v * 1000, from: (v) => v / 1000 }
    },
    mass: {
        mg: { to: (v) => v / 1000000, from: (v) => v * 1000000 },
        g: { to: (v) => v / 1000, from: (v) => v * 1000 },
        kg: { to: (v) => v, from: (v) => v },
        t: { to: (v) => v * 1000, from: (v) => v / 1000 }
    },
    speed: {
        'm/s': { to: (v) => v, from: (v) => v },
        'km/h': { to: (v) => v / 3.6, from: (v) => v * 3.6 },
        mph: { to: (v) => v * 0.44704, from: (v) => v / 0.44704 }
    },
    pressure: {
        Pa: { to: (v) => v / 100, from: (v) => v * 100 },
        hPa: { to: (v) => v, from: (v) => v },
        kPa: { to: (v) => v * 10, from: (v) => v / 10 }
    },
    voltage: {
        mV: { to: (v) => v / 1000, from: (v) => v * 1000 },
        V: { to: (v) => v, from: (v) => v }
    },
    current: {
        mA: { to: (v) => v / 1000, from: (v) => v * 1000 },
        A: { to: (v) => v, from: (v) => v }
    }
};

function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function byteLengthOf(text) {
    return Buffer.byteLength(String(text || ''), 'utf8');
}

function canonicalize(value) {
    if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
    if (isPlainObject(value)) {
        return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
    }
    return JSON.stringify(value);
}

function checksumOf(schema, mapping, format) {
    return crypto.createHash('sha256')
        .update(canonicalize({ format: format || 'json', schema, mapping }), 'utf8')
        .digest('hex');
}

/** 解析声明式路径：a.b[].c；仅允许点号属性与 [] 数组展开，不执行表达式。 */
function parsePath(path) {
    if (typeof path !== 'string') return { error: '路径必须是字符串' };
    const raw = path.trim();
    if (!raw || raw.length > LIMITS.pathLength) return { error: '路径为空或过长' };
    let rest = raw;
    if (rest === '$') return { error: '路径不能只有根节点' };
    if (rest.indexOf('$.') === 0) rest = rest.slice(2);
    else if (rest.charAt(0) === '$') rest = rest.slice(1);
    if (!rest) return { error: '路径不能只有根节点' };
    const parts = rest.split('.');
    if (parts.length > LIMITS.pathSegments) return { error: '路径层级过多' };
    const tokens = [];
    for (const part of parts) {
        if (!part) return { error: '路径包含空字段' };
        if (part === '[]') {
            tokens.push({ type: 'array' });
            continue;
        }
        const m = part.match(/^([A-Za-z_][A-Za-z0-9_-]*)((?:\[\])*)$/);
        if (!m) return { error: '路径包含不支持的字符: ' + part };
        const key = m[1];
        if (['__proto__', 'prototype', 'constructor'].indexOf(key) !== -1) {
            return { error: '路径包含禁止访问的字段: ' + key };
        }
        tokens.push({ type: 'prop', key });
        const wildcardCount = m[2] ? (m[2].match(/\[\]/g) || []).length : 0;
        for (let i = 0; i < wildcardCount; i++) tokens.push({ type: 'array' });
    }
    if (!tokens.length) return { error: '路径不能为空' };
    const canonical = tokens.map((t) => (t.type === 'array' ? '[]' : t.key)).join('.');
    return { tokens, canonical };
}

function hasWildcard(tokens) {
    return tokens.some((t) => t.type === 'array');
}

/** 按路径取原始值（数组通配展开为一组值）。 */
function resolvePath(data, tokens) {
    let current = [data];
    for (const token of tokens) {
        if (token.type === 'prop') {
            const next = [];
            let matched = false;
            for (const item of current) {
                if (isPlainObject(item) && hasOwn(item, token.key)) {
                    next.push(item[token.key]);
                    matched = true;
                }
            }
            if (!matched) return { values: [], missing: true };
            current = next;
        } else {
            const next = [];
            let matched = false;
            for (const item of current) {
                if (Array.isArray(item)) {
                    if (item.length > LIMITS.arrayItems) return { values: [], error: '数组元素数量超过限制' };
                    matched = true;
                    for (const el of item) next.push(el);
                } else if (item == null) {
                    continue;
                } else {
                    return { values: [], error: '路径要求数组但实际不是数组' };
                }
            }
            if (!matched || !next.length) return { values: [], missing: true };
            current = next;
        }
    }
    if (!current.length) return { values: [], missing: true };
    return { values: current, missing: false };
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

function formatLocalDateTime(date) {
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
        + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
}

/** 日期时间转换：支持 Unix 秒/毫秒与 ISO/本地日期字符串，输出服务器本地时间 MySQL DATETIME。 */
function normalizeDateTime(value, format) {
    if (value == null || value === '') return null;
    const fmt = format || 'auto';
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) return null;
        let ms;
        if (fmt === 'unix_s') ms = value * 1000;
        else if (fmt === 'unix_ms') ms = value;
        else ms = Math.abs(value) >= 1e12 ? value : value * 1000;
        const d = new Date(ms);
        return Number.isFinite(d.getTime()) ? formatLocalDateTime(d) : null;
    }
    if (typeof value === 'string') {
        const s = value.trim();
        if (!s) return null;
        if (fmt === 'unix_s' || fmt === 'unix_ms' || (fmt === 'auto' && /^-?\d+(?:\.\d+)?$/.test(s))) {
            const n = Number(s);
            if (!Number.isFinite(n)) return null;
            let ms;
            if (fmt === 'unix_s') ms = n * 1000;
            else if (fmt === 'unix_ms') ms = n;
            else ms = Math.abs(n) >= 1e12 ? n : n * 1000;
            const d = new Date(ms);
            return Number.isFinite(d.getTime()) ? formatLocalDateTime(d) : null;
        }
        const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/);
        if (m) {
            const y = Number(m[1]);
            const mo = Number(m[2]);
            const d = Number(m[3]);
            const h = Number(m[4]);
            const mi = Number(m[5]);
            const sec = Number(m[6]);
            const check = new Date(y, mo - 1, d, h, mi, sec);
            if (check.getFullYear() !== y || check.getMonth() !== mo - 1 || check.getDate() !== d
                || check.getHours() !== h || check.getMinutes() !== mi || check.getSeconds() !== sec) return null;
            return formatLocalDateTime(check);
        }
        if (fmt === 'auto' || fmt === 'iso') {
            const d = new Date(s);
            return Number.isFinite(d.getTime()) ? formatLocalDateTime(d) : null;
        }
    }
    return null;
}

function findUnitDimension(unit) {
    for (const dim of Object.keys(UNIT_DIMENSIONS)) {
        if (hasOwn(UNIT_DIMENSIONS[dim], unit)) return dim;
    }
    return '';
}

/** 单位换算（白名单）；不支持的单位对返回 null。 */
function convertUnit(value, fromUnit, toUnit) {
    if (value == null) return value;
    if (!fromUnit || !toUnit || fromUnit === toUnit) return value;
    const dimFrom = findUnitDimension(fromUnit);
    const dimTo = findUnitDimension(toUnit);
    if (!dimFrom || dimFrom !== dimTo) return null;
    const base = UNIT_DIMENSIONS[dimFrom][fromUnit].to(value);
    const out = UNIT_DIMENSIONS[dimFrom][toUnit].from(base);
    return Math.round(out * 1e9) / 1e9;
}

function convertScalar(value, type) {
    if (value == null) return { ok: false, message: '值为空' };
    if (type === 'string') {
        if (typeof value === 'object') return { ok: false, message: '无法转换为字符串' };
        const text = String(value);
        if (text.length > LIMITS.valueTextLength) return { ok: false, message: '字符串超过长度限制' };
        return { ok: true, value_num: null, value_text: text };
    }
    if (type === 'number' || type === 'integer') {
        if (typeof value === 'boolean' || value === '') return { ok: false, message: '不是有效数值' };
        if (typeof value === 'object') return { ok: false, message: '不是有效数值' };
        const n = Number(value);
        if (!Number.isFinite(n)) return { ok: false, message: '不是有效数值' };
        if (type === 'integer' && !Number.isInteger(n)) return { ok: false, message: '不是整数' };
        return { ok: true, value_num: n, value_text: String(n) };
    }
    if (type === 'boolean') {
        if (value === true || value === false) return { ok: true, value_num: value ? 1 : 0, value_text: value ? 'true' : 'false' };
        if (value === 1 || value === 0 || value === '1' || value === '0') {
            const b = value === 1 || value === '1';
            return { ok: true, value_num: b ? 1 : 0, value_text: b ? 'true' : 'false' };
        }
        if (typeof value === 'string') {
            const s = value.trim().toLowerCase();
            if (s === 'true' || s === 'yes' || s === 'on') return { ok: true, value_num: 1, value_text: 'true' };
            if (s === 'false' || s === 'no' || s === 'off') return { ok: true, value_num: 0, value_text: 'false' };
        }
        return { ok: false, message: '不是有效布尔值' };
    }
    if (type === 'datetime') {
        const normalized = normalizeDateTime(value, 'auto');
        if (!normalized) return { ok: false, message: '不是有效时间' };
        return { ok: true, value_num: null, value_text: normalized };
    }
    return { ok: false, message: '未知字段类型' };
}

function checkSchemaValue(value, def, keyPath) {
    const type = def && def.type ? def.type : 'any';
    if (type === 'string' && typeof value !== 'string') return '字段类型应为 string: ' + keyPath;
    if (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return '字段类型应为 number: ' + keyPath;
    if (type === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) return '字段类型应为 integer: ' + keyPath;
    if (type === 'boolean' && typeof value !== 'boolean') return '字段类型应为 boolean: ' + keyPath;
    if (type === 'datetime' && !normalizeDateTime(value, 'auto')) return '字段类型应为 datetime: ' + keyPath;
    if ((def && (def.min != null || def.max != null)) && typeof value === 'number') {
        if (def.min != null && value < def.min) return '字段小于最小值: ' + keyPath;
        if (def.max != null && value > def.max) return '字段大于最大值: ' + keyPath;
    }
    if (def && Array.isArray(def.enum) && def.enum.indexOf(value) === -1) return '字段不在枚举范围: ' + keyPath;
    return '';
}

function readTemplateJson(input, label) {
    if (typeof input === 'string') {
        if (byteLengthOf(input) > LIMITS.templateBytes) return { error: label + ' 超过大小限制' };
        try {
            return { value: JSON.parse(input) };
        } catch (_) {
            return { error: label + ' 不是合法 JSON' };
        }
    }
    if (isPlainObject(input) || Array.isArray(input)) {
        try {
            if (byteLengthOf(JSON.stringify(input)) > LIMITS.templateBytes) return { error: label + ' 超过大小限制' };
        } catch (_) {
            return { error: label + ' 无法序列化' };
        }
        return { value: input };
    }
    return { error: label + ' 必须是 JSON 对象或 JSON 字符串' };
}

function validateFieldsList(schema, serialMode) {
    const errors = [];
    const declared = new Map();
    if (hasOwn(schema, 'fields')) {
        if (!isPlainObject(schema.fields)) {
            errors.push('schema.fields 必须是对象');
        } else if (Object.keys(schema.fields).length > LIMITS.schemaFields) {
            errors.push('schema.fields 数量超过限制');
        } else {
            Object.keys(schema.fields).forEach((key) => {
                let parsed;
                if (serialMode) {
                    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
                        errors.push('serial 字段名无效 (' + key + ')');
                        return;
                    }
                    if (['__proto__', 'prototype', 'constructor'].indexOf(key) !== -1) {
                        errors.push('schema 字段路径包含禁止访问的字段: ' + key);
                        return;
                    }
                    parsed = { tokens: [{ type: 'prop', key }], canonical: key };
                } else {
                    parsed = parsePath(key);
                }
                if (parsed.error) {
                    errors.push('schema 字段路径无效 (' + key + '): ' + parsed.error);
                    return;
                }
                const def = schema.fields[key];
                if (!isPlainObject(def)) {
                    errors.push('schema 字段定义必须是对象: ' + key);
                    return;
                }
                const allowed = serialMode
                    ? { type: 1, required: 1, min: 1, max: 1, enum: 1, offset: 1, length: 1, endian: 1, signed: 1, number_format: 1, scale: 1, bias: 1, encoding: 1, trim: 1, split: 1 }
                    : { type: 1, required: 1, min: 1, max: 1, enum: 1 };
                Object.keys(def).forEach((k) => {
                    if (!allowed[k]) errors.push('schema 字段存在未知配置项 (' + key + '.' + k + ')');
                });
                if (hasOwn(def, 'type') && SCHEMA_TYPES.indexOf(def.type) === -1) {
                    errors.push('schema 字段类型无效 (' + key + '): ' + def.type);
                }
                if (hasOwn(def, 'required') && typeof def.required !== 'boolean') {
                    errors.push('schema 字段 required 必须是布尔值: ' + key);
                }
                const hasRange = hasOwn(def, 'min') || hasOwn(def, 'max');
                if (hasRange && ['number', 'integer'].indexOf(def.type) === -1) {
                    errors.push('schema 字段 min/max 仅适用于 number/integer: ' + key);
                }
                if (hasOwn(def, 'min') && (typeof def.min !== 'number' || !Number.isFinite(def.min))) {
                    errors.push('schema 字段 min 无效: ' + key);
                }
                if (hasOwn(def, 'max') && (typeof def.max !== 'number' || !Number.isFinite(def.max))) {
                    errors.push('schema 字段 max 无效: ' + key);
                }
                if (typeof def.min === 'number' && typeof def.max === 'number' && def.min > def.max) {
                    errors.push('schema 字段 min 大于 max: ' + key);
                }
                if (hasOwn(def, 'enum')) {
                    if (!Array.isArray(def.enum) || !def.enum.length || def.enum.length > LIMITS.enumValues) {
                        errors.push('schema 字段 enum 必须是非空数组且数量受限: ' + key);
                    } else {
                        for (const v of def.enum) {
                            if (v != null && ['string', 'number', 'boolean'].indexOf(typeof v) === -1) {
                                errors.push('schema 字段 enum 只允许原始值: ' + key);
                                break;
                            }
                        }
                    }
                }
                declared.set(parsed.canonical, key);
            });
        }
    }
    return { errors, declared };
}

/**
 * 模板保存前校验。schema 与 mapping 可以是 JSON 字符串或对象。
 * 返回 { ok, errors, schema, mapping, checksum }。
 */
function validateTemplate(schemaInput, mappingInput, formatInput) {
    const errors = [];
    const format = String(formatInput == null || formatInput === '' ? 'json' : formatInput);
    if (['json', 'serial', 'nmea'].indexOf(format) === -1) errors.push('format 只能是 json、serial 或 nmea');
    const schemaRead = readTemplateJson(schemaInput, 'schema');
    if (schemaRead.error) errors.push(schemaRead.error);
    const mappingRead = readTemplateJson(mappingInput, 'mapping');
    if (mappingRead.error) errors.push(mappingRead.error);
    if (errors.length) return { ok: false, errors };

    const schema = schemaRead.value;
    const mapping = mappingRead.value;
    if (!isPlainObject(schema)) errors.push('schema 必须是 JSON 对象');
    if (!isPlainObject(mapping)) errors.push('mapping 必须是 JSON 对象');
    if (errors.length) return { ok: false, errors };

    if (format === 'nmea') {
        Object.keys(schema).forEach((k) => {
            if (k !== 'sentence_types') errors.push('nmea schema 存在未知配置项: ' + k);
        });
        if (hasOwn(schema, 'sentence_types')) {
            if (!Array.isArray(schema.sentence_types) || !schema.sentence_types.length
                || schema.sentence_types.length > 4) {
                errors.push('schema.sentence_types 必须是 GGA/RMC/GSA/GSV 的非空数组');
            } else {
                schema.sentence_types.forEach((t) => {
                    if (['GGA', 'RMC', 'GSA', 'GSV'].indexOf(String(t)) === -1) {
                        errors.push('不支持的 NMEA 语句类型: ' + t);
                    }
                });
            }
        }
        if (errors.length) return { ok: false, errors };
        const nmeaSchema = {};
        if (hasOwn(schema, 'sentence_types')) nmeaSchema.sentence_types = schema.sentence_types.map((t) => String(t));
        const nmeaMapping = {};
        return {
            ok: true,
            errors: [],
            format,
            schema: nmeaSchema,
            mapping: nmeaMapping,
            checksum: checksumOf(nmeaSchema, nmeaMapping, format)
        };
    }
    const serialMode = format === 'serial';
    const schemaAllowed = serialMode
        ? { payload_format: 1, encoding: 1, frame: 1, checksum: 1, fields: 1, required_metrics: 1 }
        : { root: 1, required: 1, required_metrics: 1, fields: 1, serial: 1 };
    Object.keys(schema).forEach((k) => {
        if (!schemaAllowed[k]) errors.push('schema 存在未知配置项: ' + k);
    });
    if (!serialMode && hasOwn(schema, 'root') && ['object', 'array'].indexOf(schema.root) === -1) {
        errors.push('schema.root 只能是 object 或 array');
    }
    if (hasOwn(schema, 'required')) {
        if (!Array.isArray(schema.required)) {
            errors.push('schema.required 必须是数组');
        } else {
            if (schema.required.length > LIMITS.schemaFields) errors.push('schema.required 数量超过限制');
            schema.required.forEach((p) => {
                const parsed = parsePath(p);
                if (parsed.error) errors.push('schema.required 路径无效 (' + p + '): ' + parsed.error);
            });
        }
    }
    if (hasOwn(schema, 'required_metrics')) {
        if (!Array.isArray(schema.required_metrics)) {
            errors.push('schema.required_metrics 必须是数组');
        } else {
            if (schema.required_metrics.length > LIMITS.mappingFields) errors.push('schema.required_metrics 数量超过限制');
            schema.required_metrics.forEach((m) => {
                if (typeof m !== 'string' || !hasOwn(METRICS, m)) errors.push('schema.required_metrics 含未知指标: ' + m);
            });
        }
    }
    const fieldsCheck = validateFieldsList(schema, serialMode);
    errors.push.apply(errors, fieldsCheck.errors);
    if (serialMode) serialParse.validateSerialSchema(schema, errors);
    else if (hasOwn(schema, 'serial')) serialParse.validateFrameConfig(schema.serial, 'schema.serial', errors);

    const declared = new Map(fieldsCheck.declared || []);
    if (Array.isArray(schema.required)) {
        schema.required.forEach((p) => {
            const parsed = parsePath(p);
            if (!parsed.error) declared.set(parsed.canonical, p);
        });
    }

    const mappingAllowed = { time: 1, fields: 1 };
    Object.keys(mapping).forEach((k) => {
        if (!mappingAllowed[k]) errors.push('mapping 存在未知配置项: ' + k);
    });
    if (hasOwn(mapping, 'time')) {
        const tm = mapping.time;
        if (!isPlainObject(tm)) {
            errors.push('mapping.time 必须是对象');
        } else {
            Object.keys(tm).forEach((k) => {
                if (['source', 'type', 'time_format', 'required'].indexOf(k) === -1) {
                    errors.push('mapping.time 存在未知配置项: ' + k);
                }
            });
            const parsed = parsePath(tm.source);
            if (parsed.error) errors.push('mapping.time.source 路径无效: ' + parsed.error);
            else {
                if (hasWildcard(parsed.tokens)) errors.push('mapping.time.source 不能包含数组通配');
                if (!declared.has(parsed.canonical)) errors.push('mapping.time.source 未在 schema 中声明: ' + tm.source);
            }
            if (hasOwn(tm, 'type') && tm.type !== 'datetime') errors.push('mapping.time.type 只能是 datetime');
            if (hasOwn(tm, 'time_format') && TIME_FORMATS.indexOf(tm.time_format) === -1) {
                errors.push('mapping.time.time_format 无效: ' + tm.time_format);
            }
            if (hasOwn(tm, 'required') && typeof tm.required !== 'boolean') {
                errors.push('mapping.time.required 必须是布尔值');
            }
        }
    }
    if (!Array.isArray(mapping.fields) || !mapping.fields.length) {
        errors.push('mapping.fields 必须是非空数组');
    } else if (mapping.fields.length > LIMITS.mappingFields) {
        errors.push('mapping.fields 数量超过限制');
    } else {
        const mappedMetrics = new Set();
        const mappedSources = new Set();
        mapping.fields.forEach((field, idx) => {
            const label = 'mapping.fields[' + idx + ']';
            if (!isPlainObject(field)) {
                errors.push(label + ' 必须是对象');
                return;
            }
            const allowed = { metric: 1, source: 1, type: 1, required: 1, default: 1, unit: 1, unit_from: 1, time_format: 1 };
            Object.keys(field).forEach((k) => {
                if (!allowed[k]) errors.push(label + ' 存在未知配置项: ' + k);
            });
            const metricKey = typeof field.metric === 'string' ? canonicalMetric(field.metric) : '';
            if (!metricKey || !hasOwn(METRICS, metricKey)) {
                errors.push(label + ' 指标编码不合法: ' + field.metric);
            } else {
                mappedMetrics.add(metricKey);
            }
            let parsedSource = null;
            if (!field.source) {
                errors.push(label + ' 缺少 source');
            } else {
                parsedSource = parsePath(field.source);
                if (parsedSource.error) {
                    errors.push(label + ' source 路径无效: ' + parsedSource.error);
                } else {
                    if (!declared.has(parsedSource.canonical)) {
                        errors.push(label + ' source 未在 schema 中声明: ' + field.source);
                    }
                    mappedSources.add(parsedSource.canonical);
                }
            }
            if (FIELD_TYPES.indexOf(field.type) === -1) {
                errors.push(label + ' type 无效: ' + field.type);
            }
            if (hasOwn(field, 'required') && typeof field.required !== 'boolean') {
                errors.push(label + ' required 必须是布尔值');
            }
            if (hasOwn(field, 'time_format') && field.type !== 'datetime') {
                errors.push(label + ' time_format 仅适用于 datetime');
            }
            if (hasOwn(field, 'time_format') && TIME_FORMATS.indexOf(field.time_format) === -1) {
                errors.push(label + ' time_format 无效: ' + field.time_format);
            }
            const numeric = field.type === 'number' || field.type === 'integer';
            if (hasOwn(field, 'unit') && (typeof field.unit !== 'string' || !field.unit.trim() || field.unit.length > 32)) {
                errors.push(label + ' unit 无效');
            }
            if (hasOwn(field, 'unit_from') && (typeof field.unit_from !== 'string' || !field.unit_from.trim() || field.unit_from.length > 32)) {
                errors.push(label + ' unit_from 无效');
            }
            if (hasOwn(field, 'unit_from') && !hasOwn(field, 'unit')) {
                errors.push(label + ' 配置 unit_from 时必须同时配置目标 unit');
            }
            if ((hasOwn(field, 'unit') || hasOwn(field, 'unit_from')) && !numeric) {
                errors.push(label + ' 单位或单位转换仅适用于 number/integer');
            }
            if (numeric && hasOwn(field, 'unit_from') && hasOwn(field, 'unit')
                && convertUnit(1, field.unit_from, field.unit) == null) {
                errors.push(label + ' 不支持的单位转换: ' + field.unit_from + ' -> ' + field.unit);
            }
            const schemaDef = isPlainObject(schema.fields) && parsedSource ? schema.fields[declared.get(parsedSource.canonical)] : null;
            const schemaRequired = Array.isArray(schema.required) && parsedSource
                ? schema.required.map(parsePath).some((p) => !p.error && p.canonical === parsedSource.canonical)
                : false;
            const effectiveRequired = field.required === true || schemaRequired || !!(schemaDef && schemaDef.required === true);
            if (hasOwn(field, 'default')) {
                if (effectiveRequired) {
                    errors.push(label + ' 必填字段不允许配置 default');
                } else {
                    const conv = convertScalar(field.default, field.type);
                    if (!conv.ok) errors.push(label + ' default 与类型不匹配: ' + conv.message);
                    else if (numeric && hasOwn(field, 'unit_from') && hasOwn(field, 'unit')) {
                        const converted = convertUnit(conv.value_num, field.unit_from, field.unit);
                        if (converted == null || !Number.isFinite(converted)) errors.push(label + ' default 单位转换失败');
                    }
                    if (field.type === 'datetime') {
                        const normalized = normalizeDateTime(field.default, field.time_format || 'auto');
                        if (!normalized) errors.push(label + ' default 不是有效时间');
                    }
                }
            }
        });
        if (Array.isArray(schema.required_metrics)) {
            schema.required_metrics.forEach((m) => {
                if (!mappedMetrics.has(m)) errors.push('必填指标未在 mapping.fields 中定义: ' + m);
            });
        }
    }

    if (errors.length) return { ok: false, errors };
    let normalizedSchema = {};
    if (serialMode) {
        normalizedSchema = serialParse.normalizeSerialSchema(schema);
    } else {
        ['root', 'required', 'required_metrics', 'fields'].forEach((k) => {
            if (hasOwn(schema, k)) normalizedSchema[k] = schema[k];
        });
        if (hasOwn(schema, 'serial')) normalizedSchema.serial = serialParse.normalizeFrameConfig(schema.serial);
    }
    const normalizedMapping = {};
    if (hasOwn(mapping, 'time')) {
        const tm = mapping.time;
        normalizedMapping.time = {
            source: tm.source,
            type: 'datetime',
            time_format: tm.time_format || 'auto',
            required: tm.required !== false
        };
    }
    normalizedMapping.fields = mapping.fields.map((field) => {
        const out = {
            metric: canonicalMetric(field.metric),
            source: field.source,
            type: field.type,
            required: field.required === true
        };
        if (hasOwn(field, 'default')) out.default = field.default;
        if (hasOwn(field, 'unit')) out.unit = field.unit.trim();
        if (hasOwn(field, 'unit_from')) out.unit_from = field.unit_from.trim();
        if (field.type === 'datetime') out.time_format = field.time_format || 'auto';
        return out;
    });
    return {
        ok: true,
        errors: [],
        format,
        schema: normalizedSchema,
        mapping: normalizedMapping,
        checksum: checksumOf(normalizedSchema, normalizedMapping, format)
    };
}

function inspectJson(value) {
    const stack = [{ v: value, depth: 0 }];
    let nodes = 0;
    while (stack.length) {
        const item = stack.pop();
        nodes++;
        if (nodes > LIMITS.nodes) return 'JSON 节点数量超过限制';
        const depth = item.depth;
        if (depth > LIMITS.depth) return 'JSON 嵌套深度超过限制';
        if (Array.isArray(item.v)) {
            if (item.v.length > LIMITS.arrayItems) return 'JSON 数组元素数量超过限制';
            for (const el of item.v) {
                if (el && typeof el === 'object') stack.push({ v: el, depth: depth + 1 });
            }
        } else if (isPlainObject(item.v)) {
            const keys = Object.keys(item.v);
            for (const key of keys) {
                if (['__proto__', 'prototype', 'constructor'].indexOf(key) !== -1) {
                    return 'JSON 包含禁止字段: ' + key;
                }
                const child = item.v[key];
                if (child && typeof child === 'object') stack.push({ v: child, depth: depth + 1 });
            }
        }
    }
    return '';
}

function fail(code, message) {
    return { ok: false, error: { code, message }, errors: [message], points: [] };
}

/** 公共映射：把已校验的数据对象按 mapping 转为标准化指标。 */
function mapTemplateData(template, parsed, rawText, options) {
    const mapping = template.mapping || {};
    /* 捕获时间 */
    const received = options && options.receivedAt != null ? new Date(options.receivedAt) : new Date();
    if (!Number.isFinite(received.getTime())) return fail('invalid_time', '接收时间无效');
    let capturedAt = formatLocalDateTime(received);
    let capturedAtSource = 'received';
    if (mapping.time && mapping.time.source) {
        const parsedTimePath = parsePath(mapping.time.source);
        if (parsedTimePath.error) return fail('invalid_template', parsedTimePath.error);
        const res = resolvePath(parsed, parsedTimePath.tokens);
        if (res.error) return fail('schema_validation_failed', res.error + ': ' + mapping.time.source);
        const rawTime = (res.values || [])[0];
        if (rawTime == null) {
            if (mapping.time.required !== false) return fail('missing_required_field', '缺少时间字段: ' + mapping.time.source);
        } else {
            const normalized = normalizeDateTime(rawTime, mapping.time.time_format || 'auto');
            if (!normalized) return fail('invalid_time', '时间字段无效: ' + mapping.time.source);
            capturedAt = normalized;
            capturedAtSource = 'device';
        }
    }

    /* 映射字段解析 */
    const points = [];
    const fields = Array.isArray(mapping.fields) ? mapping.fields : [];
    for (const field of fields) {
        const parsedPath = parsePath(field.source);
        if (parsedPath.error) return fail('invalid_template', '字段路径无效: ' + parsedPath.error);
        const res = resolvePath(parsed, parsedPath.tokens);
        if (res.error) return fail('schema_validation_failed', res.error + ': ' + field.source);
        let values = (res.values || []).filter((v) => v != null);
        if (!values.length) {
            if (hasOwn(field, 'default')) {
                values = [field.default];
            } else if (field.required === true) {
                return fail('missing_required_field', '缺少必填字段: ' + field.source + ' (' + field.metric + ')');
            } else {
                continue;
            }
        }
        for (const rawValue of values) {
            const conv = convertScalar(rawValue, field.type);
            if (!conv.ok) {
                return fail('type_convert_failed', '字段 ' + field.source + ' (' + field.metric + '): ' + conv.message);
            }
            let valueNum = conv.value_num;
            let valueText = conv.value_text;
            const numeric = field.type === 'number' || field.type === 'integer';
            if (numeric && field.unit_from && field.unit && field.unit_from !== field.unit) {
                const converted = convertUnit(valueNum, field.unit_from, field.unit);
                if (converted == null || !Number.isFinite(converted)) {
                    return fail('unit_convert_failed', '字段 ' + field.source + ' 单位转换失败');
                }
                valueNum = converted;
                valueText = String(converted);
            }
            if (field.type === 'datetime') {
                const normalized = normalizeDateTime(rawValue, field.time_format || 'auto');
                if (!normalized) return fail('type_convert_failed', '时间字段无效: ' + field.source);
                valueText = normalized;
                valueNum = null;
            }
            const metricCode = canonicalMetric(field.metric);
            const unit = numeric
                ? (hasOwn(field, 'unit') ? field.unit : (METRICS[metricCode] ? METRICS[metricCode].unit : null))
                : null;
            points.push({
                metric_code: metricCode,
                value_num: valueNum == null ? null : valueNum,
                value_text: valueText == null ? null : String(valueText).slice(0, LIMITS.valueTextLength),
                unit: unit || null
            });
            if (points.length > LIMITS.points) return fail('too_many_points', '单条消息产出指标数量超过限制');
        }
    }
    if (!points.length) return fail('empty_result', '未产出任何标准化指标');
    return {
        ok: true,
        points,
        captured_at: capturedAt,
        captured_at_source: capturedAtSource,
        raw_text: rawText
    };
}

/** 解析串口帧（已分帧的完整帧字节）；payload_format 与字段提取见 serialParse。 */
function parseSerialMessage(template, rawInput, options) {
    const schema = template.schema;
    const opts = options || {};
    let frame;
    if (Buffer.isBuffer(rawInput)) {
        frame = rawInput;
    } else if (rawInput && typeof rawInput === 'object' && rawInput.type === 'Buffer' && Array.isArray(rawInput.data)) {
        frame = Buffer.from(rawInput.data);
    } else if (typeof rawInput === 'string') {
        const enc = String(opts.inputEncoding || 'auto');
        const clean = rawInput.replace(/\s+/g, '');
        const looksHex = clean.length > 0 && clean.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(clean);
        // payload_format=hex 的线上帧本身就是 ASCII 十六进制文本，auto 模式下按字面文本处理；
        // 仅 binary 模板的 auto 才把十六进制字符串解释为原始帧字节。
        const payloadFormat = schema.payload_format || 'binary';
        const asHex = enc === 'hex' || (enc === 'auto' && payloadFormat === 'binary' && looksHex);
        if (asHex) {
            const parsedHex = serialParse.parseHexBytes(rawInput, LIMITS.messageBytes);
            if (!parsedHex) return fail('invalid_hex', '十六进制数据无效');
            frame = parsedHex.buffer;
        } else {
            frame = Buffer.from(rawInput, 'utf8');
        }
    } else {
        return fail('invalid_frame', '串口帧必须是 Buffer 或十六进制/文本字符串');
    }
    if (frame.length > LIMITS.messageBytes) return fail('message_too_large', '消息超过大小限制');
    const extracted = serialParse.extractFields(schema, frame);
    if (!extracted.ok) return fail(extracted.code || 'parse_failed', extracted.message || '串口帧解析失败');
    const parsed = extracted.data;
    if (isPlainObject(schema.fields)) {
        for (const key of Object.keys(schema.fields)) {
            const def = schema.fields[key];
            const value = parsed[key];
            if (value == null) {
                if (def && def.required === true) return fail('missing_required_field', '缺少必填字段: ' + key);
                continue;
            }
            const msg = checkSchemaValue(value, def, key);
            if (msg) return fail('schema_validation_failed', msg);
        }
    }
    return mapTemplateData(template, parsed, frame.toString('hex'), opts);
}

/**
 * 解析单条 JSON（format=json）或串口帧（format=serial）消息。
 * options: { receivedAt?: Date|string|number, inputEncoding?: 'auto'|'hex'|'text' }
 */
function parseMessage(template, rawInput, options) {
    if (!template || !isPlainObject(template.schema) || !isPlainObject(template.mapping)) {
        return fail('invalid_template', '解析模板结构无效');
    }
    const format = template.format || 'json';
    if (format === 'serial') return parseSerialMessage(template, rawInput, options);
    if (format === 'nmea') return require('./serialNmea').parse(rawInput, {
        receivedAt: options && options.receivedAt,
        sentence_types: template.schema && template.schema.sentence_types,
        date: options && options.nmeaDate
    });
    if (format !== 'json') return fail('invalid_template', '不支持的解析模板格式: ' + format);
    const schema = template.schema;
    let rawText = '';
    let parsed;
    if (typeof rawInput === 'string') {
        rawText = rawInput;
        if (byteLengthOf(rawText) > LIMITS.messageBytes) return fail('message_too_large', '消息超过大小限制');
        try {
            parsed = JSON.parse(rawText);
        } catch (_) {
            return fail('invalid_json', '消息不是合法 JSON');
        }
    } else if (rawInput && typeof rawInput === 'object') {
        try {
            rawText = JSON.stringify(rawInput);
        } catch (_) {
            return fail('invalid_json', '消息无法序列化');
        }
        if (byteLengthOf(rawText) > LIMITS.messageBytes) return fail('message_too_large', '消息超过大小限制');
        parsed = rawInput;
    } else {
        return fail('invalid_json', '消息必须是 JSON 对象、数组或字符串');
    }
    if (!parsed || typeof parsed !== 'object') return fail('invalid_root', '消息根节点必须是 JSON 对象或数组');
    const rootType = Array.isArray(parsed) ? 'array' : 'object';
    if (schema.root && schema.root !== rootType) return fail('root_mismatch', '消息根类型与模板声明不一致');
    const structureError = inspectJson(parsed);
    if (structureError) return fail('json_limit', structureError);

    /* schema 校验 */
    if (isPlainObject(schema.fields)) {
        for (const rawPath of Object.keys(schema.fields)) {
            const def = schema.fields[rawPath];
            const parsedPath = parsePath(rawPath);
            if (parsedPath.error) return fail('invalid_template', 'schema 字段路径无效: ' + parsedPath.error);
            const res = resolvePath(parsed, parsedPath.tokens);
            if (res.error) return fail('schema_validation_failed', res.error + ': ' + rawPath);
            const values = (res.values || []).filter((v) => v != null);
            const required = def && def.required === true;
            if (!values.length) {
                if (required) return fail('missing_required_field', '缺少必填字段: ' + rawPath);
                continue;
            }
            for (const value of values) {
                const msg = checkSchemaValue(value, def, rawPath);
                if (msg) return fail('schema_validation_failed', msg);
            }
        }
    }
    if (Array.isArray(schema.required)) {
        for (const rawPath of schema.required) {
            const parsedPath = parsePath(rawPath);
            if (parsedPath.error) return fail('invalid_template', 'schema.required 路径无效: ' + parsedPath.error);
            const res = resolvePath(parsed, parsedPath.tokens);
            if (res.error) return fail('schema_validation_failed', res.error + ': ' + rawPath);
            if (!(res.values || []).some((v) => v != null)) {
                return fail('missing_required_field', '缺少必填字段: ' + rawPath);
            }
        }
    }
    return mapTemplateData(template, parsed, rawText, options);
}

module.exports = {
    LIMITS,
    METRICS,
    METRIC_ALIASES,
    canonicalMetric,
    FIELD_TYPES,
    SCHEMA_TYPES,
    TIME_FORMATS,
    UNIT_DIMENSIONS,
    parsePath,
    resolvePath,
    normalizeDateTime,
    convertUnit,
    validateTemplate,
    parseMessage,
    parseSerialMessage,
    frameConfigOf: serialParse.frameConfigOf,
    canonicalize
};
