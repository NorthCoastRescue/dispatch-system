/**
 * 设备管理公共模块（/device）
 * - 页面：/device/devices.html
 * - API ：/device/api/*
 * - EMQX 认证回调：/device/api/authn（共享密钥，非登录态）
 */
'use strict';

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const authGuard = require('../_shared/authGuard');
const permissions = require('../_shared/permissions');
const { ensureUnifiedSession } = require('../_shared/session');
const { getCorePool } = require('../_shared/db');
const deviceInfo = require('../_shared/deviceInfo');
const { loadLocalEnv, envGet } = require('../_shared/env');
const store = require('./lib/store');
const credentials = require('./lib/credentials');
const admission = require('./lib/admission');
const gb28181 = require('./lib/gb28181');
const positions = require('./lib/positions');
const alarms = require('./lib/alarms');
const deviceAlarms = require('./lib/deviceAlarms');
const parsers = require('./lib/parsers');
const serialRoutes = require('./lib/serialRoutes');
const serialManager = require('./lib/serialManager');
const serialClientRoutes = require('./lib/serialClientRoutes');
const serialClients = require('./lib/serialClients');
const mqttRoutes = require('./lib/mqttRoutes');
const { isSystemScope, deviceInScope } = require('./lib/scope');

const app = express();
const rootEnv = loadLocalEnv(path.join(__dirname, '..', '..'));
const AUTH_KEY = String(envGet(rootEnv, 'DEVICE_AUTH_KEY', '') || '');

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

function sameOrigin(req) {
    const site = String((req.headers && req.headers['sec-fetch-site']) || '').toLowerCase();
    if (site && site !== 'same-origin' && site !== 'none') return false;
    const origin = String((req.headers && req.headers.origin) || '');
    if (!origin) return true;
    let host = '';
    try { host = new URL(origin).host; } catch (_) { return false; }
    return host === String((req.headers && req.headers.host) || '');
}

function requireSameOrigin(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].indexOf(req.method) !== -1) return next();
    if (!sameOrigin(req)) return res.status(403).json({ success: false, message: '非法请求来源' });
    next();
}

function safeKeyEqual(got) {
    const a = Buffer.from(String(got || ''));
    const b = Buffer.from(AUTH_KEY);
    if (!AUTH_KEY || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

/* ---------------- 页面守卫 ---------------- */
const PAGE_PATHS = ['/', '/index.html', '/devices', '/devices.html'];
const DETAIL_PAGE_RE = /^\/devices\/detail\/[^/]+\/?$/;
app.use((req, res, next) => {
    let p = req.path || '';
    try { p = decodeURIComponent(p); } catch (_) { /* keep */ }
    const isDetail = DETAIL_PAGE_RE.test(p);
    if (PAGE_PATHS.indexOf(p) === -1 && !isDetail) return next();
    if (p === '/' || p === '/index.html') return res.redirect(302, '/device/devices.html');
    const user = ensureUnifiedSession(req);
    if (!user) {
        const target = isDetail ? (req.originalUrl || ('/device' + p)) : '/device/devices.html';
        return res.redirect('/login.php?redirect=' + encodeURIComponent(target));
    }
    if (!permissions.hasPermission(user, 'device.view')) {
        return res.status(403).send('<h1>403 禁止访问</h1><p>需要设备查看权限。</p><a href="/dashboard.php">返回工作台</a>');
    }
    next();
});

const PARSER_PAGE_PATHS = ['/parsers', '/parsers.html'];
app.use((req, res, next) => {
    let p = req.path || '';
    try { p = decodeURIComponent(p); } catch (_) { /* keep */ }
    if (PARSER_PAGE_PATHS.indexOf(p) === -1) return next();
    if (p === '/parsers') return res.redirect(302, '/device/parsers.html');
    const user = ensureUnifiedSession(req);
    if (!user) return res.redirect('/login.php?redirect=' + encodeURIComponent('/device/parsers.html'));
    if (!permissions.hasPermission(user, 'device.parser.manage')) {
        return res.status(403).send('<h1>403 禁止访问</h1><p>需要解析模板管理权限。</p><a href="/dashboard.php">返回工作台</a>');
    }
    next();
});

// 设备告警页（设备管理模块内部）
const ALARM_PAGE_PATHS = ['/alarms', '/alarms.html'];
app.use((req, res, next) => {
    let p = req.path || '';
    try { p = decodeURIComponent(p); } catch (_) { /* keep */ }
    if (ALARM_PAGE_PATHS.indexOf(p) === -1) return next();
    if (p === '/alarms') return res.redirect(302, '/device/alarms.html');
    const user = ensureUnifiedSession(req);
    if (!user) return res.redirect('/login.php?redirect=' + encodeURIComponent('/device/alarms.html'));
    if (!permissions.hasPermission(user, 'device.view')) {
        return res.status(403).send('<h1>403 禁止访问</h1><p>需要设备查看权限。</p><a href="/dashboard.php">返回工作台</a>');
    }
    next();
});

app.get('/devices/detail/:deviceNo', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'devices.html'));
});

app.get('/devices/new', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'devices.html'));
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '64kb' }));
app.use('/api', requireSameOrigin);

app.get('/api/devices', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const data = await store.listDevices(req.authUser, req.query || {});
        res.json({ success: true, data });
    }));

app.get('/api/devices/:deviceNo', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const data = await store.getDevice(req.authUser, req.params.deviceNo);
        res.json({ success: true, data });
    }));

app.post('/api/devices', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await store.createDevice(req.authUser, req.body || {}, ctxOf(req));
        res.status(201).json({ success: true, data, message: '设备已登记' });
    }));

app.put('/api/devices/:deviceNo', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await store.updateDevice(req.authUser, req.params.deviceNo, req.body || {}, ctxOf(req));
        serialManager.syncDevice(req.params.deviceNo).catch(() => {});
        res.json({ success: true, data, message: '设备已保存' });
    }));

app.put('/api/devices/:deviceNo/notify-prefs', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await store.setNotifyPrefs(req.authUser, req.params.deviceNo, req.body || {}, ctxOf(req));
        res.json({ success: true, data, message: '通知设置已保存' });
    }));

app.post('/api/devices/:deviceNo/status', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await store.setStatus(
            req.authUser, req.params.deviceNo,
            String((req.body && req.body.status) || ''),
            (req.body && req.body.reason) || '',
            ctxOf(req)
        );
        serialManager.syncDevice(req.params.deviceNo).catch(() => {});
        serialClients.pushConfigForDevice(req.params.deviceNo).catch(() => {});
        res.json({ success: true, data, message: '状态已更新' });
    }));

app.delete('/api/devices/:deviceNo', authGuard.requirePermission('device.delete', { json: true }),
    wrap(async (req, res) => {
        const clientNo = await serialClients.clientNoForDevice(req.params.deviceNo).catch(() => '');
        const data = await store.deleteDevice(req.authUser, req.params.deviceNo, req.body || {}, ctxOf(req));
        serialManager.syncDevice(req.params.deviceNo).catch(() => {});
        if (clientNo) {
            try { await require('./lib/serialWs').pushConfig(clientNo); } catch (_) { /* 离线 */ }
        }
        res.json({ success: true, data, message: '设备档案已删除，历史数据已保留' });
    }));

app.post('/api/devices/:deviceNo/services/:serviceType', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await store.updateService(
            req.authUser, req.params.deviceNo, req.params.serviceType, req.body || {}, ctxOf(req)
        );
        res.json({ success: true, data, message: '接入服务已更新' });
    }));

app.post('/api/devices/:deviceNo/bind', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await store.bindDevice(req.authUser, req.params.deviceNo, req.body || {}, ctxOf(req));
        res.json({ success: true, data, message: '已绑定' });
    }));

app.post('/api/devices/:deviceNo/unbind', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await store.unbindDevice(req.authUser, req.params.deviceNo, req.body || {}, ctxOf(req));
        res.json({ success: true, data, message: '已解绑' });
    }));

app.get('/api/subjects', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        const items = await store.subjectOptions(req.authUser, String(req.query.type || 'member'));
        res.json({ success: true, data: { items } });
    }));

app.get('/api/org-options', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        res.json({ success: true, data: await store.orgOptions(req.authUser) });
    }));

app.get('/api/devices/:deviceNo/audit', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const detail = await store.getDevice(req.authUser, req.params.deviceNo);
        const items = await store.listAudit(detail.device_no, req.query.limit);
        res.json({ success: true, data: { items } });
    }));

/* ---------------- 解析模板与标准化数据（阶段三） ---------------- */
app.get('/api/parsers', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.listParsers(req.authUser, req.query || {});
        res.json({ success: true, data });
    }));

app.get('/api/parsers/org-options', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        res.json({ success: true, data: await parsers.listParserOrgOptions(req.authUser) });
    }));

app.get('/api/parsers/:id', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.getParser(req.authUser, req.params.id);
        res.json({ success: true, data });
    }));

app.post('/api/parsers', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.createParser(req.authUser, req.body || {}, ctxOf(req));
        res.status(201).json({ success: true, data, message: '解析模板草稿已创建' });
    }));

app.post('/api/parsers/:id/versions', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.createVersion(req.authUser, req.params.id, req.body || {}, ctxOf(req));
        res.status(201).json({ success: true, data, message: '已创建新版本草稿' });
    }));

app.put('/api/parsers/:id', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.updateParser(req.authUser, req.params.id, req.body || {}, ctxOf(req));
        res.json({ success: true, data, message: '解析模板草稿已保存' });
    }));

app.post('/api/parsers/:id/publish', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.publishParser(req.authUser, req.params.id, ctxOf(req));
        res.json({ success: true, data, message: '解析模板已发布' });
    }));

app.post('/api/parsers/:id/disable', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.disableParser(req.authUser, req.params.id, ctxOf(req));
        res.json({ success: true, data, message: '解析模板已停用，历史数据保留' });
    }));

app.post('/api/parsers/:id/preview', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.previewParser(req.authUser, req.params.id, req.body || {});
        res.json({ success: true, data });
    }));

app.delete('/api/parsers/:id', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.deleteParser(req.authUser, req.params.id, ctxOf(req));
        res.json({ success: true, data, message: '解析模板草稿已删除' });
    }));

app.get('/api/devices/:deviceNo/parser', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.getDeviceParser(req.authUser, req.params.deviceNo);
        res.json({ success: true, data });
    }));

app.put('/api/devices/:deviceNo/parser', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.bindDeviceParser(req.authUser, req.params.deviceNo, req.body || {}, ctxOf(req));
        serialManager.syncDevice(req.params.deviceNo).catch(() => {});
        serialClients.pushConfigForDevice(req.params.deviceNo).catch(() => {});
        res.json({ success: true, data, message: '解析模板已绑定' });
    }));

app.delete('/api/devices/:deviceNo/parser', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.unbindDeviceParser(req.authUser, req.params.deviceNo, ctxOf(req));
        serialManager.syncDevice(req.params.deviceNo).catch(() => {});
        serialClients.pushConfigForDevice(req.params.deviceNo).catch(() => {});
        res.json({ success: true, data, message: '解析模板已解绑' });
    }));

app.post('/api/devices/:deviceNo/parser/preview', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.previewDeviceParser(req.authUser, req.params.deviceNo, req.body || {});
        res.json({ success: true, data });
    }));

app.post('/api/devices/:deviceNo/parser/ingest', authGuard.requirePermission('device.parser.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.ingestDeviceForUser(req.authUser, req.params.deviceNo, req.body || {});
        res.status(201).json({ success: true, data, message: '标准化数据已写入' });
    }));

app.get('/api/devices/:deviceNo/data-points', authGuard.requirePermission('device.data.view', { json: true }),
    wrap(async (req, res) => {
        const data = await parsers.listDeviceData(req.authUser, req.params.deviceNo, req.query || {});
        res.json({ success: true, data });
    }));

app.get('/api/parser-stats', authGuard.requirePermission('device.parser.manage', { json: true }),
    (req, res) => res.json({ success: true, data: parsers.stats() }));

/* ---------------- 设备凭据（阶段二 2B） ---------------- */
async function assertCredentialScope(user, deviceNo) {
    const detail = await store.getDevice(user, deviceNo);
    if (detail.is_shared) {
        if (!isSystemScope(permissions.allowedScopes(user, 'device.credential.manage'))) {
            const err = new Error('共享设备凭据仅系统级管理员可维护');
            err.status = 403;
            err.expose = true;
            throw err;
        }
        return detail;
    }
    if (!deviceInScope(user, 'device.credential.manage', detail, permissions)) {
        const err = new Error('超出设备凭据管理范围');
        err.status = 403;
        err.expose = true;
        throw err;
    }
    return detail;
}

app.get('/api/devices/:deviceNo/credentials',
    authGuard.requirePermission('device.credential.manage', { json: true }),
    wrap(async (req, res) => {
        await assertCredentialScope(req.authUser, req.params.deviceNo);
        const items = await credentials.list(getCorePool(), req.params.deviceNo);
        res.json({ success: true, data: { items } });
    }));

app.post('/api/devices/:deviceNo/credentials',
    authGuard.requirePermission('device.credential.manage', { json: true }),
    wrap(async (req, res) => {
        await assertCredentialScope(req.authUser, req.params.deviceNo);
        const data = await credentials.generate(getCorePool(), req.params.deviceNo, req.authUser, ctxOf(req));
        res.status(201).json({
            success: true,
            data,
            message: '凭据已生成，请立即保存密码；之后只显示掩码'
        });
    }));

app.post('/api/devices/:deviceNo/credentials/:id/revoke',
    authGuard.requirePermission('device.credential.manage', { json: true }),
    wrap(async (req, res) => {
        await assertCredentialScope(req.authUser, req.params.deviceNo);
        await credentials.revoke(
            getCorePool(), req.params.deviceNo, req.params.id, req.authUser, ctxOf(req)
        );
        res.json({ success: true, message: '凭据已撤销' });
    }));

/* ---------------- GB28181（阶段三） ---------------- */
async function assertDeviceManageScope(user, deviceNo) {
    const detail = await store.getDevice(user, deviceNo);
    if (!deviceInScope(user, 'device.manage', detail, permissions)) {
        const err = new Error('超出设备管理组织范围');
        err.status = 403;
        err.expose = true;
        throw err;
    }
    return detail;
}

app.get('/api/devices/:deviceNo/gb28181', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        await store.getDevice(req.authUser, req.params.deviceNo);
        const data = await gb28181.getStatus(getCorePool(), req.params.deviceNo);
        res.json({ success: true, data: Object.assign({ service_configured: gb28181.SERVICE_KEY_CONFIGURED }, data) });
    }));

/* 主动目录查询：AREON 触发 SIP 服务发送 Catalog 并回写通道。 */
app.post('/api/devices/:deviceNo/gb28181/sync',
    authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        await assertDeviceManageScope(req.authUser, req.params.deviceNo);
        const result = await gb28181.requestCatalog(
            getCorePool(), req.params.deviceNo, req.authUser, ctxOf(req)
        );
        const status = await gb28181.getStatus(getCorePool(), req.params.deviceNo);
        res.json({ success: true, data: { sync: result, gb28181: status } });
    }));

/* 实时点播：INVITE + RTP 接收（G4.1，不含浏览器播放）。 */
app.post('/api/devices/:deviceNo/gb28181/invite',
    authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        await store.getDevice(req.authUser, req.params.deviceNo);
        const data = await gb28181.startMedia(
            getCorePool(), req.params.deviceNo, (req.body || {}).channel_id,
            req.authUser, ctxOf(req)
        );
        res.json({ success: true, data });
    }));

app.post('/api/devices/:deviceNo/gb28181/bye',
    authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        await store.getDevice(req.authUser, req.params.deviceNo);
        const data = await gb28181.stopMedia(
            getCorePool(), req.params.deviceNo, (req.body || {}).session_id,
            req.authUser, ctxOf(req)
        );
        res.json({ success: true, data });
    }));

/* 浏览器实时播放：短时播放令牌 + 媒体流代理（不下发内部服务密钥）。 */
app.post('/api/devices/:deviceNo/gb28181/play',
    authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        await store.getDevice(req.authUser, req.params.deviceNo);
        const data = await gb28181.startPlay(
            getCorePool(), req.params.deviceNo, (req.body || {}).channel_id,
            req.authUser, ctxOf(req)
        );
        res.json({ success: true, data });
    }));

app.get('/api/play/stream', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const token = String(req.headers['x-play-token'] || '').trim();
        const rec = gb28181.getPlayToken(token, req.authUser.id);
        if (!rec) return res.status(401).json({ success: false, message: '播放令牌无效或已过期' });
        await store.getDevice(req.authUser, rec.deviceNo);
        const upstream = await gb28181.openMediaStream(rec.sessionId);
        res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'cache-control': 'no-store',
            'x-accel-buffering': 'no'
        });
        gb28181.attachPlayStream(rec);
        let closed = false;
        const cleanup = () => {
            if (closed) return;
            closed = true;
            gb28181.detachPlayStream(rec);
            try { upstream.abort(); } catch (_) { /* ignore */ }
        };
        res.on('close', cleanup);
        try {
            for await (const chunk of upstream.resp.body) {
                if (!res.write(Buffer.from(chunk))) {
                    await new Promise((resolve) => res.once('drain', resolve));
                }
            }
        } catch (_) { /* 客户端中断 */ }
        cleanup();
        res.end();
    }));

app.post('/api/play/stop', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const token = String((req.body || {}).token || '').slice(0, 200);
        const data = await gb28181.stopPlay(getCorePool(), token, req.authUser, ctxOf(req));
        res.json({ success: true, data });
    }));

/* ---------------- G5 录像查询 / 回放 / 下载 ---------------- */

app.post('/api/devices/:deviceNo/gb28181/records/query',
    authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        await store.getDevice(req.authUser, req.params.deviceNo);
        const body = req.body || {};
        const data = await gb28181.queryRecords(
            getCorePool(), req.params.deviceNo, body.channel_id, body, req.authUser, ctxOf(req)
        );
        res.json({ success: true, data });
    }));

app.post('/api/devices/:deviceNo/gb28181/playback',
    authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        await store.getDevice(req.authUser, req.params.deviceNo);
        const body = req.body || {};
        const data = await gb28181.startPlayback(
            getCorePool(), req.params.deviceNo, body.channel_id, body, req.authUser, ctxOf(req)
        );
        res.json({ success: true, data });
    }));

app.post('/api/playback/control', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const body = req.body || {};
        const data = await gb28181.playbackControl(
            getCorePool(), String(body.token || '').slice(0, 200), body.action, req.authUser, ctxOf(req)
        );
        res.json({ success: true, data });
    }));

app.post('/api/devices/:deviceNo/gb28181/downloads',
    authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        await store.getDevice(req.authUser, req.params.deviceNo);
        const body = req.body || {};
        const data = await gb28181.startDownload(
            getCorePool(), req.params.deviceNo, body.channel_id, body, req.authUser, ctxOf(req)
        );
        res.json({ success: true, data });
    }));

/** 下载任务只允许创建者本人或超级管理员查看/停止/取文件。 */
async function ownDownload(req) {
    const data = await gb28181.getDownload(getCorePool(), req.params.id);
    if (Number(data.user_id) !== Number(req.authUser.id) && !permissions.isSuperAdmin(req.authUser)) {
        const err = new Error('无权访问该下载任务');
        err.status = 403;
        err.expose = true;
        throw err;
    }
    await store.getDevice(req.authUser, data.device_no);
    return data;
}

app.get('/api/downloads/:id', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const data = await ownDownload(req);
        res.json({ success: true, data });
    }));

app.post('/api/downloads/:id/stop', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        await ownDownload(req);
        const data = await gb28181.stopDownload(
            getCorePool(), req.params.id, req.authUser, ctxOf(req)
        );
        res.json({ success: true, data });
    }));

app.get('/api/downloads/:id/file', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const row = await ownDownload(req);
        if (row.status !== 'completed') {
            const err = new Error('下载尚未完成');
            err.status = 409;
            err.expose = true;
            throw err;
        }
        const upstream = await gb28181.openDownloadFile(row.session_id);
        res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="' + encodeURIComponent(row.filename || 'record.ps') + '"',
            'cache-control': 'no-store'
        });
        try {
            for await (const chunk of upstream.body) {
                if (!res.write(Buffer.from(chunk))) {
                    await new Promise((resolve) => res.once('drain', resolve));
                }
            }
        } catch (_) { /* 客户端中断 */ }
        res.end();
    }));

/* ---------------- G6 云台控制与能力 ---------------- */

app.get('/api/devices/:deviceNo/gb28181/channels/:channelId/capabilities',
    authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        await store.getDevice(req.authUser, req.params.deviceNo);
        const data = await gb28181.getChannelCapabilities(
            getCorePool(), req.params.deviceNo, req.params.channelId
        );
        res.json({ success: true, data });
    }));

app.put('/api/devices/:deviceNo/gb28181/channels/:channelId',
    authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        await assertDeviceManageScope(req.authUser, req.params.deviceNo);
        const data = await gb28181.setChannelCapability(
            getCorePool(), req.params.deviceNo, req.params.channelId,
            (req.body || {}).ptz_capable, req.authUser, ctxOf(req)
        );
        res.json({ success: true, data });
    }));

app.post('/api/devices/:deviceNo/gb28181/ptz',
    authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        await store.getDevice(req.authUser, req.params.deviceNo);
        const body = req.body || {};
        const data = await gb28181.ptzControl(
            getCorePool(), req.params.deviceNo, body.channel_id, body, req.authUser, ctxOf(req)
        );
        res.json({ success: true, data });
    }));

/* ---------------- 通道地图位置（R-MAP） ---------------- */

app.get('/api/map/cameras', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        // 地图数据同时遵循现有地图查看权限（调度台或 RTLS 地图）
        const canViewMap = permissions.hasPermission(req.authUser, 'rtls.live.view')
            || permissions.hasPermission(req.authUser, 'dispatch.view');
        if (!canViewMap) {
            const err = new Error('无权查看地图');
            err.status = 403;
            err.expose = true;
            throw err;
        }
        const data = await gb28181.listMapCameras(getCorePool(), req.authUser, req.query || {});
        res.json({ success: true, data });
    }));

app.get('/api/map/bodycams', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const canViewMap = permissions.hasPermission(req.authUser, 'rtls.live.view')
            || permissions.hasPermission(req.authUser, 'dispatch.view');
        if (!canViewMap) {
            const err = new Error('无权查看地图');
            err.status = 403;
            err.expose = true;
            throw err;
        }
        const data = await positions.listMapBodycams(getCorePool(), req.authUser);
        res.json({ success: true, data });
    }));

app.get('/api/map/spaces', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await gb28181.listMapSpaces(getCorePool(), req.authUser, (req.query || {}).floor_id);
        res.json({ success: true, data });
    }));

app.put('/api/devices/:deviceNo/gb28181/channels/:channelId/location',
    authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        await assertDeviceManageScope(req.authUser, req.params.deviceNo);
        const data = await gb28181.saveChannelMapLocation(
            getCorePool(), req.params.deviceNo, req.params.channelId,
            req.body || {}, req.authUser, ctxOf(req)
        );
        res.json({ success: true, data });
    }));

/* ---------------- 设备告警（设备管理模块统一告警） ---------------- */

app.get('/api/device-alarms/rules', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await deviceAlarms.listRules(getCorePool(), req.authUser);
        res.json({ success: true, data });
    }));

app.put('/api/device-alarms/rules', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        const data = await deviceAlarms.saveRule(getCorePool(), req.authUser, req.body || {}, req.authUser, ctxOf(req));
        res.json({ success: true, data, message: '告警规则已保存' });
    }));

app.get('/api/device-alarms/org-options', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const data = await deviceAlarms.orgOptions(getCorePool(), req.authUser);
        res.json({ success: true, data });
    }));

app.get('/api/device-alarms', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const data = await deviceAlarms.list(getCorePool(), req.authUser, req.query || {});
        res.json({ success: true, data });
    }));

app.get('/api/device-alarms/:id', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const data = await deviceAlarms.getOne(getCorePool(), req.authUser, req.params.id);
        res.json({ success: true, data });
    }));

app.post('/api/device-alarms/:id/ack', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const data = await deviceAlarms.ack(getCorePool(), req.params.id, req.authUser, ctxOf(req));
        res.json({ success: true, data, message: '告警已确认' });
    }));

app.post('/api/device-alarms/:id/close', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const data = await deviceAlarms.close(
            getCorePool(), req.params.id, req.authUser, (req.body || {}).note, ctxOf(req)
        );
        res.json({ success: true, data, message: '告警已关闭' });
    }));

/* ---------------- G7 视频报警 ---------------- */

app.get('/api/alarms', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const data = await alarms.list(getCorePool(), req.authUser, req.query || {});
        res.json({ success: true, data });
    }));

app.get('/api/alarms/:id', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const row = await alarms.getOne(getCorePool(), req.params.id);
        if (!deviceInScope(req.authUser, 'device.view', row, permissions)) {
            const err = new Error('无权查看该设备');
            err.status = 403;
            err.expose = true;
            throw err;
        }
        res.json({ success: true, data: row });
    }));

app.post('/api/alarms/:id/handle', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const row = await alarms.getOne(getCorePool(), req.params.id);
        if (!deviceInScope(req.authUser, 'device.view', row, permissions)) {
            const err = new Error('无权查看该设备');
            err.status = 403;
            err.expose = true;
            throw err;
        }
        const data = await alarms.markHandled(
            getCorePool(), row.id, (req.body || {}).status, req.authUser, ctxOf(req)
        );
        res.json({ success: true, data });
    }));

app.put('/api/devices/:deviceNo/gb28181', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        await assertDeviceManageScope(req.authUser, req.params.deviceNo);
        const data = await gb28181.bind(
            getCorePool(), req.params.deviceNo, req.body || {}, req.authUser, ctxOf(req)
        );
        res.json({ success: true, data, message: 'GB28181 SIP 身份已绑定' });
    }));

app.delete('/api/devices/:deviceNo/gb28181', authGuard.requirePermission('device.manage', { json: true }),
    wrap(async (req, res) => {
        await assertDeviceManageScope(req.authUser, req.params.deviceNo);
        await gb28181.unbind(getCorePool(), req.params.deviceNo, req.authUser, ctxOf(req));
        res.json({ success: true, message: 'GB28181 SIP 身份已解绑' });
    }));

app.post('/api/devices/:deviceNo/gb28181/credentials',
    authGuard.requirePermission('device.credential.manage', { json: true }),
    wrap(async (req, res) => {
        await assertCredentialScope(req.authUser, req.params.deviceNo);
        const data = await gb28181.issueCredential(
            getCorePool(), req.params.deviceNo, req.authUser, ctxOf(req),
            { password: req.body && req.body.password }
        );
        res.status(201).json({
            success: true, data,
            message: 'SIP 凭据已生成，请立即保存密码；之后只显示掩码'
        });
    }));

app.post('/api/devices/:deviceNo/gb28181/credentials/:id/revoke',
    authGuard.requirePermission('device.credential.manage', { json: true }),
    wrap(async (req, res) => {
        await assertCredentialScope(req.authUser, req.params.deviceNo);
        await gb28181.revokeCredential(
            getCorePool(), req.params.deviceNo, req.params.id, req.authUser, ctxOf(req)
        );
        res.json({ success: true, message: 'SIP 凭据已撤销' });
    }));

/* ---------------- EMQX 认证回调 ---------------- */
app.post('/api/authn', wrap(async (req, res) => {
    if (!AUTH_KEY) {
        return res.status(503).json({ success: false, allow: false, message: 'DEVICE_AUTH_KEY 未配置' });
    }
    if (!safeKeyEqual(req.headers['x-device-auth-key'])) {
        return res.status(401).json({ success: false, allow: false, message: '认证回调密钥无效' });
    }
    const username = String((req.body && req.body.username) || '');
    const password = String((req.body && req.body.password) || '');
    if (!username || !password) {
        return res.status(401).json({ success: false, allow: false, message: '缺少凭据' });
    }
    const device = await credentials.verify(getCorePool(), username, password);
    if (!device) return res.status(401).json({ success: false, allow: false, message: '设备凭据无效' });
    res.json({ success: true, allow: true, device_no: device.device_no });
}));

/* ---------------- GB28181 SIP 服务回调（服务间密钥） ---------------- */
function gbServiceGuard(req, res) {
    if (!gb28181.SERVICE_KEY_CONFIGURED) {
        res.status(503).json({ success: false, allow: false, message: 'GB28181_SERVICE_KEY 未配置' });
        return false;
    }
    if (!gb28181.verifyServiceKey(req.headers['x-gb28181-service-key'])) {
        res.status(401).json({ success: false, allow: false, message: 'GB28181 服务密钥无效' });
        return false;
    }
    return true;
}

app.post('/api/gb28181/events', wrap(async (req, res) => {
    if (!gbServiceGuard(req, res)) return;
    const result = await gb28181.handleEvent(getCorePool(), req.body || {});
    res.json({
        success: result.allowed,
        allow: result.allowed,
        reason: result.reason,
        device_no: result.device_no || null,
        channels: result.channels == null ? null : result.channels,
        event_id: result.event_id || null,
        emergency_user_id: result.emergency_user_id || null
    });
}));

/* 协议服务读取运行配置：业务参数以 AREON 系统设置为准。 */
app.get('/api/gb28181/config', wrap(async (req, res) => {
    if (!gbServiceGuard(req, res)) return;
    const data = await gb28181.getServiceConfig();
    res.json({ success: true, data });
}));

/* SIP 注册准入：未登记/停用/无凭据一律拒绝，只下发 HA1。 */
app.post('/api/gb28181/sip-authorize', wrap(async (req, res) => {
    if (!gbServiceGuard(req, res)) return;
    const result = await gb28181.authorizeSip(getCorePool(), req.body || {});
    res.json({
        success: true,
        allowed: result.allowed,
        reason: result.reason,
        device_no: result.device_no || null,
        realm: result.realm || '',
        username: result.username || '',
        ha1: result.ha1 || ''
    });
}));

async function probeHealth(port) {
    try {
        const resp = await fetch('http://127.0.0.1:' + port + '/health', {
            signal: AbortSignal.timeout(1200)
        });
        const json = await resp.json();
        return Object.assign({ running: true }, json);
    } catch (err) {
        return { running: false, error: err && err.message ? err.message : String(err) };
    }
}

/* 运维看板：协议服务真实运行状态（本地健康检查，不伪造在线）。 */
app.get('/api/gb28181/runtime', authGuard.requirePermission('device.view', { json: true }),
    wrap(async (req, res) => {
        const cfg = await gb28181.getServiceConfig();
        const sipPort = Number(envGet(rootEnv, 'GB28181_SIP_HEALTH_PORT', '5970'));
        const mediaPort = Number(envGet(rootEnv, 'GB28181_MEDIA_HEALTH_PORT', '5971'));
        const [sip, media] = await Promise.all([probeHealth(sipPort), probeHealth(mediaPort)]);
        res.json({ success: true, data: { config: cfg, sip, media } });
    }));

app.post('/api/gb28181/sweep', wrap(async (req, res) => {
    if (!gbServiceGuard(req, res)) return;
    const affected = await gb28181.sweepOffline(getCorePool(), (req.body && req.body.timeout_sec) || 180);
    res.json({ success: true, data: { offline_marked: affected } });
}));

app.get('/api/gb28181/stats', authGuard.requirePermission('device.view', { json: true }),
    (req, res) => res.json({
        success: true,
        data: Object.assign({ service_configured: gb28181.SERVICE_KEY_CONFIGURED }, gb28181.stats())
    }));

app.get('/api/admission-stats', authGuard.requirePermission('device.view', { json: true }),
    (req, res) => res.json({
        success: true,
        data: admission.stats()
    }));

serialRoutes.register(app);
serialClientRoutes.register(app);
mqttRoutes.register(app);

app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = Number(err && err.status) || 500;
    if (status >= 500) console.error('[device]', err && err.stack ? err.stack : err);
    const message = err && err.expose && err.message ? err.message : '请求处理失败';
    res.status(status).json({ success: false, message });
});

module.exports = { app };
