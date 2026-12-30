/**
 * 统一访问控制入口：认证（是谁）与授权（能不能做）分离但在此协作。
 *
 * - 身份一律来自 authCore.authenticate（= ensureUnifiedSession），模块不得自行解析 JWT 或查 users 判断身份。
 * - 权限一律来自 permissions.js，本模块不引入第二套权限模型。
 * - 页面请求返回 HTML / 重定向登录，接口请求返回 JSON；默认拒绝。
 */
'use strict';

const permissions = require('./permissions');
const { authenticate } = require('./authCore');

function esc(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** 是否按接口方式响应错误 */
function wantsJson(req) {
    const p = String((req && req.path) || '');
    if (p.indexOf('/api/') === 0 || p === '/api') return true;
    const accept = String((req && req.headers && req.headers.accept) || '');
    if (accept.indexOf('application/json') !== -1) return true;
    if (String((req && req.headers && req.headers['x-requested-with']) || '').toLowerCase() === 'xmlhttprequest') return true;
    return false;
}

function deny(req, res, status, message, opts) {
    const o = opts || {};
    if (o.json || (!o.loginPath && wantsJson(req))) {
        return res.status(status).json({ success: false, message });
    }
    if (status === 401) {
        // 优先回到用户原本访问的业务深链；仅当原地址无效/指向登录页时才用调用方给的固定首页。
        const original = String((req && req.originalUrl) || '');
        const usable = original.startsWith('/')
            && !original.startsWith('//')
            && !original.startsWith('/login.php');
        const back = usable ? original : (o.fallbackPath || '/');
        return res.redirect('/login.php?redirect=' + encodeURIComponent(back));
    }
    const text = o.denyText || message;
    const link = o.backHref ? '<a href="' + esc(o.backHref) + '">返回</a>' : '';
    return res.status(403).send(
        '<h1>403 禁止访问</h1><p>' + esc(text) + '</p>' + link
    );
}

/** 仅要求已登录（身份有效） */
function requireAuth(opts) {
    const o = opts || {};
    return function authRequired(req, res, next) {
        const user = authenticate(req);
        if (!user) return deny(req, res, 401, o.loginMessage || '未登录', o);
        req.authUser = user;
        next();
    };
}

/** 要求登录 + 指定权限码 */
function requirePermission(code, opts) {
    const o = opts || {};
    return function permissionRequired(req, res, next) {
        const user = authenticate(req);
        if (!user) return deny(req, res, 401, o.loginMessage || '未登录', o);
        if (!code || !permissions.hasPermission(user, code)) {
            return deny(req, res, 403, o.denyMessage || ('权限不足：' + code), o);
        }
        req.authUser = user;
        next();
    };
}

/**
 * 要求登录 + 指定权限码 + 指定组织范围。
 * @param {string} code
 * @param {(req:object)=>{branchId:number,siteId?:number,agencyId?:number}} pickOrg
 */
function requirePermissionIn(code, pickOrg, opts) {
    const o = opts || {};
    return function permissionInRequired(req, res, next) {
        const user = authenticate(req);
        if (!user) return deny(req, res, 401, o.loginMessage || '未登录', o);
        const org = typeof pickOrg === 'function' ? (pickOrg(req) || {}) : (pickOrg || {});
        const allowed = permissions.hasPermissionIn(
            user,
            code,
            Number(org.branchId) || 0,
            Number(org.agencyId) || 0,
            Number(org.siteId) || 0
        );
        if (!allowed) return deny(req, res, 403, o.denyMessage || '超出授权范围', o);
        req.authUser = user;
        next();
    };
}

/** 仅超级管理员 */
function requireSuperAdmin(opts) {
    const o = opts || {};
    return function superAdminRequired(req, res, next) {
        const user = authenticate(req);
        if (!user) return deny(req, res, 401, o.loginMessage || '未登录', o);
        if (!permissions.isSuperAdmin(user)) return deny(req, res, 403, o.denyMessage || '仅超级管理员可访问', o);
        req.authUser = user;
        next();
    };
}

module.exports = { requireAuth, requirePermission, requirePermissionIn, requireSuperAdmin, wantsJson, deny };
