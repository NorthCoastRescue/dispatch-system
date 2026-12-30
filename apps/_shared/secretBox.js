'use strict';

/**
 * 敏感字段（TOTP 密钥）静态加密：AES-256-GCM。
 * 密钥由 SESSION_SECRET 派生；历史明文值仍可直接读取（解密函数原样返回）。
 */

const crypto = require('crypto');

const PREFIX = 'enc:v1:';

let key = null;

function configure(opts) {
    const secret = opts && opts.secret ? String(opts.secret) : '';
    if (!secret) return;
    key = crypto.createHash('sha256').update('totp-secret:' + secret, 'utf8').digest();
}

function isEncrypted(value) {
    return typeof value === 'string' && value.startsWith(PREFIX);
}

function isConfigured() {
    return !!key;
}

function encrypt(plain) {
    const text = String(plain == null ? '' : plain);
    if (!text) return text;
    if (isEncrypted(text)) return text;
    if (!key) throw new Error('secretBox 未配置密钥');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return PREFIX + Buffer.concat([iv, tag, body]).toString('base64');
}

function decrypt(value) {
    if (!isEncrypted(value)) return value == null ? '' : String(value);
    if (!key) return '';
    try {
        const buf = Buffer.from(String(value).slice(PREFIX.length), 'base64');
        const iv = buf.subarray(0, 12);
        const tag = buf.subarray(12, 28);
        const body = buf.subarray(28);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    } catch (_) {
        return '';
    }
}

module.exports = { configure, isConfigured, isEncrypted, encrypt, decrypt, PREFIX };
