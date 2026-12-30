/**
 * RS232 串口接入 API 路由（挂载在 /device 下）。
 *
 * 权限沿用现有体系：
 * - 系统设置：/api/serial/info、/api/serial/test 需 system.settings.view / system.settings.manage；
 * - 设备串口配置/测试/重连/发送：device.manage + 设备组织范围；
 * - 查看配置/状态：device.view + 设备组织范围；查看原始日志：device.data.view + 设备组织范围。
 */
'use strict';

const authGuard = require('../../_shared/authGuard');
const permissions = require('../../_shared/permissions');
const { ensureUnifiedSession } = require('../../_shared/session');
const { getCorePool } = require('../../_shared/db');
const deviceInfo = require('../../_shared/deviceInfo');
const audit = require('./audit');
const platform = require('./serialPlatform');
const serialParse = require('./serialParse');
const serialStore = require('./serialStore');
const serialManager = require('./serialManager');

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

function requireAnyPermission(codes) {
    return function permissionAny(req, res, next) {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        const ok = (codes || []).some((code) => permissions.hasPermission(user, code));
        if (!ok) return res.status(403).json({ success: false, message: '权限不足' });
        req.authUser = user;
        next();
    };
}

async function writeAudit(deviceNo, action, user, before, after, ctx) {
    try {
        await audit.writeAudit(getCorePool(), {
            deviceNo, action, actor: user, before, after, ctx
        });
    } catch (_) { /* 审计写入失败不阻断结果，失败由数据库日志记录 */ }
}

function register(app) {
    /* ---------------- 系统级：平台信息 / 串口扫描 / 打开测试 ---------------- */

    app.get('/api/serial/info', authGuard.requirePermission('system.settings.view', { json: true }),
        wrap(async (req, res) => {
            const gs = await serialStore.globalSettings();
            const ports = await serialManager.listPorts();
            let links = [];
            try {
                links = await serialStore.listSerialLinks();
            } catch (err) {
                if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
            }
            const runtimeBy = new Map(serialManager.activeConnections().map((c) => [c.device_no, c]));
            let clients = null;
            let ws = null;
            try {
                clients = await require('./serialClients').summary();
                ws = require('./serialWs').stats();
            } catch (_) { /* 迁移未应用时降级 */ }
            res.json({
                success: true,
                data: {
                    platform: platform.platformInfo(),
                    capabilities: platform.capabilities(),
                    ports: ports.ports || [],
                    ports_ok: !!ports.ok,
                    ports_reason: ports.reason || '',
                    linux_permission_hint: process.platform === 'linux' ? platform.linuxPermissionHint() : '',
                    global_enabled: gs.enabled,
                    defaults: gs.defaults,
                    log_retention_days: gs.log_retention_days,
                    clients,
                    ws,
                    connections: links.map((l) => Object.assign({}, l, {
                        runtime: l.mode === 'client'
                            ? { status: l.last_status || 'unknown', reconnects: 0 }
                            : (runtimeBy.get(l.device_no) || { status: 'stopped', reconnects: 0 })
                    }))
                }
            });
        }));

    app.post('/api/serial/test', authGuard.requirePermission('system.settings.manage', { json: true }),
        wrap(async (req, res) => {
            const user = req.authUser;
            const body = req.body || {};
            const gs = await serialStore.globalSettings();
            const params = Object.assign({}, gs.defaults, serialStore.paramInputFromBody(body));
            const result = await serialManager.testPort(body.port_name, params);
            await writeAudit('serial:test', 'serial.test', user, null, {
                port_name: result.port_name || String(body.port_name || '').slice(0, 128),
                ok: !!result.ok, code: result.code || '', params
            }, ctxOf(req));
            res.json({ success: true, data: result });
        }));

    app.get('/api/serial/ports', requireAnyPermission(['device.manage', 'system.settings.view']),
        wrap(async (req, res) => {
            const ports = await serialManager.listPorts();
            res.json({
                success: true,
                data: {
                    platform: platform.platformInfo(),
                    capabilities: platform.capabilities(),
                    ports: ports.ports || [],
                    ports_ok: !!ports.ok,
                    ports_reason: ports.reason || ''
                }
            });
        }));

    /* ---------------- 设备级：串口配置 / 状态 / 测试 / 发送 / 原始日志 ---------------- */

    app.get('/api/devices/:deviceNo/serial', authGuard.requirePermission('device.view', { json: true }),
        wrap(async (req, res) => {
            const data = await serialStore.getDeviceSerial(req.authUser, req.params.deviceNo);
            data.runtime = serialManager.runtimeOf(req.params.deviceNo);
            res.json({ success: true, data });
        }));

    app.put('/api/devices/:deviceNo/serial', authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            const data = await serialStore.saveDeviceSerial(req.authUser, req.params.deviceNo, req.body || {}, ctxOf(req));
            data.runtime = serialManager.runtimeOf(req.params.deviceNo);
            res.json({ success: true, data, message: '串口配置已保存' });
        }));

    app.delete('/api/devices/:deviceNo/serial', authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            const data = await serialStore.deleteDeviceSerial(req.authUser, req.params.deviceNo, ctxOf(req));
            res.json({ success: true, data, message: '串口连接已解除' });
        }));

    app.post('/api/devices/:deviceNo/serial/test', authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            const info = await serialStore.getDeviceSerial(req.authUser, req.params.deviceNo);
            const body = req.body || {};
            const base = (info.config && info.config.params) || info.defaults;
            const params = Object.assign({}, base, serialStore.paramInputFromBody(body));
            const portName = body.port_name !== undefined && body.port_name !== ''
                ? body.port_name : (info.config ? info.config.port_name : '');
            const result = await serialManager.testPort(portName, params);
            await writeAudit(req.params.deviceNo, 'serial.test', req.authUser, null, {
                port_name: result.port_name || String(portName || '').slice(0, 128),
                ok: !!result.ok, code: result.code || '', params
            }, ctxOf(req));
            res.json({ success: true, data: result });
        }));

    app.post('/api/devices/:deviceNo/serial/reconnect', authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            await serialStore.getDeviceSerial(req.authUser, req.params.deviceNo);
            const data = await serialManager.forceReconnect(req.params.deviceNo);
            await writeAudit(req.params.deviceNo, 'serial.reconnect', req.authUser, null, { runtime: data }, ctxOf(req));
            res.json({ success: true, data, message: '已触发重新连接' });
        }));

    app.post('/api/devices/:deviceNo/serial/send', authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            const info = await serialStore.getDeviceSerial(req.authUser, req.params.deviceNo);
            if (!info.config) throw serialStore.httpError(409, '设备未配置串口连接');
            const body = req.body || {};
            const encoding = String(body.encoding || 'text').toLowerCase();
            if (encoding !== 'text' && encoding !== 'hex') throw serialStore.httpError(400, '发送编码只能是 text 或 hex');
            let buffer;
            if (encoding === 'hex') {
                const parsed = serialParse.parseHexBytes(String(body.data || ''), serialManager.MAX_SEND_BYTES);
                if (!parsed) throw serialStore.httpError(400, '十六进制数据无效或超过长度限制');
                buffer = parsed.buffer;
            } else {
                buffer = Buffer.from(String(body.data == null ? '' : body.data), 'utf8');
            }
            if (!buffer.length) throw serialStore.httpError(400, '发送内容不能为空');
            if (buffer.length > serialManager.MAX_SEND_BYTES) {
                throw serialStore.httpError(400, '单次发送不能超过 ' + serialManager.MAX_SEND_BYTES + ' 字节');
            }
            const ctx = ctxOf(req);
            try {
                const result = await serialManager.send(req.params.deviceNo, buffer);
                await writeAudit(req.params.deviceNo, 'serial.send', req.authUser, null, {
                    port_name: info.config.port_name, encoding, bytes: buffer.length, status: 'sent'
                }, ctx);
                res.json({ success: true, data: result, message: '串口数据已发送' });
            } catch (err) {
                await writeAudit(req.params.deviceNo, 'serial.send', req.authUser, null, {
                    port_name: info.config.port_name, encoding, bytes: buffer.length,
                    status: 'failed', error: err && err.message ? String(err.message).slice(0, 200) : ''
                }, ctx);
                throw err;
            }
        }));

    app.get('/api/devices/:deviceNo/serial/logs', authGuard.requirePermission('device.data.view', { json: true }),
        wrap(async (req, res) => {
            const data = await serialStore.listDeviceSerialLogs(req.authUser, req.params.deviceNo, req.query || {});
            res.json({ success: true, data });
        }));
}

module.exports = { register };
