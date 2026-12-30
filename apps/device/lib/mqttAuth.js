/**
 * RabbitMQ HTTP 认证/授权后端逻辑（MQTT 设备身份 + Topic ACL）。
 *
 * RabbitMQ 负责连接与消息传输；AREON 负责设备档案核验、组织归属和 Topic 授权：
 * - 设备：areon/{branchId}/devices/{deviceNo}/up 只能写，down 只能读；
 * - AREON 服务账号：只读 areon/+/devices/+/up（及旧版 owntracks/#、wbgt/#），只写 areon/.../down；
 * - 请求令牌与普通虚拟主机资源权限分离，不把 RabbitMQ 用户列表当作 AREON 设备档案。
 */
'use strict';

const crypto = require('crypto');
const credentials = require('./credentials');

const MQTT_EXCHANGE = 'amq.topic';
const SERVICE_READ_FILTERS = ['owntracks/#', 'wbgt/#', 'areon/+/devices/+/up'];

const counters = new Map();
const lastDeny = { at: null, path: '', username: '', reason: '' };

function bump(key) {
    counters.set(key, (counters.get(key) || 0) + 1);
}

function safeEqual(a, b) {
    const left = Buffer.from(String(a == null ? '' : a));
    const right = Buffer.from(String(b == null ? '' : b));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function normalizeUsername(raw, cfg) {
    let s = String(raw == null ? '' : raw).trim();
    if (!s) return '';
    const vhost = String((cfg && cfg.vhost) || '/');
    if (s.startsWith(vhost + ':')) s = s.slice(vhost.length + 1);
    else if (s.startsWith('/:')) s = s.slice(2);
    return s;
}

function normalizeVhost(v) {
    const s = String(v == null ? '' : v).trim();
    return s || '/';
}

function vhostMatches(cfg, vhost) {
    return normalizeVhost(vhost) === normalizeVhost(cfg && cfg.vhost);
}

function normalizeTopicKey(raw) {
    const s = String(raw == null ? '' : raw).trim();
    // RabbitMQ 内部 topic exchange 用 '.' 分隔；兼容 MQTT 风格 '/'。
    if (s.indexOf('/') === -1 && /^areon\.[^.]/.test(s)) return s.replace(/\./g, '/');
    return s;
}

function parseDeviceTopic(raw) {
    const topic = normalizeTopicKey(raw);
    const m = /^areon\/(\d+)\/devices\/([^/]+)\/(up|down)$/.exec(topic);
    if (!m) return null;
    const deviceId = m[2];
    if (!deviceId || deviceId.length > 100 || deviceId === '.' || deviceId === '..') return null;
    return { organizationId: m[1], deviceId, direction: m[3], topic };
}

function deviceOrgId(device) {
    const b = device && device.branch_id;
    return b == null || b === '' ? '0' : String(b);
}

function deviceTopic(device, direction) {
    return 'areon/' + deviceOrgId(device) + '/devices/' + String(device.device_no) + '/' + direction;
}

function topicAllowedForDevice(device, rawTopic, permission) {
    const parsed = parseDeviceTopic(rawTopic);
    if (!parsed) return false;
    if (parsed.deviceId !== String(device.device_no)) return false;
    if (parsed.organizationId !== deviceOrgId(device)) return false;
    if (permission === 'write') return parsed.direction === 'up';
    if (permission === 'read') return parsed.direction === 'down';
    return false;
}

function topicAllowedForService(rawTopic, permission) {
    const topic = normalizeTopicKey(rawTopic);
    if (!topic) return false;
    if (permission === 'read') {
        if (SERVICE_READ_FILTERS.indexOf(topic) !== -1) return true;
        const parsed = parseDeviceTopic(topic);
        return !!(parsed && parsed.direction === 'up');
    }
    if (permission === 'write') {
        const parsed = parseDeviceTopic(topic);
        return !!(parsed && parsed.direction === 'down');
    }
    return false;
}

function topicAllowed(principal, cfg, params) {
    if (!principal) return false;
    const p = params || {};
    const exchange = String(p.exchange || MQTT_EXCHANGE);
    if (exchange !== MQTT_EXCHANGE) return false;
    const permission = String(p.permission || '');
    const routingKey = String(p.routingKey || '');
    if (principal.type === 'service') {
        if (cfg.username && principal.username === cfg.username) {
            return topicAllowedForService(routingKey, permission);
        }
        return false;
    }
    if (principal.type === 'device') {
        return topicAllowedForDevice(principal, routingKey, permission);
    }
    return false;
}

async function resolvePrincipal(db, rawUsername, cfg) {
    const username = normalizeUsername(rawUsername, cfg);
    if (!username) return null;
    if (cfg && cfg.username && username === cfg.username) {
        return { type: 'service', username };
    }
    const [rows] = await db.query(
        `SELECT c.username, d.id, d.device_no, d.status AS device_status, d.branch_id, d.access_protocol,
                (SELECT MAX(s.enabled) FROM device_services s
                  WHERE s.device_id=d.id AND s.service_type IN ('gps_mqtt','mqtt')) AS service_enabled
           FROM device_credentials c JOIN devices d ON d.id=c.device_id
          WHERE c.username=? AND c.credential_type='mqtt_username_password' AND c.is_active=1
          ORDER BY c.version DESC LIMIT 1`,
        [username]
    );
    if (!rows.length) return null;
    const row = rows[0];
    if (String(row.device_status) !== 'enabled') return null;
    if (Number(row.service_enabled) !== 1) return null;
    if (row.access_protocol && String(row.access_protocol) !== 'mqtt') return null;
    return {
        type: 'device',
        username: row.username,
        device_id: Number(row.id),
        device_no: row.device_no,
        branch_id: row.branch_id == null ? null : Number(row.branch_id),
        access_protocol: row.access_protocol || 'mqtt'
    };
}

async function verifyUser(db, rawUsername, password, cfg, vhost) {
    const username = normalizeUsername(rawUsername, cfg);
    if (!username || !password) return { ok: false, reason: 'missing_credentials' };
    if (vhost != null && vhost !== '' && !vhostMatches(cfg, vhost)) {
        return { ok: false, reason: 'vhost_denied' };
    }
    if (cfg && cfg.username && username === cfg.username) {
        if (!cfg.password || !safeEqual(cfg.password, password)) return { ok: false, reason: 'invalid_credentials' };
        return { ok: true, type: 'service', username };
    }
    try {
        const device = await credentials.verify(db, username, password);
        if (!device) return { ok: false, reason: 'invalid_credentials' };
        return { ok: true, type: 'device', username, device_no: device.device_no };
    } catch (_) {
        return { ok: false, reason: 'auth_unavailable' };
    }
}

async function authorizeVhost(db, rawUsername, vhost, cfg) {
    const principal = await resolvePrincipal(db, rawUsername, cfg);
    if (!principal) return { ok: false, reason: 'unknown_user' };
    if (!vhostMatches(cfg, vhost)) return { ok: false, reason: 'vhost_denied' };
    return { ok: true, principal };
}

async function authorizeResource(db, rawUsername, vhost, params, cfg) {
    const principal = await resolvePrincipal(db, rawUsername, cfg);
    if (!principal) return { ok: false, reason: 'unknown_user' };
    if (!vhostMatches(cfg, vhost)) return { ok: false, reason: 'vhost_denied' };
    const p = params || {};
    const resource = String(p.resource || '');
    const name = String(p.name || '');
    const permission = String(p.permission || '');
    const clientId = String(p.clientId || '');
    if (['configure', 'write', 'read'].indexOf(permission) === -1) return { ok: false, reason: 'invalid_permission' };
    if (resource === 'exchange') {
        return name === MQTT_EXCHANGE ? { ok: true, principal } : { ok: false, reason: 'exchange_denied' };
    }
    if (resource === 'queue') {
        const prefix = clientId ? ('mqtt-subscription-' + clientId + 'qos') : 'mqtt-subscription-';
        return name.indexOf(prefix) === 0 ? { ok: true, principal } : { ok: false, reason: 'queue_denied' };
    }
    if (resource === 'topic') {
        return name === MQTT_EXCHANGE ? { ok: true, principal } : { ok: false, reason: 'topic_resource_denied' };
    }
    return { ok: false, reason: 'resource_denied' };
}

async function authorizeTopic(db, rawUsername, vhost, params, cfg) {
    const principal = await resolvePrincipal(db, rawUsername, cfg);
    if (!principal) return { ok: false, reason: 'unknown_user' };
    if (!vhostMatches(cfg, vhost)) return { ok: false, reason: 'vhost_denied' };
    const p = params || {};
    const allowed = topicAllowed(principal, cfg, {
        exchange: p.name,
        permission: p.permission,
        routingKey: p.routingKey
    });
    if (!allowed) return { ok: false, reason: 'topic_denied', principal };
    return { ok: true, principal };
}

function noteDeny(path, username, reason) {
    bump('deny:' + (reason || 'denied'));
    lastDeny.at = new Date().toISOString();
    lastDeny.path = String(path || '');
    lastDeny.username = String(username || '').slice(0, 64);
    lastDeny.reason = String(reason || '');
}

function noteAllow() {
    bump('allow');
}

function stats() {
    const by_key = {};
    let total = 0;
    for (const [key, value] of counters) {
        by_key[key] = value;
        total += value;
    }
    return { total, by_key, last_deny: Object.assign({}, lastDeny) };
}

function resetStats() {
    counters.clear();
    lastDeny.at = null;
    lastDeny.path = '';
    lastDeny.username = '';
    lastDeny.reason = '';
}

module.exports = {
    MQTT_EXCHANGE,
    SERVICE_READ_FILTERS,
    normalizeUsername,
    normalizeVhost,
    vhostMatches,
    parseDeviceTopic,
    deviceOrgId,
    deviceTopic,
    topicAllowedForDevice,
    topicAllowedForService,
    topicAllowed,
    resolvePrincipal,
    verifyUser,
    authorizeVhost,
    authorizeResource,
    authorizeTopic,
    noteDeny,
    noteAllow,
    stats,
    resetStats
};
