/**
 * GB28181 RecordInfo 响应解析与多包聚合。
 *
 * 只做协议数据转换；权限、组织与落库由 AREON 负责。
 */
'use strict';

const { decodeXml } = require('./catalog');

function tagText(xml, tag) {
    const re = new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i');
    const m = String(xml || '').match(re);
    return m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim() : '';
}

function toInt(value, fallback) {
    const n = parseInt(String(value || '').trim(), 10);
    return Number.isFinite(n) ? n : fallback;
}

/** 解析 RecordInfo 响应；返回 {sn, sum, device_id, items}。 */
function parseRecordInfo(xml) {
    const text = String(xml || '');
    const sn = toInt(tagText(text, 'SN'), 0);
    const sum = toInt(tagText(text, 'SumNum'), 0);
    const items = [];
    const re = /<(?:Item|Record)\b[^>]*>([\s\S]*?)<\/(?:Item|Record)>/gi;
    let m;
    while ((m = re.exec(text))) {
        const block = m[1];
        const channelId = tagText(block, 'DeviceID');
        const startTime = tagText(block, 'StartTime');
        const endTime = tagText(block, 'EndTime');
        if (!channelId && !startTime) continue;
        items.push({
            channel_id: channelId.slice(0, 64),
            name: tagText(block, 'Name').slice(0, 128) || null,
            file_path: tagText(block, 'FilePath').slice(0, 255) || null,
            address: tagText(block, 'Address').slice(0, 255) || null,
            start_time: startTime.slice(0, 32),
            end_time: endTime.slice(0, 32),
            type: tagText(block, 'Type').slice(0, 32) || null,
            file_size: toInt(tagText(block, 'FileSize'), null),
            secrecy: toInt(tagText(block, 'Secrecy'), 0)
        });
    }
    return { sn, sum, device_id: tagText(text, 'DeviceID').slice(0, 64), items };
}

/** 多包/分页聚合：按 通道+文件路径+开始时间 去重，SumNum 达到或空闲超时结束。 */
class RecordCollector {
    constructor(opts = {}) {
        this.timeoutMs = opts.timeoutMs || 15000;
        this.idleMs = opts.idleMs || 5000;
        this.items = new Map();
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
            if (!item) continue;
            const key = [item.channel_id, item.file_path || '', item.start_time || ''].join('|');
            this.items.set(key, item);
        }
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => this.finish('idle'), this.idleMs);
        if (this.sum > 0 && this.items.size >= this.sum) {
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
        this.complete = reason === 'complete' || (this.sum > 0 && this.items.size >= this.sum);
        this._resolve({
            records: Array.from(this.items.values()),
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
            records: [], sum: this.sum, reason, complete: false, failed: true,
            elapsed_ms: Date.now() - this.started
        });
    }

    wait() {
        return this.promise;
    }
}

module.exports = { decodeXml, parseRecordInfo, RecordCollector };
