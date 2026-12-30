/**
 * 权限预览服务端安全边界。
 *
 * - 携带有效 token：请求按预览角色身份处理；所有非只读方法只返回“模拟成功”，不进入业务处理器。
 * - token 存在但无效/过期/不属于当前管理员：直接拒绝，绝不回退为管理员身份。
 * - 预览页面发出的请求（x-preview-request: 1）缺少 token：拒绝，避免令牌丢失后按管理员执行。
 * - 未携带任何预览标记：正常管理员请求，原样放行。
 */
'use strict';

const READ_METHODS = ['GET', 'HEAD', 'OPTIONS'];

function http(opts) {
    const store = opts.store;
    const exempt = opts.exempt || [];
    return function previewGuard(req, res, next) {
        const p = String(req.path || '');
        const method = String(req.method || 'GET').toUpperCase();
        const isRead = READ_METHODS.indexOf(method) !== -1;
        if (exempt.indexOf(p) !== -1) return next();

        const token = store.tokenFromRequest(req);
        const marked = String((req.headers && req.headers['x-preview-request']) || '') === '1';
        // 权限管理接口仅对“无预览标记”的管理员标签页豁免；预览请求仍按角色身份判定
        if (isRead && p.indexOf('/api/access/') === 0 && !token && !marked) return next();
        const sess = token ? store.get(token) : null;
        if (token && !sess) {
            return res.status(403).json({ success: false, message: '权限预览已失效，请重新打开预览' });
        }
        if (!sess) {
            // 预览页发出的请求（标记头或来源是预览页）缺令牌时拒绝，不回退管理员
            const referer = String((req.headers && req.headers.referer) || '');
            const fromPreview = marked || /\/permission_preview\.php(\?|$)/.test(referer) || /[?&]preview_token=/.test(referer);
            if (fromPreview) return res.status(403).json({ success: false, message: '预览上下文丢失，已拒绝请求' });
            return next();
        }
        if (store.realUserId(req) !== sess.actorUserId) {
            return res.status(403).json({ success: false, message: '权限预览令牌与当前管理员会话不匹配' });
        }
        req.previewSession = sess;
        if (isRead) return next();

        // 写操作一律进入模拟分支：不调用任何业务处理器，不触碰数据库/文件/日志
        if (/\/api\//.test(p)) {
            return res.status(200).json({
                success: true,
                preview: true,
                simulated: true,
                message: '预览模式：操作已模拟，未写入真实数据'
            });
        }
        const back = String((req.headers && req.headers.referer) || '');
        const fallback = '/permission_preview.php?token=' + encodeURIComponent(token);
        return res.redirect(303, back || fallback);
    };
}

/** Socket.IO：预览令牌一律拒绝建立连接（含写事件与被动的实时推送） */
function socket(store) {
    return function previewSocketGuard(req, res, next) {
        const token = store.tokenFromRequest(req);
        if (!token) return next();
        const sess = store.get(token);
        if (!sess) return next(new Error('preview_token_invalid'));
        if (store.realUserId(req) !== sess.actorUserId) return next(new Error('preview_token_mismatch'));
        return next(new Error('preview_readonly'));
    };
}

module.exports = { http, socket, READ_METHODS };
