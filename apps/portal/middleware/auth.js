/**
 * Portal 认证/授权中间件：统一委托 authGuard（中央访问控制），保留页面跳转语义。
 */
const authGuard = require('../../_shared/authGuard');

const pageOpts = {
    loginPath: '/login.php',
    backHref: '/dashboard.php',
    denyText: '您的账号没有该功能的访问权限。'
};

function requireLogin(req, res, next) {
    return authGuard.requireAuth(pageOpts)(req, res, next);
}

function requirePermission(perm) {
    return authGuard.requirePermission(perm, pageOpts);
}

function requireSuperAdmin(req, res, next) {
    return authGuard.requireSuperAdmin(Object.assign({}, pageOpts, {
        denyText: '仅超级管理员可访问。'
    }))(req, res, next);
}

module.exports = { requireLogin, requirePermission, requireSuperAdmin };
