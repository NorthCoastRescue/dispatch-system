/**
 * RS232 现场客户端管理：注册、审核授权、token 认证、串口实例、设备绑定与配置生成。
 *
 * - 客户端身份独立于 devices 正式设备档案（device_clients / device_client_credentials）；
 * - 客户端上报本地串口实例（device_client_serial_instances），管理员将实例绑定到正式设备
 *   （复用 device_serial_links，client_id/instance_id 非空即客户端模式）；
 * - 组织范围、权限与审计复用 device.view / device.manage / device.data.view / device.parser.manage；
 * - 配置由服务端根据绑定关系与设备解析模板生成，客户端只执行采集/分帧/上传，不猜测字段语义。
 */
'use strict';

const crypto = require('crypto');
const { getCorePool, withTransaction } = require('../../_shared/db');
const permissions = require('../../_shared/permissions');
const secretBox = require('../../_shared/secretBox');
const audit = require('./audit');
const platform = require('./serialPlatform');
const serialParse = require('./serialParse');
const serialStore = require('./serialStore');
const scope = require('./scope');

const CLIENT_STATUSES = ['pending', 'enabled', 'disabled'];
const OS_VALUES = ['windows', 'linux'];
const TOKEN_TYPE = 'token';
const MAX_INSTANCES = 64;
const CLIENT_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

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

function parseJsonColumn(value) {
    if (value == null) return null;
    if (typeof value === 'string') {
        try { return JSON.parse(value); } catch (_) { return null; }
    }
    return value;
}

function safeEqual(a, b) {
    const left = Buffer.from(String(a == null ? '' : a));
    const right = Buffer.from(String(b == null ? '' : b));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function boolOf(v, def) {
    if (v === undefined || v === null || v === '') return def;
    if (typeof v === 'boolean') return v;
    if (v === 1 || v === '1' || v === 'true' || v === 'on') return true;
    if (v === 0 || v === '0' || v === 'false' || v === 'off') return false;
    return null;
}

function isoOrNull(v) {
    if (v == null || v === '') return null;
    const d = new Date(v);
    return Number.isFinite(d.getTime()) ? d : null;
}

function dbTime(date) {
    if (!date) return null;
    const d = new Date(date);
    if (!Number.isFinite(d.getTime())) return null;
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
        + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function reqCtx(req) {
    if (req && req._serialCtx) return req._serialCtx;
    return null;
}

async function ensureTables(db) {
    try {
        await db.query('SELECT 1 FROM device_clients LIMIT 1');
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') {
            throw httpError(503, '现场客户端表尚未迁移，请先执行迁移 82');
        }
        throw err;
    }
}

async function auditClient(db, clientNo, action, actor, before, after, ctx) {
    await audit.writeAudit(db, {
        deviceNo: 'serial-client:' + String(clientNo || '').slice(0, 80),
        action,
        actor,
        before,
        after,
        ctx: ctx || null
    });
}

function scopeConditionFor(user, code, alias) {
    const a = alias || 'c';
    const sc = permissions.allowedScopes(user, code);
    if (scope.isSystemScope(sc)) return { sql: '1=1', params: [], system: true };
    const cond = permissions.scopeCondition(sc, {
        branch: a + '.branch_id', site: a + '.site_id', agency: a + '.agency_id'
    });
    return { sql: cond.sql, params: cond.params, system: false };
}

function canAccessClient(user, code, row) {
    if (!user || !row) return false;
    const sc = permissions.allowedScopes(user, code);
    if (scope.isSystemScope(sc)) return true;
    if (row.branch_id == null) return false;
    return permissions.hasPermissionIn(
        user, code,
        Number(row.branch_id) || 0,
        Number(row.agency_id) || 0,
        Number(row.site_id) || 0
    );
}

function mapClient(row) {
    if (!row) return null;
    return {
        id: Number(row.id),
        client_no: row.client_no,
        name: row.name || '',
        os: row.os || '',
        client_version: row.client_version || '',
        hostname: row.hostname || '',
        machine_id: row.machine_id || '',
        branch_id: row.branch_id == null ? null : Number(row.branch_id),
        site_id: row.site_id == null ? null : Number(row.site_id),
        agency_id: row.agency_id == null ? null : Number(row.agency_id),
        branch_name: row.branch_name || '',
        site_name: row.site_name || '',
        agency_name: row.agency_name || '',
        status: row.status || 'pending',
        last_seen_at: row.last_seen_at || null,
        last_ip: row.last_ip || '',
        last_error: row.last_error || '',
        approved_by: row.approved_by || '',
        approved_at: row.approved_at || null,
        disabled_at: row.disabled_at || null,
        created_by: row.created_by || '',
        updated_by: row.updated_by || '',
        created_at: row.created_at || null,
        updated_at: row.updated_at || null,
        serial_count: Number(row.serial_count) || 0,
        bound_count: Number(row.bound_count) || 0,
        connected_count: Number(row.connected_count) || 0
    };
}

async function getClientRow(db, clientNo) {
    const [rows] = await db.query(
        `SELECT c.*, br.name AS branch_name, si.name AS site_name, ag.name AS agency_name
           FROM device_clients c
           LEFT JOIN branches br ON br.id=c.branch_id
           LEFT JOIN sites si ON si.id=c.site_id
           LEFT JOIN agencies ag ON ag.id=c.agency_id
          WHERE c.client_no=? LIMIT 1`,
        [trimStr(clientNo, 64)]
    );
    return rows[0] || null;
}

async function requireClientForUser(db, user, code, clientNo) {
    const row = await getClientRow(db, clientNo);
    if (!row) throw httpError(404, '客户端不存在');
    if (!canAccessClient(user, code, row)) {
        throw httpError(403, code === 'device.manage' ? '无权管理该客户端' : '无权查看该客户端');
    }
    return row;
}

async function getClientForAuth(db, clientNo, token) {
    const no = trimStr(clientNo, 64);
    const tok = String(token == null ? '' : token).trim();
    if (!no || !tok) return { ok: false, code: 'missing_credentials', message: '缺少客户端编号或令牌' };
    const [rows] = await db.query('SELECT * FROM device_clients WHERE client_no=? LIMIT 1', [no]);
    if (!rows.length) return { ok: false, code: 'invalid_client', message: '客户端未登记' };
    const client = rows[0];
    if (client.status !== 'enabled') {
        return {
            ok: false,
            code: client.status === 'pending' ? 'client_pending' : 'client_disabled',
            message: client.status === 'pending' ? '客户端待管理员审核授权' : '客户端已停用'
        };
    }
    const [creds] = await db.query(
        `SELECT id, secret_ciphertext, version FROM device_client_credentials
          WHERE client_id=? AND credential_type=? AND is_active=1
          ORDER BY version DESC LIMIT 1`,
        [Number(client.id), TOKEN_TYPE]
    );
    if (!creds.length) return { ok: false, code: 'credential_missing', message: '客户端凭据不存在' };
    const plain = secretBox.decrypt(creds[0].secret_ciphertext);
    if (!plain || !safeEqual(plain, tok)) return { ok: false, code: 'invalid_token', message: '客户端令牌无效' };
    if (!client.branch_id) return { ok: false, code: 'client_org_unassigned', message: '客户端尚未分配组织' };
    return { ok: true, client };
}

async function touchClient(db, client, meta) {
    const m = meta || {};
    try {
        await db.query(
            `UPDATE device_clients
                SET last_seen_at=NOW(),
                    last_ip=COALESCE(?, last_ip),
                    client_version=CASE WHEN ?<>'' THEN ? ELSE client_version END,
                    os=CASE WHEN ?<>'' THEN ? ELSE os END,
                    hostname=CASE WHEN ?<>'' THEN ? ELSE hostname END
              WHERE id=?`,
            [
                m.ip || null,
                trimStr(m.client_version, 64), trimStr(m.client_version, 64),
                trimStr(m.os, 16), trimStr(m.os, 16),
                trimStr(m.hostname, 128), trimStr(m.hostname, 128),
                Number(client.id)
            ]
        );
    } catch (_) { /* 状态回写失败不影响认证 */ }
}

/* ---------------- 注册 / 审核 / 凭据 ---------------- */

async function registerClient(body, ctx) {
    const db = getCorePool();
    await ensureTables(db);
    const b = body || {};
    const name = trimStr(b.name, 128);
    if (!name) throw httpError(400, '客户端名称不能为空');
    const os = String(b.os == null ? '' : b.os).trim().toLowerCase();
    if (OS_VALUES.indexOf(os) === -1) throw httpError(400, '客户端操作系统只能是 windows 或 linux');
    const clientVersion = trimStr(b.client_version, 64);
    const hostname = trimStr(b.hostname, 128);
    const machineId = trimStr(b.machine_id, 128);

    let clientNo = '';
    if (b.client_no && /^[A-Za-z0-9_.:-]{3,64}$/.test(String(b.client_no))) {
        clientNo = String(b.client_no);
    }
    for (let i = 0; !clientNo && i < 5; i += 1) {
        const candidate = 'sc_' + crypto.randomBytes(6).toString('hex');
        const [exists] = await db.query('SELECT id FROM device_clients WHERE client_no=? LIMIT 1', [candidate]);
        if (!exists.length) clientNo = candidate;
    }
    if (!clientNo) throw httpError(500, '客户端编号生成失败');
    const token = 'sct_' + crypto.randomBytes(32).toString('base64url');
    const ciphertext = secretBox.encrypt(token);
    let clientId = 0;
    try {
        await withTransaction(async (conn) => {
            const [res] = await conn.query(
                `INSERT INTO device_clients
                    (client_no, name, os, client_version, hostname, machine_id, status, created_by)
                 VALUES (?,?,?,?,?,?, 'pending', NULL)`,
                [clientNo, name, os, clientVersion, hostname, machineId]
            );
            clientId = Number(res.insertId);
            await conn.query(
                `INSERT INTO device_client_credentials
                    (client_id, credential_type, secret_ciphertext, version, is_active, created_by)
                 VALUES (?, ?, ?, 1, 1, NULL)`,
                [clientId, TOKEN_TYPE, ciphertext]
            );
            await auditClient(conn, clientNo, 'serial.client.register', null, null, {
                client_no: clientNo, name, os, client_version: clientVersion, hostname,
                machine_id: machineId, status: 'pending'
            }, ctx);
        });
    } catch (err) {
        if (err && err.code === 'ER_DUP_ENTRY') throw httpError(409, '客户端编号已存在');
        throw err;
    }
    return {
        client_no: clientNo,
        token,
        status: 'pending',
        message: '客户端已登记，等待管理员审核并分配组织后生效；请妥善保存令牌（仅本次返回）'
    };
}

async function rotateToken(user, clientNo, ctx) {
    const db = getCorePool();
    await ensureTables(db);
    const row = await requireClientForUser(db, user, 'device.manage', clientNo);
    const token = 'sct_' + crypto.randomBytes(32).toString('base64url');
    const ciphertext = secretBox.encrypt(token);
    const actor = user && user.username ? String(user.username).slice(0, 64) : null;
    let nextVersion = 1;
    await withTransaction(async (conn) => {
        const [[vrow]] = await conn.query(
            'SELECT COALESCE(MAX(version),0) AS v FROM device_client_credentials WHERE client_id=? AND credential_type=?',
            [Number(row.id), TOKEN_TYPE]
        );
        nextVersion = Number(vrow.v) + 1;
        await conn.query(
            `UPDATE device_client_credentials
                SET is_active=0, revoked_at=NOW()
              WHERE client_id=? AND credential_type=? AND is_active=1`,
            [Number(row.id), TOKEN_TYPE]
        );
        await conn.query(
            `INSERT INTO device_client_credentials
                (client_id, credential_type, secret_ciphertext, version, is_active, created_by, rotated_at)
             VALUES (?, ?, ?, ?, 1, ?, NOW())`,
            [Number(row.id), TOKEN_TYPE, ciphertext, nextVersion, actor]
        );
        await conn.query('UPDATE device_clients SET updated_by=? WHERE id=?', [actor, Number(row.id)]);
        await auditClient(conn, row.client_no, 'serial.client.rotate_token', user, null, {
            client_no: row.client_no, version: nextVersion
        }, ctx);
    });
    return { client_no: row.client_no, token, version: nextVersion, message: '客户端令牌已轮换，旧令牌立即失效' };
}

async function resolveOrgInput(db, existing, body, required) {
    const b = body || {};
    const pick = (key, cur) => (Object.prototype.hasOwnProperty.call(b, key) && b[key] !== undefined
        ? b[key] : cur);
    let branchId = Number(pick('branch_id', existing ? existing.branch_id : 0));
    let siteId = Number(pick('site_id', existing ? existing.site_id : 0));
    let agencyId = Number(pick('agency_id', existing ? existing.agency_id : 0));
    if (!Number.isFinite(branchId) || branchId < 0) branchId = 0;
    if (!Number.isFinite(siteId) || siteId < 0) siteId = 0;
    if (!Number.isFinite(agencyId) || agencyId < 0) agencyId = 0;
    branchId = Math.trunc(branchId);
    siteId = Math.trunc(siteId);
    agencyId = Math.trunc(agencyId);
    if ((siteId || agencyId) && !branchId) throw httpError(400, '选择站点或单位时必须选择分局');
    if (agencyId && !siteId) throw httpError(400, '选择单位时必须选择站点');
    if (!branchId) {
        if (required) throw httpError(400, '启用客户端前必须分配所属组织（分局）');
        return { branchId: 0, siteId: 0, agencyId: 0 };
    }
    const [branches] = await db.query('SELECT id FROM branches WHERE id=? LIMIT 1', [branchId]);
    if (!branches.length) throw httpError(400, '分局不存在');
    if (siteId) {
        const [sites] = await db.query('SELECT id FROM sites WHERE id=? AND branch_id=? LIMIT 1', [siteId, branchId]);
        if (!sites.length) throw httpError(400, '站点不属于该分局');
    }
    if (agencyId) {
        const [ags] = await db.query('SELECT id FROM agencies WHERE id=? AND site_id=? LIMIT 1', [agencyId, siteId]);
        if (!ags.length) throw httpError(400, '单位不属于该站点');
    }
    return { branchId, siteId, agencyId };
}

async function updateClient(user, clientNo, body, ctx) {
    const db = getCorePool();
    await ensureTables(db);
    const row = await requireClientForUser(db, user, 'device.manage', clientNo);
    const b = body || {};
    const name = b.name !== undefined ? trimStr(b.name, 128) : String(row.name || '');
    if (!name) throw httpError(400, '客户端名称不能为空');
    let status = row.status;
    if (b.status !== undefined) {
        const st = String(b.status || '').trim();
        if (['enabled', 'disabled'].indexOf(st) === -1) throw httpError(400, '客户端状态只能是 enabled 或 disabled');
        status = st;
    }
    const org = await resolveOrgInput(db, row, b, status === 'enabled');
    const actor = user && user.username ? String(user.username).slice(0, 64) : null;
    const targetManage = (org.branchId
        ? permissions.hasPermissionIn(user, 'device.manage', org.branchId, org.agencyId, org.siteId)
        : scope.isSystemScope(permissions.allowedScopes(user, 'device.manage')));
    if (status === 'enabled' && !targetManage) throw httpError(403, '超出目标组织的客户端管理范围');
    if (status !== row.status && status === 'disabled' && row.branch_id && !canAccessClient(user, 'device.manage', row)) {
        throw httpError(403, '无权停用该客户端');
    }
    const before = {
        name: row.name, status: row.status,
        branch_id: row.branch_id, site_id: row.site_id, agency_id: row.agency_id
    };
    const after = {
        name, status,
        branch_id: org.branchId || null, site_id: org.siteId || null, agency_id: org.agencyId || null
    };
    await withTransaction(async (conn) => {
        await conn.query(
            `UPDATE device_clients
                SET name=?, status=?, branch_id=?, site_id=?, agency_id=?,
                    approved_by = CASE WHEN ?='enabled' AND (approved_at IS NULL OR status<>'enabled') THEN ? ELSE approved_by END,
                    approved_at = CASE WHEN ?='enabled' AND (approved_at IS NULL OR status<>'enabled') THEN NOW() ELSE approved_at END,
                    disabled_at = CASE WHEN ?='disabled' THEN NOW() ELSE NULL END,
                    updated_by=?
              WHERE id=?`,
            [
                name, status,
                org.branchId || null, org.siteId || null, org.agencyId || null,
                status, actor,
                status,
                status,
                actor, Number(row.id)
            ]
        );
        let action = 'serial.client.update';
        if (row.status !== 'enabled' && status === 'enabled') action = 'serial.client.approve';
        else if (row.status !== 'disabled' && status === 'disabled') action = 'serial.client.disable';
        await auditClient(conn, row.client_no, action, user, before, after, ctx);
    });
    return getClientDetail(user, row.client_no);
}

async function deleteClient(user, clientNo, ctx) {
    const db = getCorePool();
    await ensureTables(db);
    const row = await requireClientForUser(db, user, 'device.manage', clientNo);
    if (row.branch_id == null && !scope.isSystemScope(permissions.allowedScopes(user, 'device.manage'))) {
        throw httpError(403, '待审核客户端仅系统级管理员可删除');
    }
    const [links] = await db.query(
        `SELECT l.device_id, l.instance_id, l.port_name, d.device_no
           FROM device_serial_links l JOIN devices d ON d.id=l.device_id
          WHERE l.client_id=?`,
        [Number(row.id)]
    );
    await withTransaction(async (conn) => {
        await conn.query('DELETE FROM device_serial_links WHERE client_id=?', [Number(row.id)]);
        await conn.query(
            'UPDATE device_client_credentials SET is_active=0, revoked_at=NOW() WHERE client_id=? AND is_active=1',
            [Number(row.id)]
        );
        await conn.query('DELETE FROM device_clients WHERE id=?', [Number(row.id)]);
        await auditClient(conn, row.client_no, 'serial.client.delete', user, {
            client_no: row.client_no, name: row.name, status: row.status,
            branch_id: row.branch_id, unbound_devices: links.map((l) => ({
                device_no: l.device_no, instance_id: l.instance_id, port_name: l.port_name
            }))
        }, null, ctx);
    });
    return {
        client_no: row.client_no,
        deleted: true,
        unbound_devices: links.map((l) => l.device_no)
    };
}

/* ---------------- 查询 ---------------- */

async function listClients(user, query) {
    const db = getCorePool();
    await ensureTables(db);
    const q = query || {};
    const where = [];
    const params = [];
    const sc = scopeConditionFor(user, 'device.view', 'c');
    where.push(sc.sql);
    params.push(...sc.params);
    const st = String(q.status || '').trim();
    if (st) {
        if (CLIENT_STATUSES.indexOf(st) === -1) throw httpError(400, '状态筛选无效');
        where.push('c.status=?');
        params.push(st);
    }
    const kw = trimStr(q.keyword, 80);
    if (kw) {
        where.push('(c.client_no LIKE ? OR c.name LIKE ? OR c.hostname LIKE ? OR c.last_ip LIKE ?)');
        const like = '%' + kw.replace(/[%_]/g, '\\$&') + '%';
        params.push(like, like, like, like);
    }
    const page = Math.max(Number(q.page) || 1, 1);
    const size = Math.min(Math.max(Number(q.size) || 50, 1), 200);
    const [[countRow]] = await db.query(
        `SELECT COUNT(*) AS c FROM device_clients c WHERE ${where.join(' AND ')}`, params
    );
    const [rows] = await db.query(
        `SELECT c.*, br.name AS branch_name, si.name AS site_name, ag.name AS agency_name,
                (SELECT COUNT(*) FROM device_client_serial_instances i WHERE i.client_id=c.id) AS serial_count,
                (SELECT COUNT(*) FROM device_serial_links l WHERE l.client_id=c.id) AS bound_count,
                (SELECT COUNT(*) FROM device_serial_links l WHERE l.client_id=c.id AND l.last_status='connected') AS connected_count
           FROM device_clients c
           LEFT JOIN branches br ON br.id=c.branch_id
           LEFT JOIN sites si ON si.id=c.site_id
           LEFT JOIN agencies ag ON ag.id=c.agency_id
          WHERE ${where.join(' AND ')}
          ORDER BY FIELD(c.status,'pending','enabled','disabled'), c.id DESC
          LIMIT ? OFFSET ?`,
        params.concat([size, (page - 1) * size])
    );
    return {
        items: rows.map(mapClient),
        total: Number(countRow.c) || 0,
        page,
        size
    };
}

function mapInstanceRow(row, online) {
    return {
        id: Number(row.id),
        client_id: Number(row.client_id),
        instance_id: row.instance_id,
        port_name: row.port_name,
        params: parseJsonColumn(row.serial_params_json) || {},
        enabled: Number(row.enabled) === 1,
        local_status: row.local_status || 'unknown',
        local_online: !!online,
        last_error: row.last_error || '',
        connected_at: row.connected_at || null,
        reconnects: Number(row.reconnects) || 0,
        frames_received: Number(row.frames_received) || 0,
        bytes_received: Number(row.bytes_received) || 0,
        buffer_count: Number(row.buffer_count) || 0,
        last_data_at: row.last_data_at || null,
        last_reported_at: row.last_reported_at || null,
        runtime: parseJsonColumn(row.runtime_json) || null,
        created_at: row.created_at || null,
        updated_at: row.updated_at || null
    };
}

function mapBindingRow(row) {
    return {
        id: Number(row.id),
        device_id: Number(row.device_id),
        device_no: row.device_no,
        device_name: row.device_name || row.device_no,
        device_status: row.device_status || '',
        access_protocol: row.access_protocol || '',
        branch_id: row.branch_id == null ? null : Number(row.branch_id),
        site_id: row.site_id == null ? null : Number(row.site_id),
        agency_id: row.agency_id == null ? null : Number(row.agency_id),
        client_id: row.client_id == null ? null : Number(row.client_id),
        client_no: row.client_no || '',
        client_name: row.client_name || '',
        client_status: row.client_status || '',
        mode: row.client_id == null ? 'server' : 'client',
        instance_id: row.instance_id || '',
        port_name: row.port_name,
        params: parseJsonColumn(row.instance_params_json) || parseJsonColumn(row.serial_params_json) || {},
        enabled: Number(row.enabled) === 1,
        last_status: row.last_status || 'unknown',
        last_error: row.last_error || '',
        last_connected_at: row.last_connected_at || null,
        last_seen_at: row.last_seen_at || null,
        last_data_at: row.last_data_at || null,
        runtime: parseJsonColumn(row.runtime_json) || null,
        scene: row.scene || '',
        job_type: row.job_type || '',
        parser: row.parser_id == null ? null : {
            parser_id: Number(row.parser_id),
            parser_key: row.parser_key || '',
            version: row.parser_version == null ? null : Number(row.parser_version),
            format: row.parser_format || 'json',
            status: row.parser_status || ''
        },
        created_by: row.created_by || '',
        updated_at: row.updated_at || null
    };
}

async function getClientDetail(user, clientNo) {
    const db = getCorePool();
    await ensureTables(db);
    const row = await requireClientForUser(db, user, 'device.view', clientNo);
    const [counts] = await db.query(
        `SELECT
            (SELECT COUNT(*) FROM device_client_serial_instances i WHERE i.client_id=?) AS serial_count,
            (SELECT COUNT(*) FROM device_serial_links l WHERE l.client_id=?) AS bound_count,
            (SELECT COUNT(*) FROM device_serial_links l WHERE l.client_id=? AND l.last_status='connected') AS connected_count`,
        [Number(row.id), Number(row.id), Number(row.id)]
    );
    const client = mapClient(Object.assign({}, row, counts[0] || {}));
    const [installRows] = await db.query(
        'SELECT * FROM device_client_serial_instances WHERE client_id=? ORDER BY id ASC',
        [Number(row.id)]
    );
    const [credRows] = await db.query(
        `SELECT version, is_active, created_at, rotated_at, revoked_at
           FROM device_client_credentials WHERE client_id=? AND credential_type=?
          ORDER BY version DESC LIMIT 10`,
        [Number(row.id), TOKEN_TYPE]
    );
    const [linkRows] = await db.query(
        `SELECT l.*, d.device_no, d.name AS device_name, d.status AS device_status, d.access_protocol,
                d.branch_id, d.site_id, d.agency_id,
                i.serial_params_json AS instance_params_json,
                b.parser_id, p.parser_key, p.version AS parser_version, p.format AS parser_format, p.status AS parser_status
           FROM device_serial_links l
           JOIN devices d ON d.id=l.device_id
           LEFT JOIN device_client_serial_instances i ON i.client_id=l.client_id AND i.instance_id=l.instance_id
           LEFT JOIN device_parser_bindings b ON b.device_id=d.id AND b.enabled=1
           LEFT JOIN device_parsers p ON p.id=b.parser_id
          WHERE l.client_id=? ORDER BY l.id`,
        [Number(row.id)]
    );
    return {
        client,
        instances: installRows.map((r) => mapInstanceRow(r, false)),
        bindings: linkRows.map(mapBindingRow),
        credentials: credRows.map((r) => ({
            version: Number(r.version),
            is_active: Number(r.is_active) === 1,
            created_at: r.created_at,
            rotated_at: r.rotated_at,
            revoked_at: r.revoked_at
        }))
    };
}

async function listBindings(user, query) {
    const db = getCorePool();
    const q = query || {};
    const where = [];
    const params = [];
    const sc = scopeConditionFor(user, 'device.view', 'd');
    where.push(sc.sql);
    params.push(...sc.params);
    if (q.client_no) {
        where.push('c.client_no=?');
        params.push(trimStr(q.client_no, 64));
    }
    if (q.mode === 'client') where.push('l.client_id IS NOT NULL');
    else if (q.mode === 'server') where.push('l.client_id IS NULL');
    const kw = trimStr(q.keyword, 80);
    if (kw) {
        where.push('(d.device_no LIKE ? OR d.name LIKE ? OR l.port_name LIKE ? OR c.client_no LIKE ? OR c.name LIKE ?)');
        const like = '%' + kw.replace(/[%_]/g, '\\$&') + '%';
        params.push(like, like, like, like, like);
    }
    const page = Math.max(Number(q.page) || 1, 1);
    const size = Math.min(Math.max(Number(q.size) || 100, 1), 300);
    const [[countRow]] = await db.query(
        `SELECT COUNT(*) AS c
           FROM device_serial_links l
           JOIN devices d ON d.id=l.device_id
           LEFT JOIN device_clients c ON c.id=l.client_id
          WHERE ${where.join(' AND ')}`, params
    );
    const [rows] = await db.query(
        `SELECT l.*, d.device_no, d.name AS device_name, d.status AS device_status, d.access_protocol,
                d.branch_id, d.site_id, d.agency_id,
                c.client_no, c.name AS client_name, c.status AS client_status,
                i.serial_params_json AS instance_params_json,
                b.parser_id, p.parser_key, p.version AS parser_version, p.format AS parser_format, p.status AS parser_status
           FROM device_serial_links l
           JOIN devices d ON d.id=l.device_id
           LEFT JOIN device_clients c ON c.id=l.client_id
           LEFT JOIN device_client_serial_instances i ON i.client_id=l.client_id AND i.instance_id=l.instance_id
           LEFT JOIN device_parser_bindings b ON b.device_id=d.id AND b.enabled=1
           LEFT JOIN device_parsers p ON p.id=b.parser_id
          WHERE ${where.join(' AND ')}
          ORDER BY l.id DESC
          LIMIT ? OFFSET ?`,
        params.concat([size, (page - 1) * size])
    );
    return {
        items: rows.map(mapBindingRow),
        total: Number(countRow.c) || 0,
        page,
        size
    };
}

async function listInstances(user, query) {
    const db = getCorePool();
    await ensureTables(db);
    const q = query || {};
    const where = [];
    const params = [];
    const sc = scopeConditionFor(user, 'device.view', 'c');
    where.push(sc.sql);
    params.push(...sc.params);
    if (q.client_no) {
        where.push('c.client_no=?');
        params.push(trimStr(q.client_no, 64));
    }
    const kw = trimStr(q.keyword, 80);
    if (kw) {
        where.push('(i.instance_id LIKE ? OR i.port_name LIKE ? OR c.client_no LIKE ? OR c.name LIKE ? OR d.device_no LIKE ? OR d.name LIKE ?)');
        const like = '%' + kw.replace(/[%_]/g, '\\$&') + '%';
        params.push(like, like, like, like, like, like);
    }
    const page = Math.max(Number(q.page) || 1, 1);
    const size = Math.min(Math.max(Number(q.size) || 100, 1), 300);
    const [[countRow]] = await db.query(
        `SELECT COUNT(*) AS c
           FROM device_client_serial_instances i
           JOIN device_clients c ON c.id=i.client_id
           LEFT JOIN device_serial_links l ON l.client_id=i.client_id AND l.instance_id=i.instance_id
           LEFT JOIN devices d ON d.id=l.device_id
          WHERE ${where.join(' AND ')}`, params
    );
    const [rows] = await db.query(
        `SELECT i.*, c.client_no, c.name AS client_name, c.status AS client_status,
                c.branch_id, c.site_id, c.agency_id,
                l.id AS binding_id, l.device_id, l.enabled AS binding_enabled,
                l.last_status AS binding_status, l.last_error AS binding_error,
                l.last_data_at AS binding_last_data_at, l.scene, l.job_type,
                d.device_no, d.name AS device_name, d.status AS device_status
           FROM device_client_serial_instances i
           JOIN device_clients c ON c.id=i.client_id
           LEFT JOIN device_serial_links l ON l.client_id=i.client_id AND l.instance_id=i.instance_id
           LEFT JOIN devices d ON d.id=l.device_id
          WHERE ${where.join(' AND ')}
          ORDER BY i.client_id ASC, i.id ASC
          LIMIT ? OFFSET ?`,
        params.concat([size, (page - 1) * size])
    );
    const items = rows.map((r) => Object.assign(mapInstanceRow(r, false), {
        client_no: r.client_no,
        client_name: r.client_name || '',
        client_status: r.client_status || '',
        client_org: {
            branch_id: r.branch_id == null ? null : Number(r.branch_id),
            site_id: r.site_id == null ? null : Number(r.site_id),
            agency_id: r.agency_id == null ? null : Number(r.agency_id)
        },
        binding: r.binding_id == null ? null : {
            binding_id: Number(r.binding_id),
            device_id: Number(r.device_id),
            device_no: r.device_no,
            device_name: r.device_name || r.device_no,
            device_status: r.device_status || '',
            enabled: Number(r.binding_enabled) === 1,
            last_status: r.binding_status || '',
            last_error: r.binding_error || '',
            last_data_at: r.binding_last_data_at || null,
            scene: r.scene || '',
            job_type: r.job_type || ''
        }
    }));
    return { items, total: Number(countRow.c) || 0, page, size };
}

async function listClientLogs(user, clientNo, query) {
    const db = getCorePool();
    await ensureTables(db);
    const row = await requireClientForUser(db, user, 'device.data.view', clientNo);
    const q = query || {};
    const where = ['client_id=?'];
    const params = [Number(row.id)];
    if (q.instance_id) {
        where.push('instance_id=?');
        params.push(trimStr(q.instance_id, 64));
    }
    if (q.device_no) {
        where.push('device_no=?');
        params.push(trimStr(q.device_no, 100));
    }
    if (q.status) {
        where.push('status=?');
        params.push(trimStr(q.status, 32));
    }
    const page = Math.max(Number(q.page) || 1, 1);
    const size = Math.min(Math.max(Number(q.size) || 20, 1), 100);
    const [[countRow]] = await db.query(
        `SELECT COUNT(*) AS c FROM device_serial_logs WHERE ${where.join(' AND ')}`, params
    );
    const [rows] = await db.query(
        `SELECT id, device_id, device_no, client_id, instance_id, port_name, sequence_id,
                direction, protocol_type, raw_hex, raw_text, byte_length, raw_truncated,
                status, reason, parser_id, points_inserted, measurement_at, collected_at, created_at
           FROM device_serial_logs
          WHERE ${where.join(' AND ')}
          ORDER BY id DESC LIMIT ? OFFSET ?`,
        params.concat([size, (page - 1) * size])
    );
    const items = rows.map((r) => ({
        id: Number(r.id),
        device_no: r.device_no,
        client_id: r.client_id == null ? null : Number(r.client_id),
        instance_id: r.instance_id || '',
        port_name: r.port_name,
        sequence_id: r.sequence_id || '',
        direction: r.direction,
        protocol_type: r.protocol_type || '',
        raw_hex: r.raw_hex || '',
        raw_text: r.raw_text || '',
        byte_length: Number(r.byte_length) || 0,
        raw_truncated: Number(r.raw_truncated) === 1,
        status: r.status || '',
        reason: r.reason || '',
        parser_id: r.parser_id == null ? null : Number(r.parser_id),
        points_inserted: Number(r.points_inserted) || 0,
        measurement_at: r.measurement_at || null,
        collected_at: r.collected_at || null,
        created_at: r.created_at
    }));
    return { client_no: row.client_no, items, total: Number(countRow.c) || 0, page, size };
}

/* ---------------- 串口实例上报 ---------------- */

function sanitizeRuntime(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const allowed = ['port_info', 'last_frame_size', 'last_frame_at', 'write_timeout_ms', 'open_attempts', 'hotplug_events', 'pending_frames'];
    const out = {};
    let size = 0;
    for (const key of allowed) {
        if (raw[key] === undefined) continue;
        const v = raw[key];
        if (v == null || ['string', 'number', 'boolean'].indexOf(typeof v) !== -1) {
            out[key] = typeof v === 'string' ? v.slice(0, 128) : v;
        } else if (typeof v === 'object' && JSON.stringify(v).length <= 1024) {
            out[key] = v;
        }
        size += 1;
        if (size >= allowed.length) break;
    }
    return Object.keys(out).length ? out : null;
}

function platformForClient(client) {
    return String(client && client.os || '').toLowerCase() === 'linux' ? 'linux' : 'win32';
}

async function upsertInstances(db, client, instancesInput, meta) {
    const list = Array.isArray(instancesInput) ? instancesInput : [];
    if (list.length > MAX_INSTANCES) throw httpError(400, '串口实例数量超过上限（' + MAX_INSTANCES + '）');
    const accepted = [];
    const errors = [];
    const pf = platformForClient(client);
    for (const raw of list) {
        const inst = raw && typeof raw === 'object' ? raw : {};
        const instanceId = trimStr(inst.instance_id, 64);
        if (!CLIENT_ID_RE.test(instanceId)) {
            errors.push({ instance_id: instanceId, message: 'instance_id 无效' });
            continue;
        }
        const portRaw = trimStr(inst.port_name, 128);
        const pc = platform.validatePortName(portRaw, pf);
        if (!pc.ok) {
            errors.push({ instance_id: instanceId, message: 'port_name 无效：' + pc.message });
            continue;
        }
        const paramsInput = inst.params && typeof inst.params === 'object' ? inst.params
            : (inst.serial_params && typeof inst.serial_params === 'object' ? inst.serial_params : {});
        const vp = platform.validateParams(paramsInput, { base: platform.DEFAULT_PARAMS });
        if (!vp.ok) {
            errors.push({ instance_id: instanceId, message: '串口参数无效：' + vp.errors.join('；') });
            continue;
        }
        const enabled = boolOf(inst.enabled, true);
        if (enabled === null) {
            errors.push({ instance_id: instanceId, message: 'enabled 无效' });
            continue;
        }
        const localStatus = trimStr(inst.status || inst.local_status, 32) || 'unknown';
        const lastError = trimStr(inst.last_error || inst.error, 255);
        const connectedAt = isoOrNull(inst.connected_at);
        const lastDataAt = isoOrNull(inst.last_data_at);
        const stats = Object.assign({}, inst.stats && typeof inst.stats === 'object' ? inst.stats : {}, inst);
        const reconnects = Math.max(0, Math.min(Number(stats.reconnects) || 0, 2147483647));
        const frames = Math.max(0, Math.min(Number(stats.frames_received) || 0, 9007199254740991));
        const bytes = Math.max(0, Math.min(Number(stats.bytes_received) || 0, 9007199254740991));
        const bufferCount = Math.max(0, Math.min(Number(stats.buffer_count) || 0, 2147483647));
        const runtime = sanitizeRuntime(inst.runtime);
        await db.query(
            `INSERT INTO device_client_serial_instances
                (client_id, instance_id, port_name, serial_params_json, enabled, local_status,
                 last_error, connected_at, reconnects, frames_received, bytes_received, buffer_count,
                 last_data_at, last_reported_at, runtime_json)
             VALUES (?,?,?,CAST(? AS JSON),?,?,?,?,?,?,?,?,?,NOW(),CAST(? AS JSON))
             ON DUPLICATE KEY UPDATE
                port_name=VALUES(port_name), serial_params_json=VALUES(serial_params_json),
                enabled=VALUES(enabled), local_status=VALUES(local_status), last_error=VALUES(last_error),
                connected_at=VALUES(connected_at), reconnects=VALUES(reconnects),
                frames_received=VALUES(frames_received), bytes_received=VALUES(bytes_received),
                buffer_count=VALUES(buffer_count), last_data_at=VALUES(last_data_at),
                last_reported_at=NOW(), runtime_json=VALUES(runtime_json)`,
            [
                Number(client.id), instanceId, pc.port_name, JSON.stringify(vp.params), enabled ? 1 : 0,
                localStatus, lastError || null, dbTime(connectedAt), reconnects, frames, bytes, bufferCount,
                dbTime(lastDataAt), runtime ? JSON.stringify(runtime) : null
            ]
        );
        await db.query(
            `UPDATE device_serial_links
                SET port_name=?, last_status=?, last_error=?,
                    last_connected_at=COALESCE(?, last_connected_at),
                    last_seen_at=NOW(),
                    last_data_at=COALESCE(?, last_data_at),
                    runtime_json=CAST(? AS JSON)
              WHERE client_id=? AND instance_id=?`,
            [
                pc.port_name, localStatus, lastError || null, dbTime(connectedAt), dbTime(lastDataAt),
                runtime ? JSON.stringify(runtime) : null, Number(client.id), instanceId
            ]
        );
        accepted.push({ instance_id: instanceId, port_name: pc.port_name, params: vp.params });
    }
    if (meta) await touchClient(db, client, meta);
    return { accepted: accepted.length, accepted_items: accepted, errors };
}

/* ---------------- 设备绑定与配置 ---------------- */

async function parserOfDevice(db, deviceId) {
    const [rows] = await db.query(
        `SELECT p.id, p.parser_key, p.version, p.format, p.status, p.schema_json, p.mapping_json
           FROM device_parser_bindings b
           JOIN device_parsers p ON p.id=b.parser_id
          WHERE b.device_id=? AND b.enabled=1 LIMIT 1`,
        [Number(deviceId) || 0]
    );
    return rows[0] || null;
}

function clientFrameConfigOf(format, schema) {
    const fmt = String(format || 'json');
    const s = schema && typeof schema === 'object' ? schema : {};
    if (fmt === 'nmea') {
        return { mode: 'delimiter', delimiter: '\n', max_frame_bytes: 1024 };
    }
    if (fmt === 'serial') return serialParse.frameConfigOf({ format: 'serial', schema: s });
    if (s.serial && typeof s.serial === 'object') {
        return serialParse.normalizeFrameConfig(s.serial);
    }
    if (s.frame && typeof s.frame === 'object') {
        return serialParse.normalizeFrameConfig(s.frame);
    }
    return { mode: 'json_stream', max_frame_bytes: 4096 };
}

function clientProtocolTypeOf(format, schema) {
    const fmt = String(format || 'json');
    if (fmt === 'nmea') return 'nmea';
    if (fmt === 'json') return 'json';
    const pf = schema && typeof schema === 'object' ? String(schema.payload_format || 'binary') : 'binary';
    return pf === 'text' ? 'text' : 'binary';
}

function configVersionOf(instances) {
    return crypto.createHash('sha256').update(JSON.stringify(instances)).digest('hex').slice(0, 16);
}

async function clientConfig(db, client) {
    const gs = await serialStore.globalSettings();
    const [rows] = await db.query(
        `SELECT l.id, l.device_id, l.instance_id, l.enabled, l.scene, l.job_type, l.port_name,
                l.serial_params_json AS link_params_json, l.updated_at AS link_updated_at,
                d.device_no, d.name AS device_name, d.status AS device_status, d.access_protocol,
                d.branch_id, d.site_id, d.agency_id,
                i.port_name AS inst_port, i.serial_params_json AS inst_params_json, i.enabled AS inst_enabled,
                b.parser_id, p.id AS p_id, p.parser_key, p.version AS parser_version,
                p.format AS parser_format, p.status AS parser_status, p.schema_json, p.mapping_json
           FROM device_serial_links l
           JOIN devices d ON d.id=l.device_id
           LEFT JOIN device_client_serial_instances i ON i.client_id=l.client_id AND i.instance_id=l.instance_id
           LEFT JOIN device_parser_bindings b ON b.device_id=d.id AND b.enabled=1
           LEFT JOIN device_parsers p ON p.id=b.parser_id
          WHERE l.client_id=?
          ORDER BY l.id`,
        [Number(client.id)]
    );
    const instances = rows.map((r) => {
        const schema = parseJsonColumn(r.schema_json) || {};
        const format = r.parser_format || 'json';
        const parserActive = r.p_id != null && String(r.parser_status || '') === 'active';
        const orgMatch = Number(client.branch_id) === Number(r.branch_id)
            && Number(client.site_id || 0) === Number(r.site_id || 0)
            && Number(client.agency_id || 0) === Number(r.agency_id || 0);
        const enabled = !!gs.enabled && Number(r.enabled) === 1 && Number(r.inst_enabled) === 1
            && String(r.device_status || '') === 'enabled'
            && String(r.access_protocol || '') === 'rs232' && orgMatch && parserActive;
        const instParams = parseJsonColumn(r.inst_params_json);
        const linkParams = parseJsonColumn(r.link_params_json);
        const vp = platform.validateParams(instParams || linkParams || {}, { base: platform.DEFAULT_PARAMS });
        return {
            binding_id: Number(r.id),
            instance_id: String(r.instance_id || '') || undefined,
            port_name: r.inst_port || r.port_name,
            device_no: r.device_no,
            device_name: r.device_name || r.device_no,
            org: {
                branch_id: r.branch_id == null ? null : Number(r.branch_id),
                site_id: r.site_id == null ? null : Number(r.site_id),
                agency_id: r.agency_id == null ? null : Number(r.agency_id)
            },
            enabled,
            ingest_ready: !!(parserActive && orgMatch),
            scene: r.scene || '',
            job_type: r.job_type || '',
            params: vp.ok ? vp.params : (instParams || linkParams || platform.DEFAULT_PARAMS),
            parser: r.p_id == null ? null : {
                parser_id: Number(r.p_id),
                parser_key: r.parser_key || '',
                version: Number(r.parser_version) || 1,
                format,
                status: r.parser_status || '',
                frame: clientFrameConfigOf(format, schema),
                sentence_types: format === 'nmea' && Array.isArray(schema.sentence_types)
                    ? schema.sentence_types : undefined
            },
            protocol_type: clientProtocolTypeOf(format, schema),
            updated_at: r.link_updated_at || null
        };
    }).filter((x) => x.instance_id);
    const version = configVersionOf(instances);
    return {
        client_no: client.client_no,
        generated_at: new Date().toISOString(),
        service_enabled: !!gs.enabled,
        config_version: version,
        serial_instances: instances
    };
}

async function bindInstance(user, body, ctx) {
    const db = getCorePool();
    await ensureTables(db);
    const b = body || {};
    const clientNo = trimStr(b.client_no, 64);
    const instanceId = trimStr(b.instance_id, 64);
    const deviceNo = trimStr(b.device_no, 100);
    if (!clientNo || !instanceId || !deviceNo) throw httpError(400, '请提供 client_no、instance_id 与 device_no');
    const client = await getClientRow(db, clientNo);
    if (!client) throw httpError(404, '客户端不存在');
    if (client.status !== 'enabled') throw httpError(409, '客户端未审核启用，不能绑定串口实例');
    if (!canAccessClient(user, 'device.manage', client)) throw httpError(403, '无权管理该客户端');
    const [devRows] = await db.query(
        `SELECT id, device_no, name, device_type, access_protocol, status,
                branch_id, site_id, agency_id, is_shared
           FROM devices WHERE device_no=? LIMIT 1`,
        [deviceNo]
    );
    if (!devRows.length) throw httpError(404, '正式设备不存在');
    const device = devRows[0];
    if (String(device.access_protocol || '') !== 'rs232') throw httpError(400, '仅接入协议为 RS232 的正式设备可绑定串口实例');
    if (String(device.status || '') === 'retired') throw httpError(409, '已退役设备不可绑定串口实例');
    if (!scope.deviceInScope(user, 'device.manage', device, permissions)) throw httpError(403, '超出正式设备管理范围');
    const clientOrg = {
        branch_id: Number(client.branch_id) || 0,
        site_id: Number(client.site_id) || 0,
        agency_id: Number(client.agency_id) || 0
    };
    const deviceOrg = {
        branch_id: Number(device.branch_id) || 0,
        site_id: Number(device.site_id) || 0,
        agency_id: Number(device.agency_id) || 0
    };
    if (clientOrg.branch_id !== deviceOrg.branch_id
        || clientOrg.site_id !== deviceOrg.site_id
        || clientOrg.agency_id !== deviceOrg.agency_id) {
        throw httpError(409, '客户端组织范围与正式设备组织范围不一致，拒绝绑定');
    }
    const [instRows] = await db.query(
        `SELECT * FROM device_client_serial_instances WHERE client_id=? AND instance_id=? LIMIT 1`,
        [Number(client.id), instanceId]
    );
    if (!instRows.length) throw httpError(404, '客户端串口实例未上报，请先让客户端连接并上报本地串口配置');
    const inst = instRows[0];
    const parser = await parserOfDevice(db, device.id);
    if (!parser || String(parser.status) !== 'active') {
        throw httpError(409, '请先为正式设备绑定已生效（active）的解析模板');
    }
    const enabled = boolOf(b.enabled, true);
    if (enabled === null) throw httpError(400, '启用状态无效');
    const scene = trimStr(b.scene, 64);
    const jobType = trimStr(b.job_type, 64);

    const [existingRows] = await db.query(
        `SELECT * FROM device_serial_links WHERE device_id=? LIMIT 1`,
        [Number(device.id)]
    );
    const existing = existingRows[0] || null;
    if (existing) {
        if (existing.client_id == null) {
            throw httpError(409, '该设备已绑定服务端原生串口，请先解除后再绑定现场客户端串口');
        }
        if (Number(existing.client_id) !== Number(client.id) || existing.instance_id !== instanceId) {
            throw httpError(409, '该设备已绑定其他客户端/串口实例，请先解除原绑定');
        }
    }
    const [sameInst] = await db.query(
        `SELECT l.id, d.device_no FROM device_serial_links l JOIN devices d ON d.id=l.device_id
          WHERE l.client_id=? AND l.instance_id=? AND l.device_id<>? LIMIT 1`,
        [Number(client.id), instanceId, Number(device.id)]
    );
    if (sameInst.length) {
        throw httpError(409, '该串口实例已绑定设备 ' + sameInst[0].device_no + '，请先解除原绑定');
    }
    const params = parseJsonColumn(inst.serial_params_json) || platform.DEFAULT_PARAMS;
    const actor = user && user.username ? String(user.username).slice(0, 64) : null;
    const before = existing ? {
        client_no: existing.client_id == null ? '' : client.client_no,
        instance_id: existing.instance_id || '',
        port_name: existing.port_name, enabled: Number(existing.enabled) === 1,
        scene: existing.scene || '', job_type: existing.job_type || ''
    } : null;
    const after = {
        client_no: client.client_no, instance_id: instanceId, port_name: inst.port_name,
        device_no: device.device_no, enabled, scene, job_type: jobType,
        params, parser: { parser_id: Number(parser.id), parser_key: parser.parser_key, version: Number(parser.version), format: parser.format },
        org: deviceOrg
    };
    let bindingId = existing ? Number(existing.id) : 0;
    await withTransaction(async (conn) => {
        if (existing) {
            await conn.query(
                `UPDATE device_serial_links
                    SET port_name=?, serial_params_json=CAST(? AS JSON), enabled=?, scene=?, job_type=?,
                        last_status=?, last_error=?, updated_by=?
                  WHERE id=?`,
                [inst.port_name, JSON.stringify(params), enabled ? 1 : 0, scene, jobType,
                    inst.local_status || 'unknown', inst.last_error || null, actor, Number(existing.id)]
            );
        } else {
            const [res] = await conn.query(
                `INSERT INTO device_serial_links
                    (device_id, client_id, instance_id, port_name, serial_params_json, enabled,
                     last_status, last_error, last_connected_at, last_seen_at, last_data_at, scene, job_type,
                     created_by, updated_by)
                 VALUES (?,?,?,?,CAST(? AS JSON),?,?,?,?,?,?,?,?,?,?)`,
                [
                    Number(device.id), Number(client.id), instanceId, inst.port_name,
                    JSON.stringify(params), enabled ? 1 : 0, inst.local_status || 'unknown',
                    inst.last_error || null, inst.connected_at || null, inst.last_reported_at || null,
                    inst.last_data_at || null, scene, jobType, actor, actor
                ]
            );
            bindingId = Number(res.insertId);
        }
        await audit.writeAudit(conn, {
            deviceNo: device.device_no,
            action: existing ? 'serial.update' : 'serial.bind',
            actor: user,
            before,
            after,
            ctx
        });
    });
    return {
        binding: await getBindingByDeviceNo(db, device.device_no),
        message: '串口实例绑定成功'
    };
}

async function getBindingByDeviceNo(db, deviceNo) {
    const [rows] = await db.query(
        `SELECT l.*, d.device_no, d.name AS device_name, d.status AS device_status, d.access_protocol,
                d.branch_id, d.site_id, d.agency_id,
                c.client_no, c.name AS client_name, c.status AS client_status,
                i.serial_params_json AS instance_params_json,
                b.parser_id, p.parser_key, p.version AS parser_version, p.format AS parser_format, p.status AS parser_status
           FROM device_serial_links l
           JOIN devices d ON d.id=l.device_id
           LEFT JOIN device_clients c ON c.id=l.client_id
           LEFT JOIN device_client_serial_instances i ON i.client_id=l.client_id AND i.instance_id=l.instance_id
           LEFT JOIN device_parser_bindings b ON b.device_id=d.id AND b.enabled=1
           LEFT JOIN device_parsers p ON p.id=b.parser_id
          WHERE d.device_no=? LIMIT 1`,
        [trimStr(deviceNo, 100)]
    );
    return rows.length ? mapBindingRow(rows[0]) : null;
}

async function clientNoForDevice(deviceNo) {
    const db = getCorePool();
    try {
        const [rows] = await db.query(
            `SELECT c.client_no
               FROM device_serial_links l
               JOIN devices d ON d.id=l.device_id
               JOIN device_clients c ON c.id=l.client_id
              WHERE d.device_no=? LIMIT 1`,
            [trimStr(deviceNo, 100)]
        );
        return rows.length ? rows[0].client_no : '';
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return '';
        throw err;
    }
}

async function pushConfigForDevice(deviceNo) {
    const clientNo = await clientNoForDevice(deviceNo);
    if (!clientNo) return { pushed: false, online: false, reason: 'not_client_binding' };
    const serialWs = require('./serialWs');
    return serialWs.pushConfig(clientNo);
}

async function summary() {
    const db = getCorePool();
    let rows = [];
    try {
        const [list] = await db.query(
            `SELECT status, COUNT(*) AS c, MAX(last_seen_at) AS last_seen_at
               FROM device_clients GROUP BY status`
        );
        rows = list || [];
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
    const out = { pending: 0, enabled: 0, disabled: 0, total: 0, last_seen_at: null };
    rows.forEach((r) => {
        const n = Number(r.c) || 0;
        if (out[r.status] !== undefined) out[r.status] = n;
        out.total += n;
        if (r.last_seen_at && (!out.last_seen_at || new Date(r.last_seen_at) > new Date(out.last_seen_at))) {
            out.last_seen_at = r.last_seen_at;
        }
    });
    let links = [];
    try {
        const [list] = await db.query(
            `SELECT SUM(client_id IS NOT NULL) AS client_bound,
                    SUM(client_id IS NOT NULL AND last_status='connected') AS client_connected,
                    SUM(client_id IS NULL) AS server_bound
               FROM device_serial_links`
        );
        links = list || [];
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
    out.client_bound = Number(links[0] && links[0].client_bound) || 0;
    out.client_connected = Number(links[0] && links[0].client_connected) || 0;
    out.server_bound = Number(links[0] && links[0].server_bound) || 0;
    return out;
}

module.exports = {
    CLIENT_STATUSES,
    OS_VALUES,
    httpError,
    ensureTables,
    registerClient,
    getClientForAuth,
    getClientByNo: getClientRow,
    touchClient,
    rotateToken,
    updateClient,
    deleteClient,
    listClients,
    getClientDetail,
    listBindings,
    listInstances,
    listClientLogs,
    upsertInstances,
    clientConfig,
    clientFrameConfigOf,
    clientProtocolTypeOf,
    configVersionOf,
    parserOfDevice,
    bindInstance,
    getBindingByDeviceNo,
    clientNoForDevice,
    pushConfigForDevice,
    summary,
    canAccessClient,
    _private: { mapClient, mapInstanceRow, mapBindingRow, sanitizeRuntime, resolveOrgInput, scopeConditionFor }
};
