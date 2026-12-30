/**
 * 统一会话（跨 portal / RMS / RTLS / WBGT）
 */

const permissions = require('./permissions');

function ensureUnifiedSession(req) {
    if (!req) return null;
    // 权限预览：只读模拟身份优先（写请求已在 server.js 拦截）
    if (req.previewSession && req.previewSession.user) return req.previewSession.user;
    // 认证系统内部异常（令牌校验失败）：本次请求不得回退到旧 Session 身份（fail-closed）
    if (req.authFailed) return null;
    if (req.auth && req.auth.sub) {
        const id = parseInt(req.auth.sub, 10);
        if (id) {
            const user = {
                id,
                username: req.auth.username,
                role: req.auth.role,
                member_id: req.auth.member_id || null
            };
            if (req.session) {
                req.session.user = user;
                req.session.user_id = user.id;
                req.session.username = user.username;
                req.session.role = user.role;
                req.session.member_id = user.member_id;
            }
            return user;
        }
    }
    // 普通身份必须来自本次请求已通过签名、有效期、token_version 和 Session 绑定校验的
    // Access Token。Session 只保存登录上下文，不能单独充当访问凭证。
    return null;
}

function setUnifiedSession(req, user) {
    req.session.user = {
        id: user.id,
        username: user.username,
        role: user.role,
        member_id: user.member_id || null
    };
    req.session.user_id = user.id;
    req.session.username = user.username;
    req.session.role = user.role;
    req.session.member_id = user.member_id || null;
}

function requireUnifiedLogin(req, res, next) {
    const user = ensureUnifiedSession(req);
    if (!user) {
        const nextUrl = encodeURIComponent(req.originalUrl || '/');
        return res.redirect('/login.php?redirect=' + nextUrl);
    }
    next();
}

/** 按权限点校验（未登录跳登录页，无权限返回 403） */
function requireUnifiedPermission(perm) {
    return function (req, res, next) {
        const user = ensureUnifiedSession(req);
        if (!user) {
            const nextUrl = encodeURIComponent(req.originalUrl || '/');
            return res.redirect('/login.php?redirect=' + nextUrl);
        }
        if (!permissions.hasPermission(user, perm)) {
            return res.status(403).json({ success: false, message: '权限不足' });
        }
        next();
    };
}

/** Express / Socket.IO 共用：从 req 或 socket.request 取用户 */
function getUserFromRequest(reqLike) {
    if (!reqLike) return null;
    return ensureUnifiedSession(reqLike);
}

function isSuperAdminUser(user) {
    return permissions.isSuperAdmin(user);
}

module.exports = {
    ensureUnifiedSession,
    setUnifiedSession,
    requireUnifiedLogin,
    requireUnifiedPermission,
    getUserFromRequest,
    isSuperAdminUser
};
