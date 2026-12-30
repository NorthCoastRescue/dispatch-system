/**
 * 设备档案数据访问：唯一身份写入路径。
 * 组织范围复用 permissions；历史与审计表不级联删除。
 */
'use strict';

const { getCorePool, withTransaction } = require('../../_shared/db');
const permissions = require('../../_shared/permissions');
const bindingStore = require('../../rtls/lib/bindingStore');
const deviceRegistry = require('../../rtls/lib/deviceRegistry');
const deviceState = require('./deviceState');
const notifyPrefs = require('./deviceNotifyPrefs');
const { scopeClause, isSystemScope, deviceInScope } = require('./scope');
const audit = require('./audit');

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

function trimStr(v, max) {
    const s = String(v == null ? '' : v).trim();
    return s ? s.slice(0, max) : '';
}

function intOrNull(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function statusOf(v) {
    return ['enabled', 'disabled', 'retired'].indexOf(String(v || '')) !== -1 ? String(v) : 'enabled';
}

const DEVICE_TYPES = ['gps', 'camera', 'bodycam', 'sensor', 'other'];
const ACCESS_PROTOCOLS = ['mqtt', 'gb28181', 'rs232'];

function typeOf(v) {
    const t = trimStr(v, 32) || 'gps';
    return DEVICE_TYPES.indexOf(t) !== -1 ? t : 'other';
}

function normalizeProtocol(v) {
    const p = trimStr(v, 16).toLowerCase();
    return ACCESS_PROTOCOLS.indexOf(p) !== -1 ? p : '';
}

function defaultProtocol(type) {
    return type === 'camera' || type === 'bodycam' ? 'gb28181' : 'mqtt';
}

async function syncProtocolService(conn, deviceId, protocol, deviceType) {
    const serviceType = protocol === 'mqtt' ? (deviceType === 'gps' ? 'gps_mqtt' : 'mqtt') : protocol;
    await conn.query(
        `DELETE FROM device_services
          WHERE device_id=? AND service_type IN ('gps_mqtt','mqtt','gb28181','rs232') AND service_type<>?`,
        [deviceId, serviceType]
    );
    await conn.query(
        `INSERT IGNORE INTO device_services (device_id, service_type, endpoint, enabled, status)
         VALUES (?, ?, ?, 1, 'unknown')`,
        [deviceId, serviceType, protocol === 'mqtt' ? 'mqtt' : protocol]
    );
}

function snapshot(row) {
    if (!row) return null;
    return {
        device_no: row.device_no,
        name: row.name || '',
        device_type: row.device_type,
        access_protocol: row.access_protocol || '',
        status: row.status,
        branch_id: row.branch_id == null ? null : Number(row.branch_id),
        site_id: row.site_id == null ? null : Number(row.site_id),
        agency_id: row.agency_id == null ? null : Number(row.agency_id),
        is_shared: Number(row.is_shared) === 1,
        vendor: row.vendor || '',
        model: row.model || '',
        remark: row.remark || ''
    };
}

async function validateOrg(db, branchId, siteId, agencyId) {
    if (!branchId) {
        if (siteId || agencyId) throw httpError(400, '填写站点或单位时必须选择分局');
        return;
    }
    const [b] = await db.query('SELECT id FROM branches WHERE id=? LIMIT 1', [branchId]);
    if (!b.length) throw httpError(400, '分局不存在');
    if (siteId) {
        const [s] = await db.query('SELECT id FROM sites WHERE id=? AND branch_id=? LIMIT 1', [siteId, branchId]);
        if (!s.length) throw httpError(400, '站点不属于该分局');
    }
    if (agencyId) {
        if (!siteId) throw httpError(400, '选择单位时必须选择站点');
        const [a] = await db.query('SELECT id FROM agencies WHERE id=? AND site_id=? LIMIT 1', [agencyId, siteId]);
        if (!a.length) throw httpError(400, '单位不属于该站点');
    }
}

function orgParams(body) {
    return {
        branchId: intOrNull(body.branch_id),
        siteId: intOrNull(body.site_id),
        agencyId: intOrNull(body.agency_id)
    };
}

function requireManageForOrg(user, org) {
    if (!org.branchId) {
        if (!isSystemScope(permissions.allowedScopes(user, 'device.manage'))) {
            throw httpError(403, '未归属设备仅系统级设备管理员可维护');
        }
        return;
    }
    if (!permissions.hasPermissionIn(user, 'device.manage', org.branchId, org.agencyId || 0, org.siteId || 0)) {
        throw httpError(403, '超出设备管理组织范围');
    }
}

async function syncLegacy(db) {
    try {
        await deviceRegistry.syncFromConfig(db);
    } catch (err) {
        console.warn('[device] legacy sync:', err && err.message ? err.message : err);
    }
}

const LIST_SELECT = `
    SELECT d.id, d.device_no, d.name, d.device_type, d.access_protocol, d.vendor, d.model, d.status, d.remark,
           d.branch_id, d.site_id, d.agency_id, d.is_shared,
           org_b.name AS branch_name, org_s.name AS site_name, org_a.name AS agency_name,
           d.enabled_at, d.disabled_at, d.retired_at,
           d.created_by, d.updated_by, d.created_at, d.updated_at,
           c.nickname, c.role, c.is_enabled AS config_enabled, c.last_update, c.health_state,
           (SELECT s.service_type FROM device_services s WHERE s.device_id=d.id
             ORDER BY (s.service_type=d.access_protocol) DESC, (s.service_type='gps_mqtt') DESC, s.id ASC LIMIT 1) AS service_type,
           (SELECT s.status FROM device_services s WHERE s.device_id=d.id
             ORDER BY (s.service_type=d.access_protocol) DESC, (s.service_type='gps_mqtt') DESC, s.id ASC LIMIT 1) AS service_status,
           (SELECT s.enabled FROM device_services s WHERE s.device_id=d.id
             ORDER BY (s.service_type=d.access_protocol) DESC, (s.service_type='gps_mqtt') DESC, s.id ASC LIMIT 1) AS service_enabled,
           (SELECT s.last_seen_at FROM device_services s WHERE s.device_id=d.id
             ORDER BY (s.service_type=d.access_protocol) DESC, (s.service_type='gps_mqtt') DESC, s.id ASC LIMIT 1) AS last_seen_at,
           b.id AS binding_id, b.subject_type AS binding_subject_type,
           b.subject_id AS binding_subject_id, b.subject_label AS binding_subject_label
      FROM devices d
      LEFT JOIN device_config c ON c.device_id = d.device_no
      LEFT JOIN device_bindings b ON b.device_id = d.device_no
           AND b.is_active=1 AND b.valid_to IS NULL
      LEFT JOIN branches org_b ON org_b.id = d.branch_id
      LEFT JOIN sites org_s ON org_s.id = d.site_id
      LEFT JOIN agencies org_a ON org_a.id = d.agency_id
`;

function mapRow(r) {
    return {
        id: Number(r.id),
        device_no: r.device_no,
        name: r.name || '',
        device_type: r.device_type,
        access_protocol: normalizeProtocol(r.access_protocol) || defaultProtocol(r.device_type),
        vendor: r.vendor || '',
        model: r.model || '',
        status: r.status,
        remark: r.remark || '',
        branch_id: r.branch_id == null ? null : Number(r.branch_id),
        branch_name: r.branch_name || '',
        site_id: r.site_id == null ? null : Number(r.site_id),
        site_name: r.site_name || '',
        agency_id: r.agency_id == null ? null : Number(r.agency_id),
        agency_name: r.agency_name || '',
        is_shared: Number(r.is_shared) === 1,
        enabled_at: r.enabled_at || null,
        disabled_at: r.disabled_at || null,
        retired_at: r.retired_at || null,
        created_by: r.created_by || '',
        updated_by: r.updated_by || '',
        created_at: r.created_at || null,
        updated_at: r.updated_at || null,
        nickname: r.nickname || '',
        role: r.role || '',
        config_enabled: r.config_enabled == null ? null : Number(r.config_enabled) === 1,
        last_update: r.last_update == null ? null : Number(r.last_update),
        health_state: r.health_state || '',
        service_type: r.service_type || '',
        service_status: r.service_status || '',
        service_enabled: r.service_enabled == null ? null : Number(r.service_enabled) === 1,
        last_seen_at: r.last_seen_at || null,
        binding: r.binding_id ? {
            id: Number(r.binding_id),
            subject_type: r.binding_subject_type,
            subject_id: r.binding_subject_id == null ? null : Number(r.binding_subject_id),
            subject_label: r.binding_subject_label || ''
        } : null
    };
}

async function listDevices(user, query) {
    const db = getCorePool();
    await syncLegacy(db);
    const scope = permissions.allowedScopes(user, 'device.view');
    const clause = scopeClause(scope, 'd');
    const baseWhere = [clause.sql];
    const baseParams = clause.params.slice();

    const q = trimStr(query && query.q, 64);
    if (q) {
        baseWhere.push('(d.device_no LIKE ? OR d.name LIKE ? OR c.nickname LIKE ?)');
        const like = '%' + q + '%';
        baseParams.push(like, like, like);
    }
    if (query && ['enabled', 'disabled', 'retired'].indexOf(String(query.status)) !== -1) {
        baseWhere.push('d.status=?');
        baseParams.push(String(query.status));
    }
    if (query && String(query.service || '').trim()) {
        baseWhere.push(`EXISTS (SELECT 1 FROM device_services sx WHERE sx.device_id=d.id AND sx.service_type=?)`);
        baseParams.push(trimStr(query.service, 32));
    }
    const protocol = trimStr(query && query.protocol, 16);
    if (['mqtt', 'gb28181', 'rs232'].indexOf(protocol) !== -1) {
        baseWhere.push('d.access_protocol=?');
        baseParams.push(protocol);
    }
    const where = baseWhere.slice();
    const params = baseParams.slice();
    if (query && String(query.type || '').trim()) {
        const types = String(query.type).split(',')
            .map((x) => trimStr(x, 32))
            .filter((x) => DEVICE_TYPES.indexOf(x) !== -1);
        if (types.length === 1) {
            where.push('d.device_type=?');
            params.push(types[0]);
        } else if (types.length > 1) {
            where.push(`d.device_type IN (${types.map(() => '?').join(',')})`);
            params.push.apply(params, types);
        } else {
            where.push('1=0');
        }
    }
    const category = trimStr(query && query.category, 32);
    if (category === 'location') where.push("d.device_type='gps'");
    else if (category === 'av') where.push("d.device_type IN ('camera','bodycam')");
    else if (category === 'sensor_button') where.push("d.device_type='sensor'");
    else if (category === 'other') where.push("d.device_type NOT IN ('gps','camera','bodycam','sensor')");
    const whereSql = where.join(' AND ');

    const page = Math.max(Number(query && query.page) || 1, 1);
    const size = Math.min(Math.max(Number(query && query.size) || 20, 1), 100);
    const [[countRow]] = await db.query(
        `SELECT COUNT(*) AS c FROM devices d LEFT JOIN device_config c ON c.device_id=d.device_no
          WHERE ${whereSql}`,
        params
    );
    const [rows] = await db.query(
        `${LIST_SELECT} WHERE ${whereSql}
          ORDER BY d.updated_at DESC, d.id DESC LIMIT ? OFFSET ?`,
        params.concat([size, (page - 1) * size])
    );
    const [[typeRow]] = await db.query(
        `SELECT COALESCE(SUM(CASE WHEN d.device_type='gps' THEN 1 ELSE 0 END),0) AS location,
                COALESCE(SUM(CASE WHEN d.device_type IN ('camera','bodycam') THEN 1 ELSE 0 END),0) AS av,
                COALESCE(SUM(CASE WHEN d.device_type='sensor' THEN 1 ELSE 0 END),0) AS sensor_button,
                COALESCE(SUM(CASE WHEN d.device_type IS NULL OR d.device_type NOT IN ('gps','camera','bodycam','sensor') THEN 1 ELSE 0 END),0) AS other
           FROM devices d LEFT JOIN device_config c ON c.device_id=d.device_no
          WHERE ${baseWhere.join(' AND ')}`,
        baseParams
    );
    const counts = {
        all: 0,
        location: Number(typeRow.location) || 0,
        av: Number(typeRow.av) || 0,
        sensor_button: Number(typeRow.sensor_button) || 0,
        other: Number(typeRow.other) || 0
    };
    counts.all = counts.location + counts.av + counts.sensor_button + counts.other;
    const items = rows.map(mapRow);
    if (items.length) {
        try {
            const states = await deviceState.loadStates(db, { deviceNos: items.map((x) => x.device_no) });
            items.forEach((item) => attachRuntime(item, states.byDeviceNo.get(String(item.device_no))));
        } catch (err) {
            console.warn('[device] runtime state:', err && err.message ? err.message : err);
        }
    }
    return { items, total: Number(countRow.c) || 0, page, size, counts };
}

function attachRuntime(item, runtime) {
    item.runtime = runtime || null;
    item.online = runtime ? runtime.online : null;
    item.online_state = runtime ? runtime.online_state : 'unknown';
    item.position = runtime ? runtime.position : null;
    item.capabilities = runtime ? runtime.capabilities : null;
    item.alarm = runtime ? runtime.alarm : null;
    item.gb28181 = runtime ? runtime.gb28181 : null;
    return item;
}

async function findDevice(db, deviceNo, forUpdate) {
    const [rows] = await db.query(
        `SELECT d.* FROM devices d WHERE d.device_no=? LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
        [String(deviceNo || '').slice(0, 100)]
    );
    return rows[0] || null;
}

async function getDevice(user, deviceNo) {
    const db = getCorePool();
    await syncLegacy(db);
    const [rows] = await db.query(`${LIST_SELECT} WHERE d.device_no=? LIMIT 1`, [String(deviceNo).slice(0, 100)]);
    if (!rows.length) throw httpError(404, '设备不存在');
    if (!deviceInScope(user, 'device.view', rows[0], permissions)) throw httpError(403, '无权查看该设备');
    const item = mapRow(rows[0]);

    let canCredential = false;
    if (permissions.hasPermission(user, 'device.credential.manage')) {
        canCredential = Number(rows[0].is_shared) === 1
            ? isSystemScope(permissions.allowedScopes(user, 'device.credential.manage'))
            : deviceInScope(user, 'device.credential.manage', rows[0], permissions);
    }
    let credentialError = canCredential ? '' : '无设备凭据管理权限';
    const credentialsTask = canCredential
        ? require('./credentials').list(db, item.device_no).catch((err) => {
            credentialError = err && err.expose ? err.message : '';
            return [];
        })
        : Promise.resolve([]);
    const statesTask = deviceState.loadStates(db, { deviceNos: [item.device_no] })
        .catch((err) => {
            console.warn('[device] runtime state:', err && err.message ? err.message : err);
            return null;
        });
    const [services, bindings, logs, credentials, states, prefs] = await Promise.all([
        db.query(
            'SELECT id, service_type, endpoint, config_json, enabled, status, last_seen_at, last_error FROM device_services WHERE device_id=? ORDER BY id',
            [item.id]
        ).then((r) => r[0]),
        bindingStore.history(item.device_no, 100, db).catch(() => []),
        db.query(
            `SELECT id, action, actor_user_id, actor_username, before_json, after_json, ip, created_at
               FROM device_admin_logs WHERE device_id=? ORDER BY id DESC LIMIT 100`,
            [item.device_no]
        ).then((r) => r[0]),
        credentialsTask,
        statesTask,
        notifyPrefs.get(db, item.device_no).catch(() => notifyPrefs.DEFAULTS)
    ]);
    if (states) {
        attachRuntime(item, states.byDeviceNo.get(String(item.device_no)));
    }
    return Object.assign(item, {
        services: services.map((s) => Object.assign({}, s, {
            enabled: Number(s.enabled) === 1,
            config_json: s.config_json || null
        })),
        bindings,
        audit: logs,
        credentials,
        credential_error: credentialError,
        notify_prefs: prefs
    });
}

async function createDevice(user, body, ctx, options) {
    const externalConn = options && options.conn;
    const db = externalConn || getCorePool();
    const deviceNo = trimStr(body && body.device_no, 100);
    if (!deviceNo || /\s/.test(deviceNo)) throw httpError(400, '设备编号不能为空且不能包含空白字符');
    const name = trimStr(body && body.name, 255);
    const deviceType = typeOf(body && body.device_type);
    const accessProtocol = normalizeProtocol(body && body.access_protocol) || defaultProtocol(deviceType);
    const ownerMemberId = intOrNull(body && body.owner_member_id);
    const status = statusOf(body && body.status);
    const vendor = trimStr(body && body.vendor, 64);
    const model = trimStr(body && body.model, 64);
    const remark = trimStr(body && body.remark, 255);
    const org = orgParams(body || {});
    const isShared = !!(body && body.is_shared);
    if (isShared) {
        if (!isSystemScope(permissions.allowedScopes(user, 'device.manage'))) {
            throw httpError(403, '共享设备仅系统级设备管理员可创建');
        }
        if (org.branchId) throw httpError(400, '共享设备不能绑定具体组织');
    } else {
        requireManageForOrg(user, org);
    }
    await validateOrg(db, org.branchId, org.siteId, org.agencyId);

    const actor = user && user.username ? String(user.username).slice(0, 64) : null;
    const run = async (conn) => {
        const [r] = await conn.query(
            `INSERT INTO devices
                (device_no, name, device_type, access_protocol, vendor, model, status, remark,
                 branch_id, site_id, agency_id, is_shared, enabled_at, created_by, updated_by)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [
                deviceNo, name || null, deviceType, accessProtocol, vendor || null, model || null, status,
                remark || null, org.branchId, org.siteId, org.agencyId, isShared ? 1 : 0,
                status === 'enabled' ? new Date() : null, actor, actor
            ]
        );
        const deviceId = Number(r.insertId);
        await conn.query(
            `INSERT INTO device_config (device_id, nickname, is_enabled, branch_id, remark)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE nickname=VALUES(nickname), is_enabled=VALUES(is_enabled),
                branch_id=VALUES(branch_id), remark=VALUES(remark)`,
            [deviceNo, name || null, status === 'enabled' ? 1 : 0, org.branchId, remark || null]
        );
        await syncProtocolService(conn, deviceId, accessProtocol, deviceType);
        if (ownerMemberId) {
            const [members] = await conn.query(
                "SELECT id FROM members WHERE id=? AND status='active' LIMIT 1", [ownerMemberId]
            );
            if (!members.length) throw httpError(400, '归属人员不存在或已停用');
            await bindingStore.bind(conn, {
                device_id: deviceNo, subject_type: 'member', subject_id: ownerMemberId
            }, user, ctx, conn);
        }
        await audit.writeAudit(conn, {
            deviceNo, action: 'create', actor: user,
            after: {
                device_no: deviceNo, name, device_type: deviceType, access_protocol: accessProtocol,
                status, ...org, is_shared: isShared, owner_member_id: ownerMemberId || null
            },
            ctx
        });
    };
    try {
        if (externalConn) await run(externalConn);
        else await withTransaction(run);
    } catch (err) {
        if (err && err.code === 'ER_DUP_ENTRY') throw httpError(409, '设备编号已存在');
        throw err;
    }
    return { device_no: deviceNo };
}

async function updateDevice(user, deviceNo, body, ctx) {
    const db = getCorePool();
    const before = await findDevice(db, deviceNo);
    if (!before) throw httpError(404, '设备不存在');
    if (!deviceInScope(user, 'device.manage', before, permissions)) throw httpError(403, '无权维护该设备');

    const b = body || {};
    const name = b.name !== undefined ? trimStr(b.name, 255) : (before.name || '');
    const deviceType = b.device_type !== undefined ? typeOf(b.device_type) : before.device_type;
    const currentProtocol = normalizeProtocol(before.access_protocol) || defaultProtocol(before.device_type);
    const accessProtocol = b.access_protocol !== undefined
        ? (normalizeProtocol(b.access_protocol) || defaultProtocol(deviceType))
        : currentProtocol;
    const ownerProvided = b.owner_member_id !== undefined;
    const ownerMemberId = ownerProvided ? intOrNull(b.owner_member_id) : null;
    const vendor = b.vendor !== undefined ? trimStr(b.vendor, 64) : (before.vendor || '');
    const model = b.model !== undefined ? trimStr(b.model, 64) : (before.model || '');
    const remark = b.remark !== undefined ? trimStr(b.remark, 255) : (before.remark || '');
    const org = (b.branch_id !== undefined || b.site_id !== undefined || b.agency_id !== undefined)
        ? orgParams(b)
        : {
            branchId: before.branch_id == null ? null : Number(before.branch_id),
            siteId: before.site_id == null ? null : Number(before.site_id),
            agencyId: before.agency_id == null ? null : Number(before.agency_id)
        };
    const isShared = b.is_shared !== undefined ? !!b.is_shared : Number(before.is_shared) === 1;

    if (isShared) {
        if (!isSystemScope(permissions.allowedScopes(user, 'device.manage'))) {
            throw httpError(403, '共享设备仅系统级设备管理员可维护');
        }
        if (org.branchId) throw httpError(400, '共享设备不能绑定具体组织');
    } else {
        requireManageForOrg(user, org);
    }
    await validateOrg(db, org.branchId, org.siteId, org.agencyId);

    const actor = user && user.username ? String(user.username).slice(0, 64) : null;
    await withTransaction(async (conn) => {
        await conn.query(
            `UPDATE devices SET name=?, device_type=?, access_protocol=?, vendor=?, model=?, remark=?,
                branch_id=?, site_id=?, agency_id=?, is_shared=?, updated_by=?
              WHERE id=?`,
            [
                name || null, deviceType, accessProtocol, vendor || null, model || null, remark || null,
                org.branchId, org.siteId, org.agencyId, isShared ? 1 : 0, actor, before.id
            ]
        );
        await conn.query(
            `UPDATE device_config SET nickname=?, remark=?, branch_id=?
              WHERE device_id=?`,
            [name || null, remark || null, org.branchId, before.device_no]
        );
        await syncProtocolService(conn, before.id, accessProtocol, deviceType);
        if (ownerProvided) {
            const active = await bindingStore.listActive(before.device_no, conn);
            const current = active[0] || null;
            if (ownerMemberId) {
                const [members] = await conn.query(
                    "SELECT id FROM members WHERE id=? AND status='active' LIMIT 1", [ownerMemberId]
                );
                if (!members.length) throw httpError(400, '归属人员不存在或已停用');
                if (!current || current.subject_type !== 'member' || Number(current.subject_id) !== ownerMemberId) {
                    await bindingStore.bind(conn, {
                        device_id: before.device_no, subject_type: 'member', subject_id: ownerMemberId
                    }, user, ctx, conn);
                }
            } else if (current && current.subject_type === 'member') {
                await bindingStore.release(conn, current.id, '编辑设备：清除归属人员', user, ctx, conn);
            }
        }
        await audit.writeAudit(conn, {
            deviceNo: before.device_no,
            action: 'update',
            actor: user,
            before: snapshot(before),
            after: snapshot(Object.assign({}, before, {
                name, device_type: deviceType, access_protocol: accessProtocol, vendor, model, remark,
                branch_id: org.branchId, site_id: org.siteId, agency_id: org.agencyId,
                is_shared: isShared ? 1 : 0
            })),
            ctx
        });
    });
    return { device_no: before.device_no };
}

async function setNotifyPrefs(user, deviceNo, body, ctx) {
    const db = getCorePool();
    const before = await findDevice(db, deviceNo);
    if (!before) throw httpError(404, '设备不存在');
    if (!deviceInScope(user, 'device.manage', before, permissions)) throw httpError(403, '无权维护该设备');
    const actor = user && user.username ? String(user.username).slice(0, 64) : null;
    const prev = await notifyPrefs.get(db, before.device_no);
    let saved = null;
    await withTransaction(async (conn) => {
        saved = await notifyPrefs.save(conn, before.device_no, body || {}, actor);
        await audit.writeAudit(conn, {
            deviceNo: before.device_no,
            action: 'update_notify_prefs',
            actor: user,
            before: prev,
            after: saved,
            ctx
        });
    });
    return { device_no: before.device_no, notify_prefs: saved };
}

async function setStatus(user, deviceNo, status, reason, ctx) {
    if (['enabled', 'disabled', 'retired'].indexOf(String(status)) === -1) {
        throw httpError(400, '设备状态无效');
    }
    const db = getCorePool();
    const before = await findDevice(db, deviceNo);
    if (!before) throw httpError(404, '设备不存在');
    if (!deviceInScope(user, 'device.manage', before, permissions)) throw httpError(403, '无权维护该设备');
    const actor = user && user.username ? String(user.username).slice(0, 64) : null;

    await withTransaction(async (conn) => {
        await conn.query(
            `UPDATE devices SET status=?,
                enabled_at = IF(?='enabled', COALESCE(enabled_at, NOW()), enabled_at),
                disabled_at = IF(?='enabled', NULL, IF(?='disabled', NOW(), disabled_at)),
                retired_at = IF(?='retired', NOW(), retired_at),
                updated_by=?
              WHERE id=?`,
            [status, status, status, status, status, actor, before.id]
        );
        await conn.query(
            'UPDATE device_config SET is_enabled=? WHERE device_id=?',
            [status === 'enabled' ? 1 : 0, before.device_no]
        );
        if (status !== 'enabled') {
            try {
                await conn.query(
                    'UPDATE device_credentials SET is_active=0, active_key=NULL, revoked_at=NOW() WHERE device_id=? AND is_active=1',
                    [before.id]
                );
            } catch (err) {
                if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
            }
        }
        await audit.writeAudit(conn, {
            deviceNo: before.device_no,
            action: 'status',
            actor: user,
            before: { status: before.status },
            after: { status, reason: trimStr(reason, 255) },
            ctx
        });
    });
    return { device_no: before.device_no, status };
}

async function safeDelete(conn, sql, params) {
    try {
        await conn.query(sql, params);
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
}

async function deleteDevice(user, deviceNo, body, ctx) {
    const db = getCorePool();
    const existing = await findDevice(db, deviceNo);
    if (!existing) throw httpError(404, '设备不存在');
    if (!deviceInScope(user, 'device.delete', existing, permissions)) throw httpError(403, '无权删除该设备');
    if (String((body && body.confirm_no) || '') !== existing.device_no) {
        throw httpError(400, '请输入设备编号确认删除');
    }
    const reason = trimStr(body && body.reason, 255);
    if (!reason) throw httpError(400, '删除必须填写原因');
    const actor = user && user.username ? String(user.username).slice(0, 64) : null;

    await withTransaction(async (conn) => {
        const row = await findDevice(conn, deviceNo, true);
        if (!row) throw httpError(404, '设备不存在');
        const before = snapshot(row);

        await audit.writeAudit(conn, {
            deviceNo: row.device_no, action: 'delete', actor: user, before, ctx
        });
        await conn.query(
            `INSERT INTO device_tombstones
                (device_no, name, device_type, branch_id, site_id, agency_id, deleted_by, reason, snapshot_json)
             VALUES (?,?,?,?,?,?,?,?,CAST(? AS JSON))`,
            [
                row.device_no, row.name || null, row.device_type,
                row.branch_id, row.site_id, row.agency_id,
                actor, reason, JSON.stringify(before)
            ]
        );

        try {
            await conn.query(
                'UPDATE device_credentials SET is_active=0, active_key=NULL, revoked_at=NOW() WHERE device_id=? AND is_active=1',
                [row.id]
            );
        } catch (err) {
            if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
        }
        await conn.query(
            `UPDATE device_bindings SET is_active=0, valid_to=NOW(), released_at=NOW(), released_by=?, reason=?
              WHERE device_id=? AND is_active=1 AND valid_to IS NULL`,
            [actor, '设备档案删除：' + reason, row.device_no]
        );
        await safeDelete(conn, 'DELETE FROM device_parser_bindings WHERE device_id=?', [row.id]);
        // 历史通道/报警/下载保留；仅解除当前 SIP 绑定（外键 CASCADE 已移除）
        await safeDelete(conn, 'DELETE FROM device_gb28181 WHERE device_id=?', [row.id]);
        await safeDelete(conn, 'DELETE FROM device_serial_links WHERE device_id=?', [row.id]);
        await safeDelete(conn, 'DELETE FROM device_services WHERE device_id=?', [row.id]);
        await safeDelete(conn, 'DELETE FROM device_credentials WHERE device_id=?', [row.id]);
        await conn.query('DELETE FROM device_config WHERE device_id=?', [row.device_no]);
        await conn.query('DELETE FROM devices WHERE id=?', [row.id]);
    });

    return {
        device_no: existing.device_no,
        archive_deleted: true,
        authorization_revoked: true
    };
}

async function ensureConfigRow(db, device) {
    await db.query(
        `INSERT INTO device_config (device_id, nickname, is_enabled, branch_id)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE is_enabled=VALUES(is_enabled)`,
        [device.device_no, device.name || null, device.status === 'enabled' ? 1 : 0, device.branch_id]
    );
}

async function bindDevice(user, deviceNo, body, ctx) {
    const db = getCorePool();
    const device = await findDevice(db, deviceNo);
    if (!device) throw httpError(404, '设备不存在');
    if (!deviceInScope(user, 'device.manage', device, permissions)) throw httpError(403, '无权维护该设备');
    await ensureConfigRow(db, device);
    return bindingStore.bind(db, {
        device_id: device.device_no,
        subject_type: body && body.subject_type,
        subject_id: body && body.subject_id,
        subject_label: body && body.subject_label
    }, user, ctx, db);
}

async function unbindDevice(user, deviceNo, body, ctx) {
    const db = getCorePool();
    const device = await findDevice(db, deviceNo);
    if (!device) throw httpError(404, '设备不存在');
    if (!deviceInScope(user, 'device.manage', device, permissions)) throw httpError(403, '无权维护该设备');
    const [rows] = await db.query(
        'SELECT id FROM device_bindings WHERE id=? AND device_id=? LIMIT 1',
        [Number(body && body.binding_id) || 0, device.device_no]
    );
    if (!rows.length) throw httpError(404, '绑定记录不存在');
    if (!trimStr(body && body.reason, 255)) throw httpError(400, '解绑必须填写原因');
    return bindingStore.release(db, rows[0].id, body.reason, user, ctx, db);
}

async function updateService(user, deviceNo, serviceType, body, ctx) {
    const db = getCorePool();
    const device = await findDevice(db, deviceNo);
    if (!device) throw httpError(404, '设备不存在');
    if (!deviceInScope(user, 'device.manage', device, permissions)) throw httpError(403, '无权维护该设备');
    const type = trimStr(serviceType, 32);
    const [rows] = await db.query(
        'SELECT id, enabled FROM device_services WHERE device_id=? AND service_type=? LIMIT 1',
        [device.id, type]
    );
    if (!rows.length) throw httpError(404, '接入服务不存在');
    const enabled = !!(body && body.enabled);
    await db.query('UPDATE device_services SET enabled=? WHERE id=?', [enabled ? 1 : 0, rows[0].id]);
    await audit.writeAudit(db, {
        deviceNo: device.device_no,
        action: 'service.update',
        actor: user,
        before: { service_type: type, enabled: Number(rows[0].enabled) === 1 },
        after: { service_type: type, enabled },
        ctx
    });
    return { service_type: type, enabled };
}

async function subjectOptions(user, type) {
    const db = getCorePool();
    const scope = permissions.allowedScopes(user, 'device.manage');
    const allow = (branchId, siteId, agencyId) => {
        if (isSystemScope(scope)) return true;
        return branchId > 0 && permissions.hasPermissionIn(
            user, 'device.manage', branchId, agencyId || 0, siteId || 0
        );
    };
    if (type === 'unit') {
        const [rows] = await db.query(
            `SELECT a.id, a.name, a.site_id, s.branch_id
               FROM agencies a LEFT JOIN sites s ON s.id=a.site_id
              WHERE a.enabled=1 ORDER BY a.sort_order ASC, a.name ASC LIMIT 500`
        );
        return rows.filter((r) => allow(Number(r.branch_id) || 0, Number(r.site_id) || 0, Number(r.id)))
            .map((r) => ({ id: r.id, label: r.name, meta: '' }));
    }
    const [rows] = await db.query(
        `SELECT m.id, m.name, m.agency, m.phone,
                COALESCE(m.branch_id, s.branch_id) AS branch_id,
                COALESCE(m.site_id, a.site_id) AS site_id,
                m.agency_id
           FROM members m
           LEFT JOIN agencies a ON a.id=m.agency_id
           LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
          WHERE m.status='active' ORDER BY m.name LIMIT 500`
    );
    return rows.filter((r) => allow(Number(r.branch_id) || 0, Number(r.site_id) || 0, Number(r.agency_id)))
        .map((r) => ({ id: r.id, label: r.agency ? r.name + ' ' + r.agency : r.name, meta: r.phone || '' }));
}

async function orgOptions(user, code) {
    const db = getCorePool();
    const scope = permissions.allowedScopes(user, code || 'device.manage');
    const [branches] = await db.query('SELECT id, name FROM branches ORDER BY id');
    const [sites] = await db.query('SELECT id, name, branch_id FROM sites ORDER BY id');
    const [agencies] = await db.query(
        `SELECT a.id, a.name, a.site_id, s.branch_id
           FROM agencies a LEFT JOIN sites s ON s.id=a.site_id
          ORDER BY a.sort_order ASC, a.name ASC`
    );
    if (isSystemScope(scope)) {
        return { branches, sites, agencies: agencies.map((a) => ({ id: a.id, name: a.name, site_id: a.site_id })) };
    }
    const branchAllowed = (id) => scope.branches.has(Number(id));
    const siteAllowed = (branchId, siteId) => {
        const b = scope.branches.get(Number(branchId));
        if (!b) return false;
        return b.all || b.sites.has(Number(siteId));
    };
    const agencyAllowed = (branchId, siteId, agencyId) => {
        const b = scope.branches.get(Number(branchId));
        if (!b) return false;
        if (b.all || b.agencies.has(Number(agencyId))) return true;
        const s = b.sites.get(Number(siteId));
        return !!(s && (s.all || s.agencies.has(Number(agencyId))));
    };
    const siteMap = new Map(sites.map((s) => [Number(s.id), s]));
    return {
        branches: branches.filter((b) => branchAllowed(b.id)),
        sites: sites.filter((s) => siteAllowed(s.branch_id, s.id)),
        agencies: agencies.filter((a) => {
            const site = siteMap.get(Number(a.site_id)) || {};
            return agencyAllowed(site.branch_id || a.branch_id, a.site_id, a.id);
        }).map((a) => ({ id: a.id, name: a.name, site_id: a.site_id }))
    };
}

async function listAudit(deviceNo, limit) {
    const db = getCorePool();
    const max = Math.min(Math.max(Number(limit) || 100, 1), 200);
    const [rows] = await db.query(
        `SELECT id, action, actor_user_id, actor_username, before_json, after_json, ip, created_at
           FROM device_admin_logs WHERE device_id=? ORDER BY id DESC LIMIT ?`,
        [String(deviceNo).slice(0, 100), max]
    );
    return rows;
}

module.exports = {
    typeOf,
    listDevices,
    getDevice,
    createDevice,
    updateDevice,
    setNotifyPrefs,
    setStatus,
    deleteDevice,
    bindDevice,
    unbindDevice,
    updateService,
    subjectOptions,
    orgOptions,
    listAudit
};
