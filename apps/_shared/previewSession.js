/**
 * 权限预览会话：模拟的是「正在配置的角色」，不是某个登录账号。
 *
 * 隔离原则：
 *   - 不使用浏览器级 Cookie，只接受预览请求显式携带的 preview_token（query 或 x-preview-token 头）。
 *   - 普通管理员标签页不带 token，始终使用真实管理员会话。
 *   - 预览身份不复用管理员/任何账号的权限缓存，只使用创建会话时服务端校验过的角色授权范围。
 *   - token 与发起预览的管理员会话绑定（actorUserId），10 分钟过期。
 */
'use strict';

const crypto = require('crypto');

const TTL_MS = 10 * 60 * 1000;
const sessions = new Map();

function sweep() {
    const now = Date.now();
    for (const [token, item] of sessions) {
        if (!item || item.expiresAt <= now) sessions.delete(token);
    }
}

/**
 * @param {number} actorUserId 发起预览的管理员（仅用于绑定，不参与模拟权限）
 * @param {{id?:number, name?:string, draft?:boolean, scopes:Map, adminScope:object, org?:object}} role
 */
function create(actorUserId, role) {
    sweep();
    const token = crypto.randomBytes(24).toString('hex');
    const name = String((role && role.name) || '').trim().slice(0, 64) || '未命名角色';
    sessions.set(token, {
        actorUserId: Number(actorUserId) || 0,
        roleId: Number(role && role.id) || 0,
        roleName: name,
        draft: !!(role && role.draft),
        user: {
            id: 0,
            username: '预览 ' + name,
            role: 'member',
            member_id: null,
            preview: true,
            previewRoleName: name,
            previewScopes: role.scopes,
            previewAdminScope: role.adminScope,
            previewOrg: role.org || { branchId: 0, siteId: 0, agencyId: 0 }
        },
        expiresAt: Date.now() + TTL_MS
    });
    return { token, expiresAt: new Date(Date.now() + TTL_MS).toISOString() };
}

function get(token) {
    const key = String(token || '');
    if (!key) return null;
    const item = sessions.get(key);
    if (!item) return null;
    if (item.expiresAt <= Date.now()) { sessions.delete(key); return null; }
    return item;
}

function close(token) {
    if (token) sessions.delete(String(token));
}

/** 从预览请求中取 token：仅接受显式 query 或请求头，不读 Cookie */
function tokenFromRequest(req) {
    if (!req) return '';
    const header = String((req.headers && req.headers['x-preview-token']) || '');
    if (header) return header;
    if (req.query && req.query.preview_token) return String(req.query.preview_token);
    // Socket.IO engine 请求可能尚未解析 query，从原始 URL 兜底
    try {
        const u = new URL(String(req.url || ''), 'http://preview.local');
        return String(u.searchParams.get('preview_token') || '');
    } catch (_) { return ''; }
}

/** 真实管理员身份（预览中间件用它做绑定校验，不返回模拟身份） */
function realUserId(req) {
    if (!req) return 0;
    if (req.auth && req.auth.sub) return parseInt(req.auth.sub, 10) || 0;
    if (req.session) {
        if (req.session.user_id) return Number(req.session.user_id) || 0;
        if (req.session.user && req.session.user.id) return Number(req.session.user.id) || 0;
    }
    return 0;
}

module.exports = { create, get, close, tokenFromRequest, realUserId, TTL_MS };
