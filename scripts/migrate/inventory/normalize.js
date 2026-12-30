/**
 * 规范化数据哈希（与文件 SHA256 区分）
 *
 * 规则：
 * - NULL 与空字符串使用不同标记；
 * - Decimal 使用字符串定点形式，不做浮点转换；
 * - 日期/时间使用固定格式，不随时区漂移；
 * - 二进制使用小写 hex；
 * - JSON 递归排序键；
 * - 行哈希排序后再计算表哈希，与行顺序无关。
 */
'use strict';

const crypto = require('crypto');

function isBinaryType(type) {
    const t = String(type || '').toLowerCase();
    return /binary|varbinary|blob|bit|geometry/.test(t);
}

function isDateType(type) {
    const t = String(type || '').toLowerCase();
    return /^(date|datetime|timestamp|time|year)\b/.test(t);
}

function isNumberType(type) {
    const t = String(type || '').toLowerCase();
    return /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real)\b/.test(t);
}

function isJsonType(type) {
    return /^json\b/.test(String(type || '').toLowerCase());
}

function canonicalJson(value) {
    if (value === null || value === undefined) return 'null';
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    if (typeof value === 'object') {
        const keys = Object.keys(value).sort();
        return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
    }
    return JSON.stringify(value);
}

function canonicalValue(value, type) {
    if (value === null || value === undefined) return 'N:';
    if (Buffer.isBuffer(value)) return 'X:' + value.toString('hex').toLowerCase();
    if (isBinaryType(type)) {
        if (typeof value === 'string') return 'X:' + Buffer.from(value, 'utf8').toString('hex').toLowerCase();
        return 'X:' + String(value);
    }
    if (isDateType(type)) {
        return 'D:' + String(value).replace('T', ' ').replace(/\.000$/, '');
    }
    if (isJsonType(type)) {
        let parsed = value;
        if (typeof value === 'string') {
            try { parsed = JSON.parse(value); } catch (_) { return 'JRAW:' + value; }
        }
        return 'J:' + canonicalJson(parsed);
    }
    if (isNumberType(type)) return 'N:' + String(value);
    if (typeof value === 'boolean') return 'B:' + (value ? '1' : '0');
    return 'S:' + String(value);
}

function columnTypeMap(columnsMeta) {
    const map = {};
    (columnsMeta || []).forEach((c) => {
        map[c.name] = c.type || c.COLUMN_TYPE || '';
    });
    return map;
}

function rowHash(row, columnsMeta) {
    const cols = (columnsMeta || []).filter((c) => !/GENERATED/i.test(c.extra || c.EXTRA || ''));
    const arr = cols.map((c) => canonicalValue(row[c.name], c.type || c.COLUMN_TYPE));
    return crypto.createHash('sha256').update(JSON.stringify(arr)).digest('hex');
}

/** 行哈希排序后再 SHA256；与行顺序无关。 */
function hashRows(rows, columnsMeta) {
    const hashes = (rows || []).map((r) => rowHash(r, columnsMeta)).sort();
    return crypto.createHash('sha256').update(hashes.join('')).digest('hex');
}

function hashObject(obj) {
    return crypto.createHash('sha256').update(canonicalJson(obj)).digest('hex');
}

module.exports = {
    canonicalValue,
    canonicalJson,
    columnTypeMap,
    rowHash,
    hashRows,
    hashObject
};
