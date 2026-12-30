const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const mqtt = require('mqtt');
const multer = require('multer');
const sharp = require('sharp');
const { DOMParser } = require('@xmldom/xmldom');
const { ensureUnifiedSession } = require('../_shared/session');
const permissions = require('../_shared/permissions');
const authGuard = require('../_shared/authGuard');
const deviceInfo = require('../_shared/deviceInfo');
const mapSchema = require('./lib/mapSchema');
const mapMarkers = require('./lib/mapMarkers');
const indoor = require('./lib/indoor');
const kmlFiles = require('./lib/kmlFiles');
const adminAudit = require('./lib/adminAudit');
const positionStore = require('./lib/positionStore');
const positionsQuery = require('./lib/positionsQuery');
const { loadSettings, resolveMqttConfig } = require('../_shared/systemSettings');
const deviceAdmission = require('../device/lib/admission');
const bindingStore = require('./lib/bindingStore');
const deviceRegistry = require('./lib/deviceRegistry');
const positionStandard = require('../_shared/positionStandard');
const deviceAudit = require('../device/lib/audit');

const app = express();

function requireDeviceApi(req, res, next) {
    return authGuard.requirePermission('device.manage', {
        json: true,
        denyMessage: '需要设备管理权限'
    })(req, res, next);
}

function requireMapApi(req, res, next) {
    return authGuard.requirePermission('rtls.map.manage', {
        json: true,
        denyMessage: '需要地图与二维码管理权限'
    })(req, res, next);
}

/** 读接口权限：rtls.live.view（地图/设备）或 rtls.history.view（历史轨迹） */
function requirePerm(perm) {
    return authGuard.requirePermission(perm, {
        json: true,
        denyMessage: '权限不足：' + perm
    });
}

// 统一数据库：
// - 统一模式（DB_UNIFIED=1）：业务走 Core Pool，位置走 Telemetry Pool
// - 过渡模式（当前生产分库）：业务仍走 RTLS 库的 Telemetry Pool，避免误连 org
const { getCorePool, getTelemetryPool, config: dbConfig } = require('../_shared/db');
const telemetryDb = getTelemetryPool();
const db = dbConfig.unified ? getCorePool() : telemetryDb;
const orgDb = getCorePool();

function bindingOrgValue(row) {
    return {
        branchId: Number(row && row.branch_id) || 0,
        siteId: Number(row && row.site_id) || 0,
        agencyId: Number(row && row.agency_id) || 0
    };
}

function branchScopeFor(user, permission) {
    const scope = permissions.allowedScopes(user, permission);
    return {
        all: !!scope.all,
        ids: new Set(Array.from(scope.branches.keys()).map(Number).filter(Boolean))
    };
}

function branchVisible(row, scope) {
    if (!row || row.branch_id == null) return true; // 共享基础设施
    if (!scope || scope.all) return true;
    return scope.ids.has(Number(row.branch_id));
}

function filterBranchRows(rows, user, permission) {
    const scope = branchScopeFor(user, permission);
    return (rows || []).filter((row) => branchVisible(row, scope));
}

function resolveWriteBranch(user, permission, requested) {
    const scope = branchScopeFor(user, permission);
    const asked = requested == null || requested === '' ? 0 : Number(requested);
    if (asked) {
        if (!scope.all && !scope.ids.has(asked)) {
            const err = new Error('目标组织不在当前授权范围');
            err.expose = true;
            err.status = 403;
            throw err;
        }
        return asked;
    }
    const own = permissions.getUserOrg(user) || {};
    const ownBranch = Number(own.branchId) || 0;
    if (ownBranch && (scope.all || scope.ids.has(ownBranch))) return ownBranch;
    if (!scope.all && scope.ids.size) return Number(Array.from(scope.ids)[0]);
    return null;
}

async function assertBranchRow(db, table, id, user, permission) {
    const allowedTables = new Set([
        'device_config', 'indoor_buildings', 'indoor_floors', 'indoor_floor_plans',
        'indoor_zones', 'map_markers', 'indoor_kml_files'
    ]);
    if (!allowedTables.has(table)) throw new Error('Unsupported branch scope table');
    const [rows] = await db.query(`SELECT branch_id FROM \`${table}\` WHERE id=? LIMIT 1`, [id]);
    if (!rows.length) return false;
    const scope = branchScopeFor(user, permission);
    const allowed = rows[0].branch_id == null ? scope.all : branchVisible(rows[0], scope);
    if (!allowed) {
        const err = new Error('记录不在当前授权组织范围');
        err.expose = true;
        err.status = 403;
        throw err;
    }
    return true;
}

function writeBodyWithBranch(req, permission, body) {
    const user = ensureUnifiedSession(req);
    const out = Object.assign({}, body || {});
    out.branch_id = resolveWriteBranch(user, permission, out.branch_id);
    return out;
}

function bindingAllowedFor(user, permission, row) {
    if (!user || !permission) return false;
    if (permissions.isSuperAdmin(user)) return true;
    // 未绑定设备没有人员/单位组织归属，作为共享基础设施仍按功能权限访问。
    if (!row) return true;
    const org = bindingOrgValue(row);
    if (!org.branchId) return false;
    return permissions.hasPermissionIn(user, permission, org.branchId, org.agencyId, org.siteId);
}

async function listBindingOrgRows(deviceId, activeOnly, bindingId) {
    const where = [];
    const params = [];
    if (activeOnly) where.push("b.is_active=1 AND b.valid_to IS NULL AND (b.valid_from IS NULL OR b.valid_from <= NOW())");
    if (deviceId) {
        where.push('b.device_id=?');
        params.push(String(deviceId));
    }
    if (bindingId) {
        where.push('b.id=?');
        params.push(Number(bindingId) || 0);
    }
    const [rows] = await orgDb.query(
        `SELECT b.*,
                COALESCE(b.branch_id,
                    CASE WHEN b.subject_type='member'
                         THEN COALESCE(m.branch_id,ms.branch_id)
                         ELSE us.branch_id END) AS branch_id,
                CASE WHEN b.subject_type='member'
                     THEN COALESCE(m.site_id,ma.site_id)
                     ELSE ua.site_id END AS site_id,
                CASE WHEN b.subject_type='member'
                     THEN COALESCE(m.agency_id,0)
                     ELSE b.subject_id END AS agency_id
           FROM device_bindings b
           LEFT JOIN members m ON b.subject_type='member' AND m.id=b.subject_id
           LEFT JOIN agencies ma ON ma.id=m.agency_id
           LEFT JOIN sites ms ON ms.id=COALESCE(m.site_id,ma.site_id)
           LEFT JOIN agencies ua ON b.subject_type='unit' AND ua.id=b.subject_id
           LEFT JOIN sites us ON us.id=ua.site_id
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY b.id DESC`,
        params
    );
    return rows;
}

async function subjectOrg(type, id) {
    if (!id) return null;
    if (type === 'member') {
        const [rows] = await orgDb.query(
            `SELECT COALESCE(m.branch_id,s.branch_id) AS branch_id,
                    COALESCE(m.site_id,a.site_id) AS site_id,
                    COALESCE(m.agency_id,0) AS agency_id
               FROM members m LEFT JOIN agencies a ON a.id=m.agency_id
               LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
              WHERE m.id=? LIMIT 1`,
            [Number(id)]
        );
        return rows[0] || null;
    }
    if (type === 'unit') {
        const [rows] = await orgDb.query(
            `SELECT s.branch_id, a.site_id, a.id AS agency_id
               FROM agencies a JOIN sites s ON s.id=a.site_id WHERE a.id=? LIMIT 1`,
            [Number(id)]
        );
        return rows[0] || null;
    }
    return null;
}

async function requireDeviceScope(req, permission, deviceId) {
    const user = ensureUnifiedSession(req);
    if (!user) return false;
    if (permissions.isSuperAdmin(user) || permissions.allowedScopes(user, permission).all) return true;
    const rows = await listBindingOrgRows(deviceId, true);
    if (!rows.length) return true;
    return rows.some((row) => bindingAllowedFor(user, permission, row));
}

async function testDbConnection() {
    try {
        await db.query('SELECT 1');
        await telemetryDb.query('SELECT 1');
        console.log('[RTLS] 数据库连接成功（core/telemetry）');
    } catch (err) {
        console.error('[RTLS] 数据库连接失败！请检查 apps/rtls/.env');
        console.error('[RTLS] 错误详情:', err.message);
    }
}

testDbConnection();

// --- MQTT 核心逻辑：配置唯一来源为系统设置 device_access.mqtt_*（不再读取 .env） ---
let mqttClient = null;
const deviceStates = {};

function mqttUsername(cfg) {
    if (!cfg.username) return undefined;
    const vhost = String(cfg.vhost || '/');
    return vhost !== '/' ? (vhost + ':' + cfg.username) : cfg.username;
}

async function handleMqttMessage(topic, message, cfg) {
    try {
        const messageStr = message.toString();
        let data = {};
        try {
            data = JSON.parse(messageStr);
        } catch (err) {
            const parts = messageStr.split(',');
            if (parts.length >= 2) {
                data = { lat: parseFloat(parts[0]), lon: parseFloat(parts[1]) };
            } else {
                console.error('收到无法解析的消息格式（已脱敏，长度=' + messageStr.length + '）');
                return;
            }
        }

        const topicParts = topic.split('/');
        let deviceId;
        if (topicParts.length >= 3 && topicParts[0] === 'owntracks' && topicParts[1] === 'GPSD') {
            deviceId = String(topicParts[2]);
        } else {
            deviceId = String(data.tid || topicParts.pop());
        }
        const now = Date.now();
        if (data.lat === undefined || data.lon === undefined || isNaN(data.lat) || isNaN(data.lon)) return;

        // AREON 准入：Broker 设备级认证/ACL 状态来自系统设置，不再读取 .env。
        const verdict = await deviceAdmission.admit(orgDb, deviceId, {
            brokerAuthVerified: !!(cfg && cfg.brokerAuthVerified)
        });
        if (!verdict.allowed) return;

        await db.query('UPDATE device_config SET last_update=? WHERE device_id=?', [now, deviceId]).catch(() => {});
        var nextState = { lat: data.lat, lon: data.lon, bs: data.bs || '', lastUpdate: now };
        if (data.batt !== undefined && data.batt !== null && data.batt !== '') nextState.batt = data.batt;
        deviceStates[deviceId] = Object.assign({}, deviceStates[deviceId] || {}, nextState);

        positionStore.persist(telemetryDb, deviceId, {
            lat: data.lat,
            lon: data.lon,
            batt: data.batt,
            speed: data.speed != null ? data.speed : data.vel,
            heading: data.heading != null ? data.heading : data.bearing,
            accuracy: data.accuracy,
            altitude: data.altitude != null ? data.altitude : data.alt,
            ts: data.tst ? Number(data.tst) * 1000 : (data.ts || now),
            building_code: data.building_code || data.bid || null,
            floor_code: data.floor_code || data.fid || null,
            zone_code: data.zone_code || data.zid || null,
            origin: data.origin || 'gps',
            source: 'mqtt',
            coord_type: data.coord_type || data.crs || data.coordinate_system || 'wgs84',
            raw: data
        }).catch(() => { /* persist 内部已记录 */ });
    } catch (e) {
        console.error('[RTLS] MQTT 消息处理错误:', e.message);
    }
}

async function reloadMqtt() {
    if (mqttClient) {
        const old = mqttClient;
        mqttClient = null;
        try { old.end(true); } catch (_) { /* ignore */ }
    }
    let cfg;
    try {
        cfg = resolveMqttConfig(await loadSettings());
    } catch (err) {
        cfg = resolveMqttConfig(null);
    }
    if (!cfg.autoConnect || !cfg.brokerUrl) {
        console.log('[RTLS] MQTT 未启用或未配置 Broker（系统设置 device_access.mqtt），跳过 MQTT 连接');
        return;
    }
    const options = {
        clientId: cfg.clientId + '-rtls',
        clean: true,
        keepalive: cfg.keepaliveSec,
        connectTimeout: cfg.connectTimeoutMs,
        reconnectPeriod: cfg.autoReconnect ? cfg.reconnectIntervalMs : 0,
        protocolVersion: 4
    };
    const username = mqttUsername(cfg);
    if (username) options.username = username;
    if (cfg.password) options.password = cfg.password;
    const client = mqtt.connect(cfg.brokerUrl, options);
    mqttClient = client;
    const isCurrent = () => mqttClient === client;
    client.on('connect', () => {
        if (!isCurrent()) return;
        console.log('[RTLS] MQTT 已连接，订阅旧版定位主题', cfg.topicFilter);
        client.subscribe(cfg.topicFilter, { qos: cfg.qos }, (err) => {
            if (err && isCurrent()) console.error('[RTLS] MQTT 订阅失败:', err.message);
        });
    });
    client.on('error', (err) => {
        if (isCurrent()) console.error('[RTLS] MQTT:', err.message);
    });
    client.on('message', (topic, message, packet) => {
        if (!isCurrent()) return;
        handleMqttMessage(topic, message, cfg).catch(() => {});
    });
}

reloadMqtt().catch((err) => console.error('[RTLS] MQTT 启动失败:', err.message));

// --- Express 中间件 ---
// 同域挂载，无需开放跨域；KML 上传控制在合理上限
// 设备管理页按权限点保护（静态目录之前拦截；解码后再判断，防止编码绕过）
const SETTINGS_PAGES = ['/map_settings.html', '/map_settings'];
// 旧版「标记管理 / 建筑管理 / 活动设置」已合并进 RTLS 地图配置页，保留地址跳转避免旧书签 404
const LEGACY_PAGES = ['/map_manage.html', '/map_manage', '/buildings.html', '/buildings', '/setup.html', '/setup'];
app.use((req, res, next) => {
    let p = req.path || '';
    try {
        p = decodeURIComponent(p);
    } catch (_) { /* 保留原值 */ }
    // 旧 GPS 设备台账页已并入设备管理模块，旧地址统一跳转
    if (p === '/admin.html' || p === '/admin' || p === '/devices.html' || p === '/devices') {
        return res.redirect(301, '/device/devices.html');
    }
    if (LEGACY_PAGES.indexOf(p) !== -1) return res.redirect(301, '/rtls/map_settings.html');
    // 实时地图已并入调度台：/rtls/ 与 /rtls/index.html 统一跳到 /rms/dispatch.html
    if (p === '/' || p === '/index.html') {
        const full = String((req.query && req.query.fullscreen) || '') === '1';
        return res.redirect(302, '/rms/dispatch.html' + (full ? '?fullscreen=1' : ''));
    }
    if (SETTINGS_PAGES.indexOf(p) === -1) return next();
    const user = ensureUnifiedSession(req);
    if (!user) {
        return res.redirect('/login.php?redirect=' + encodeURIComponent('/rtls/map_settings.html'));
    }
    if (!permissions.hasPermission(user, 'rtls.map.manage')) {
        return res.status(403).send('<h1>403 禁止访问</h1><p>需要地图管理权限。</p><a href="/rms/dispatch.html">返回调度台</a>');
    }
    next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ limit: '8mb', extended: true }));

/** 写接口的跨站来源拦截（无 Origin 的非浏览器客户端放行） */
function isSameOrigin(req) {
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
    const xfh = String((req.headers && req.headers['x-forwarded-host']) || '').split(',')[0].trim();
    if (xfh) hosts.push(xfh);
    return hosts.indexOf(originHost) !== -1;
}

app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    if (isSameOrigin(req)) return next();
    return res.status(403).json({ success: false, message: '非法请求来源' });
});

// WGS84 TO GCJ02 坐标转换
function wgs84_to_gcj02(lng, lat) {
    const pi = 3.14159265358979324, a = 6378245.0, ee = 0.00669342162296594323;
    let x = lng - 105.0, y = lat - 35.0;
    let dLat = -100.0 + 2.0*x + 3.0*y + 0.2*y*y + 0.1*x*y + 0.2*Math.sqrt(Math.abs(x));
    dLat += (20.0*Math.sin(6.0*x*pi) + 20.0*Math.sin(2.0*x*pi)) * 2.0/3.0;
    dLat += (20.0*Math.sin(y*pi) + 40.0*Math.sin(y/3.0*pi)) * 2.0/3.0;
    dLat += (160.0*Math.sin(y/12.0*pi) + 320*Math.sin(y*pi/30.0)) * 2.0/3.0;
    let dLng = 300.0 + x + 2.0*y + 0.1*x*x + 0.1*x*y + 0.1*Math.sqrt(Math.abs(x));
    dLng += (20.0*Math.sin(6.0*x*pi) + 20.0*Math.sin(2.0*x*pi)) * 2.0/3.0;
    dLng += (20.0*Math.sin(x*pi) + 40.0*Math.sin(x/3.0*pi)) * 2.0/3.0;
    dLng += (150.0*Math.sin(x/12.0*pi) + 300.0*Math.sin(x/30.0*pi)) * 2.0/3.0;
    let radLat = lat/180.0*pi, magic = Math.sin(radLat);
    magic = 1 - ee*magic*magic;
    let sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sqrtMagic) * pi);
    dLng = (dLng * 180.0) / (a / sqrtMagic * Math.cos(radLat) * pi);
    return [lat + dLat, lng + dLng];
}

// --- API 接口 ---
app.get('/api/devices', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const user = ensureUnifiedSession(req);
        const sql = req.query.filter === 'enabled' ? 'SELECT * FROM device_config WHERE is_enabled = 1' : 'SELECT * FROM device_config';
        const [allDevices] = await db.query(sql);
        let dbDevices = allDevices;
        const now = Date.now();
        const binds = await listBindingOrgRows(null, true);
        // 统一设备身份与接入服务（独立于 GPS 业务配置）
        let identityMap = {};
        try {
            await deviceRegistry.syncFromConfig(db);
            const [ids] = await db.query(
                `SELECT d.device_no, d.id, d.device_type, d.status AS identity_status,
                        s.service_type, s.status AS service_status, s.last_seen_at, s.enabled AS service_enabled
                   FROM devices d LEFT JOIN device_services s ON s.device_id = d.id`
            );
            ids.forEach((r) => {
                identityMap[String(r.device_no)] = {
                    id: Number(r.id),
                    device_no: r.device_no,
                    device_type: r.device_type,
                    status: r.identity_status,
                    service_type: r.service_type || null,
                    service_status: r.service_status || null,
                    service_enabled: r.service_enabled == null ? null : Number(r.service_enabled) === 1,
                    last_seen_at: r.last_seen_at || null
                };
            });
        } catch (err) {
            console.warn('[RTLS] device identity', err && err.message ? err.message : err);
        }
        const byDevice = {};
        binds.forEach((b) => { byDevice[String(b.device_id).toLowerCase()] = b; });
        dbDevices = dbDevices.map((d) => {
            const bound = byDevice[String(d.device_id).toLowerCase()];
            return Object.assign({}, d, {
                branch_id: d.branch_id == null && bound && bound.branch_id != null
                    ? Number(bound.branch_id) : d.branch_id
            });
        });
        dbDevices = dbDevices.filter((d) => bindingAllowedFor(
            user, 'rtls.live.view', byDevice[String(d.device_id).toLowerCase()] || null
        ));
        dbDevices = filterBranchRows(dbDevices, user, 'rtls.live.view');
        // 内存状态仅在进程内有效；重启后用 positions_latest 兜底，避免“库里有定位但地图空白”
        let latest = {};
        try {
            const [rows] = await telemetryDb.query(
                'SELECT device_id, lat, lon, batt, captured_at, is_valid, positioning_source FROM positions_latest');
            rows.forEach((r) => { latest[String(r.device_id)] = r; });
        } catch (err) {
            if (err && err.code === 'ER_BAD_FIELD_ERROR') {
                try {
                    const [rows] = await telemetryDb.query(
                        'SELECT device_id, lat, lon, batt, captured_at FROM positions_latest');
                    rows.forEach((r) => { latest[String(r.device_id)] = r; });
                } catch (e2) {
                    console.warn('[RTLS] positions_latest', e2 && e2.message ? e2.message : e2);
                }
            } else {
                console.warn('[RTLS] positions_latest', err && err.message ? err.message : err);
            }
        }
        const result = dbDevices.map(config => {
            const key = String(config.device_id);
            const state = deviceStates[key] || {};
            const posRaw = latest[key] || null;
            const pos = posRaw && (posRaw.is_valid === undefined || posRaw.is_valid === null || Number(posRaw.is_valid) === 1)
                ? posRaw : null;
            const stateLat = state.lat != null ? Number(state.lat) : null;
            const stateLon = state.lon != null ? Number(state.lon) : null;
            const posLat = pos && pos.lat != null ? Number(pos.lat) : null;
            const posLon = pos && pos.lon != null ? Number(pos.lon) : null;
            const rawLat = stateLat != null ? stateLat : posLat;
            const rawLon = stateLon != null ? stateLon : posLon;
            const [gcjLat, gcjLon] = (rawLat != null && rawLon != null)
                ? wgs84_to_gcj02(rawLon, rawLat) : [config.lat, config.lon];
            const lastUpdate = state.lastUpdate
                || (pos && pos.captured_at ? new Date(pos.captured_at).getTime() : null)
                || (config.last_update ? Number(config.last_update) : null);
            const lastPositionAt = state.lastUpdate
                ? new Date(state.lastUpdate).toISOString()
                : (pos && pos.captured_at ? new Date(pos.captured_at).toISOString() : null);
            const isOffline = !lastUpdate || (now - lastUpdate > 300000);
            const ageMs = lastUpdate ? (now - lastUpdate) : null;
            const freshness = ageMs == null ? 'none' : (ageMs <= 300000 ? 'fresh' : (ageMs <= 1800000 ? 'stale' : 'expired'));
            const bind = byDevice[String(config.device_id).toLowerCase()] || null;
            const flags = [];
            if (Number(config.is_enabled) === 0) flags.push('disabled');
            if (config.health_state === 'fault') flags.push('fault');
            flags.push(isOffline ? 'offline' : 'online');
            const batt = state.batt != null ? Number(state.batt) : (pos && pos.batt != null ? Number(pos.batt) : null);
            if (batt != null && batt >= 0 && batt <= 20) flags.push('low_battery');
            return {
                ...config, ...state, lat: gcjLat, lon: gcjLon,
                batt,
                isOffline, lastUpdate,
                lastPositionAt,
                freshness,
                health_state: config.health_state || 'ok',
                health_note: config.health_note || '',
                status_flags: flags,
                identity: identityMap[key] || null,
                binding: bind ? {
                    id: bind.id,
                    subject_type: bind.subject_type,
                    subject_id: bind.subject_id,
                    subject_label: bind.subject_label,
                    valid_from: bind.valid_from
                } : null
            };
        });
        res.json(result);
    } catch (err) { console.error('[RTLS] devices', err.message); res.status(500).json({ error: '读取设备失败' }); }
});

/* ---------------- 设备绑定 ---------------- */

app.get('/api/bindings', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const user = ensureUnifiedSession(req);
        const rows = await listBindingOrgRows(req.query.device_id || null, true);
        res.json({
            success: true,
            bindings: rows.filter((row) => bindingAllowedFor(user, 'rtls.live.view', row))
        });
    } catch (err) { apiFail(res, err, '读取绑定失败'); }
});

app.get('/api/bindings/history', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        if (!req.query.device_id) return res.status(400).json({ success: false, message: '缺少 device_id' });
        const user = ensureUnifiedSession(req);
        const max = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
        const rows = (await listBindingOrgRows(req.query.device_id, false))
            .filter((row) => bindingAllowedFor(user, 'rtls.live.view', row))
            .slice(0, max);
        res.json({ success: true, history: rows });
    } catch (err) { apiFail(res, err, '读取绑定历史失败'); }
});

app.get('/api/bindings/subjects', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const type = req.query.type || 'member';
        const user = ensureUnifiedSession(req);
        const scope = permissions.allowedScopes(user, 'rtls.live.view');
        let items = await bindingStore.subjectOptions(type);
        if (!scope.all) {
            if (type === 'member') {
                const [rows] = await orgDb.query(
                    `SELECT m.id, COALESCE(m.branch_id,s.branch_id) branch_id,
                            COALESCE(m.site_id,a.site_id) site_id, COALESCE(m.agency_id,0) agency_id
                       FROM members m LEFT JOIN agencies a ON a.id=m.agency_id
                       LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
                      WHERE m.status='active'`
                );
                const allowed = new Set(rows
                    .filter((row) => permissions.scopeAllows(scope, row.branch_id, row.site_id, row.agency_id))
                    .map((row) => Number(row.id)));
                items = items.filter((item) => allowed.has(Number(item.id)));
            } else if (type === 'unit') {
                const [rows] = await orgDb.query(
                    'SELECT a.id, s.branch_id, a.site_id FROM agencies a JOIN sites s ON s.id=a.site_id WHERE a.enabled=1'
                );
                const allowed = new Set(rows
                    .filter((row) => permissions.scopeAllows(scope, row.branch_id, row.site_id, row.id))
                    .map((row) => Number(row.id)));
                items = items.filter((item) => allowed.has(Number(item.id)));
            } else {
                items = [];
            }
        }
        res.json({ success: true, type, items });
    } catch (err) { apiFail(res, err, '读取可绑定对象失败'); }
});

app.post('/api/bindings', requireDeviceApi, async (req, res) => {
    try {
        const user = ensureUnifiedSession(req);
        const body = req.body || {};
        const deviceId = String(body.device_id || '').trim();
        if (!(await requireDeviceScope(req, 'device.manage', deviceId))) {
            return res.status(403).json({ success: false, message: '设备绑定对象不在授权组织范围' });
        }
        const subjectType = body.subject_type === 'unit' ? 'unit' : 'member';
        const subjectId = parseInt(body.subject_id, 10) || 0;
        if (!permissions.allowedScopes(user, 'device.manage').all) {
            const org = await subjectOrg(subjectType, subjectId);
            if (!org || !permissions.hasPermissionIn(user, 'device.manage',
                org.branch_id, org.agency_id, org.site_id)) {
                return res.status(403).json({ success: false, message: '绑定目标不在授权组织范围' });
            }
        }
        const result = await bindingStore.bind(db, req.body || {}, actorOf(req), {
            ip: reqIp(req), device: 'web', userAgent: req.headers['user-agent']
        });
        res.json({ success: true, binding: result });
    } catch (err) { apiFail(res, err, '绑定失败'); }
});

app.post('/api/bindings/:id/release', requireDeviceApi, async (req, res) => {
    try {
        const user = ensureUnifiedSession(req);
        if (!permissions.isSuperAdmin(user) && !permissions.allowedScopes(user, 'device.manage').all) {
            const rows = await listBindingOrgRows(null, true, req.params.id);
            if (!rows.length || !bindingAllowedFor(user, 'device.manage', rows[0])) {
                return res.status(403).json({ success: false, message: '绑定记录不在授权组织范围' });
            }
        }
        await bindingStore.release(db, req.params.id, (req.body || {}).reason, actorOf(req), {
            ip: reqIp(req), device: 'web', userAgent: req.headers['user-agent']
        });
        res.json({ success: true });
    } catch (err) { apiFail(res, err, '解绑失败'); }
});

/* ---------------- 设备接入服务（身份与连接分离） ---------------- */

app.get('/api/device-services', requirePerm('rtls.live.view'), async (req, res) => {
    const deviceNo = String((req.query && req.query.device_id) || '').trim();
    if (!deviceNo) return res.status(400).json({ success: false, message: '缺少 device_id' });
    try {
        if (!(await requireDeviceScope(req, 'rtls.live.view', deviceNo))) {
            return res.status(403).json({ success: false, message: '设备不在授权组织范围' });
        }
        await deviceRegistry.ensure(db);
        const services = await deviceRegistry.listServices(db, deviceNo);
        res.json({ success: true, device_id: deviceNo, services });
    } catch (err) { apiFail(res, err, '读取设备接入服务失败'); }
});

app.post('/api/device-services', requireDeviceApi, async (req, res) => {
    const body = req.body || {};
    const deviceNo = String(body.device_id || '').trim();
    if (!deviceNo) return res.status(400).json({ success: false, message: '缺少 device_id' });
    try {
        if (!(await requireDeviceScope(req, 'device.manage', deviceNo))) {
            return res.status(403).json({ success: false, message: '设备不在授权组织范围' });
        }
        await deviceRegistry.ensure(db);
        await deviceRegistry.upsertService(db, deviceNo, body);
        res.json({ success: true });
    } catch (err) { apiFail(res, err, '保存设备接入服务失败'); }
});

/* ---------------- 定位查询 ---------------- */

/** 设备档案组织归属（统一库 devices；兼容仅存在 device_config 的旧 GPS 设备） */
async function deviceOrgRow(deviceNo) {
    const no = String(deviceNo || '').trim().slice(0, 100);
    if (!no) return null;
    try {
        const [rows] = await db.query(
            `SELECT d.id, d.device_no, d.device_type, d.status, d.branch_id, d.site_id, d.agency_id, d.is_shared,
                    c.branch_id AS config_branch_id
               FROM devices d
               LEFT JOIN device_config c ON c.device_id = d.device_no
              WHERE d.device_no=? LIMIT 1`,
            [no]
        );
        if (rows.length) {
            const row = rows[0];
            if (row.branch_id == null && row.config_branch_id != null) row.branch_id = row.config_branch_id;
            return row;
        }
    } catch (err) {
        if (err && err.code === 'ER_BAD_FIELD_ERROR') {
            try {
                const [rows] = await db.query(
                    'SELECT id, device_no, branch_id, status FROM devices WHERE device_no=? LIMIT 1', [no]);
                if (rows.length) return rows[0];
            } catch (e2) {
                if (!e2 || e2.code !== 'ER_NO_SUCH_TABLE') throw err;
            }
        } else if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
            throw err;
        }
    }
    try {
        const [rows] = await db.query(
            'SELECT device_id, branch_id FROM device_config WHERE device_id=? LIMIT 1', [no]);
        if (rows.length) return { device_no: no, branch_id: rows[0].branch_id, legacy_config: true };
    } catch (_) { /* ignore */ }
    return null;
}

/** 位置类接口的设备组织范围校验（按设备档案组织，不因绑定人员而改变设备归属） */
async function canAccessDevice(user, permission, deviceNo) {
    if (!user) return { allowed: false, reason: 'unauthenticated' };
    const device = await deviceOrgRow(deviceNo);
    const scope = permissions.allowedScopes(user, permission);
    if (permissions.isSuperAdmin(user) || (scope && scope.all)) return { allowed: true, device };
    if (!device) {
        const rows = await listBindingOrgRows(deviceNo, true).catch(() => []);
        return { allowed: rows.some((row) => bindingAllowedFor(user, permission, row)), device: null };
    }
    if (Number(device.is_shared) === 1) return { allowed: true, device };
    const branchId = Number(device.branch_id) || 0;
    if (!branchId) {
        const rows = await listBindingOrgRows(deviceNo, true).catch(() => []);
        if (!rows.length) return { allowed: false, device };
        return { allowed: rows.some((row) => bindingAllowedFor(user, permission, row)), device };
    }
    const ok = permissions.hasPermissionIn(
        user, permission, branchId,
        Number(device.agency_id) || 0,
        Number(device.site_id) || 0
    );
    return { allowed: ok, device };
}

function collectDeviceIds(query) {
    const out = [];
    const add = (value) => {
        if (value == null) return;
        if (Array.isArray(value)) { value.forEach(add); return; }
        String(value).split(',').forEach((part) => {
            const text = part.trim();
            if (text && out.indexOf(text.slice(0, 100)) === -1) out.push(text.slice(0, 100));
        });
    };
    if (query && query.device_ids != null) add(query.device_ids);
    if (query && query.device_id != null) add(query.device_id);
    return out;
}

async function auditPositionAction(req, action, deviceNo, after) {
    try {
        const user = ensureUnifiedSession(req) || {};
        await deviceAudit.writeAudit(orgDb, {
            deviceNo: String(deviceNo || 'positions').slice(0, 100),
            action,
            actor: { id: user.id || null, username: user.username || '' },
            after,
            ctx: {
                ip: reqIp(req),
                device: 'web',
                userAgent: (req.headers && req.headers['user-agent']) || ''
            }
        });
    } catch (err) {
        console.warn('[rtls] position audit:', err && err.message ? err.message : err);
    }
}

function csvCell(v) {
    if (v == null) return '';
    const text = String(v).replace(/"/g, '""');
    return /[",\r\n]/.test(text) ? '"' + text + '"' : text;
}

function csvTime(v) {
    if (v == null) return '';
    if (v instanceof Date) return positionStandard.formatLocal(v);
    const parsed = positionStandard.parseTimeValue(v);
    return parsed ? positionStandard.formatLocal(parsed) : String(v);
}

function deviceAuditRef(ids) {
    return ids.length === 1 ? ids[0] : ('multi:' + ids.slice(0, 3).join(','));
}

app.get('/api/positions/current', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const user = ensureUnifiedSession(req);
        const deviceId = req.query.device_id ? String(req.query.device_id).trim().slice(0, 100) : '';
        if (deviceId) {
            const access = await canAccessDevice(user, 'rtls.live.view', deviceId);
            if (!access.allowed) return res.status(403).json({ success: false, message: '该设备不在授权组织范围' });
        }
        const items = await positionsQuery.current(telemetryDb, {
            device_id: deviceId || null,
            building_code: req.query.building_code || null,
            floor_code: req.query.floor_code || null
        });
        let visible = items;
        if (!deviceId) {
            const bindings = await listBindingOrgRows(null, true);
            const byDevice = new Map(bindings.map((row) => [String(row.device_id).toLowerCase(), row]));
            visible = visible.filter((item) => bindingAllowedFor(
                user, 'rtls.live.view', byDevice.get(String(item.device_id).toLowerCase()) || null
            ));
            visible = filterBranchRows(visible, user, 'rtls.live.view');
        }
        res.json({ success: true, items: visible });
    } catch (err) { apiFail(res, err, '读取当前定位失败'); }
});

app.get('/api/positions/devices', requirePerm('rtls.history.view'), async (req, res) => {
    try {
        const user = ensureUnifiedSession(req);
        let rows = [];
        try {
            const [result] = await db.query(
                `SELECT d.device_no, d.name, d.device_type, d.access_protocol, d.status,
                        d.branch_id, d.site_id, d.agency_id, d.is_shared,
                        c.nickname, b.name AS branch_name
                   FROM devices d
                   LEFT JOIN device_config c ON c.device_id = d.device_no
                   LEFT JOIN branches b ON b.id = d.branch_id
                  WHERE d.status <> 'retired'
                  ORDER BY d.device_no
                  LIMIT 2000`
            );
            rows = result || [];
        } catch (err) {
            if (err && err.code === 'ER_BAD_FIELD_ERROR') {
                const [result] = await db.query(
                    'SELECT device_no, name, device_type, access_protocol, status FROM devices ORDER BY device_no LIMIT 2000');
                rows = result || [];
            } else if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
                throw err;
            }
        }
        const scope = permissions.allowedScopes(user, 'rtls.history.view');
        const list = rows.filter((r) => {
            if (permissions.isSuperAdmin(user) || (scope && scope.all)) return true;
            if (Number(r.is_shared) === 1) return true;
            if (r.branch_id == null) return false;
            return permissions.hasPermissionIn(
                user, 'rtls.history.view',
                Number(r.branch_id) || 0,
                Number(r.agency_id) || 0,
                Number(r.site_id) || 0
            );
        });
        res.json({
            success: true,
            devices: list.map((r) => ({
                device_id: r.device_no,
                device_no: r.device_no,
                name: r.name || r.nickname || r.device_no,
                device_type: r.device_type || '',
                access_protocol: r.access_protocol || '',
                status: r.status || '',
                enabled: String(r.status || 'enabled') === 'enabled',
                branch_id: r.branch_id == null ? null : Number(r.branch_id),
                branch_name: r.branch_name || ''
            }))
        });
    } catch (err) { apiFail(res, err, '读取可查询设备失败'); }
});

app.get('/api/positions/history', requirePerm('rtls.history.view'), async (req, res) => {
    try {
        const user = ensureUnifiedSession(req);
        const ids = collectDeviceIds(req.query);
        if (!ids.length) return res.status(400).json({ success: false, message: '缺少 device_id' });
        if (ids.length > positionStandard.MAX_TRACK_DEVICES) {
            return res.status(400).json({ success: false, message: '单次最多查询 ' + positionStandard.MAX_TRACK_DEVICES + ' 台设备' });
        }
        for (const no of ids) {
            const access = await canAccessDevice(user, 'rtls.history.view', no);
            if (!access.allowed) return res.status(403).json({ success: false, message: '该设备不在授权组织范围' });
        }
        const result = await positionsQuery.tracks(telemetryDb, {
            device_ids: ids,
            from: req.query.from || null,
            to: req.query.to || null,
            source: req.query.source || req.query.positioning_source || null,
            page: req.query.page,
            page_size: req.query.page_size != null ? req.query.page_size : req.query.limit,
            thin: req.query.thin === '1' || req.query.thin === 'true',
            max_points: req.query.max_points
        });
        await auditPositionAction(req, 'track.query', deviceAuditRef(ids), {
            device_ids: ids,
            from: result.window.from,
            to: result.window.to,
            source: result.source || '',
            total: result.tracks.reduce((n, t) => n + (t.pagination ? Number(t.pagination.total) || 0 : 0), 0),
            page: parseInt(req.query.page, 10) || 1,
            thin: req.query.thin === '1' || req.query.thin === 'true'
        });
        if (ids.length === 1) {
            const first = result.tracks[0] || null;
            return res.json({
                success: true,
                device_id: ids[0],
                points: first ? first.points : [],
                pagination: first ? first.pagination : null,
                summary: first ? first.summary : null,
                thinned: first ? !!first.thinned : false,
                raw_count: first ? first.raw_count : 0,
                window: result.window,
                tracks: result.tracks
            });
        }
        res.json({ success: true, devices: ids, tracks: result.tracks, window: result.window });
    } catch (err) { apiFail(res, err, '读取历史轨迹失败'); }
});

app.get('/api/positions/export', requirePerm('rtls.history.view'), async (req, res) => {
    try {
        const user = ensureUnifiedSession(req);
        const ids = collectDeviceIds(req.query);
        if (!ids.length) return res.status(400).json({ success: false, message: '缺少 device_id' });
        if (ids.length > positionStandard.MAX_TRACK_DEVICES) {
            return res.status(400).json({ success: false, message: '单次最多导出 ' + positionStandard.MAX_TRACK_DEVICES + ' 台设备' });
        }
        for (const no of ids) {
            const access = await canAccessDevice(user, 'rtls.history.view', no);
            if (!access.allowed) return res.status(403).json({ success: false, message: '该设备不在授权组织范围' });
        }
        const result = await positionsQuery.exportRows(telemetryDb, {
            device_ids: ids,
            from: req.query.from || null,
            to: req.query.to || null,
            source: req.query.source || req.query.positioning_source || null
        });
        await auditPositionAction(req, 'track.export', deviceAuditRef(ids), {
            device_ids: ids,
            from: result.window.from,
            to: result.window.to,
            source: req.query.source || req.query.positioning_source || '',
            rows: result.points.length
        });
        const header = ['device_id', 'positioning_time', 'received_time', 'latitude', 'longitude',
            'altitude', 'accuracy', 'speed', 'heading', 'positioning_source', 'origin',
            'building_code', 'floor_code', 'zone_code'];
        const lines = [header.join(',')];
        result.points.forEach((p) => {
            lines.push([
                csvCell(p.device_id),
                csvCell(csvTime(p.captured_at)),
                csvCell(csvTime(p.received_at)),
                p.latitude == null ? '' : p.latitude,
                p.longitude == null ? '' : p.longitude,
                p.altitude == null ? '' : p.altitude,
                p.accuracy == null ? '' : p.accuracy,
                p.speed == null ? '' : p.speed,
                p.heading == null ? '' : p.heading,
                csvCell(p.positioning_source),
                csvCell(p.origin),
                csvCell(p.building_code),
                csvCell(p.floor_code),
                csvCell(p.zone_code)
            ].join(','));
        });
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '');
        const namePart = ids.length === 1 ? ids[0].replace(/[^a-zA-Z0-9_-]/g, '_') : 'multi';
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="track-' + namePart + '-' + stamp + '.csv"');
        res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
    } catch (err) { apiFail(res, err, '导出轨迹失败'); }
});

/** 保留策略：只有系统设置明确配置天数时才自动清理；0/空 = 不自动清理 */
setInterval(async () => {
    try {
        const settings = await loadSettings();
        const days = Number(((settings && settings.rtls) || {}).position_retention_days || 0);
        if (!days) {
            console.log('[RTLS] 未配置定位保留天数，跳过自动清理');
            return;
        }
        const r = await positionsQuery.purge(telemetryDb, days);
        if (r.deleted) console.log('[RTLS] 轨迹清理', r.deleted, '条，保留', r.days, '天');
    } catch (err) {
        console.warn('[RTLS] 轨迹清理失败:', err && err.message ? err.message : err);
    }
}, 24 * 3600 * 1000).unref();

/** 手动清理历史轨迹（需要明确天数；写入管理审计） */
app.post('/api/setup/positions/purge', requireDeviceApi, async (req, res) => {
    try {
        const user = ensureUnifiedSession(req);
        if (!permissions.isSuperAdmin(user) && !permissions.allowedScopes(user, 'device.manage').all) {
            return res.status(403).json({ success: false, message: '只有全局设备管理范围可以清理全部历史轨迹' });
        }
        const days = parseInt((req.body || {}).days, 10) || 0;
        if (days < 1 || days > 3650) {
            return res.status(400).json({ success: false, message: '保留天数必须在 1–3650 之间' });
        }
        const result = await positionsQuery.purge(telemetryDb, days);
        const actor = actorOf(req) || {};
        await adminAudit.writeSpaceLog(db, {
            entityType: 'positions',
            action: 'purge',
            actorUserId: actor.id,
            actorUsername: actor.username,
            after: { days: result.days, deleted: result.deleted }
        });
        res.json({ success: true, days: result.days, deleted: result.deleted });
    } catch (err) {
        apiFail(res, err, '清理历史轨迹失败');
    }
});


app.get('/api/server-time', requirePerm('rtls.live.view'), (req, res) => res.json({ timestamp: Date.now() }));

app.get('/api/event-info', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        // 只保留活动名称；室外轨迹改由 KML 文件库（已启用项）提供
        const [rows] = await db.query('SELECT event_name FROM event_config_meta LIMIT 1');
        res.json({ event_name: rows[0]?.event_name || '指挥大屏' });
    } catch (err) { res.status(500).json({ error: "数据库查询失败" }); }
}); 

app.post('/api/admin/update-device', requireDeviceApi, async (req, res) => {
    const { actionType } = req.body;
    try {
        if (actionType === 'get_schedule') {
            const [rows] = await db.query('SELECT id, al_date, al_time, al_name FROM schedule_alerts ORDER BY al_date ASC, al_time ASC');
            return res.json({ success: true, data: rows });
        }
        if (actionType === 'schedule') {
            const { id, al_date, al_time, al_name } = req.body;
            if (id && id !== "0" && id !== 0) {
                await db.query('UPDATE schedule_alerts SET al_date = ?, al_time = ?, al_name = ? WHERE id = ?', [al_date, al_time, al_name, id]);
            } else {
                await db.query('INSERT INTO schedule_alerts (al_date, al_time, al_name) VALUES (?, ?, ?)', [al_date, al_time, al_name]);
            }
            return res.json({ success: true });
        }
        // 设备档案统一由 /device 模块维护，旧页面写接口只保留读取兼容。
        return res.status(410).json({
            success: false,
            message: '设备档案已迁移至设备管理模块，请前往 /device/devices.html 维护'
        });
    } catch (err) {
        console.error("后台接口出错:", err);
        res.status(500).json({ success: false, error: '操作失败' });
    }
});

// 新增设备：已迁移到 /device，旧接口拒绝写入，避免出现第二条身份写入路径
app.post('/api/devices', requireDeviceApi, (req, res) => {
    res.status(410).json({
        success: false,
        message: '设备档案已迁移至设备管理模块，请前往 /device/devices.html 登记'
    });
});

// 删除设备：已迁移到 /device，旧接口拒绝写入，避免绕过 tombstone/外部撤销
app.delete('/api/devices', requireDeviceApi, (req, res) => {
    res.status(410).json({
        success: false,
        message: '设备档案已迁移至设备管理模块，请前往 /device/devices.html 删除'
    });
});

// 接口：获取所有赛事排程列表（供管理后台及大屏初始化使用）
app.get('/api/schedule', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        // 从数据库中按日期和时间升序读取所有排程
        const [rows] = await db.query('SELECT * FROM schedule_alerts ORDER BY al_date ASC, al_time ASC');
        res.json(rows); // 将数组以 JSON 形式返回给前端
    } catch (err) {
        console.error('读取赛事排程失败:', err.message);
        res.status(500).json({ status: 'error', message: '服务器内部数据库查询出错' });
    }
});

app.get('/api/active-alert', requirePerm('rtls.live.view'), async (req, res) => {
    const now = new Date();
    const currentTimeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    try {
        const [rows] = await db.query("SELECT al_name FROM schedule_alerts WHERE al_time <= ? ORDER BY al_time DESC LIMIT 1", [currentTimeStr]);
        res.json({ status: 'success', alertName: (rows && rows.length > 0) ? rows[0].al_name : '' });
    } catch (err) { res.status(500).json({ status: 'error', alertName: "查询出错" }); }
});

// 接口：从数据库获取当前展示的赛事名称
app.get('/api/event-name', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        // 从 event_config_meta 表中读取第一个 event_name
        const [rows] = await db.query('SELECT event_name FROM event_config_meta LIMIT 1');

        if (rows && rows.length > 0) {
            // rows[0].event_name 对应数据库字段，返回给前端的对象 key 为 name，适配大屏和后台
            res.json({ name: rows[0].event_name });
        } else {
            res.json({ name: "未命名赛事保障" }); // 如果表中没数据，给一个兜底默认名
        }
    } catch (err) {
        console.error('读取赛事名称失败:', err.message);
        res.status(500).json({ status: 'error', message: '读取赛事名称失败' });
    }
});

app.get('/api/device-stats', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const [rows] = await db.query('SELECT device_id FROM device_config WHERE is_enabled = 1');
        const user = ensureUnifiedSession(req);
        const bindings = await listBindingOrgRows(null, true);
        const byDevice = new Map(bindings.map((row) => [String(row.device_id).toLowerCase(), row]));
        const now = Date.now();
        const stats = rows.filter((row) => bindingAllowedFor(
            user, 'rtls.live.view', byDevice.get(String(row.device_id).toLowerCase()) || null
        )).reduce((acc, row) => {
            const dev = deviceStates[String(row.device_id)];
            if (dev && (now - dev.lastUpdate < 300000)) {
                acc.online++;
                if (dev.batt <= 20) acc.lowBatt++;
            }
            return acc;
        }, { online: 0, lowBatt: 0 });
        res.json(stats);
    } catch (err) { res.status(500).json({ error: "服务器内部错误" }); }
});

app.get('/api/health', requireDeviceApi, (req, res) => res.json({ status: 'ok' }));
app.get('/api/db-status', requireDeviceApi, async (req, res) => { try { await db.query('SELECT 1'); res.json({ status: 'ok' }); } catch(e) { res.json({ status: 'error' }); } });
app.get('/api/mqtt-status', requireDeviceApi, (req, res) => res.json({ status: mqttClient?.connected ? 'ok' : 'error' }));


/* ==========================================================================
   统一标记与室内结构 API
   室外：latitude / longitude（数据库 lat / lng）
   室内：building_id / floor_id / floor_plan_id + x / y（0~1 归一化）
   两套坐标严格分离，接口不会把室内 x/y 当经纬度处理。
   ========================================================================== */

const FLOORPLAN_DIR = path.join(__dirname, 'uploads', 'floorplans');
const FLOORPLAN_FILE_RE = /^[a-f0-9]{32}\.(jpg|pdf)$/;
const KML_DIR = path.join(__dirname, 'uploads', 'kml');
const KML_FILE_RE = /^[a-f0-9]{32}\.kml$/;

const planUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024, files: 1 }
});

const kmlUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 }
});

/** 删除平面图磁盘文件（只接受随机文件名，避免路径穿越） */
function removeFloorplanFiles(files) {
    (Array.isArray(files) ? files : []).forEach((name) => {
        if (!name || !FLOORPLAN_FILE_RE.test(name)) return;
        try { fs.unlinkSync(path.join(FLOORPLAN_DIR, name)); } catch (_) { /* ignore */ }
    });
}

mapSchema.ensure(db).catch((err) => {
    console.warn('[RTLS] 标记表结构准备失败:', err && err.message ? err.message : err);
});

kmlFiles.ensure(db).catch((err) => {
    console.warn('[RTLS] KML 表结构准备失败:', err && err.message ? err.message : err);
});

// 新接口统一等待表结构就绪，避免首次部署时偶发缺列
app.use(['/api/map', '/api/indoor', '/api/markers', '/api/setup', '/api/kml'], async (req, res, next) => {
    try {
        await mapSchema.ensure(db);
        await kmlFiles.ensure(db);
        next();
    } catch (err) {
        console.error('[RTLS] 标记表结构未就绪:', err.message);
        res.status(500).json({ success: false, message: '地图数据结构未就绪，请稍后重试' });
    }
});

function actorOf(req) {
    const user = ensureUnifiedSession(req) || {};
    return { id: user.id || null, username: user.username || '' };
}

function reqIp(req) {
    try { return deviceInfo.fromReq(req).ip; } catch (_) { return ''; }
}

// 阶段 1 双写：设备配置与空间结构审计（须在业务路由之前挂载）
adminAudit.mount(app, { db: db, actorOf: actorOf, reqIp: reqIp });

function apiFail(res, err, fallback) {
    if (err && err.expose) return res.status(400).json({ success: false, message: err.message });
    console.error('[RTLS] map api:', err && err.message ? err.message : err);
    return res.status(500).json({ success: false, message: fallback || '服务器内部错误' });
}

function uploadPlanMiddleware(req, res, next) {
    planUpload.single('plan')(req, res, (err) => {
        if (!err) return next();
        const message = err.code === 'LIMIT_FILE_SIZE' ? '文件不能超过 20MB' : '上传失败，仅支持 JPG / PNG / PDF';
        return res.status(400).json({ success: false, message });
    });
}

function isJpeg(buf) {
    return !!buf && buf.length > 8 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function isPng(buf) {
    return !!buf && buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50
        && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a
        && buf[6] === 0x1a && buf[7] === 0x0a;
}

function isPdf(buf) {
    return !!buf && buf.length >= 5 && buf.slice(0, 5).toString('latin1') === '%PDF-';
}

/* ---------------- 分类 ---------------- */

app.get('/api/map/categories', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const categories = await mapMarkers.listCategories(db, true);
        res.json({ success: true, categories });
    } catch (err) {
        apiFail(res, err, '读取分类失败');
    }
});

app.post('/api/map/categories', requireMapApi, async (req, res) => {
    try {
        const result = await mapMarkers.saveCategory(db, req.body || {});
        res.json({ success: true, key: result.key });
    } catch (err) {
        apiFail(res, err, '保存分类失败');
    }
});

app.put('/api/map/categories/:key', requireMapApi, async (req, res) => {
    try {
        const body = Object.assign({}, req.body || {}, { key: req.params.key });
        const result = await mapMarkers.saveCategory(db, body);
        res.json({ success: true, key: result.key });
    } catch (err) {
        apiFail(res, err, '保存分类失败');
    }
});

app.delete('/api/map/categories/:key', requireMapApi, async (req, res) => {
    try {
        await mapMarkers.deleteCategory(db, req.params.key);
        res.json({ success: true });
    } catch (err) {
        apiFail(res, err, '删除分类失败');
    }
});

/* ---------------- 标记 ---------------- */

app.get('/api/map/bootstrap', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const user = ensureUnifiedSession(req);
        const [categories, buildings] = await Promise.all([
            mapMarkers.listCategories(db, false),
            indoor.listBuildings(db, { includeDisabled: true })
        ]);
        res.json({ success: true, categories, buildings: filterBranchRows(buildings, user, 'rtls.live.view') });
    } catch (err) {
        apiFail(res, err, '读取地图数据失败');
    }
});

app.get('/api/map/markers', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const user = ensureUnifiedSession(req);
        const markers = filterBranchRows(await mapMarkers.listMarkers(db, req.query || {}), user, 'rtls.live.view');
        res.json({ success: true, markers });
    } catch (err) {
        apiFail(res, err, '读取标记失败');
    }
});

app.post('/api/map/markers', requireMapApi, async (req, res) => {
    try {
        const marker = await mapMarkers.createMarker(db, writeBodyWithBranch(req, 'rtls.map.manage', req.body), actorOf(req), reqIp(req));
        res.json({ success: true, marker });
    } catch (err) {
        apiFail(res, err, '保存标记失败');
    }
});

app.post('/api/map/markers/batch', requireMapApi, async (req, res) => {
    try {
        const body = req.body || {};
        const user = ensureUnifiedSession(req);
        for (const id of (Array.isArray(body.ids) ? body.ids : []).map((v) => parseInt(v, 10)).filter(Boolean)) {
            if (!(await assertBranchRow(db, 'map_markers', id, user, 'rtls.map.manage'))) {
                return res.status(404).json({ success: false, message: '标记不存在' });
            }
        }
        const affected = await mapMarkers.batchVisibility(
            db,
            body.ids,
            body.enabled === true || body.enabled === 1 || body.enabled === '1',
            actorOf(req),
            reqIp(req)
        );
        res.json({ success: true, affected });
    } catch (err) {
        apiFail(res, err, '批量操作失败');
    }
});

app.patch('/api/map/markers/:id/position', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'map_markers', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '标记不存在' });
        }
        const marker = await mapMarkers.moveMarker(db, id, req.body || {}, actorOf(req), reqIp(req));
        res.json({ success: true, marker });
    } catch (err) {
        apiFail(res, err, '更新位置失败');
    }
});

app.get('/api/map/markers/:id/logs', requireMapApi, async (req, res) => {
    try {
        const logs = await mapMarkers.listLogs(db, parseInt(req.params.id, 10), req.query.limit);
        res.json({ success: true, logs });
    } catch (err) {
        apiFail(res, err, '读取操作日志失败');
    }
});

app.put('/api/map/markers/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'map_markers', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '标记不存在' });
        }
        const marker = await mapMarkers.updateMarker(db, id, req.body || {}, actorOf(req), reqIp(req));
        res.json({ success: true, marker });
    } catch (err) {
        apiFail(res, err, '保存标记失败');
    }
});

app.delete('/api/map/markers/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'map_markers', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '标记不存在' });
        }
        await mapMarkers.deleteMarker(db, id, actorOf(req), reqIp(req));
        res.json({ success: true });
    } catch (err) {
        apiFail(res, err, '删除标记失败');
    }
});

/* ---------------- 室内建筑 / 楼层 / 平面图 ---------------- */

app.get('/api/indoor/buildings', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const buildings = filterBranchRows(
            await indoor.listBuildings(db, { includeDisabled: true }),
            ensureUnifiedSession(req), 'rtls.live.view'
        );
        res.json({ success: true, buildings });
    } catch (err) {
        apiFail(res, err, '读取建筑失败');
    }
});

app.post('/api/indoor/buildings', requireMapApi, async (req, res) => {
    try {
        const result = await indoor.saveBuilding(db, writeBodyWithBranch(req, 'rtls.map.manage', req.body));
        res.json({ success: true, id: result.id });
    } catch (err) {
        apiFail(res, err, '保存建筑失败');
    }
});

app.put('/api/indoor/buildings/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_buildings', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '建筑不存在' });
        }
        const body = Object.assign({}, req.body || {}, { id });
        const result = await indoor.saveBuilding(db, body);
        res.json({ success: true, id: result.id });
    } catch (err) {
        apiFail(res, err, '保存建筑失败');
    }
});

app.delete('/api/indoor/buildings/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_buildings', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '建筑不存在' });
        }
        const result = await indoor.deleteBuilding(db, id);
        removeFloorplanFiles(result && result.files);
        res.json({ success: true });
    } catch (err) {
        apiFail(res, err, '删除建筑失败');
    }
});

app.post('/api/indoor/floors', requireMapApi, async (req, res) => {
    try {
        const buildingPk = parseInt((req.body || {}).building_pk, 10) || 0;
        if (!(await assertBranchRow(db, 'indoor_buildings', buildingPk, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '建筑不存在' });
        }
        const result = await indoor.saveFloor(db, req.body || {});
        res.json({ success: true, id: result.id });
    } catch (err) {
        apiFail(res, err, '保存楼层失败');
    }
});

app.put('/api/indoor/floors/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_floors', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '楼层不存在' });
        }
        const body = Object.assign({}, req.body || {}, { id });
        const result = await indoor.saveFloor(db, body);
        res.json({ success: true, id: result.id });
    } catch (err) {
        apiFail(res, err, '保存楼层失败');
    }
});

app.delete('/api/indoor/floors/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_floors', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '楼层不存在' });
        }
        const result = await indoor.deleteFloor(db, id);
        removeFloorplanFiles(result && result.files);
        res.json({ success: true });
    } catch (err) {
        apiFail(res, err, '删除楼层失败');
    }
});

app.get('/api/indoor/floors/:id/plans', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const floorId = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_floors', floorId, ensureUnifiedSession(req), 'rtls.live.view'))) {
            return res.status(404).json({ success: false, message: '楼层不存在' });
        }
        const plans = await indoor.listPlans(db, floorId);
        res.json({ success: true, plans });
    } catch (err) {
        apiFail(res, err, '读取平面图失败');
    }
});

app.post('/api/indoor/floors/:id/plan', requireMapApi, uploadPlanMiddleware, async (req, res) => {
    try {
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ success: false, message: '请选择平面图文件' });
        }
        const buffer = req.file.buffer;
        const floorId = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_floors', floorId, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '楼层不存在' });
        }
        const floor = await indoor.getFloor(db, floorId);
        if (!floor) return res.status(400).json({ success: false, message: '楼层不存在' });

        if (!fs.existsSync(FLOORPLAN_DIR)) fs.mkdirSync(FLOORPLAN_DIR, { recursive: true });
        const baseName = crypto.randomBytes(16).toString('hex');
        let fileName;
        let fileType;
        let width = 0;
        let height = 0;
        let outputBuffer;

        if (isPdf(buffer)) {
            // PDF 只做魔数校验并原样保存；禁止浏览器内联执行，预览由前端 pdf.js 沙箱渲染
            fileName = baseName + '.pdf';
            fileType = 'pdf';
            outputBuffer = buffer;
        } else if (isJpeg(buffer) || isPng(buffer)) {
            const output = await sharp(buffer, { failOn: 'error' })
                .rotate()
                .resize({ width: 4096, height: 4096, fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 85 })
                .toBuffer({ resolveWithObject: true });
            fileName = baseName + '.jpg';
            fileType = 'image';
            width = output.info.width;
            height = output.info.height;
            outputBuffer = output.data;
        } else {
            return res.status(400).json({ success: false, message: '仅支持 JPG / PNG / PDF 文件' });
        }

        await fs.promises.writeFile(path.join(FLOORPLAN_DIR, fileName), outputBuffer);

        try {
            const created = await indoor.createPlan(db, floorId, {
                name: String((req.body && req.body.name) || '').trim().slice(0, 128) || '平面图',
                image_path: fileName,
                width,
                height,
                file_type: fileType,
                uploaded_by: actorOf(req).username
            });
            return res.json({
                success: true,
                plan: {
                    id: created.id,
                    floor_id: floorId,
                    image_url: '/rtls/uploads/floorplans/' + fileName,
                    width,
                    height,
                    file_type: fileType,
                    version: created.version,
                    is_default: created.isDefault ? 1 : 0,
                    is_active: 1
                }
            });
        } catch (err) {
            try { fs.unlinkSync(path.join(FLOORPLAN_DIR, fileName)); } catch (_) { /* ignore */ }
            throw err;
        }
    } catch (err) {
        apiFail(res, err, '平面图上传失败');
    }
});

app.put('/api/indoor/plans/:id/default', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_floor_plans', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '平面图不存在' });
        }
        await indoor.setDefaultPlan(db, id);
        res.json({ success: true });
    } catch (err) {
        apiFail(res, err, '设置默认图纸失败');
    }
});

app.put('/api/indoor/plans/:id/enabled', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_floor_plans', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '平面图不存在' });
        }
        const enabled = req.body && (req.body.enabled === true || req.body.enabled === 1 || req.body.enabled === '1');
        await indoor.setPlanEnabled(db, id, enabled);
        res.json({ success: true });
    } catch (err) {
        apiFail(res, err, '更新图纸状态失败');
    }
});

// 兼容旧调用：activate = 设为默认并启用
app.put('/api/indoor/plans/:id/activate', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_floor_plans', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '平面图不存在' });
        }
        await indoor.setDefaultPlan(db, id);
        res.json({ success: true });
    } catch (err) {
        apiFail(res, err, '启用平面图失败');
    }
});

app.get('/api/indoor/floors/:id/zones', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const floorId = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_floors', floorId, ensureUnifiedSession(req), 'rtls.live.view'))) {
            return res.status(404).json({ success: false, message: '楼层不存在' });
        }
        const zones = await indoor.listZones(db, floorId);
        res.json({ success: true, zones });
    } catch (err) {
        apiFail(res, err, '读取区域失败');
    }
});

app.post('/api/indoor/zones', requireMapApi, async (req, res) => {
    try {
        const floorId = parseInt((req.body || {}).floor_id, 10) || 0;
        if (!(await assertBranchRow(db, 'indoor_floors', floorId, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '楼层不存在' });
        }
        const result = await indoor.saveZone(db, req.body || {}, actorOf(req));
        res.json({ success: true, id: result.id, zone_id: result.zone_id });
    } catch (err) {
        apiFail(res, err, '保存区域失败');
    }
});

app.put('/api/indoor/zones/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_zones', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '区域不存在' });
        }
        const body = Object.assign({}, req.body || {}, { id });
        const result = await indoor.saveZone(db, body, actorOf(req));
        res.json({ success: true, id: result.id, zone_id: result.zone_id });
    } catch (err) {
        apiFail(res, err, '保存区域失败');
    }
});

app.delete('/api/indoor/zones/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_zones', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '区域不存在' });
        }
        await indoor.deleteZone(db, id);
        res.json({ success: true });
    } catch (err) {
        apiFail(res, err, '删除区域失败');
    }
});

app.delete('/api/indoor/plans/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_floor_plans', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '平面图不存在' });
        }
        const result = await indoor.deletePlan(db, id);
        removeFloorplanFiles(result && result.files);
        res.json({ success: true });
    } catch (err) {
        apiFail(res, err, '删除平面图失败');
    }
});

/* ---------------- KML 文件库（独立于建筑/楼层） ---------------- */

/** 解析 KML 为多条折线（每个 <coordinates> 块一条），WGS84 → GCJ-02 供地图直接绘制 */
function parseKmlPaths(kmlString) {
    const xmlDoc = new DOMParser().parseFromString(String(kmlString || ''), 'text/xml');
    const paths = [];
    const nodes = xmlDoc.getElementsByTagName('coordinates');
    for (let i = 0; i < nodes.length; i += 1) {
        const text = String(nodes[i].textContent || '').trim();
        if (!text) continue;
        const points = [];
        text.split(/\s+/).forEach((token) => {
            if (!token) return;
            const parts = token.split(',');
            if (parts.length < 2) return;
            const lng = parseFloat(parts[0]);
            const lat = parseFloat(parts[1]);
            if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
            points.push(wgs84_to_gcj02(lng, lat));
        });
        if (points.length >= 2) paths.push(points);
    }
    if (!paths.length) {
        // gx:coord 轨迹格式：每行 "经度 纬度 高程"
        const gxNodes = xmlDoc.getElementsByTagName('gx:coord');
        const points = [];
        for (let i = 0; i < gxNodes.length; i += 1) {
            const parts = String(gxNodes[i].textContent || '').trim().split(/\s+/);
            if (parts.length < 2) continue;
            const lng = parseFloat(parts[0]);
            const lat = parseFloat(parts[1]);
            if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
            points.push(wgs84_to_gcj02(lng, lat));
        }
        if (points.length >= 2) paths.push(points);
    }
    return paths;
}

/** 轨迹文件解析缓存：按 id + 文件 mtime/size 失效 */
const kmlTrackCache = new Map();
async function readKmlPaths(item) {
    const filePath = path.join(KML_DIR, item.file_name);
    const stat = await fs.promises.stat(filePath);
    const key = String(stat.mtimeMs) + ':' + String(stat.size);
    const hit = kmlTrackCache.get(Number(item.id));
    if (hit && hit.key === key) return hit.paths;
    const text = await fs.promises.readFile(filePath, 'utf8');
    const paths = parseKmlPaths(text);
    kmlTrackCache.set(Number(item.id), { key, paths });
    return paths;
}

app.get('/api/kml/list', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const items = filterBranchRows(await kmlFiles.list(db), ensureUnifiedSession(req), 'rtls.live.view');
        res.json({ success: true, items });
    } catch (err) {
        apiFail(res, err, '读取 KML 列表失败');
    }
});

/** 地图用：只返回已启用的轨迹（可同时多条），坐标已转 GCJ-02 */
app.get('/api/kml/enabled', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const items = filterBranchRows(await kmlFiles.listEnabled(db), ensureUnifiedSession(req), 'rtls.live.view');
        const out = [];
        for (const item of items) {
            let paths = [];
            try {
                paths = await readKmlPaths(item);
            } catch (err) {
                console.warn('[RTLS] KML 文件读取失败', item.id, err && err.message ? err.message : err);
                continue;
            }
            if (!paths.length) continue;
            out.push({
                id: Number(item.id),
                name: item.name,
                file_name: item.file_name,
                point_count: item.point_count,
                paths
            });
        }
        res.json({ success: true, items: out });
    } catch (err) {
        apiFail(res, err, '读取启用轨迹失败');
    }
});

/** 批量启用 / 停用 */
app.post('/api/kml/enable', requireMapApi, async (req, res) => {
    try {
        const body = req.body || {};
        const ids = body.ids != null ? body.ids : body.id;
        const user = ensureUnifiedSession(req);
        for (const id of (Array.isArray(ids) ? ids : [ids]).map((v) => parseInt(v, 10)).filter(Boolean)) {
            if (!(await assertBranchRow(db, 'indoor_kml_files', id, user, 'rtls.map.manage'))) {
                return res.status(404).json({ success: false, message: 'KML 文件不存在' });
            }
        }
        const result = await kmlFiles.setEnabled(db, ids, !!body.enabled);
        res.json({ success: true, updated: result.updated, ids: result.ids, enabled: result.enabled });
    } catch (err) {
        apiFail(res, err, '更新 KML 启用状态失败');
    }
});

app.post('/api/kml/upload', requireMapApi, (req, res) => {
    kmlUpload.single('file')(req, res, async (err) => {
        if (err) {
            const message = err.code === 'LIMIT_FILE_SIZE' ? 'KML 文件不能超过 5MB' : '上传失败';
            return res.status(400).json({ success: false, message });
        }
        try {
            if (!req.file || !req.file.buffer) {
                return res.status(400).json({ success: false, message: '请选择 KML 文件' });
            }
            const buffer = req.file.buffer;
            const text = buffer.toString('utf8');
            if (!/<kml[\s>]/i.test(text) || !/<coordinates>/i.test(text)) {
                return res.status(400).json({ success: false, message: '文件内容不是有效的 KML' });
            }
            const original = String(req.file.originalname || '');
            if (original && !/\.(kml|xml)$/i.test(original)) {
                return res.status(400).json({ success: false, message: '仅支持 .kml 文件' });
            }
            if (!fs.existsSync(KML_DIR)) fs.mkdirSync(KML_DIR, { recursive: true });
            const fileName = kmlFiles.makeFileName();
            await fs.promises.writeFile(path.join(KML_DIR, fileName), buffer);
            const name = String((req.body && req.body.name) || '').trim().slice(0, 128)
                || original.replace(/\.(kml|xml)$/i, '').slice(0, 128)
                || '未命名 KML';
            try {
                const id = await kmlFiles.create(db, {
                    branch_id: resolveWriteBranch(ensureUnifiedSession(req), 'rtls.map.manage', req.body && req.body.branch_id),
                    name,
                    file_name: fileName,
                    size: buffer.length,
                    point_count: kmlFiles.countPoints(text),
                    created_by: actorOf(req).username
                });
                return res.json({ success: true, id });
            } catch (dbErr) {
                try { fs.unlinkSync(path.join(KML_DIR, fileName)); } catch (_) { /* ignore */ }
                throw dbErr;
            }
        } catch (e) {
            apiFail(res, e, 'KML 上传失败');
        }
    });
});

app.put('/api/kml/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_kml_files', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: 'KML 文件不存在' });
        }
        const body = req.body || {};
        if (Object.prototype.hasOwnProperty.call(body, 'is_enabled')) {
            await kmlFiles.setEnabled(db, [id], !!body.is_enabled);
        }
        if (body.name !== undefined) {
            await kmlFiles.rename(db, id, body.name);
        }
        const items = await kmlFiles.list(db);
        const item = items.find((x) => Number(x.id) === id);
        if (!item) return res.status(404).json({ success: false, message: 'KML 文件不存在' });
        res.json({ success: true, item });
    } catch (err) {
        apiFail(res, err, '更新 KML 失败');
    }
});

app.delete('/api/kml/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'indoor_kml_files', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: 'KML 文件不存在' });
        }
        const fileName = await kmlFiles.remove(db, id);
        kmlTrackCache.delete(id);
        if (fileName && KML_FILE_RE.test(fileName)) {
            try { fs.unlinkSync(path.join(KML_DIR, fileName)); } catch (_) { /* ignore */ }
        }
        res.json({ success: true });
    } catch (err) {
        apiFail(res, err, '删除 KML 失败');
    }
});

app.get('/uploads/kml/:file', requirePerm('rtls.map.manage'), (req, res) => {
    const file = String(req.params.file || '');
    if (!KML_FILE_RE.test(file)) return res.status(404).end();
    res.setHeader('Content-Type', 'application/vnd.google-earth.kml+xml; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + file + '"');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(path.join(KML_DIR, file), (err) => {
        if (err && !res.headersSent) res.status(404).end();
    });
});

// 平面图仅允许随机文件名，阻断路径穿越；整站登录校验已由 server.js 统一挂载
app.get('/uploads/floorplans/:file', requirePerm('rtls.live.view'), (req, res) => {
    const file = String(req.params.file || '');
    if (!FLOORPLAN_FILE_RE.test(file)) return res.status(404).end();
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (/\.pdf$/i.test(file)) {
        // PDF 一律作为附件下发，不在浏览器内联执行；预览由前端 pdf.js 渲染
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename="floorplan.pdf"');
    } else {
        res.type('image/jpeg');
    }
    res.sendFile(path.join(FLOORPLAN_DIR, file), (err) => {
        if (err && !res.headersSent) res.status(404).end();
    });
});

/* ---------------- 旧接口兼容（只处理室外经纬度） ---------------- */

function legacyMarker(row) {
    return {
        id: row.id,
        name: row.name,
        type: row.category,
        lat: row.latitude,
        lng: row.longitude,
        remark: row.remark,
        enabled: row.enabled
    };
}

app.get('/api/markers', requirePerm('rtls.live.view'), async (req, res) => {
    try {
        const rows = filterBranchRows(
            await mapMarkers.listMarkers(db, { location_type: 'outdoor' }),
            ensureUnifiedSession(req), 'rtls.live.view'
        );
        res.json(rows.map(legacyMarker));
    } catch (err) {
        console.error('读取标点失败:', err.message);
        res.status(500).json({ error: '服务器内部错误' });
    }
});

app.post('/api/markers', requireMapApi, async (req, res) => {
    try {
        const marker = await mapMarkers.createMarker(db, writeBodyWithBranch(req, 'rtls.map.manage', req.body), actorOf(req), reqIp(req));
        res.json({ success: true, id: marker.id });
    } catch (err) {
        apiFail(res, err, '写入标记失败');
    }
});

app.put('/api/markers/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'map_markers', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '标记不存在' });
        }
        await mapMarkers.updateMarker(db, id, req.body || {}, actorOf(req), reqIp(req));
        res.json({ success: true });
    } catch (err) {
        apiFail(res, err, '更新标记失败');
    }
});

app.delete('/api/markers/:id', requireMapApi, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!(await assertBranchRow(db, 'map_markers', id, ensureUnifiedSession(req), 'rtls.map.manage'))) {
            return res.status(404).json({ success: false, message: '标记不存在' });
        }
        await mapMarkers.deleteMarker(db, id, actorOf(req), reqIp(req));
        res.json({ success: true });
    } catch (err) {
        apiFail(res, err, '删除标记失败');
    }
});

module.exports = { app, reloadMqtt };
