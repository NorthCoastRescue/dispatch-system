/**
 * 设备 JSON 解析模板管理、设备绑定与标准化数据入库（阶段三）。
 *
 * - 复用 device_parsers / device_parser_bindings / device_data_points；
 * - 模板按 branch_id/site_id/agency_id 三级组织范围隔离（0/0/0=全局）；
 * - 声明式解析复用 ./parser.js，不执行脚本；
 * - 模板生命周期与绑定/解绑写 device_admin_logs；解析失败只计数与脱敏日志，不写伪造数据。
 */
'use strict';

const { getCorePool, withTransaction } = require('../../_shared/db');
const permissions = require('../../_shared/permissions');
const { isSystemScope, deviceInScope } = require('./scope');
const audit = require('./audit');
const parser = require('./parser');
const store = require('./store');
const sharedPositionStore = require('../../_shared/positionStore');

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

function toNonNegInt(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function isGlobalOrg(row) {
    return toNonNegInt(row && row.branch_id) === 0
        && toNonNegInt(row && row.site_id) === 0
        && toNonNegInt(row && row.agency_id) === 0;
}

function parseJsonColumn(value) {
    if (value == null) return null;
    if (typeof value === 'string') {
        try { return JSON.parse(value); } catch (_) { return null; }
    }
    return value;
}

function parserTemplateOf(row) {
    return {
        format: (row && row.format) || 'json',
        schema: parseJsonColumn(row && row.schema_json) || {},
        mapping: parseJsonColumn(row && row.mapping_json) || {}
    };
}

function parserFormat(v) {
    const f = String(v == null || v === '' ? 'json' : v);
    return ['json', 'serial', 'nmea'].indexOf(f) !== -1 ? f : '';
}

function mapParser(row, full) {
    if (!row) return null;
    const out = {
        id: Number(row.id),
        parser_key: row.parser_key,
        version: Number(row.version) || 1,
        name: row.name || '',
        description: row.description || '',
        format: row.format || 'json',
        status: row.status,
        checksum: row.checksum || '',
        branch_id: Number(row.branch_id) || 0,
        site_id: Number(row.site_id) || 0,
        agency_id: Number(row.agency_id) || 0,
        branch_name: row.branch_name || '',
        site_name: row.site_name || '',
        agency_name: row.agency_name || '',
        created_by: row.created_by || '',
        created_at: row.created_at || null,
        updated_at: row.updated_at || null,
        published_at: row.published_at || null,
        disabled_at: row.disabled_at || null
    };
    if (full) {
        out.schema_json = parseJsonColumn(row.schema_json);
        out.mapping_json = parseJsonColumn(row.mapping_json);
    }
    return out;
}

const PARSER_SELECT = `
    SELECT p.*, br.name AS branch_name, si.name AS site_name, ag.name AS agency_name
      FROM device_parsers p
      LEFT JOIN branches br ON br.id=p.branch_id
      LEFT JOIN sites si ON si.id=p.site_id
      LEFT JOIN agencies ag ON ag.id=p.agency_id
`;

const BINDING_SELECT = `
    SELECT b.id AS binding_id, b.device_id AS binding_device_id, b.parser_id,
           b.enabled AS binding_enabled, b.created_by AS binding_created_by, b.created_at AS binding_created_at,
           p.id, p.parser_key, p.version, p.name, p.description, p.format, p.status, p.checksum,
           p.branch_id, p.site_id, p.agency_id, p.created_by, p.created_at, p.updated_at, p.published_at,
           p.schema_json, p.mapping_json, br.name AS branch_name, si.name AS site_name, ag.name AS agency_name
      FROM device_parser_bindings b
      JOIN device_parsers p ON p.id=b.parser_id
      LEFT JOIN branches br ON br.id=p.branch_id
      LEFT JOIN sites si ON si.id=p.site_id
      LEFT JOIN agencies ag ON ag.id=p.agency_id
`;

function mapBindingRow(row) {
    if (!row) return null;
    const out = mapParser(row, false);
    out.binding_id = Number(row.binding_id);
    out.binding_enabled = Number(row.binding_enabled) === 1;
    out.binding_created_by = row.binding_created_by || '';
    out.binding_created_at = row.binding_created_at || null;
    return out;
}

/* ---------------- 组织与权限 ---------------- */

function orgParams(body) {
    return {
        branchId: toNonNegInt(body && body.branch_id),
        siteId: toNonNegInt(body && body.site_id),
        agencyId: toNonNegInt(body && body.agency_id)
    };
}

async function validateOrg(db, org) {
    const b = org.branchId;
    const s = org.siteId;
    const a = org.agencyId;
    if ((s || a) && !b) throw httpError(400, '选择站点或单位时必须选择分局');
    if (a && !s) throw httpError(400, '选择单位时必须选择站点');
    if (!b) return { branchId: 0, siteId: 0, agencyId: 0 };
    const [branches] = await db.query('SELECT id FROM branches WHERE id=? LIMIT 1', [b]);
    if (!branches.length) throw httpError(400, '分局不存在');
    if (s) {
        const [sites] = await db.query('SELECT id FROM sites WHERE id=? AND branch_id=? LIMIT 1', [s, b]);
        if (!sites.length) throw httpError(400, '站点不属于该分局');
    }
    if (a) {
        const [agencies] = await db.query('SELECT id FROM agencies WHERE id=? AND site_id=? LIMIT 1', [a, s]);
        if (!agencies.length) throw httpError(400, '单位不属于该站点');
    }
    return { branchId: b, siteId: s, agencyId: a };
}

function requireManageOrg(user, org) {
    if (!org.branchId) {
        if (!isSystemScope(permissions.allowedScopes(user, 'device.parser.manage'))) {
            throw httpError(403, '全局模板仅系统级设备管理员可维护');
        }
        return;
    }
    if (!permissions.hasPermissionIn(user, 'device.parser.manage', org.branchId, org.agencyId || 0, org.siteId || 0)) {
        throw httpError(403, '超出解析模板管理组织范围');
    }
}

function canReadParser(user, row) {
    if (!row) return false;
    if (isSystemScope(permissions.allowedScopes(user, 'device.parser.manage'))) return true;
    if (isGlobalOrg(row)) return true;
    const scope = permissions.allowedScopes(user, 'device.parser.manage');
    return permissions.scopeAllows(scope, Number(row.branch_id) || 0, Number(row.site_id) || 0, Number(row.agency_id) || 0);
}

function canManageParser(user, row) {
    if (!row) return false;
    if (isSystemScope(permissions.allowedScopes(user, 'device.parser.manage'))) return true;
    if (isGlobalOrg(row)) return false;
    return permissions.hasPermissionIn(
        user, 'device.parser.manage',
        Number(row.branch_id) || 0, Number(row.agency_id) || 0, Number(row.site_id) || 0
    );
}

function requireReadParser(user, row) {
    if (!canReadParser(user, row)) throw httpError(403, '无权访问该解析模板');
}

function requireManageParser(user, row) {
    if (!canManageParser(user, row)) throw httpError(403, '无权维护该解析模板');
}

function templateAppliesToDevice(row, device) {
    if (isGlobalOrg(row)) return true;
    if (!device || Number(device.is_shared) === 1 || !device.branch_id) return false;
    if (Number(device.branch_id) !== Number(row.branch_id)) return false;
    if (Number(row.site_id) > 0 && Number(device.site_id) !== Number(row.site_id)) return false;
    if (Number(row.agency_id) > 0 && Number(device.agency_id) !== Number(row.agency_id)) return false;
    return true;
}

function parserScopeSql(user) {
    const scope = permissions.allowedScopes(user, 'device.parser.manage');
    if (isSystemScope(scope)) return { sql: '1=1', params: [] };
    const cond = permissions.scopeCondition(scope, {
        branch: 'p.branch_id', site: 'p.site_id', agency: 'p.agency_id'
    });
    return {
        sql: '((p.branch_id=0 AND p.site_id=0 AND p.agency_id=0) OR ' + cond.sql + ')',
        params: cond.params
    };
}

async function findDeviceRow(db, deviceNo) {
    const [rows] = await db.query(
        `SELECT id, device_no, name, device_type, status, branch_id, site_id, agency_id, is_shared, access_protocol
           FROM devices WHERE device_no=? LIMIT 1`,
        [String(deviceNo || '').slice(0, 100)]
    );
    return rows[0] || null;
}

async function requireDeviceForCode(user, code, deviceNo) {
    const db = getCorePool();
    const row = await findDeviceRow(db, deviceNo);
    if (!row) throw httpError(404, '设备不存在');
    if (!deviceInScope(user, code, row, permissions)) throw httpError(403, '超出设备组织范围');
    if (code === 'device.parser.manage' && Number(row.is_shared) === 1
        && !isSystemScope(permissions.allowedScopes(user, code))) {
        throw httpError(403, '共享设备仅系统级管理员可维护');
    }
    return row;
}

async function loadParserRow(db, id) {
    const [rows] = await db.query(`${PARSER_SELECT} WHERE p.id=? LIMIT 1`, [Number(id) || 0]);
    return rows[0] || null;
}

async function loadBindingRow(db, deviceId) {
    const [rows] = await db.query(`${BINDING_SELECT} WHERE b.device_id=? AND b.enabled=1 LIMIT 1`, [Number(deviceId) || 0]);
    return rows[0] || null;
}

async function auditParser(conn, parserKey, action, actor, before, after, ctx) {
    await audit.writeAudit(conn, {
        deviceNo: ('parser:' + String(parserKey || '')).slice(0, 100),
        action,
        actor,
        before,
        after,
        ctx
    });
}

function parserSummary(row) {
    return {
        id: Number(row.id),
        parser_key: row.parser_key,
        version: Number(row.version) || 1,
        name: row.name || '',
        status: row.status,
        branch_id: Number(row.branch_id) || 0,
        site_id: Number(row.site_id) || 0,
        agency_id: Number(row.agency_id) || 0
    };
}

/* ---------------- 模板查询 ---------------- */

async function listParsers(user, query) {
    const db = getCorePool();
    const q = query || {};
    const where = [];
    const params = [];
    const scope = parserScopeSql(user);
    where.push(scope.sql);
    params.push.apply(params, scope.params);

    const key = trimStr(q.parser_key, 64);
    if (key) {
        where.push('p.parser_key=?');
        params.push(key);
    }
    if (['draft', 'active', 'disabled'].indexOf(String(q.status)) !== -1) {
        where.push('p.status=?');
        params.push(String(q.status));
    }

    if (q.for_device) {
        const device = await requireDeviceForCode(user, 'device.parser.manage', String(q.for_device));
        const compat = [];
        if (Number(device.is_shared) === 1 || !device.branch_id) {
            compat.push('(p.branch_id=0 AND p.site_id=0 AND p.agency_id=0)');
        } else {
            let c = '(p.branch_id=0 AND p.site_id=0 AND p.agency_id=0) OR (p.branch_id=?';
            const cp = [Number(device.branch_id)];
            if (device.site_id) { c += ' AND (p.site_id=0 OR p.site_id=?)'; cp.push(Number(device.site_id)); }
            else c += ' AND p.site_id=0';
            if (device.agency_id) { c += ' AND (p.agency_id=0 OR p.agency_id=?)'; cp.push(Number(device.agency_id)); }
            else c += ' AND p.agency_id=0';
            c += ')';
            compat.push('(' + c + ')');
            params.push.apply(params, cp);
        }
        where.push('(' + compat.join(' OR ') + ')');
    }

    const whereSql = where.join(' AND ');
    const page = Math.max(Number(q.page) || 1, 1);
    const size = Math.min(Math.max(Number(q.size) || 20, 1), 100);
    const [[countRow]] = await db.query(
        `SELECT COUNT(*) AS c FROM device_parsers p WHERE ${whereSql}`, params
    );
    const [rows] = await db.query(
        `${PARSER_SELECT} WHERE ${whereSql}
          ORDER BY p.parser_key ASC, p.version DESC, p.id DESC LIMIT ? OFFSET ?`,
        params.concat([size, (page - 1) * size])
    );
    return { items: rows.map((r) => mapParser(r, false)), total: Number(countRow.c) || 0, page, size };
}

async function getParser(user, id) {
    const db = getCorePool();
    const row = await loadParserRow(db, id);
    if (!row) throw httpError(404, '解析模板不存在');
    requireReadParser(user, row);
    const out = mapParser(row, true);
    out.scope_global = isGlobalOrg(row);
    return out;
}

async function listParserOrgOptions(user) {
    const options = await store.orgOptions(user, 'device.parser.manage');
    return Object.assign({ can_global: isSystemScope(permissions.allowedScopes(user, 'device.parser.manage')) }, options);
}

/* ---------------- 模板生命周期 ---------------- */

function validatedOrThrow(schema, mapping, format) {
    const v = parser.validateTemplate(schema, mapping, format);
    if (!v.ok) throw httpError(400, '模板校验失败：' + v.errors.join('；'));
    return v;
}

async function insertParser(conn, opts) {
    await conn.query(
        `INSERT INTO device_parsers
            (branch_id, site_id, agency_id, parser_key, version, name, description, format,
             schema_json, mapping_json, checksum, status, created_by)
         VALUES (?,?,?,?,?,?,?,?,CAST(? AS JSON),CAST(? AS JSON),?,'draft',?)`,
        [
            opts.org.branchId, opts.org.siteId, opts.org.agencyId,
            opts.parserKey, opts.version, opts.name, opts.description || null, opts.format || 'json',
            JSON.stringify(opts.validated.schema), JSON.stringify(opts.validated.mapping),
            opts.validated.checksum, opts.actor
        ]
    );
}

async function createParser(user, body, ctx) {
    const db = getCorePool();
    const b = body || {};
    const parserKey = trimStr(b.parser_key, 64);
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(parserKey)) {
        throw httpError(400, '模板标识必须以字母开头，只允许字母、数字、下划线和短横线（最长 64 位）');
    }
    const name = trimStr(b.name, 128);
    if (!name) throw httpError(400, '模板名称不能为空');
    const description = trimStr(b.description, 255);
    const format = parserFormat(b.format);
    if (!format) throw httpError(400, '模板格式只能是 json、serial 或 nmea');
    const org = await validateOrg(db, orgParams(b));
    requireManageOrg(user, org);
    const validated = validatedOrThrow(
        b.schema_json !== undefined ? b.schema_json : b.schema,
        b.mapping_json !== undefined ? b.mapping_json : b.mapping,
        format
    );
    const actor = user && user.username ? String(user.username).slice(0, 64) : null;
    let newId = 0;
    try {
        await withTransaction(async (conn) => {
            const [existing] = await conn.query(
                `SELECT id FROM device_parsers
                  WHERE branch_id=? AND site_id=? AND agency_id=? AND parser_key=? LIMIT 1`,
                [org.branchId, org.siteId, org.agencyId, parserKey]
            );
            if (existing.length) throw httpError(409, '模板标识在该组织范围内已存在，请使用“新建版本”');
            await insertParser(conn, {
                org, parserKey, version: 1, name, description, format, validated, actor
            });
            const [rows] = await conn.query(
                `SELECT id, parser_key, version, name, status FROM device_parsers
                  WHERE branch_id=? AND site_id=? AND agency_id=? AND parser_key=? AND version=1 LIMIT 1`,
                [org.branchId, org.siteId, org.agencyId, parserKey]
            );
            newId = Number(rows[0].id);
            await auditParser(conn, parserKey, 'parser.create', user, null, {
                parser_id: newId, parser_key: parserKey, version: 1, name, format,
                org: { branch_id: org.branchId, site_id: org.siteId, agency_id: org.agencyId },
                checksum: validated.checksum, status: 'draft'
            }, ctx);
        });
    } catch (err) {
        if (err && err.code === 'ER_DUP_ENTRY') throw httpError(409, '模板版本已存在');
        throw err;
    }
    return getParser(user, newId);
}

async function createVersion(user, id, body, ctx) {
    const db = getCorePool();
    const source = await loadParserRow(db, id);
    if (!source) throw httpError(404, '解析模板不存在');
    requireManageParser(user, source);
    const b = body || {};
    const sourceOrg = {
        branchId: toNonNegInt(source.branch_id),
        siteId: toNonNegInt(source.site_id),
        agencyId: toNonNegInt(source.agency_id)
    };
    const hasOrgOverride = ['branch_id', 'site_id', 'agency_id'].some((k) => Object.prototype.hasOwnProperty.call(b, k));
    const org = hasOrgOverride ? await validateOrg(db, orgParams(b)) : sourceOrg;
    if (hasOrgOverride) requireManageOrg(user, org);
    const name = b.name !== undefined ? trimStr(b.name, 128) : String(source.name || '');
    if (!name) throw httpError(400, '模板名称不能为空');
    const description = b.description !== undefined ? trimStr(b.description, 255) : String(source.description || '');
    const sourceTemplate = parserTemplateOf(source);
    const format = b.format !== undefined ? parserFormat(b.format) : parserFormat(source.format);
    if (!format) throw httpError(400, '模板格式只能是 json 或 serial');
    const validated = validatedOrThrow(
        b.schema_json !== undefined ? b.schema_json : (b.schema !== undefined ? b.schema : sourceTemplate.schema),
        b.mapping_json !== undefined ? b.mapping_json : (b.mapping !== undefined ? b.mapping : sourceTemplate.mapping),
        format
    );
    const actor = user && user.username ? String(user.username).slice(0, 64) : null;
    let newId = 0;
    let newVersion = 0;
    await withTransaction(async (conn) => {
        const [rows] = await conn.query(
            `SELECT COALESCE(MAX(version),0) AS v FROM device_parsers
              WHERE branch_id=? AND site_id=? AND agency_id=? AND parser_key=? FOR UPDATE`,
            [org.branchId, org.siteId, org.agencyId, source.parser_key]
        );
        newVersion = (Number(rows[0] && rows[0].v) || 0) + 1;
        await insertParser(conn, {
            org, parserKey: source.parser_key, version: newVersion, name, description, format, validated, actor
        });
        const [created] = await conn.query(
            `SELECT id FROM device_parsers
              WHERE branch_id=? AND site_id=? AND agency_id=? AND parser_key=? AND version=? LIMIT 1`,
            [org.branchId, org.siteId, org.agencyId, source.parser_key, newVersion]
        );
        newId = Number(created[0].id);
        await auditParser(conn, source.parser_key, 'parser.create', user, null, {
            parser_id: newId, parser_key: source.parser_key, version: newVersion,
            from_version: Number(source.version), format,
            name, org: { branch_id: org.branchId, site_id: org.siteId, agency_id: org.agencyId },
            checksum: validated.checksum, status: 'draft'
        }, ctx);
    });
    return getParser(user, newId);
}

async function updateParser(user, id, body, ctx) {
    const db = getCorePool();
    const row = await loadParserRow(db, id);
    if (!row) throw httpError(404, '解析模板不存在');
    requireManageParser(user, row);
    if (row.status !== 'draft') throw httpError(409, '已发布或已停用版本不可原地修改，请新建版本');
    const b = body || {};
    if (b.parser_key !== undefined && String(b.parser_key) !== String(row.parser_key)) {
        throw httpError(400, '模板标识不可修改');
    }
    const format = b.format !== undefined ? parserFormat(b.format) : parserFormat(row.format);
    if (!format) throw httpError(400, '模板格式只能是 json 或 serial');
    const oldOrg = {
        branchId: toNonNegInt(row.branch_id),
        siteId: toNonNegInt(row.site_id),
        agencyId: toNonNegInt(row.agency_id)
    };
    const hasOrgChange = ['branch_id', 'site_id', 'agency_id'].some((k) => Object.prototype.hasOwnProperty.call(b, k));
    const org = hasOrgChange ? await validateOrg(db, orgParams(b)) : oldOrg;
    if (hasOrgChange) requireManageOrg(user, org);
    const name = b.name !== undefined ? trimStr(b.name, 128) : String(row.name || '');
    if (!name) throw httpError(400, '模板名称不能为空');
    const description = b.description !== undefined ? trimStr(b.description, 255) : String(row.description || '');
    const beforeTemplate = parserTemplateOf(row);
    const validated = validatedOrThrow(
        b.schema_json !== undefined ? b.schema_json : (b.schema !== undefined ? b.schema : beforeTemplate.schema),
        b.mapping_json !== undefined ? b.mapping_json : (b.mapping !== undefined ? b.mapping : beforeTemplate.mapping),
        format
    );
    await withTransaction(async (conn) => {
        await conn.query(
            `UPDATE device_parsers
                SET branch_id=?, site_id=?, agency_id=?, name=?, description=?, format=?,
                    schema_json=CAST(? AS JSON), mapping_json=CAST(? AS JSON), checksum=?
              WHERE id=?`,
            [
                org.branchId, org.siteId, org.agencyId, name, description || null, format,
                JSON.stringify(validated.schema), JSON.stringify(validated.mapping),
                validated.checksum, Number(row.id)
            ]
        );
        await auditParser(conn, row.parser_key, 'parser.update', user, {
            parser_id: Number(row.id), version: Number(row.version), name: row.name, format: row.format,
            org: { branch_id: oldOrg.branchId, site_id: oldOrg.siteId, agency_id: oldOrg.agencyId },
            checksum: row.checksum, status: row.status
        }, {
            parser_id: Number(row.id), version: Number(row.version), name, format,
            org: { branch_id: org.branchId, site_id: org.siteId, agency_id: org.agencyId },
            checksum: validated.checksum, status: row.status
        }, ctx);
    });
    return getParser(user, row.id);
}

async function publishParser(user, id, ctx) {
    const db = getCorePool();
    const row = await loadParserRow(db, id);
    if (!row) throw httpError(404, '解析模板不存在');
    requireManageParser(user, row);
    if (row.status === 'active') throw httpError(409, '模板版本已发布');
    await withTransaction(async (conn) => {
        await conn.query(
            `UPDATE device_parsers
                SET status='active', published_at=COALESCE(published_at, NOW()), disabled_at=NULL
              WHERE id=?`,
            [Number(row.id)]
        );
        await auditParser(conn, row.parser_key, 'parser.publish', user,
            { parser_id: Number(row.id), version: Number(row.version), status: row.status },
            { parser_id: Number(row.id), version: Number(row.version), status: 'active' }, ctx);
    });
    return getParser(user, row.id);
}

async function disableParser(user, id, ctx) {
    const db = getCorePool();
    const row = await loadParserRow(db, id);
    if (!row) throw httpError(404, '解析模板不存在');
    requireManageParser(user, row);
    if (row.status !== 'active') throw httpError(409, '只有生效版本可停用');
    await withTransaction(async (conn) => {
        await conn.query(
            `UPDATE device_parsers SET status='disabled', disabled_at=NOW() WHERE id=?`,
            [Number(row.id)]
        );
        await auditParser(conn, row.parser_key, 'parser.disable', user,
            { parser_id: Number(row.id), version: Number(row.version), status: row.status },
            { parser_id: Number(row.id), version: Number(row.version), status: 'disabled' }, ctx);
    });
    return getParser(user, row.id);
}

async function deleteParser(user, id, ctx) {
    const db = getCorePool();
    const row = await loadParserRow(db, id);
    if (!row) throw httpError(404, '解析模板不存在');
    requireManageParser(user, row);
    const [[bind]] = await db.query(
        'SELECT COUNT(*) AS c FROM device_parser_bindings WHERE parser_id=?', [Number(row.id)]
    );
    const [[points]] = await db.query(
        'SELECT COUNT(*) AS c FROM device_data_points WHERE parser_id=?', [Number(row.id)]
    );
    if (Number(bind.c) > 0 || Number(points.c) > 0) {
        throw httpError(409, '模板被设备绑定或历史数据引用，不能删除；可停用或发布新版本替代');
    }
    await withTransaction(async (conn) => {
        await conn.query('DELETE FROM device_parsers WHERE id=?', [Number(row.id)]);
        await auditParser(conn, row.parser_key, 'parser.delete', user, {
            parser_id: Number(row.id), parser_key: row.parser_key,
            version: Number(row.version), name: row.name, status: row.status
        }, null, ctx);
    });
    return { id: Number(row.id), deleted: true };
}

/* ---------------- 设备绑定 ---------------- */

async function bindDeviceParser(user, deviceNo, body, ctx) {
    const db = getCorePool();
    const device = await requireDeviceForCode(user, 'device.parser.manage', deviceNo);
    const parserId = Number(body && body.parser_id);
    if (!parserId) throw httpError(400, '请选择解析模板版本');
    const row = await loadParserRow(db, parserId);
    if (!row) throw httpError(404, '解析模板不存在');
    if (!canReadParser(user, row)) throw httpError(403, '无权使用该解析模板');
    if (row.status !== 'active') throw httpError(400, '只能绑定已生效（active）的解析模板版本');
    if (!templateAppliesToDevice(row, device)) throw httpError(400, '解析模板组织范围与设备归属不匹配');
    const beforeRow = await loadBindingRow(db, device.id);
    const actor = user && user.username ? String(user.username).slice(0, 64) : null;
    await withTransaction(async (conn) => {
        await conn.query(
            `INSERT INTO device_parser_bindings (device_id, parser_id, enabled, created_by)
             VALUES (?, ?, 1, ?)
             ON DUPLICATE KEY UPDATE parser_id=VALUES(parser_id), enabled=1, created_by=VALUES(created_by)`,
            [device.id, Number(row.id), actor]
        );
        await audit.writeAudit(conn, {
            deviceNo: device.device_no,
            action: 'parser.bind',
            actor: user,
            before: beforeRow ? parserSummary(beforeRow) : null,
            after: {
                parser_id: Number(row.id), parser_key: row.parser_key, version: Number(row.version),
                name: row.name, status: row.status,
                device_org: {
                    branch_id: device.branch_id == null ? null : Number(device.branch_id),
                    site_id: device.site_id == null ? null : Number(device.site_id),
                    agency_id: device.agency_id == null ? null : Number(device.agency_id)
                }
            },
            ctx
        });
    });
    return getDeviceParserByRow(user, device);
}

async function getDeviceParserByRow(user, device) {
    const db = getCorePool();
    const bindingRow = await loadBindingRow(db, device.id);
    return {
        device_no: device.device_no,
        device_id: Number(device.id),
        device_org: {
            branch_id: device.branch_id == null ? null : Number(device.branch_id),
            site_id: device.site_id == null ? null : Number(device.site_id),
            agency_id: device.agency_id == null ? null : Number(device.agency_id)
        },
        binding: mapBindingRow(bindingRow)
    };
}

async function getDeviceParser(user, deviceNo) {
    const db = getCorePool();
    const row = await findDeviceRow(db, deviceNo);
    if (!row) throw httpError(404, '设备不存在');
    if (!deviceInScope(user, 'device.view', row, permissions)) throw httpError(403, '无权查看该设备');
    return getDeviceParserByRow(user, row);
}

async function unbindDeviceParser(user, deviceNo, ctx) {
    const db = getCorePool();
    const device = await requireDeviceForCode(user, 'device.parser.manage', deviceNo);
    const bindingRow = await loadBindingRow(db, device.id);
    if (!bindingRow) throw httpError(404, '设备未绑定解析模板');
    await withTransaction(async (conn) => {
        await conn.query('DELETE FROM device_parser_bindings WHERE device_id=?', [device.id]);
        await audit.writeAudit(conn, {
            deviceNo: device.device_no,
            action: 'parser.unbind',
            actor: user,
            before: parserSummary(bindingRow),
            after: null,
            ctx
        });
    });
    return { device_no: device.device_no, unbound: true };
}

/* ---------------- 试解析 ---------------- */

function previewFromTemplate(row, raw, rawEncoding) {
    const isSerial = String(row && row.format) === 'serial';
    if (raw === undefined || raw === null || raw === '') {
        const isNmea = String(row && row.format) === 'nmea';
        throw httpError(400, isSerial ? '请提供待解析的串口帧数据' : (isNmea ? '请提供待解析的 NMEA 语句' : '请提供待解析的 JSON 数据'));
    }
    const options = {};
    if (rawEncoding) options.inputEncoding = String(rawEncoding);
    const parsed = parser.parseMessage(parserTemplateOf(row), raw, options);
    return {
        ok: parsed.ok,
        error: parsed.ok ? null : parsed.error,
        points: parsed.ok ? parsed.points : [],
        captured_at: parsed.ok ? parsed.captured_at : null,
        captured_at_source: parsed.ok ? parsed.captured_at_source : null,
        raw_text: parsed.ok ? parsed.raw_text : null,
        parser: Object.assign({ format: row.format || 'json' }, parserSummary(row))
    };
}

async function previewParser(user, id, body) {
    const db = getCorePool();
    const row = await loadParserRow(db, id);
    if (!row) throw httpError(404, '解析模板不存在');
    requireReadParser(user, row);
    return previewFromTemplate(row, body && body.raw, body && (body.raw_encoding || body.input_encoding));
}

async function previewDeviceParser(user, deviceNo, body) {
    const db = getCorePool();
    const device = await requireDeviceForCode(user, 'device.parser.manage', deviceNo);
    let row;
    if (body && body.parser_id) {
        row = await loadParserRow(db, Number(body.parser_id));
        if (!row) throw httpError(404, '解析模板不存在');
        if (!canReadParser(user, row)) throw httpError(403, '无权使用该解析模板');
        if (!templateAppliesToDevice(row, device)) throw httpError(400, '解析模板组织范围与设备归属不匹配');
        if (row.status !== 'active') throw httpError(400, '只能试解析已生效（active）的解析模板版本');
    } else {
        const binding = await loadBindingRow(db, device.id);
        if (!binding) throw httpError(404, '设备未绑定解析模板');
        row = binding;
        if (row.status !== 'active') throw httpError(400, '绑定的解析模板已停用');
    }
    return previewFromTemplate(row, body && body.raw, body && (body.raw_encoding || body.input_encoding));
}

/* ---------------- 标准化数据入库 ---------------- */

const counters = new Map();
const lastLog = new Map();

function bump(reason) {
    counters.set(reason, (counters.get(reason) || 0) + 1);
}

function logReject(deviceNo, parserId, reason) {
    const key = String(deviceNo) + '|' + String(parserId || '') + '|' + reason;
    const now = Date.now();
    if (now - (lastLog.get(key) || 0) < 60000) return;
    lastLog.set(key, now);
    if (lastLog.size > 2000) {
        for (const [k, t] of lastLog) if (now - t > 60000) lastLog.delete(k);
    }
    console.warn('[device-parser] rejected', JSON.stringify({
        device_no: String(deviceNo || '').slice(0, 100), parser_id: Number(parserId) || null, reason
    }));
}

function dataPointValue(row) {
    if (!row) return null;
    return {
        id: Number(row.id),
        device_no: row.device_no,
        device_name: row.device_name || '',
        metric_code: row.metric_code,
        value_num: row.value_num == null ? null : Number(row.value_num),
        value_text: row.value_text == null ? null : String(row.value_text),
        unit: row.unit || null,
        captured_at: row.captured_at,
        captured_at_source: row.captured_at_source || 'received',
        source: row.source,
        parser_id: row.parser_id == null ? null : Number(row.parser_id),
        parser_key: row.parser_key || '',
        parser_version: row.parser_version == null ? null : Number(row.parser_version),
        raw_json: row.raw_json == null ? null : String(row.raw_json),
        created_at: row.created_at
    };
}

/**
 * 从模板解析产出的标准化指标中提取位置信息（latitude/longitude + 可选 speed/heading/accuracy/altitude/coordinate_system）。
 * 仅当模板显式映射了经纬度时才产出位置，不把普通数据伪装成位置。
 */
function extractPositions(points) {
    const list = Array.isArray(points) ? points : [];
    const valuesOf = (code) => list.filter((p) => p.metric_code === code)
        .map((p) => (p.value_num != null ? p.value_num : p.value_text));
    const lats = valuesOf('latitude');
    const lons = valuesOf('longitude');
    if (!lats.length || !lons.length) return [];
    const count = Math.min(lats.length, lons.length, 20);
    const speeds = valuesOf('speed');
    const headings = valuesOf('heading');
    const accuracies = valuesOf('accuracy');
    const altitudes = valuesOf('altitude');
    const coords = valuesOf('coordinate_system');
    const pick = (arr, i) => {
        if (!arr.length) return null;
        if (arr.length === count && count > 1) return arr[i];
        return arr.length === 1 ? arr[0] : (arr[i] != null ? arr[i] : null);
    };
    const out = [];
    for (let i = 0; i < count; i += 1) {
        out.push({
            latitude: lats[i],
            longitude: lons[i],
            speed: pick(speeds, i),
            heading: pick(headings, i),
            accuracy: pick(accuracies, i),
            altitude: pick(altitudes, i),
            coord_type: pick(coords, i)
        });
    }
    return out;
}

/**
 * 解析并写入标准化数据。供后续 MQTT/RS232 在完成准入后复用。
 * options: { source?: 'mqtt'|'rs232'|'gb28181', db? }
 */
async function ingestMessage(deviceNo, rawInput, options) {
    const opts = options || {};
    const source = opts.source === undefined ? 'mqtt' : String(opts.source);
    if (['mqtt', 'gb28181', 'rs232'].indexOf(source) === -1) {
        bump('invalid_source');
        return { allowed: false, reason: 'invalid_source' };
    }
    const db = opts.db && typeof opts.db.query === 'function' ? opts.db : getCorePool();
    const deviceRow = await findDeviceRow(db, deviceNo);
    if (!deviceRow) {
        bump('unknown_device');
        return { allowed: false, reason: 'unknown_device' };
    }
    if (String(deviceRow.status) !== 'enabled') {
        bump('device_not_enabled');
        logReject(deviceRow.device_no, null, 'device_not_enabled');
        return { allowed: false, reason: 'device_not_enabled' };
    }
    const bindingRow = await loadBindingRow(db, deviceRow.id);
    if (!bindingRow) {
        bump('parser_unbound');
        logReject(deviceRow.device_no, null, 'parser_unbound');
        return { allowed: false, reason: 'parser_unbound' };
    }
    if (String(bindingRow.status) !== 'active') {
        bump('parser_disabled');
        logReject(deviceRow.device_no, bindingRow.id, 'parser_disabled');
        return { allowed: false, reason: 'parser_disabled' };
    }
    const format = String(bindingRow.format || 'json');
    if (['json', 'serial', 'nmea'].indexOf(format) === -1) {
        bump('unsupported_format');
        logReject(deviceRow.device_no, bindingRow.id, 'unsupported_format');
        return { allowed: false, reason: 'unsupported_format' };
    }
    const parseOptions = { receivedAt: opts.receivedAt };
    if (opts.inputEncoding) parseOptions.inputEncoding = opts.inputEncoding;
    if (opts.nmeaDate) parseOptions.nmeaDate = opts.nmeaDate;
    const parsed = parser.parseMessage(parserTemplateOf(bindingRow), rawInput, parseOptions);
    if (!parsed.ok) {
        const code = parsed.error && parsed.error.code ? parsed.error.code : 'parse_failed';
        bump('parse_failed');
        bump('parse_failed:' + code);
        logReject(deviceRow.device_no, bindingRow.id, code);
        return { allowed: false, reason: 'parse_failed', error: parsed.error };
    }
    if (opts.measurementTimestamp && parsed.captured_at_source === 'received') {
        const normalized = parser.normalizeDateTime(opts.measurementTimestamp, 'auto');
        if (normalized) {
            parsed.captured_at = normalized;
            parsed.captured_at_source = 'client';
        }
    }
    const rawStore = String(parsed.raw_text || '').slice(0, parser.LIMITS.messageBytes);
    const insertAll = async (conn) => {
        let inserted = 0;
        for (const pt of parsed.points) {
            await conn.query(
                `INSERT INTO device_data_points
                    (device_id, device_no, device_name, metric_code, value_num, value_text, unit,
                     captured_at, captured_at_source, source, parser_id, raw_json)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                [
                    deviceRow.id, deviceRow.device_no, deviceRow.name || null,
                    pt.metric_code, pt.value_num, pt.value_text, pt.unit,
                    parsed.captured_at, parsed.captured_at_source, source,
                    Number(bindingRow.id), rawStore
                ]
            );
            inserted++;
        }
        return inserted;
    };
    let inserted;
    if (opts.db && typeof opts.db.query === 'function') {
        inserted = await insertAll(opts.db);
    } else {
        inserted = await withTransaction(async (conn) => insertAll(conn));
    }
    bump('ingested');
    const positionResults = [];
    const extracted = extractPositions(parsed.points);
    if (extracted.length) {
        const receivedAt = opts.receivedAt ? new Date(opts.receivedAt) : new Date();
        for (const item of extracted) {
            try {
                const stored = await sharedPositionStore.record(db, {
                    deviceNo: deviceRow.device_no,
                    branchId: deviceRow.branch_id,
                    source,
                    latitude: item.latitude,
                    longitude: item.longitude,
                    speed: item.speed,
                    heading: item.heading,
                    accuracy: item.accuracy,
                    altitude: item.altitude,
                    coord_type: item.coord_type || 'wgs84',
                    positioning_time: parsed.captured_at,
                    receivedTime: receivedAt,
                    origin: 'gps',
                    raw: parsed.raw_text
                });
                positionResults.push(stored);
            } catch (err) {
                positionResults.push({ saved: false, valid: false, reason: 'store_error' });
                console.warn('[parsers] position store:', err && err.message ? err.message : err);
            }
        }
    }
    try {
        const wbgtRisk = require('./wbgtRisk');
        if (wbgtRisk && typeof wbgtRisk.evaluate === 'function') {
            await wbgtRisk.evaluate(db, deviceRow, parsed.points, parsed.captured_at, {
                source,
                rawText: parsed.raw_text,
                siteId: opts.siteId,
                scene: opts.scene,
                jobType: opts.jobType
            });
        }
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
            console.warn('[wbgt-risk]', err && err.message ? err.message : err);
        }
    }
    // 设备告警评估：定位异常、低电量、设备故障、离线恢复、SOS（不阻断消息入库）
    try {
        const deviceAlarms = require('./deviceAlarms');
        if (deviceAlarms && typeof deviceAlarms.evaluatePositions === 'function') {
            await deviceAlarms.evaluatePositions(db, deviceRow, parsed.points, positionResults, {
                source, capturedAt: parsed.captured_at, rawText: parsed.raw_text
            });
        }
        if (deviceAlarms && typeof deviceAlarms.evaluateIngest === 'function') {
            await deviceAlarms.evaluateIngest(db, deviceRow, parsed.points, parsed.captured_at, {
                source, rawText: parsed.raw_text,
                latitude: extracted[0] ? extracted[0].latitude : null,
                longitude: extracted[0] ? extracted[0].longitude : null
            });
        }
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
            console.warn('[device-alarm]', err && err.message ? err.message : err);
        }
    }
    return {
        allowed: true,
        reason: 'ok',
        parser_id: Number(bindingRow.id),
        parser_key: bindingRow.parser_key,
        parser_version: Number(bindingRow.version),
        parser_format: format,
        points_inserted: inserted,
        captured_at: parsed.captured_at,
        captured_at_source: parsed.captured_at_source,
        position: positionResults[0] || null,
        position_saved: positionResults.filter((x) => x && x.saved).length
    };
}

async function ingestDeviceForUser(user, deviceNo, body) {
    const db = getCorePool();
    await requireDeviceForCode(user, 'device.parser.manage', deviceNo);
    const source = body && body.source ? String(body.source) : 'mqtt';
    const raw = body ? (body.raw !== undefined ? body.raw : body.payload) : undefined;
    if (raw === undefined || raw === null || raw === '') throw httpError(400, '请提供待解析数据');
    const ingestOpts = { source };
    if (body && (body.raw_encoding || body.input_encoding)) {
        ingestOpts.inputEncoding = String(body.raw_encoding || body.input_encoding);
    }
    const result = await ingestMessage(deviceNo, raw, ingestOpts);
    if (!result.allowed) {
        const msg = result.error ? result.error.message : (
            result.reason === 'parser_unbound' ? '设备未绑定解析模板'
                : result.reason === 'parser_disabled' ? '绑定的解析模板已停用'
                    : result.reason === 'unsupported_format' ? '不支持的解析模板格式'
                    : result.reason === 'device_not_enabled' ? '设备未启用'
                        : '解析失败'
        );
        throw httpError(result.reason === 'parse_failed' ? 400 : 409, msg);
    }
    return result;
}

/* ---------------- 标准化数据查询 ---------------- */

function normalizeQueryTime(value) {
    if (!value) return '';
    const s = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/.test(s)) return s.replace('T', ' ');
    return '';
}

async function listDeviceData(user, deviceNo, query) {
    const db = getCorePool();
    const q = query || {};
    const device = await findDeviceRow(db, deviceNo);
    let where = '';
    let whereParams = [];
    if (device) {
        if (!deviceInScope(user, 'device.data.view', device, permissions)) throw httpError(403, '无权查看该设备数据');
        where = 'dp.device_id=?';
        whereParams = [Number(device.id)];
    } else {
        const [tomb] = await db.query(
            `SELECT branch_id, site_id, agency_id FROM device_tombstones
              WHERE device_no=? ORDER BY id DESC LIMIT 1`,
            [String(deviceNo || '').slice(0, 100)]
        );
        if (!tomb.length) throw httpError(404, '设备不存在');
        const t = tomb[0];
        let allowed = isSystemScope(permissions.allowedScopes(user, 'device.data.view'));
        if (!allowed && t.branch_id != null) {
            allowed = permissions.hasPermissionIn(user, 'device.data.view',
                Number(t.branch_id) || 0, Number(t.agency_id) || 0, Number(t.site_id) || 0);
        }
        if (!allowed) throw httpError(403, '无权查看该设备历史数据');
        where = 'dp.device_no=? AND dp.device_id IS NULL';
        whereParams = [String(deviceNo).slice(0, 100)];
    }
    const metric = trimStr(q.metric_code, 64);
    if (metric) {
        where += ' AND dp.metric_code=?';
        whereParams.push(metric);
    }
    const from = normalizeQueryTime(q.from);
    if (from) {
        where += ' AND dp.captured_at>=?';
        whereParams.push(from);
    }
    const to = normalizeQueryTime(q.to);
    if (to) {
        where += ' AND dp.captured_at<=?';
        whereParams.push(to);
    }
    const page = Math.max(Number(q.page) || 1, 1);
    const size = Math.min(Math.max(Number(q.size) || 20, 1), 100);
    const [[countRow]] = await db.query(
        `SELECT COUNT(*) AS c FROM device_data_points dp WHERE ${where}`, whereParams
    );
    const [rows] = await db.query(
        `SELECT dp.id, dp.device_id, dp.device_no, dp.device_name, dp.metric_code,
                dp.value_num, dp.value_text, dp.unit, dp.captured_at, dp.captured_at_source,
                dp.source, dp.parser_id, dp.raw_json, dp.created_at,
                p.parser_key, p.version AS parser_version
           FROM device_data_points dp
           LEFT JOIN device_parsers p ON p.id=dp.parser_id
          WHERE ${where}
          ORDER BY dp.captured_at DESC, dp.id DESC
          LIMIT ? OFFSET ?`,
        whereParams.concat([size, (page - 1) * size])
    );
    return {
        items: rows.map(dataPointValue),
        total: Number(countRow.c) || 0,
        page,
        size
    };
}

function stats() {
    const out = { total_ingested: 0, by_reason: {} };
    for (const [reason, count] of counters) {
        out.by_reason[reason] = count;
        if (reason === 'ingested') out.total_ingested = count;
    }
    return out;
}

function resetStats() {
    counters.clear();
    lastLog.clear();
}

module.exports = {
    listParsers,
    getParser,
    listParserOrgOptions,
    createParser,
    createVersion,
    updateParser,
    publishParser,
    disableParser,
    deleteParser,
    bindDeviceParser,
    unbindDeviceParser,
    getDeviceParser,
    previewParser,
    previewDeviceParser,
    ingestMessage,
    ingestDeviceForUser,
    listDeviceData,
    stats,
    resetStats,
    parserTemplateOf,
    _private: { isGlobalOrg, templateAppliesToDevice, canReadParser, canManageParser, parserScopeSql }
};
