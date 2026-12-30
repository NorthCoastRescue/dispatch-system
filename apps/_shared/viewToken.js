'use strict';

/**
 * 页面级一次性查看令牌（进程内）。
 *
 * 用途：公开档案/证件页每次渲染都签发一个新令牌，页面内图片链接带上该令牌。
 * 同一 scope（如同一张证件）允许多个令牌并存：多个访客同时打开同一页面时，
 * 各自刷新只吊销自己的旧令牌，不影响其他访客的照片访问。
 * 令牌本身仍有有效期，且与签名资源（file/exp/pageToken）绑定。
 *
 * 说明：为单进程内存实现；多实例部署时需改为共享存储（Redis/MySQL）。
 */

const crypto = require('crypto');

const MAX_ENTRIES = 20000;
let ttlMs = 10 * 60 * 1000;
let lastPrune = 0;

/** token -> { scope, exp } */
const entries = new Map();

function configure(opts) {
    if (opts && opts.ttlSec > 0) ttlMs = Number(opts.ttlSec) * 1000;
}

function sweep(now, force) {
    if (!force && now - lastPrune < 60000) return;
    lastPrune = now;
    for (const [token, rec] of entries) {
        if (!rec || rec.exp <= now) entries.delete(token);
    }
    while (entries.size > MAX_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest == null) break;
        entries.delete(oldest);
    }
}

function issue(scope) {
    const key = String(scope == null ? '' : scope);
    if (!key) return '';
    const now = Date.now();
    sweep(now, false);
    const token = crypto.randomBytes(24).toString('hex');
    entries.set(token, { scope: key, exp: now + ttlMs });
    return token;
}

/** 令牌是否存在且未过期（同一 scope 可有多个有效令牌） */
function isActive(token) {
    const key = String(token == null ? '' : token);
    if (!key) return false;
    const rec = entries.get(key);
    if (!rec) return false;
    if (rec.exp <= Date.now()) {
        entries.delete(key);
        return false;
    }
    return true;
}

/** 消费令牌：仅吊销指定令牌，不影响同一 scope 的其他访客 */
function revoke(token) {
    const key = String(token == null ? '' : token);
    if (!key) return;
    entries.delete(key);
}

function scopeOf(token) {
    const rec = entries.get(String(token == null ? '' : token));
    return rec ? rec.scope : '';
}

module.exports = { configure, issue, isActive, revoke, scopeOf };
