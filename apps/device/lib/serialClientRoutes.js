/**
 * RS232 现场客户端接入路由（挂载在 /device 下）。
 *
 * - 客户端公开注册：POST /api/serial/register（IP 限流；pending 状态不能上传数据）；
 * - 客户端认证接口：GET /api/serial/client/config、POST /api/serial/client/status
 *   （X-Client-No + Authorization: Bearer <token>；WSS 数据通道见 serialWs.js）；
 * - 管理接口：客户端审核/授权/停用/删除/令牌轮换、串口实例、设备绑定、配置下发、日志与诊断，
 *   复用 device.view / device.manage / device.data.view / system.settings.view 权限与组织范围。
 */
'use strict';

const authGuard = require('../../_shared/authGuard');
const permissions = require('../../_shared/permissions');
const rateLimit = require('../../_shared/rateLimit');
const { getCorePool } = require('../../_shared/db');
const deviceInfo = require('../../_shared/deviceInfo');
const audit = require('./audit');
const serialClients = require('./serialClients');
const serialStore = require('./serialStore');
const serialWs = require('./serialWs');

const registerLimiter = rateLimit.createLimiter({ windowMs: 60 * 1000, max: 10 });

function wrap(fn) {
    return function wrapped(req, res, next) {
        Promise.resolve(fn(req, res, next)).catch(next);
    };
}

function ctxOf(req) {
    const info = deviceInfo.fromReq(req) || {};
    return {
        ip: info.ip || null,
        device: info.device || null,
        userAgent: String((req.headers && req.headers['user-agent']) || '').slice(0, 512) || null
    };
}

function bearerToken(req) {
    const auth = String((req.headers && req.headers.authorization) || '');
    if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
    return String((req.headers && req.headers['x-client-token']) || '').trim();
}

function requireClient(req, res, next) {
    const clientNo = String((req.headers && req.headers['x-client-no']) || '').trim();
    const token = bearerToken(req);
    serialClients.getClientForAuth(getCorePool(), clientNo, token).then((result) => {
        if (!result.ok) {
            res.set('Cache-Control', 'no-store');
            return res.status(401).json({ success: false, code: result.code, message: result.message });
        }
        req.serialClient = result.client;
        next();
    }).catch(next);
}

async function writeClientAudit(req, clientNo, action, before, after) {
    try {
        await audit.writeAudit(getCorePool(), {
            deviceNo: 'serial-client:' + String(clientNo || '').slice(0, 80),
            action,
            actor: req.authUser || null,
            before,
            after,
            ctx: ctxOf(req)
        });
    } catch (_) { /* 审计失败不阻断结果 */ }
}

function decorateOnline(detail) {
    if (!detail || !detail.client) return detail;
    const online = serialWs.isOnline(detail.client.client_no);
    detail.client.online = online;
    if (Array.isArray(detail.instances)) {
        detail.instances.forEach((i) => { i.local_online = online; });
    }
    return detail;
}

function register(app) {
    /* ---------------- 客户端公开注册与认证 ---------------- */

    app.post('/api/serial/register', wrap(async (req, res) => {
        const ip = rateLimit.clientIp(req);
        const hit = registerLimiter.hit('reg:' + ip);
        if (!hit.ok) {
            res.set('Retry-After', String(hit.retryAfter || 1));
            return res.status(429).json({
                success: false, code: 'rate_limited',
                message: '客户端注册请求过于频繁，请稍后重试'
            });
        }
        const result = await serialClients.registerClient(req.body || {}, ctxOf(req));
        res.set('Cache-Control', 'no-store');
        res.status(201).json({ success: true, data: result, message: result.message });
    }));

    app.get('/api/serial/client/config', requireClient, wrap(async (req, res) => {
        const db = getCorePool();
        const client = req.serialClient;
        await serialClients.touchClient(db, client, {
            ip: rateLimit.clientIp(req),
            client_version: String((req.query && req.query.client_version) || '').slice(0, 64),
            os: String((req.query && req.query.os) || '').slice(0, 16),
            hostname: String((req.query && req.query.hostname) || '').slice(0, 128)
        });
        const cfg = await serialClients.clientConfig(db, client);
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, data: cfg });
    }));

    app.post('/api/serial/client/status', requireClient, wrap(async (req, res) => {
        const db = getCorePool();
        const client = req.serialClient;
        const body = req.body || {};
        const instances = Array.isArray(body.serial_instances) ? body.serial_instances
            : (Array.isArray(body.instances) ? body.instances : []);
        const result = await serialClients.upsertInstances(db, client, instances, {
            ip: rateLimit.clientIp(req),
            client_version: String(body.client_version || '').slice(0, 64),
            os: String(body.os || '').slice(0, 16),
            hostname: String(body.hostname || '').slice(0, 128)
        });
        const cfg = await serialClients.clientConfig(db, client);
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            data: {
                accepted: result.accepted,
                errors: result.errors,
                config_version: cfg.config_version,
                config: body.config_version && String(body.config_version) !== String(cfg.config_version)
                    ? cfg : undefined
            }
        });
    }));

    /* ---------------- 管理端：客户端 ---------------- */

    app.get('/api/serial/clients', authGuard.requirePermission('device.view', { json: true }),
        wrap(async (req, res) => {
            const data = await serialClients.listClients(req.authUser, req.query || {});
            data.items.forEach((c) => { c.online = serialWs.isOnline(c.client_no); });
            res.json({ success: true, data });
        }));

    app.get('/api/serial/clients/:clientNo', authGuard.requirePermission('device.view', { json: true }),
        wrap(async (req, res) => {
            const data = decorateOnline(await serialClients.getClientDetail(req.authUser, req.params.clientNo));
            res.json({ success: true, data });
        }));

    app.put('/api/serial/clients/:clientNo', authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            const data = await serialClients.updateClient(req.authUser, req.params.clientNo, req.body || {}, ctxOf(req));
            if (data.client.status === 'disabled') serialWs.closeClient(data.client.client_no, 4003, 'client disabled');
            else {
                try { await serialWs.pushConfig(data.client.client_no); } catch (_) { /* 离线 */ }
            }
            decorateOnline(data);
            res.json({ success: true, data, message: '客户端配置已保存' });
        }));

    app.delete('/api/serial/clients/:clientNo', authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            serialWs.closeClient(req.params.clientNo, 4003, 'client deleted');
            const data = await serialClients.deleteClient(req.authUser, req.params.clientNo, ctxOf(req));
            res.json({ success: true, data, message: '客户端已删除，串口绑定已解除，正式设备与历史数据保留' });
        }));

    app.post('/api/serial/clients/:clientNo/rotate-token', authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            const data = await serialClients.rotateToken(req.authUser, req.params.clientNo, ctxOf(req));
            serialWs.closeClient(req.params.clientNo, 4003, 'token rotated');
            res.set('Cache-Control', 'no-store');
            res.json({ success: true, data, message: '客户端令牌已轮换，请立即更新客户端配置' });
        }));

    app.get('/api/serial/clients/:clientNo/logs', authGuard.requirePermission('device.data.view', { json: true }),
        wrap(async (req, res) => {
            const data = await serialClients.listClientLogs(req.authUser, req.params.clientNo, req.query || {});
            res.json({ success: true, data });
        }));

    app.post('/api/serial/clients/:clientNo/config/push', authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            await serialClients.getClientDetail(req.authUser, req.params.clientNo);
            const result = await serialWs.pushConfig(req.params.clientNo);
            await writeClientAudit(req, req.params.clientNo, 'serial.client.config_push', null, result);
            res.json({
                success: true,
                data: result,
                message: result.pushed ? '配置已推送到客户端' : '客户端当前离线，配置将在下次连接时下发'
            });
        }));

    /* ---------------- 管理端：串口实例与绑定 ---------------- */

    app.get('/api/serial/instances', authGuard.requirePermission('device.view', { json: true }),
        wrap(async (req, res) => {
            const data = await serialClients.listInstances(req.authUser, req.query || {});
            const online = serialWs.onlineClientNos();
            data.items.forEach((item) => { item.local_online = online.has(item.client_no); });
            res.json({ success: true, data });
        }));

    app.get('/api/serial/bindings', authGuard.requirePermission('device.view', { json: true }),
        wrap(async (req, res) => {
            const data = await serialClients.listBindings(req.authUser, req.query || {});
            data.items.forEach((item) => { item.client_online = item.client_no ? serialWs.isOnline(item.client_no) : false; });
            res.json({ success: true, data });
        }));

    app.post('/api/serial/bindings', authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            const body = req.body || {};
            const result = await serialClients.bindInstance(req.authUser, body, ctxOf(req));
            let push = { pushed: false, online: false };
            try { push = await serialWs.pushConfig(String(body.client_no || '')); } catch (_) { /* 离线 */ }
            res.json({
                success: true,
                data: Object.assign({}, result, { config_push: push }),
                message: push.pushed ? '串口实例绑定成功，配置已推送客户端' : '串口实例绑定成功（客户端离线，配置将在连接后下发）'
            });
        }));

    app.delete('/api/serial/bindings/:deviceNo', authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            const data = await serialStore.deleteDeviceSerial(req.authUser, req.params.deviceNo, ctxOf(req));
            res.json({ success: true, data, message: '串口绑定已解除（设备档案与历史数据保留）' });
        }));
}

module.exports = { register, requireClient };
