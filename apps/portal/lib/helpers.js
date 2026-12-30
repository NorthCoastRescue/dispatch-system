const crypto = require('crypto');
const authCore = require('../../_shared/authCore');

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function ensureCsrf(req) {
    if (!req.session.csrf_token) {
        req.session.csrf_token = crypto.randomBytes(32).toString('hex');
    }
    return req.session.csrf_token;
}

function verifyCsrf(req) {
    const token = req.body && req.body.csrf_token;
    const expect = req.session && req.session.csrf_token;
    if (!token || !expect) return false;
    const a = Buffer.from(String(token), 'utf8');
    const b = Buffer.from(String(expect), 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 密码校验/哈希/策略统一由中央认证核心提供（此处仅转出，保持调用方兼容） */
const dummyPasswordHash = authCore.dummyPasswordHash;
const verifyPassword = authCore.verifyPassword;
const hashPassword = authCore.hashPassword;
const passwordMeetsPolicy = authCore.passwordMeetsPolicy;

function passwordPolicyMessage() {
    return '密码须 8～72 位，且同时包含大写字母、小写字母、数字和符号。';
}

function formatDateInput(value) {
    if (!value) return '';
    if (value instanceof Date) {
        const y = value.getFullYear();
        const m = String(value.getMonth() + 1).padStart(2, '0');
        const d = String(value.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }
    return String(value).slice(0, 10);
}

module.exports = {
    escapeHtml,
    ensureCsrf,
    verifyCsrf,
    verifyPassword,
    hashPassword,
    dummyPasswordHash,
    passwordMeetsPolicy,
    passwordPolicyMessage,
    formatDateInput
};
