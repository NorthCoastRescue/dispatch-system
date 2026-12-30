/**
 * AREON - 单端口融合入口
 * Advanced Response & Emergency Operations Network
 * 模块：portal / RMS / RTLS / WBGT / Inventory / Forms
 * node server.js
 *
 * 未安装时只提供 /setup.php，不加载业务模块。
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');

const { loadLocalEnv, envGet } = require('./apps/_shared/env');
const setup = require('./apps/_shared/setup');
const csp = require('./apps/_shared/csp');
const viewToken = require('./apps/_shared/viewToken');
const deviceInfo = require('./apps/_shared/deviceInfo');
const permissions = require('./apps/_shared/permissions');
const certSchema = require('./apps/_shared/certSchema');
const previewSession = require('./apps/_shared/previewSession');
const previewGuard = require('./apps/_shared/previewGuard');
const authCore = require('./apps/_shared/authCore');
const memberIntegrity = require('./apps/_shared/memberIntegrity');
const fileLog = require('./apps/_shared/fileLog');

fileLog.install(path.join(__dirname, 'logs'));

csp.init([path.join(__dirname, 'apps')]);

let trustProxyEnabled = false;
let gb28181Supervisor = null;

function isSameOriginRequest(req, trustProxy) {
    const site = String((req.headers && req.headers['sec-fetch-site']) || '').toLowerCase();
    if (site && site !== 'same-origin' && site !== 'none') return false;
    const origin = String((req.headers && req.headers.origin) || '');
    if (!origin) return true;
    let originHost = '';
    try {
        originHost = new URL(origin).host;
    } catch (_) {
        return false;
    }
    const hosts = [String((req.headers && req.headers.host) || '')];
    // 反向代理改写 Host 时，用 X-Forwarded-Host 兜底（浏览器无法跨站伪造该头）
    const xfh = String((req.headers && req.headers['x-forwarded-host']) || '').split(',')[0].trim();
    if (xfh) hosts.push(xfh);
    return hosts.indexOf(originHost) !== -1;
}

function requireSameOrigin(req, res, next) {
    if (isSameOriginRequest(req, trustProxyEnabled)) return next();
    return res.status(403).json({ success: false, message: '非法请求来源' });
}

function securityHeaders(req, res, next) {
    const nonce = crypto.randomBytes(16).toString('base64');
    res.locals.cspNonce = nonce;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=(), payment=()');
    if ((req.secure || trustProxyEnabled) && !res.getHeader('Strict-Transport-Security')) {
        res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    }
    res.setHeader('Content-Security-Policy', csp.build(nonce));
    next();
}

function startSetupMode() {
    const rootEnv = loadLocalEnv(__dirname);
    const PORT = Number(envGet(rootEnv, 'PORT', '12000')) || 12000;
    const app = express();
    const server = http.createServer(app);
    app.disable('x-powered-by');
    app.use(securityHeaders);
    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());
    app.use(session({
        name: 'dispatch.sid',
        secret: crypto.randomBytes(32).toString('hex'),
        resave: false,
        saveUninitialized: true,
        cookie: { httpOnly: true, sameSite: 'lax' }
    }));
    app.use('/platform', express.static(path.join(__dirname, 'apps', '_shared', 'public')));
    setup.mount(app, {
        onDone: () => setTimeout(() => process.exit(0), 1500)
    });
    app.use((req, res) => res.redirect('/setup.php'));
    server.listen(PORT, '0.0.0.0', () => {
        console.log('========================================');
        console.log(' 首次安装');
        console.log(` 打开: http://localhost:${PORT}/setup.php`);
        console.log('========================================');
    });
}

function isUsableSessionSecret(value) {
    const s = String(value || '').trim();
    if (s.length < 16) return false;
    if (/_unified_secret$/.test(s)) return false;
    if (s.startsWith('change_me') || s.startsWith('dev_only')) return false;
    return true;
}

async function startFull() {
    const { Server } = require('socket.io');
    const { ensureUnifiedSession, requireUnifiedLogin } = require('./apps/_shared/session');
    const {
        loadSettings, saveSettings, getCategoryDefs, ensureReady, redactSettingsForClient,
        publicSettingsForClient, runtimeSettingsForClient, detectLogsRetentionChange
    } = require('./apps/_shared/systemSettings');
    const authTokens = require('./apps/_shared/authTokens');
    const mediaToken = require('./apps/_shared/mediaToken');
    const rateLimit = require('./apps/_shared/rateLimit');
    const authSecurity = require('./apps/_shared/authSecurity');
    const { verifyPassword, verifyCsrf } = require('./apps/portal/lib/helpers');
    const { confirmLogRetentionChange } = require('./apps/_shared/terminalConfirm');
    const { getOrgPool, ensureSessionTables } = require('./apps/_shared/orgDb');
    const MysqlSessionStore = require('./apps/_shared/mysqlSessionStore');
    const pwa = require('./apps/_shared/pwa');
    const { createApp: createPortal } = require('./apps/portal');
    const { createApp: createRms } = require('./apps/rms');
    const { createApp: createRtls } = require('./apps/rtls');
    const { createApp: createWbgt } = require('./apps/wbgt');
    const { createApp: createInventory } = require('./apps/inventory');
    const { createApp: createForms } = require('./apps/forms');
    const { createApp: createDevice } = require('./apps/device');
    const { ensureOrgLogTables, scrubSettingsLogSecrets } = require('./apps/portal/lib/orgLog');
    const { ensureRmsLogTables } = require('./apps/rms/lib/dispatchLog');
    const unifiedDb = require('./apps/_shared/db');
    try {
        gb28181Supervisor = require('./services/gb28181/lib/supervisor');
    } catch (err) {
        console.warn('[gb28181] 协议服务模块不可用，跳过自动启动:', err && err.message ? err.message : err);
    }

    const rootEnv = loadLocalEnv(__dirname);
    const PORT = Number(envGet(rootEnv, 'PORT', '12000')) || 12000;
    const SESSION_SECRET = envGet(rootEnv, 'SESSION_SECRET', '');
    const TRUST_PROXY = envGet(rootEnv, 'TRUST_PROXY', '0') === '1';
    const ACCESS_TTL_SEC = Number(envGet(rootEnv, 'TOKEN_ACCESS_TTL_SEC', '900')) || 900;
    const REFRESH_TTL_SEC = Number(envGet(rootEnv, 'TOKEN_REFRESH_TTL_SEC', '86400')) || 86400;
    const CERT_URL_TTL_SEC = Number(envGet(rootEnv, 'CERT_URL_TTL_SEC', '1800')) || 1800;
    const JWT_ISSUER = envGet(rootEnv, 'JWT_ISSUER', 'areon-dispatch');
    const JWT_AUDIENCE = envGet(rootEnv, 'JWT_AUDIENCE', 'areon-dispatch-web');

    if (!isUsableSessionSecret(SESSION_SECRET)) {
        console.error('[安全] 未配置强随机 SESSION_SECRET，拒绝启动。');
        console.error('  请在根目录 .env 设置至少 16 位随机串，勿使用示例值。');
        console.error('  空仓库请先 npm start 走安装页（会自动写入 .env），或复制 .env.example 为 .env 后填写。');
        process.exit(1);
    }

    trustProxyEnabled = !!TRUST_PROXY;

    const orgPool = getOrgPool();
    await require('./apps/_shared/schemaContract').assertReady(orgPool);
    await ensureSessionTables(orgPool);
    authSecurity.configure({ trustProxy: TRUST_PROXY, pool: orgPool, secret: SESSION_SECRET });
    await authSecurity.ensureSchema(orgPool);
    // 账号初始化列/凭证表：保证登录查询与成员开户在旧库上也可用
    await require('./apps/portal/lib/accountLifecycle').ensure(orgPool);
    // Member/User 双向一对一数据库门禁（独立创建 Member、单独删除 User 会被拒绝）
    await memberIntegrity.ensure(orgPool);
    await ensureOrgLogTables(orgPool);
    // 历史日志里的旧密钥后台脱敏，不阻塞启动（界面侧已按字段名隐藏）
    scrubSettingsLogSecrets(orgPool).then((scrubbed) => {
        if (scrubbed && scrubbed.updated) {
            console.log('[安全] 已脱敏历史系统设置日志:', scrubbed.updated, '条');
        }
    }).catch((err) => {
        console.warn('[安全] 历史设置日志脱敏失败:', err && err.message ? err.message : err);
    });
    // 历史明文 TOTP 密钥迁移为加密存储，同样后台执行
    authSecurity.encryptLegacyTotpSecrets().then((migrated) => {
        if (migrated && migrated.updated) {
            console.log('[安全] 已加密历史 TOTP 密钥:', migrated.updated, '条');
        }
    }).catch((err) => {
        console.warn('[安全] TOTP 密钥加密迁移失败:', err && err.message ? err.message : err);
    });
    await ensureRmsLogTables(orgPool);
    // 数据库启动断言：统一模式下 core/telemetry 必须同库；配置 DB_EXPECT_NAME 时校验库名
    try {
        const dbHealth = await unifiedDb.assertSingleDatabase();
        console.log('[DB] core=' + dbHealth.core_database + ' telemetry=' + dbHealth.telemetry_database
            + ' unified=' + (dbHealth.same_database ? 'yes' : 'no'));
        if (!dbHealth.same_database) {
            console.warn('[DB] 当前处于分库过渡模式：设置 DB_UNIFIED=1 并统一 DB_NAME 后将强制同库校验');
        }
    } catch (err) {
        console.error('[DB] 启动断言失败：' + (err && err.message ? err.message : err));
        process.exit(1);
    }
    authSecurity.startPurgeLoop();

    // 资质表结构补列（cert_status / 队内资质 expiry_date），后台执行不阻塞启动
    certSchema.ensureCertColumns().catch((err) => {
        console.warn('[certs] 表结构准备失败:', err && err.message ? err.message : err);
    });

    // 角色与权限：初始化权限矩阵，并把首个管理员升级为超级管理员
    permissions.configure({ pool: orgPool });
    await permissions.ensureTables(orgPool);
    await permissions.refresh();
    // 临时授权到期后自动重算权限；请求侧还会在精确到期时刻 fail-closed
    permissions.startExpiryLoop(10000);
    permissions.ensureRoles().then((res) => {
        if (res && (res.promoted || res.normalized)) {
            console.log('[权限] 角色迁移完成：升级超级管理员', res.promoted, '个，归一旧角色', res.normalized, '个');
        }
    }).catch((err) => {
        console.warn('[权限] 角色迁移失败:', err && err.message ? err.message : err);
    });

    authTokens.configure({
        secret: SESSION_SECRET,
        trustProxy: TRUST_PROXY,
        accessTtlSec: ACCESS_TTL_SEC,
        refreshTtlSec: REFRESH_TTL_SEC,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        pool: orgPool,
        onRefreshReplay: (userId, reason) => authCore.invalidateUser(userId, reason)
    });
    await authTokens.hydrateRefreshStore();
    mediaToken.configure({ secret: SESSION_SECRET, ttlSec: CERT_URL_TTL_SEC });
    rateLimit.configure({ trustProxy: TRUST_PROXY });
    deviceInfo.configure({ trustProxy: TRUST_PROXY });
    viewToken.configure({
        ttlSec: Number(envGet(rootEnv, 'VIEW_TOKEN_TTL_SEC', '600')) || 600
    });

    const app = express();
    const server = http.createServer(app);

    if (TRUST_PROXY) {
        app.set('trust proxy', 1);
    }

    const rmsIo = new Server(server, {
        path: '/rms/socket.io',
        cors: { origin: false },
        allowRequest: (req, callback) => {
            callback(null, isSameOriginRequest(req, TRUST_PROXY));
        }
    });

    // RS232 现场客户端 WSS 通道（与 Socket.IO 共用端口，仅处理 /device/serial/ws）
    try {
        require('./apps/device/lib/serialWs').attach(server);
    } catch (err) {
        console.warn('[serial-ws] 挂载失败:', err && err.message ? err.message : err);
    }

    // 权限/账号/登出失效：由中央认证核心统一清理令牌版本缓存并断开该账号已建立的 Socket
    authCore.attachSocket(rmsIo);

    const sessionMiddleware = session({
        name: TRUST_PROXY ? '__Host-dispatch.sid' : 'dispatch.sid',
        secret: SESSION_SECRET,
        store: new MysqlSessionStore(orgPool),
        resave: false,
        saveUninitialized: false,
        cookie: {
            maxAge: REFRESH_TTL_SEC * 1000,
            httpOnly: true,
            sameSite: 'lax',
            secure: TRUST_PROXY ? true : 'auto'
        }
    });

    app.disable('x-powered-by');
    app.use(securityHeaders);
    app.use(sessionMiddleware);
    app.use(authTokens.middleware);
    // 所有状态变更请求统一执行同源校验；模块级检查保留为纵深防御。
    app.use((req, res, next) => {
        if (['GET', 'HEAD', 'OPTIONS'].indexOf(req.method) !== -1) return next();
        return requireSameOrigin(req, res, next);
    });
    // 权限预览：模拟的是正在配置的角色；写操作在服务端进入模拟分支（不执行任何业务写入）
    const PREVIEW_EXEMPT = ['/permission_preview.php', '/api/access/preview-session', '/api/access/preview-session/close', '/api/access/preview/action'];
    const PREVIEW_SCRIPT = '(function(){var s=document.currentScript;var t=s&&s.getAttribute("data-preview-token");if(!t)return;'
        + 'function withToken(u){try{var x=new URL(u,location.href);x.searchParams.set("preview_token",t);return x.toString();}catch(e){return u;}}'
        + 'var of=window.fetch;window.fetch=function(i,o){o=o||{};var h=new Headers(o.headers||{});h.set("x-preview-token",t);h.set("x-preview-request","1");o.headers=h;return of(i,o);};'
        + 'var oo=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){return oo.call(this,m,withToken(u),arguments[2],arguments[3],arguments[4]);};'
        + 'if(navigator.sendBeacon){var ob=navigator.sendBeacon.bind(navigator);navigator.sendBeacon=function(u,d){return ob(withToken(u),d);};}'
        + 'var OE=window.EventSource;if(OE){window.EventSource=function(u,c){return new OE(withToken(u),c);};window.EventSource.prototype=OE.prototype;}'
        + 'var OW=window.WebSocket;if(OW){window.WebSocket=function(u,p){var x=withToken(u);return p?new OW(x,p):new OW(x);};window.WebSocket.prototype=OW.prototype;}'
        + 'document.addEventListener("click",function(e){var a=e.target&&e.target.closest?e.target.closest("a[href]"):null;if(!a)return;'
        + 'var h=a.getAttribute("href");if(!h||h.charAt(0)==="#"||/^(mailto:|tel:|javascript:)/i.test(h))return;a.setAttribute("href",withToken(h));},true);'
        + 'document.addEventListener("submit",function(e){var f=e.target;if(f&&f.action)f.action=withToken(f.action);},true);'
        + '})();';
    const PREVIEW_SCRIPT_HASH = crypto.createHash('sha256').update(PREVIEW_SCRIPT, 'utf8').digest('base64');
    const PREVIEW_PUBLIC = [
        ['/rms', path.join(__dirname, 'apps', 'rms', 'public')],
        ['/rtls', path.join(__dirname, 'apps', 'rtls', 'public')],
        ['/inventory', path.join(__dirname, 'apps', 'inventory', 'public')],
        ['/forms', path.join(__dirname, 'apps', 'forms', 'public')],
        ['/wbgt', path.join(__dirname, 'apps', 'wbgt', 'public')]
    ];
    /** 预览静态 HTML 入口：命中时读文件后注入 token 传播脚本，避免 static 流式响应绕过 */
    function previewHtmlFile(urlPath) {
        for (const [prefix, root] of PREVIEW_PUBLIC) {
            if (urlPath !== prefix && urlPath.indexOf(prefix + '/') !== 0) continue;
            let rel = urlPath.slice(prefix.length) || '/';
            if (rel.endsWith('/')) rel += 'index.html';
            if (!/\.html?$/i.test(rel)) return null;
            const file = path.normalize(path.join(root, rel));
            if (file !== root && file.indexOf(root + path.sep) !== 0) return null;
            try { return fs.statSync(file).isFile() ? file : null; } catch (_) { return null; }
        }
        return null;
    }
    function injectPreview(html, token) {
        const tag = '<script data-preview-token="' + token + '">' + PREVIEW_SCRIPT + '</script>';
        return html.indexOf('</body>') !== -1 ? html.replace('</body>', tag + '</body>') : html + tag;
    }
    app.use(previewGuard.http({ store: previewSession, exempt: PREVIEW_EXEMPT }));
    // 仅对已通过预览边界的请求注入令牌传播脚本（页面 / 静态 HTML 入口）
    app.use((req, res, next) => {
        const sess = req.previewSession;
        if (!sess) return next();
        const p = String(req.path || '');
        const token = previewSession.tokenFromRequest(req);
        const csp = res.getHeader('Content-Security-Policy');
        if (typeof csp === 'string' && csp.indexOf(PREVIEW_SCRIPT_HASH) === -1) {
            res.setHeader('Content-Security-Policy', csp.replace('script-src ', "script-src 'sha256-" + PREVIEW_SCRIPT_HASH + "' "));
        }
        const rawSend = res.send.bind(res);
        res.send = function (body) {
            if (typeof body === 'string' && /<html[\s>]/i.test(body) && body.indexOf('data-preview-token') === -1) {
                body = injectPreview(body, token);
            }
            return rawSend(body);
        };
        const file = previewHtmlFile(p);
        if (file) {
            try {
                return res.type('html').send(injectPreview(fs.readFileSync(file, 'utf8'), token));
            } catch (_) { /* 回落到后续静态中间件 */ }
        }
        next();
    });
    // 访问日志：只记录动态接口/关键页面，写入 logs/app-YYYYMMDD.log
    app.use(fileLog.httpLogger());
    rmsIo.engine.use(sessionMiddleware);
    rmsIo.engine.use(authTokens.middleware);
    rmsIo.engine.use(previewGuard.socket(previewSession));

    // 必须挂在 /platform 静态目录之前：manifest 由系统设置动态生成，否则会被静态文件抢先
    pwa.mount(app);
    app.use('/platform', express.static(path.join(__dirname, 'apps', '_shared', 'public')));
    pwa.ensureIcons().then((result) => {
        if (result && result.built && result.built.length) {
            console.log('[pwa] 已由 icon-source.png 生成图标:', result.built.join(', '));
        }
    }).catch((err) => {
        console.warn('[pwa] 图标派生失败（保留现有图标）:', err && err.message ? err.message : err);
    });

    app.get('/api/health', async (req, res) => {
        try {
            const h = await unifiedDb.health();
            res.json({
                ok: h.connected && (!h.unified || h.same_database),
                database: {
                    connected: h.connected,
                    same_database: h.same_database,
                    core: h.core,
                    telemetry: h.telemetry,
                    schema_managed: h.schema_managed,
                    schema_mutation_attempts_blocked: h.schema_mutation_attempts_blocked
                }
            });
        } catch (err) {
            res.status(500).json({ ok: false, database: { connected: false } });
        }
    });

    app.get('/api/session', async (req, res) => {
        const user = ensureUnifiedSession(req);
        if (!user) return res.json({ success: false });
        if (user.preview) {
            // 预览身份只暴露角色名与角色权限，不返回管理员令牌信息
            return res.json({
                success: true,
                user: {
                    id: 0, username: user.username, role: user.role,
                    member_id: null, preview: true, preview_role: user.previewRoleName
                },
                permissions: permissions.permissionsForUser(user),
                auth: null,
                totp_enabled: false
            });
        }
        const meta = authTokens.tokenMeta(req.auth, req.authRefresh);
        res.json({
            success: true,
            user,
            permissions: permissions.permissionsForUser(user),
            auth: meta,
            totp_enabled: await authSecurity.userHas2fa(user.id)
        });
    });

    app.get('/api/reauth', async (req, res) => {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false });
        res.json({
            success: true,
            totp: await authSecurity.userHas2fa(user.id),
            fresh: authSecurity.hasFreshReauth(req)
        });
    });

    app.post('/api/reauth', express.json(), requireSameOrigin, async (req, res) => {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        try {
            const result = await authSecurity.verifyReauth(req, req.body || {}, verifyPassword);
            if (!result.ok) return res.status(403).json({ success: false, message: result.error });
            res.json({ success: true });
        } catch (err) {
            console.error(err);
            res.status(500).json({ success: false, message: '二次授权失败' });
        }
    });

    app.post('/api/auth/refresh', express.json(), requireSameOrigin, (req, res) => {
        Promise.resolve(authTokens.refreshHandler(req, res)).catch((err) => {
            console.warn('[auth] refresh:', err && err.message ? err.message : err);
            if (!res.headersSent) {
                res.status(500).json({ success: false, message: '刷新失败，请重新登录' });
            }
        });
    });

    app.post('/api/auth/logout', express.json({ strict: false }), requireSameOrigin, (req, res) => {
        authCore.logout(req, res).then(() => {
            if (!res.headersSent) res.json({ success: true });
        }).catch((err) => {
            console.warn('[auth] logout:', err && err.message ? err.message : err);
            if (!res.headersSent) {
                res.status(500).json({ success: false, message: '退出失败，请重试' });
            }
        });
    });

    app.post('/api/auth/logout-all', express.json({ strict: false }), requireSameOrigin, async (req, res) => {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        try {
            await authCore.invalidateUser(user.id, 'logout_all');
        } catch (err) {
            console.warn('[auth] logout-all:', err && err.message ? err.message : err);
            return res.status(500).json({ success: false, message: '全设备退出未完成，请重试' });
        } finally {
            authTokens.clearAuthCookies(req, res);
            if (req.session) {
                await new Promise((resolve) => req.session.destroy(() => resolve()));
            }
        }
        if (!res.headersSent) res.json({ success: true });
    });

    app.get('/api/runtime-config', async (req, res) => {
        try {
            const settings = await loadSettings();
            const user = ensureUnifiedSession(req);
            res.set('Cache-Control', 'no-store');
            res.json({
                success: true,
                authenticated: !!user,
                settings: user ? runtimeSettingsForClient(settings) : publicSettingsForClient(settings)
            });
        } catch (err) {
            res.status(500).json({ success: false, message: '读取运行配置失败' });
        }
    });

    app.get('/api/system-settings', async (req, res) => {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        if (!permissions.hasPermission(user, 'system.settings.view')
            && !permissions.hasPermission(user, 'system.settings.manage')) {
            return res.status(403).json({ success: false, message: '需要系统设置查看权限' });
        }
        try {
            const settings = await loadSettings();
            res.set('Cache-Control', 'no-store');
            res.json({
                success: true,
                settings: redactSettingsForClient(settings),
                categories: getCategoryDefs()
            });
        } catch (err) {
            res.status(500).json({ success: false, message: '读取系统设置失败' });
        }
    });

    app.put('/api/system-settings', express.json(), requireSameOrigin, async (req, res) => {
        const user = ensureUnifiedSession(req);
        if (!user) {
            return res.status(401).json({ success: false, message: '未登录' });
        }
        if (!permissions.hasPermission(user, 'system.settings.manage')) {
            return res.status(403).json({ success: false, message: '需要系统设置权限' });
        }
        if (!verifyCsrf(req)) {
            return res.status(403).json({ success: false, message: 'CSRF 校验失败，请刷新页面后重试。' });
        }
        try {
            const incoming = req.body && req.body.settings ? req.body.settings : req.body;
            const logChange = await detectLogsRetentionChange(incoming);
            if (logChange.changed) {
                const re = await authSecurity.verifyReauth(req, req.body || {}, verifyPassword, { force: true });
                if (!re.ok) {
                    return res.status(403).json({ success: false, message: re.error || '二次授权失败', need_reauth: true });
                }
                req.socket && req.socket.setTimeout && req.socket.setTimeout(6 * 60 * 1000);
                const summary = logChange.diffs.map((d) => d.label + ': ' + d.before + '→' + d.after).join('；');
                const term = await confirmLogRetentionChange({
                    actor: user.username,
                    summary
                });
                if (!term.ok) {
                    return res.status(409).json({ success: false, message: term.error || '服务器终端未确认' });
                }
            }
            const ip = deviceInfo.fromReq(req).ip || null;
            const result = await saveSettings(incoming, {
                actorUserId: user.id,
                actorUsername: user.username,
                ip
            });
            if (!result.ok) {
                return res.status(400).json({
                    success: false,
                    message: result.errors.join('；'),
                    errors: result.errors,
                    settings: result.settings
                });
            }
            if (logChange.changed) {
                authSecurity.purgeExpiredLogs().catch(() => {});
            }
            try {
                require('./apps/device/lib/serialManager').settingsChanged().catch(() => {});
            } catch (_) { /* 串口管理器不可用不影响设置保存 */ }
            try {
                require('./apps/device/lib/mqttManager').settingsChanged().catch(() => {});
            } catch (_) { /* MQTT 管理器不可用不影响设置保存 */ }
            try {
                const rtls = require('./apps/rtls');
                if (rtls && typeof rtls.reloadMqtt === 'function') rtls.reloadMqtt().catch(() => {});
            } catch (_) { /* RTLS 不可用不影响设置保存 */ }
            try {
                const wbgt = require('./apps/wbgt');
                if (wbgt && typeof wbgt.reloadMqtt === 'function') wbgt.reloadMqtt().catch(() => {});
            } catch (_) { /* WBGT 不可用不影响设置保存 */ }
            res.json({
                success: true,
                settings: redactSettingsForClient(result.settings),
                message: logChange.changed ? '系统设置已保存（日志保留已由终端确认）' : '系统设置已保存'
            });
        } catch (err) {
            res.status(500).json({ success: false, message: '保存系统设置失败' });
        }
    });

    ensureReady().catch((err) => {
        console.warn('[systemSettings] 启动预热失败（将在首次请求重试）:', err.message);
    });

    const portalApp = createPortal();
    const rmsApp = createRms({ io: rmsIo });
    const rtlsApp = createRtls();
    const wbgtApp = createWbgt();
    const inventoryApp = createInventory();
    try { require('./apps/inventory/lib/expiryNotifier').start(rmsIo); } catch (err) {
        console.warn('[inventory-expiry] 启动失败:', err && err.message ? err.message : err);
    }
    const formsApp = createForms();
    const deviceApp = createDevice();

    app.post('/api/public-report', (req, res, next) => rmsApp(req, res, next));
    app.get('/api/public-report-status', (req, res, next) => rmsApp(req, res, next));
    // 站内通知（铃铛）在门户等非 RMS 页面也要可读、可标记已读
    app.get('/api/notifications', (req, res, next) => rmsApp(req, res, next));
    app.post('/api/notifications/read', (req, res, next) => rmsApp(req, res, next));
    app.post('/api/notifications/read-all', (req, res, next) => rmsApp(req, res, next));

    app.use('/rms', rmsApp);
    app.use('/rtls', requireUnifiedLogin, rtlsApp);
    app.use('/wbgt', requireUnifiedLogin, wbgtApp);
    app.use('/inventory', requireUnifiedLogin, inventoryApp);
    app.use('/forms', requireUnifiedLogin, formsApp);
    // 设备管理模块内部自行校验登录/权限；/device/api/authn 供 EMQX 以共享密钥回调
    app.use('/device', deviceApp);
    app.use(portalApp);

    app.use((req, res) => {
        res.set('Cache-Control', 'no-store');
        if (/(^|\/)api\//.test(String(req.path || ''))) {
            return res.status(404).json({ success: false, message: '接口不存在', code: 'NOT_FOUND' });
        }
        res.status(404).type('html').send(
            '<!doctype html><meta charset="utf-8"><title>404</title>'
            + '<h1>404 页面不存在</h1><p><a href="/dashboard.php">返回门户</a></p>'
        );
    });

    // 最终错误边界：统一状态码与脱敏响应，禁止向浏览器输出堆栈和内部字段。
    app.use((err, req, res, next) => {
        if (res.headersSent) return next(err);
        const status = Number(err && (err.status || err.statusCode)) || 500;
        const safeStatus = status >= 400 && status < 600 ? status : 500;
        const fileTooLarge = err && (err.code === 'LIMIT_FILE_SIZE' || err.type === 'entity.too.large');
        const finalStatus = fileTooLarge ? 413 : safeStatus;
        const requestId = crypto.randomBytes(6).toString('hex');
        console.error('[http:' + requestId + ']', req.method, req.path,
            err && (err.code || err.name) ? (err.code || err.name) : 'error');
        const message = fileTooLarge
            ? '请求内容或文件过大'
            : (finalStatus < 500 && err && err.expose ? err.message : '请求处理失败');
        res.set('Cache-Control', 'no-store');
        const wantsJson = String(req.path || '').startsWith('/api/')
            || String(req.headers.accept || '').includes('application/json');
        if (wantsJson) return res.status(finalStatus).json({ success: false, message, request_id: requestId });
        res.status(finalStatus).type('text').send(message + '（请求编号：' + requestId + '）');
    });

    server.listen(PORT, '0.0.0.0', () => {
        console.log('========================================');
        console.log(' AREON');
        console.log(' 先进应急响应与行动协同网络');
        console.log(` 单端口: http://localhost:${PORT}`);
        console.log(' 模块: portal / RMS / RTLS / WBGT / Inventory / Forms');
        console.log('========================================');
        console.log(` 门户导航:  http://localhost:${PORT}/dashboard.php`);
        console.log(` RTLS:      http://localhost:${PORT}/rtls/`);
        console.log(` RMS:       http://localhost:${PORT}/rms/`);
        console.log(` WBGT:      http://localhost:${PORT}/wbgt/`);
        if (gb28181Supervisor) gb28181Supervisor.start();
    });
}

async function main() {
    const needed = await setup.needsSetup();
    if (needed) startSetupMode();
    else await startFull();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

let shuttingDown = false;
async function shutdownAndExit() {
    if (shuttingDown) return;
    shuttingDown = true;
    try { if (gb28181Supervisor) gb28181Supervisor.stop(); } catch (_) { /* ignore */ }
    try { require('./apps/inventory/lib/expiryNotifier').stop(); } catch (_) { /* ignore */ }
    const force = setTimeout(() => process.exit(0), 2500);
    if (force.unref) force.unref();
    try {
        const mqttManager = require('./apps/device/lib/mqttManager');
        if (mqttManager && typeof mqttManager.shutdown === 'function') await mqttManager.shutdown();
    } catch (_) { /* ignore */ }
    try {
        const serialManager = require('./apps/device/lib/serialManager');
        if (serialManager && typeof serialManager.shutdown === 'function') await serialManager.shutdown();
    } catch (_) { /* ignore */ }
    try {
        const serialWs = require('./apps/device/lib/serialWs');
        if (serialWs && typeof serialWs.shutdown === 'function') await serialWs.shutdown();
    } catch (_) { /* ignore */ }
    clearTimeout(force);
    process.exit(0);
}
process.on('SIGINT', shutdownAndExit);
process.on('SIGTERM', shutdownAndExit);
