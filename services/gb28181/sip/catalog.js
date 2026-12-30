/**
 * GB28181 Catalog 响应解析与多包聚合。
 *
 * 只做协议数据转换；入库与准入仍由 AREON 负责。
 */
'use strict';

const KNOWN_TAGS = new Set([
    'DeviceID', 'Name', 'Manufacturer', 'Model', 'Owner', 'CivilCode', 'Address',
    'Parental', 'ParentID', 'SafetyWay', 'RegisterWay', 'Secrecy', 'Status',
    'Longitude', 'Latitude', 'PTZType', 'IPAddress', 'Port'
]);

/** 设备目录 XML 可能是 GB2312/GBK，按声明解码；无声明时优先 UTF-8。 */
function decodeXml(buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer || ''), 'utf8');
    const sample = buf.subarray(0, 200).toString('latin1');
    const declared = /encoding\s*=\s*["']?(gb2312|gbk|gb18030)/i.exec(sample);
    if (declared) {
        try {
            return new TextDecoder('gb18030').decode(buf);
        } catch (_) { /* 回退 UTF-8 */ }
    }
    const text = buf.toString('utf8');
    if (text.includes('\uFFFD')) {
        try {
            return new TextDecoder('gb18030').decode(buf);
        } catch (_) { /* 保持 UTF-8 */ }
    }
    return text;
}

function decodeEntities(text) {
    return String(text || '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function tagText(xml, tag) {
    const re = new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i');
    const m = String(xml || '').match(re);
    return m ? decodeEntities(m[1]).trim() : '';
}

function toInt(value, fallback) {
    const n = parseInt(String(value || '').trim(), 10);
    return Number.isFinite(n) ? n : fallback;
}

function extrasJson(block) {
    const extra = {};
    const re = /<([A-Za-z0-9_]+)\b[^>]*>([\s\S]*?)<\/\1>/g;
    let m;
    let count = 0;
    while ((m = re.exec(block)) && count < 30) {
        const key = m[1];
        if (KNOWN_TAGS.has(key)) continue;
        const value = decodeEntities(m[2]).trim();
        if (!value) continue;
        extra[key] = value.slice(0, 200);
        count++;
    }
    if (!count) return null;
    const json = JSON.stringify(extra);
    return json.length > 4096 ? null : json;
}

/** 解析 Catalog 响应；返回 {sn, sum, items}。 */
function parseCatalog(xml) {
    const sn = toInt(tagText(xml, 'SN'), 0);
    const sum = toInt(tagText(xml, 'SumNum'), 0);
    const items = [];
    const re = /<(?:Item|Device)\b[^>]*>([\s\S]*?)<\/(?:Item|Device)>/gi;
    let m;
    while ((m = re.exec(String(xml || '')))) {
        const block = m[1];
        const id = tagText(block, 'DeviceID');
        if (!id) continue;
        const statusRaw = tagText(block, 'Status').toUpperCase();
        items.push({
            channel_id: id.slice(0, 64),
            name: tagText(block, 'Name').slice(0, 128) || null,
            status: (statusRaw || 'unknown').slice(0, 16),
            ptz_type: tagText(block, 'PTZType').slice(0, 32) || null,
            manufacturer: tagText(block, 'Manufacturer').slice(0, 128) || null,
            model: tagText(block, 'Model').slice(0, 128) || null,
            parent_id: tagText(block, 'ParentID').slice(0, 64) || null,
            parental: toInt(tagText(block, 'Parental'), 0),
            secrecy: toInt(tagText(block, 'Secrecy'), 0),
            register_way: toInt(tagText(block, 'RegisterWay'), 0),
            ip_address: tagText(block, 'IPAddress').slice(0, 64) || null,
            port: toInt(tagText(block, 'Port'), null),
            is_online: ['ON', 'ONLINE', '1'].includes(statusRaw) ? 1 : 0,
            extra_json: extrasJson(block)
        });
    }
    return { sn, sum, items };
}

/** 多包/分页目录聚合：按 DeviceID 去重，SumNum 达到或空闲超时结束。 */
class CatalogCollector {
    constructor(opts = {}) {
        this.timeoutMs = opts.timeoutMs || 8000;
        this.idleMs = opts.idleMs || 3000;
        this.channels = new Map();
        this.sum = 0;
        this.reason = '';
        this.complete = false;
        this.started = Date.now();
        this.done = false;
        this._resolve = null;
        this.promise = new Promise((resolve) => { this._resolve = resolve; });
        this.timer = setTimeout(() => this.finish('timeout'), this.timeoutMs);
        this.idleTimer = null;
    }

    accept(parsed) {
        if (this.done) return;
        if (Number.isFinite(parsed.sum) && parsed.sum > this.sum) this.sum = parsed.sum;
        for (const item of parsed.items || []) {
            if (item && item.channel_id) this.channels.set(item.channel_id, item);
        }
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => this.finish('idle'), this.idleMs);
        if (this.sum > 0 && this.channels.size >= this.sum) {
            this.finish('complete');
        } else if (this.sum === 0 && (!parsed.items || parsed.items.length === 0)) {
            this.finish('empty');
        }
    }

    finish(reason) {
        if (this.done) return;
        this.done = true;
        clearTimeout(this.timer);
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.reason = reason;
        this.complete = reason === 'complete' || (this.sum > 0 && this.channels.size >= this.sum);
        this._resolve({
            channels: Array.from(this.channels.values()),
            sum: this.sum,
            reason,
            complete: this.complete,
            elapsed_ms: Date.now() - this.started
        });
    }

    fail(reason) {
        if (this.done) return;
        this.done = true;
        clearTimeout(this.timer);
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.reason = reason;
        this._resolve({
            channels: [],
            sum: this.sum,
            reason,
            complete: false,
            failed: true,
            elapsed_ms: Date.now() - this.started
        });
    }

    wait() {
        return this.promise;
    }
}

module.exports = { decodeXml, parseCatalog, CatalogCollector };
