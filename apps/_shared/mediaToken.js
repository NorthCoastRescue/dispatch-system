'use strict';

const crypto = require('crypto');
const path = require('path');

let secret = '';
let ttlSec = 30 * 60;

function configure(opts) {
    if (!opts) return;
    if (opts.secret) secret = String(opts.secret);
    if (opts.ttlSec > 0) ttlSec = Number(opts.ttlSec);
}

/** 媒体签名密钥由主密钥派生，与 JWT/Session 密钥隔离 */
function getSecret() {
    if (!secret) throw new Error('SESSION_SECRET 未配置');
    return crypto.createHmac('sha256', secret).update('dispatch-media-token-v1').digest();
}

function basename(file) {
    return path.basename(String(file || '')).replace(/[/\\]/g, '');
}

function hmac(file, exp, pageToken) {
    return crypto.createHmac('sha256', getSecret())
        .update(file + '\n' + String(exp) + '\n' + String(pageToken || ''))
        .digest('hex')
        .slice(0, 32);
}

function equal(a, b) {
    const x = Buffer.from(String(a || ''), 'utf8');
    const y = Buffer.from(String(b || ''), 'utf8');
    if (x.length !== y.length) return false;
    return crypto.timingSafeEqual(x, y);
}

/** 页面令牌（pageToken）绑定：刷新页面后旧图片直链立即失效 */
function certUrl(file, pageToken) {
    const name = basename(file);
    if (!name) return '';
    const pt = String(pageToken || '');
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    const t = hmac(name, exp, pt);
    return '/get_cert.php?file=' + encodeURIComponent(name) + '&exp=' + exp + '&t=' + t
        + (pt ? '&pt=' + encodeURIComponent(pt) : '');
}

function avatarUrl(file, pageToken) {
    const name = basename(file);
    if (!name) return '';
    const pt = String(pageToken || '');
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    const t = hmac(name, exp, pt);
    return '/get_avatar.php?file=' + encodeURIComponent(name) + '&exp=' + exp + '&t=' + t
        + (pt ? '&pt=' + encodeURIComponent(pt) : '');
}

/** @returns {{ file: string, pageToken: string } | null} */
function verifyQuery(query) {
    const file = basename(query && query.file);
    const exp = parseInt(query && query.exp, 10);
    const t = String((query && query.t) || '');
    const pageToken = String((query && query.pt) || '');
    if (!file || !/^[0-9a-f]{32}$/i.test(t) || !Number.isFinite(exp) || !pageToken) return null;
    const now = Math.floor(Date.now() / 1000);
    if (now >= exp) return null;
    if (exp > now + ttlSec + 60) return null;
    if (!equal(t, hmac(file, exp, pageToken))) return null;
    return { file, pageToken };
}

module.exports = { configure, certUrl, avatarUrl, verifyQuery, basename };
