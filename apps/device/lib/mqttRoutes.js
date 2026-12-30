/**
 * 设备接入 MQTT 路由：
 * - RabbitMQ HTTP 认证/授权回调（/api/mqtt-auth/user|vhost|resource|topic）
 * - 系统设置：接入服务状态、MQTT 连接测试、重新连接
 * - 设备级：MQTT 接入信息与下行消息发布
 */
'use strict';

const path = require('path');
const crypto = require('crypto');
const authGuard = require('../../_shared/authGuard');
const permissions = require('../../_shared/permissions');
const { ensureUnifiedSession } = require('../../_shared/session');
const { getCorePool } = require('../../_shared/db');
const { loadLocalEnv, envGet } = require('../../_shared/env');
const systemSettings = require('../../_shared/systemSettings');
const deviceInfo = require('../../_shared/deviceInfo');
const audit = require('./audit');
const scope = require('./scope');
const gb28181 = require('./gb28181');
const parsers = require('./parsers');
const serialManager = require('./serialManager');
const serialStore = require('./serialStore');
const mqttAuth = require('./mqttAuth');
const mqttManager = require('./mqttManager');

const rootEnv = loadLocalEnv(path.join(__dirname, '..', '..', '..'));
const AUTH_KEY = String(envGet(rootEnv, 'DEVICE_AUTH_KEY', '') || '');
const MAX_PAYLOAD_BYTES = 65536;

function wrap(fn) {
    return function wrapped(req, res, next) {
        Promise.resolve(fn(req, res, next)).catch(next);
    };
}

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

function ctxOf(req) {
    const info = deviceInfo.fromReq(req) || {};
    return {
        ip: info.ip || null,
        device: info.device || null,
        userAgent: String((req.headers && req.headers['user-agent']) || '').slice(0, 512) || null
    };
}

async function writeAudit(deviceNo, action, user, before, after, ctx) {
    try {
        await audit.writeAudit(getCorePool(), {
            deviceNo, action, actor: user, before, after, ctx
        });
    } catch (_) { /* 审计失败不阻断结果 */ }
}

function safeEqualText(a, b) {
    const left = Buffer.from(String(a == null ? '' : a));
    const right = Buffer.from(String(b == null ? '' : b));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function requestKey(req) {
    const body = req.body || {};
    return (req.headers && req.headers['x-device-auth-key'])
        || (req.query && req.query.key)
        || body.key
        || '';
}

function paramsOf(req) {
    const body = req.body || {};
    const query = req.query || {};
    const out = {};
    ['username', 'password', 'vhost', 'ip', 'resource', 'name', 'permission',
        'routing_key', 'client_id'].forEach((k) => {
        if (body[k] !== undefined && body[k] !== null) out[k] = body[k];
        else if (query[k] !== undefined && query[k] !== null) out[k] = query[k];
    });
    return out;
}

function rabbitReply(req, res, result) {
    res.set('Cache-Control', 'no-store');
    res.type('text/plain');
    if (result && result.ok) {
        mqttAuth.noteAllow();
        return res.status(200).send('allow');
    }
    const reason = (result && result.reason) || 'denied';
    mqttAuth.noteDeny(req && req.path ? req.path : '', result && result.username, reason);
    return res.status(200).send('deny ' + reason);
}

function authGuardKey(req, res, next) {
    // RabbitMQ HTTP auth backend 约定：始终返回 200 + allow/deny 文本
    if (!AUTH_KEY) {
        res.set('Cache-Control', 'no-store');
        return res.status(200).type('text/plain').send('deny auth_key_unconfigured');
    }
    if (!safeEqualText(requestKey(req), AUTH_KEY)) {
        res.set('Cache-Control', 'no-store');
        return res.status(200).type('text/plain').send('deny invalid_auth_key');
    }
    next();
}

async function currentMqttConfig() {
    try {
        const settings = await systemSettings.loadSettings();
        return systemSettings.resolveMqttConfig(settings);
    } catch (_) {
        return systemSettings.resolveMqttConfig(null);
    }
}

/** 设备登记弹窗展示用：仅暴露 Broker 连接参数，不返回任何账号密码。 */
function buildConnectionHint(cfg) {
    const c = cfg || {};
    let host = '';
    let port = Number(c.port) || 1883;
    if (c.brokerUrl) {
        try {
            const u = new URL(c.brokerUrl);
            host = u.hostname || '';
            if (u.port) port = Number(u.port) || port;
        } catch (_) { /* 输出未配置/空主机 */ }
    }
    return {
        configured: !!c.brokerUrl,
        broker: {
            url: c.brokerUrl || '',
            host,
            port,
            vhost: c.vhost || '/',
            qos: c.qos == null ? 1 : c.qos
        }
    };
}

function cleanMqttBody(body, currentDa) {
    const src = body || {};
    const allowed = [
        'mqtt_broker_url', 'mqtt_port', 'mqtt_vhost', 'mqtt_username', 'mqtt_password',
        'mqtt_client_id', 'mqtt_qos', 'mqtt_auto_connect', 'mqtt_auto_reconnect',
        'mqtt_reconnect_interval_ms', 'mqtt_keepalive_sec', 'mqtt_connect_timeout_ms',
        'mqtt_broker_auth_verified', 'mqtt_topic_filter'
    ];
    const out = {};
    allowed.forEach((key) => {
        if (!Object.prototype.hasOwnProperty.call(src, key) || src[key] === undefined) return;
        if (key === 'mqtt_password' && String(src[key]) === systemSettings.SECRET_MASK) return;
        out[key] = src[key];
    });
    return Object.assign({}, currentDa || {}, out);
}

async function findDeviceRow(db, deviceNo) {
    const [rows] = await db.query(
        `SELECT id, device_no, name, device_type, access_protocol, status,
                branch_id, site_id, agency_id, is_shared
           FROM devices WHERE device_no=? LIMIT 1`,
        [String(deviceNo || '').slice(0, 100)]
    );
    return rows[0] || null;
}

async function requireDeviceForUser(db, user, code, deviceNo) {
    const device = await findDeviceRow(db, deviceNo);
    if (!device) throw httpError(404, '设备不存在');
    if (!scope.deviceInScope(user, code, device, permissions)) {
        throw httpError(403, code === 'device.manage' ? '无权维护该设备 MQTT 接入' : '无权查看该设备 MQTT 接入');
    }
    return device;
}

async function mqttServiceOf(db, deviceId) {
    try {
        const [rows] = await db.query(
            `SELECT service_type, status, enabled, last_seen_at, endpoint
               FROM device_services
              WHERE device_id=? AND service_type IN ('gps_mqtt','mqtt')
              ORDER BY (service_type='mqtt') DESC, id ASC LIMIT 1`,
            [Number(deviceId) || 0]
        );
        return rows[0] || null;
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return null;
        throw err;
    }
}

async function activeMqttCredentialCount(db, deviceId) {
    try {
        const [[row]] = await db.query(
            `SELECT COUNT(*) AS c FROM device_credentials
              WHERE device_id=? AND credential_type='mqtt_username_password' AND is_active=1`,
            [Number(deviceId) || 0]
        );
        return Number(row && row.c) || 0;
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return 0;
        throw err;
    }
}

async function listMqttLogs(db, deviceNo, limit) {
    try {
        const [[countRow]] = await db.query(
            'SELECT COUNT(*) AS c FROM device_mqtt_logs WHERE device_no=?', [deviceNo]
        );
        const [rows] = await db.query(
            `SELECT id, topic, direction, qos, raw_text, raw_truncated, byte_length,
                    status, reason, parser_id, points_inserted, created_at
               FROM device_mqtt_logs WHERE device_no=?
              ORDER BY id DESC LIMIT ?`,
            [deviceNo, Number(limit) || 20]
        );
        return { available: true, total: Number(countRow.c) || 0, items: rows.map((r) => ({
            id: Number(r.id),
            topic: r.topic || '',
            direction: r.direction === 'down' ? 'down' : 'up',
            qos: Number(r.qos) || 0,
            raw_text: r.raw_text || '',
            raw_truncated: Number(r.raw_truncated) === 1,
            byte_length: Number(r.byte_length) || 0,
            status: r.status || '',
            reason: r.reason || '',
            parser_id: r.parser_id == null ? null : Number(r.parser_id),
            points_inserted: Number(r.points_inserted) || 0,
            created_at: r.created_at
        })) };
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') {
            return { available: false, total: 0, items: [] };
        }
        throw err;
    }
}

async function listMqttPoints(db, deviceNo, limit) {
    try {
        const [rows] = await db.query(
            `SELECT metric_code, value_num, value_text, unit, captured_at, captured_at_source,
                    source, parser_id, raw_json, created_at
               FROM device_data_points
              WHERE device_no=? AND source='mqtt'
              ORDER BY id DESC LIMIT ?`,
            [deviceNo, Number(limit) || 10]
        );
        return rows.map((r) => ({
            metric_code: r.metric_code,
            value_num: r.value_num,
            value_text: r.value_text,
            unit: r.unit || '',
            captured_at: r.captured_at,
            captured_at_source: r.captured_at_source,
            parser_id: r.parser_id == null ? null : Number(r.parser_id),
            raw_json: r.raw_json == null ? null : String(r.raw_json),
            created_at: r.created_at
        }));
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return [];
        throw err;
    }
}

function register(app) {
    /* ---------------- RabbitMQ HTTP Authentication / Authorization Backend ---------------- */

    app.get('/api/mqtt-auth/user', authGuardKey, wrap(async (req, res) => {
        const p = paramsOf(req);
        const cfg = await currentMqttConfig();
        const result = await mqttAuth.verifyUser(getCorePool(), p.username, p.password, cfg, p.vhost);
        rabbitReply(req, res, result);
    }));
    app.post('/api/mqtt-auth/user', authGuardKey, wrap(async (req, res) => {
        const p = paramsOf(req);
        const cfg = await currentMqttConfig();
        const result = await mqttAuth.verifyUser(getCorePool(), p.username, p.password, cfg, p.vhost);
        rabbitReply(req, res, result);
    }));

    async function handleVhost(req, res) {
        const p = paramsOf(req);
        const cfg = await currentMqttConfig();
        const result = await mqttAuth.authorizeVhost(getCorePool(), p.username, p.vhost, cfg);
        rabbitReply(req, res, Object.assign({ username: p.username }, result));
    }
    app.get('/api/mqtt-auth/vhost', authGuardKey, wrap(handleVhost));
    app.post('/api/mqtt-auth/vhost', authGuardKey, wrap(handleVhost));

    async function handleResource(req, res) {
        const p = paramsOf(req);
        const cfg = await currentMqttConfig();
        const result = await mqttAuth.authorizeResource(getCorePool(), p.username, p.vhost, {
            resource: p.resource,
            name: p.name,
            permission: p.permission,
            clientId: p.client_id
        }, cfg);
        rabbitReply(req, res, Object.assign({ username: p.username }, result));
    }
    app.get('/api/mqtt-auth/resource', authGuardKey, wrap(handleResource));
    app.post('/api/mqtt-auth/resource', authGuardKey, wrap(handleResource));

    async function handleTopic(req, res) {
        const p = paramsOf(req);
        const cfg = await currentMqttConfig();
        const result = await mqttAuth.authorizeTopic(getCorePool(), p.username, p.vhost, {
            name: p.name,
            permission: p.permission,
            routingKey: p.routing_key
        }, cfg);
        rabbitReply(req, res, Object.assign({ username: p.username }, result));
    }
    app.get('/api/mqtt-auth/topic', authGuardKey, wrap(handleTopic));
    app.post('/api/mqtt-auth/topic', authGuardKey, wrap(handleTopic));

    /* ---------------- 系统设置：接入服务运行状态 / 连接测试 / 重新连接 ---------------- */

    app.get('/api/mqtt/connection-hint', authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            const cfg = await currentMqttConfig();
            res.set('Cache-Control', 'no-store');
            res.json({ success: true, data: buildConnectionHint(cfg) });
        }));

    app.get('/api/access/status', authGuard.requirePermission('system.settings.view', { json: true }),
        wrap(async (req, res) => {
            const db = getCorePool();
            const mqtt = mqttManager.runtime();
            let serialLinks = [];
            try { serialLinks = await serialStore.listSerialLinks(); } catch (err) {
                if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
            }
            const activeSerial = serialManager.activeConnections();
            const connectedBy = new Map(activeSerial.map((c) => [c.device_no, c.status]));
            const serial = {
                configured: serialLinks.length,
                enabled: serialLinks.filter((l) => l.enabled).length,
                connected: serialLinks.filter((l) => connectedBy.get(l.device_no) === 'connected').length,
                error: serialLinks.filter((l) => /error|port_busy|port_missing|invalid_port/.test(
                    connectedBy.get(l.device_no) || l.last_status || ''
                )).length,
                active: activeSerial
            };
            let gb = { enabled: false, service_configured: !!gb28181.SERVICE_KEY_CONFIGURED, stats: gb28181.stats() };
            try {
                const cfg = await gb28181.getServiceConfig();
                gb.enabled = !!cfg.enabled;
                gb.sip_server_id = cfg.sip_server_id || '';
                gb.sip_realm = cfg.sip_realm || '';
                gb.sip_port = cfg.sip_port;
            } catch (_) { /* 未迁移/未配置时仍返回统计 */ }
            try {
                const [rows] = await db.query(
                    `SELECT COUNT(*) AS total,
                            SUM(CASE WHEN register_status='registered' THEN 1 ELSE 0 END) AS registered
                       FROM device_gb28181`
                );
                gb.devices_total = Number(rows[0] && rows[0].total) || 0;
                gb.devices_registered = Number(rows[0] && rows[0].registered) || 0;
            } catch (err) {
                if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
            }
            res.set('Cache-Control', 'no-store');
            res.json({
                success: true,
                data: {
                    service: {
                        started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
                        uptime_sec: Math.round(process.uptime()),
                        last_config_applied_at: mqtt.last_config_applied_at || null
                    },
                    mqtt,
                    serial,
                    gb28181: gb,
                    auth: mqttAuth.stats()
                }
            });
        }));

    app.post('/api/mqtt/test', authGuard.requirePermission('system.settings.manage', { json: true }),
        wrap(async (req, res) => {
            const body = req.body || {};
            const brokerIssue = systemSettings.validateMqttBrokerUrl(body.mqtt_broker_url);
            if (brokerIssue) throw httpError(400, brokerIssue);
            const settings = await systemSettings.loadSettings();
            const da = cleanMqttBody(body, settings.device_access || {});
            const cfg = systemSettings.resolveMqttConfig({ device_access: da });
            const result = await mqttManager.testConnection(cfg);
            await writeAudit('mqtt:service', 'mqtt.test', req.authUser, null, {
                ok: !!result.ok, code: result.code || '', elapsed_ms: result.elapsed_ms || 0,
                broker: cfg.brokerUrl ? (() => { try { return new URL(cfg.brokerUrl).host; } catch (_) { return ''; } })() : '',
                vhost: cfg.vhost, client_id: cfg.clientId
            }, ctxOf(req));
            res.set('Cache-Control', 'no-store');
            res.json({ success: true, data: result });
        }));

    app.post('/api/mqtt/reconnect', authGuard.requirePermission('system.settings.manage', { json: true }),
        wrap(async (req, res) => {
            const result = await mqttManager.forceReconnect();
            const runtime = result.runtime || {};
            await writeAudit('mqtt:service', 'mqtt.reconnect', req.authUser, null, {
                ok: !!result.ok, code: result.code || '', message: result.message || '',
                status: runtime.status || '', subscribed: !!runtime.subscribed
            }, ctxOf(req));
            res.set('Cache-Control', 'no-store');
            res.json({
                success: true,
                data: Object.assign({}, runtime, {
                    ok: !!result.ok, code: result.code || '', message: result.message || ''
                }),
                message: result.message || (result.ok ? 'MQTT 重新连接成功' : 'MQTT 重新连接失败')
            });
        }));

    /* ---------------- 设备级 MQTT 接入信息与下行发布 ---------------- */

    app.get('/api/devices/:deviceNo/mqtt', authGuard.requirePermission('device.view', { json: true }),
        wrap(async (req, res) => {
            const db = getCorePool();
            const device = await requireDeviceForUser(db, req.authUser, 'device.view', req.params.deviceNo);
            const canData = permissions.hasPermission(req.authUser, 'device.data.view');
            const service = await mqttServiceOf(db, device.id);
            const activeCredentials = await activeMqttCredentialCount(db, device.id);
            let parserBinding = null;
            try {
                const p = await parsers.getDeviceParser(req.authUser, device.device_no);
                parserBinding = p && p.binding ? p.binding : null;
            } catch (_) { parserBinding = null; }
            const logs = canData ? await listMqttLogs(db, device.device_no, 20) : null;
            const points = canData ? await listMqttPoints(db, device.device_no, 10) : null;
            let lastMessageAt = null;
            let receive24h = null;
            let lastError = null;
            if (canData && logs && logs.available) {
                try {
                    const [[row]] = await db.query(
                        `SELECT COUNT(*) AS c FROM device_mqtt_logs
                          WHERE device_no=? AND direction='up' AND created_at >= DATE_SUB(NOW(), INTERVAL 1 DAY)`,
                        [device.device_no]
                    );
                    receive24h = Number(row && row.c) || 0;
                } catch (_) { receive24h = null; }
                if (logs.items.length) {
                    lastMessageAt = logs.items[0].created_at;
                    const failed = logs.items.find((l) => ['parse_failed', 'rejected', 'publish_failed'].indexOf(l.status) !== -1);
                    if (failed) lastError = { status: failed.status, reason: failed.reason || '', created_at: failed.created_at };
                }
            }
            if (!lastMessageAt && service && service.last_seen_at) lastMessageAt = service.last_seen_at;
            const serviceEnabled = !!(service && Number(service.enabled) === 1);
            const protocolOk = String(device.access_protocol || '') === 'mqtt';
            const downlinkAuthorized = protocolOk && device.status === 'enabled' && serviceEnabled && activeCredentials > 0;
            res.set('Cache-Control', 'no-store');
            res.json({
                success: true,
                data: {
                    device_no: device.device_no,
                    access_protocol: device.access_protocol || '',
                    device_status: device.status || '',
                    topics: {
                        up: mqttAuth.deviceTopic(device, 'up'),
                        down: mqttAuth.deviceTopic(device, 'down')
                    },
                    service: service ? {
                        service_type: service.service_type,
                        status: service.status || 'unknown',
                        enabled: serviceEnabled,
                        last_seen_at: service.last_seen_at || null
                    } : null,
                    active_credentials: activeCredentials,
                    downlink_authorized: downlinkAuthorized,
                    parser: parserBinding,
                    last_message_at: lastMessageAt,
                    receive_count_24h: receive24h,
                    last_error: lastError,
                    recent_points: points,
                    logs
                }
            });
        }));

    app.post('/api/devices/:deviceNo/mqtt/downlink',
        authGuard.requirePermission('device.manage', { json: true }),
        wrap(async (req, res) => {
            const db = getCorePool();
            const device = await requireDeviceForUser(db, req.authUser, 'device.manage', req.params.deviceNo);
            const ctx = ctxOf(req);
            const body = req.body || {};
            let raw = body.payload !== undefined ? body.payload : body.message;
            if (raw === undefined || raw === null) throw httpError(400, '请提供下行消息内容');
            if (typeof raw !== 'string') {
                try { raw = JSON.stringify(raw); } catch (_) { throw httpError(400, '下行消息无法序列化'); }
            }
            if (!raw) throw httpError(400, '下行消息内容不能为空');
            if (Buffer.byteLength(raw, 'utf8') > MAX_PAYLOAD_BYTES) {
                throw httpError(400, '单条消息不能超过 ' + MAX_PAYLOAD_BYTES + ' 字节');
            }
            if (String(device.access_protocol || '') !== 'mqtt') {
                throw httpError(409, '仅 MQTT 接入设备允许下行发布');
            }
            if (String(device.status || '') !== 'enabled') {
                throw httpError(409, '设备未启用，禁止下行发布');
            }
            const service = await mqttServiceOf(db, device.id);
            if (!service || Number(service.enabled) !== 1) {
                throw httpError(409, '设备 MQTT 接入服务未启用，禁止下行发布');
            }
            const activeCredentials = await activeMqttCredentialCount(db, device.id);
            if (activeCredentials < 1) {
                throw httpError(409, '设备未配置有效 MQTT 凭据，禁止下行发布');
            }
            try {
                const result = await mqttManager.publishDown(device, raw, { qos: body.qos });
                await writeAudit(device.device_no, 'mqtt.downlink', req.authUser, null, {
                    topic: result.topic, bytes: result.bytes, qos: result.qos, status: 'published'
                }, ctx);
                res.json({ success: true, data: result, message: 'MQTT 下行消息已发布' });
            } catch (err) {
                await writeAudit(device.device_no, 'mqtt.downlink', req.authUser, null, {
                    status: 'failed', bytes: Buffer.byteLength(raw, 'utf8'),
                    error: err && err.message ? String(err.message).slice(0, 200) : ''
                }, ctx);
                throw err;
            }
        }));
}

module.exports = { register, AUTH_KEY, buildConnectionHint };
