/**
 * 权限角色的数据访问层
 *
 * 只处理数据与校验；HTTP 参数解析、权限门禁在路由层完成。
 * 每次写操作后调用 permissions.refresh()，保证权限立即生效。
 */
'use strict';

const permissions = require('./permissions');
const catalog = require('./permissionCatalog');
const authEvents = require('./authEvents');
const authSecurity = require('./authSecurity');

function bad(message, status) {
    const err = new Error(message);
    err.expose = true;
    err.status = status || 400;
    return err;
}

function toInt(v) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function text(v, max) {
    return String(v == null ? '' : v).trim().slice(0, max || 255);
}

function toDate(v) {
    if (v == null || v === '') return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
}

/** 权限变更后强制受影响账号重新登录，旧令牌/会话立即失效 */
async function invalidateUsers(db, userIds) {
    const ids = Array.from(new Set((userIds || []).map(toInt).filter((n) => n > 0)));
    if (!ids.length) return 0;
    for (const id of ids) await authSecurity.invalidateAuthState(id, db);
    // 通知进程内监听者：清理令牌版本缓存并主动断开该账号的 Socket
    authEvents.emitUserInvalidated(ids, 'permission_change');
    return ids.length;
}

async function userIdsOfRole(db, roleId) {
    const [rows] = await db.query('SELECT user_id FROM perm_user_roles WHERE role_id=?', [toInt(roleId)]);
    return rows.map((r) => Number(r.user_id));
}

/* ---------------- 角色 ---------------- */

async function listRoles(db, opts) {
    const search = text(opts && opts.search, 64);
    const status = text(opts && opts.status, 16);
    const where = [];
    const args = [];
    if (search) {
        where.push('(r.name LIKE ? OR r.description LIKE ?)');
        args.push('%' + search + '%', '%' + search + '%');
    }
    if (status === 'active' || status === 'disabled') {
        where.push('r.status = ?');
        args.push(status);
    }
    const sql = `SELECT r.id, r.name, r.description, r.status, r.is_system,
                        r.created_at, r.updated_at,
                        (SELECT COUNT(*) FROM perm_user_roles ur WHERE ur.role_id = r.id) AS user_count,
                        (SELECT COUNT(*) FROM perm_role_grants g WHERE g.role_id = r.id) AS grant_count,
                        (SELECT COUNT(DISTINCT g.branch_id) FROM perm_role_grants g WHERE g.role_id = r.id AND g.branch_id > 0) AS branch_count
                   FROM perm_roles r
                   ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                  ORDER BY r.status = 'active' DESC, r.id`;
    const [rows] = await db.query(sql, args);
    return rows.map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description || '',
        status: r.status,
        is_system: !!r.is_system,
        created_at: r.created_at,
        updated_at: r.updated_at,
        user_count: Number(r.user_count) || 0,
        grant_count: Number(r.grant_count) || 0,
        branch_count: Number(r.branch_count) || 0
    }));
}

/** 读取时把历史别名/废弃码规范化为正式权限码，保证界面与保存结果一致 */
function canonicalGrants(rows) {
    const out = [];
    const seen = new Set();
    for (const g of rows || []) {
        const branchId = Number(g.branch_id) || 0;
        const siteId = Number(g.site_id) || 0;
        const agencyId = Number(g.agency_id) || 0;
        const codes = catalog.storedCodes(g.permission_code);
        for (const code of codes) {
            if (!catalog.PERMISSIONS[code]) continue;
            const key = branchId + ':' + siteId + ':' + agencyId + ':' + code;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ branch_id: branchId, site_id: siteId, agency_id: agencyId, permission_code: code });
        }
    }
    return out;
}

async function getRole(db, roleId) {
    const id = toInt(roleId);
    if (!id) throw bad('角色不存在', 404);
    const [rows] = await db.query('SELECT * FROM perm_roles WHERE id=?', [id]);
    if (!rows.length) throw bad('角色不存在', 404);
    const [grants] = await db.query(
        'SELECT branch_id, site_id, agency_id, permission_code FROM perm_role_grants WHERE role_id=? ORDER BY branch_id, site_id, agency_id, permission_code',
        [id]);
    const [users] = await db.query(
        `SELECT u.id, u.username, v.name AS display_name, ur.expires_at
           FROM perm_user_roles ur
           JOIN users u ON u.id = ur.user_id
           LEFT JOIN members v ON v.id = u.member_id
          WHERE ur.role_id=?
          ORDER BY u.id`, [id]);
    return {
        role: {
            id: rows[0].id,
            name: rows[0].name,
            description: rows[0].description || '',
            status: rows[0].status,
            is_system: !!rows[0].is_system,
            created_at: rows[0].created_at,
            updated_at: rows[0].updated_at
        },
        grants: canonicalGrants(grants),
        users: users.map((u) => ({
            id: u.id,
            username: u.username,
            display_name: u.display_name || u.username,
            expires_at: u.expires_at || null
        }))
    };
}

async function createRole(db, body, actor) {
    const name = text(body && body.name, 64);
    if (!name) throw bad('请填写角色名称');
    const description = text(body && body.description, 255);
    try {
        const [res] = await db.query(
            'INSERT INTO perm_roles (name, description, status, created_by, updated_by) VALUES (?, ?, ?, ?, ?)',
            [name, description, 'active', actor && actor.id || null, actor && actor.id || null]
        );
        await permissions.refresh();
        return getRole(db, res.insertId);
    } catch (err) {
        if (err && err.code === 'ER_DUP_ENTRY') throw bad('角色名称已存在');
        throw err;
    }
}

async function updateRole(db, roleId, body, actor) {
    const id = toInt(roleId);
    const current = await getRole(db, id);
    const name = body.name == null ? current.role.name : text(body.name, 64);
    if (!name) throw bad('请填写角色名称');
    const description = body.description == null ? current.role.description : text(body.description, 255);
    let status = current.role.status;
    if (body.status != null) status = body.status === 'disabled' ? 'disabled' : 'active';
    try {
        await db.query(
            'UPDATE perm_roles SET name=?, description=?, status=?, updated_by=? WHERE id=?',
            [name, description, status, actor && actor.id || null, id]
        );
    } catch (err) {
        if (err && err.code === 'ER_DUP_ENTRY') throw bad('角色名称已存在');
        throw err;
    }
    await permissions.refresh();
    if (status !== current.role.status) {
        await invalidateUsers(db, await userIdsOfRole(db, id));
    }
    return getRole(db, id);
}

async function deleteRole(db, roleId, actor) {
    const id = toInt(roleId);
    const current = await getRole(db, id);
    if (current.role.is_system) throw bad('系统内置角色不能删除，可改为停用', 409);
    const affected = current.users.map((u) => Number(u.id));
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        await conn.query('DELETE FROM perm_user_roles WHERE role_id=?', [id]);
        await conn.query('DELETE FROM perm_roles WHERE id=?', [id]);
        await conn.commit();
    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }
    await permissions.refresh();
    await invalidateUsers(db, affected);
    return { id, released_users: affected };
}

async function duplicateRole(db, roleId, body, actor) {
    const source = await getRole(db, toInt(roleId));
    const name = text(body && body.name, 64) || (source.role.name + ' 副本');
    const grants = source.grants;
    if (!permissions.canGrant(actor, grants)) throw bad('不能复制超出自身授权范围的角色', 403);
    const [[exists]] = await db.query('SELECT id FROM perm_roles WHERE name=? LIMIT 1', [name]);
    if (exists) throw bad('角色名称已存在');
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [res] = await conn.query(
            'INSERT INTO perm_roles (name, description, status, created_by, updated_by) VALUES (?, ?, ?, ?, ?)',
            [name, source.role.description, 'active', actor && actor.id || null, actor && actor.id || null]
        );
        const newId = res.insertId;
        for (const g of grants) {
            await conn.query(
                'INSERT INTO perm_role_grants (role_id, branch_id, site_id, agency_id, permission_code, created_by) VALUES (?, ?, ?, ?, ?, ?)',
                [newId, g.branch_id, g.site_id, g.agency_id, g.permission_code, actor && actor.id || null]
            );
        }
        await conn.commit();
        await permissions.refresh();
        return getRole(db, newId);
    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }
}

function normalizeGrants(rows) {
    const out = [];
    const seen = new Set();
    for (const raw of rows || []) {
        const code = text(raw && raw.permission_code, 64);
        // 废弃权限（任务）直接忽略；历史别名展开为正式权限码
        if (catalog.isRemovedCode(code)) continue;
        const codes = catalog.storedCodes(code);
        if (!codes.length) throw bad('权限码无效：' + (code || '空'));
        const branchId = toInt(raw && raw.branch_id);
        const siteId = toInt(raw && raw.site_id);
        const agencyId = toInt(raw && raw.agency_id);
        if ((siteId || agencyId) && !branchId) throw bad('站点/单位授权必须同时指定分局');
        if (agencyId && !siteId) throw bad('单位授权必须同时指定站点');
        for (const canonical of codes) {
            if (!catalog.PERMISSIONS[canonical]) continue;
            const key = branchId + ':' + siteId + ':' + agencyId + ':' + canonical;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ branch_id: branchId, site_id: siteId, agency_id: agencyId, permission_code: canonical });
        }
    }
    return out;
}

async function validateScopes(db, grants) {
    const branchIds = Array.from(new Set(grants.map((g) => g.branch_id).filter((id) => id > 0)));
    const siteIds = Array.from(new Set(grants.filter((g) => g.site_id).map((g) => g.site_id)));
    const agencyIds = Array.from(new Set(grants.filter((g) => g.agency_id).map((g) => g.agency_id)));
    if (branchIds.length) {
        const [rows] = await db.query('SELECT id FROM branches WHERE id IN (?)', [branchIds]);
        if (rows.length !== branchIds.length) throw bad('授权包含不存在的分局');
    }
    const siteMap = new Map();
    if (siteIds.length) {
        const [rows] = await db.query('SELECT id, branch_id FROM sites WHERE id IN (?)', [siteIds]);
        if (rows.length !== siteIds.length) throw bad('授权包含不存在的站点');
        rows.forEach((r) => siteMap.set(Number(r.id), Number(r.branch_id) || 0));
        for (const g of grants) {
            if (!g.site_id) continue;
            if (siteMap.get(g.site_id) !== g.branch_id) throw bad('站点不属于所选分局');
        }
    }
    if (agencyIds.length) {
        const [rows] = await db.query('SELECT id, site_id FROM agencies WHERE id IN (?)', [agencyIds]);
        if (rows.length !== agencyIds.length) throw bad('授权包含不存在的单位');
        const map = new Map(rows.map((r) => [Number(r.id), Number(r.site_id) || 0]));
        for (const g of grants) {
            if (!g.agency_id) continue;
            if (map.get(g.agency_id) !== g.site_id) throw bad('单位不属于所选站点');
        }
    }
}

async function saveGrants(db, roleId, body, actor) {
    const id = toInt(roleId);
    const current = await getRole(db, id);
    // 权限体系统一由 permissions.php 的角色授权决定，不再按账号旧角色放行
    if (!permissions.hasPermission(actor, 'org.roles.manage')) {
        throw bad('没有管理权限角色的权限', 403);
    }
    const grants = normalizeGrants(body && body.grants);
    await validateScopes(db, grants);
    if (!permissions.canGrant(actor, grants)) throw bad('不能授予超出自身权限范围的权限', 403);
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        await conn.query('DELETE FROM perm_role_grants WHERE role_id=?', [id]);
        for (const g of grants) {
            await conn.query(
                'INSERT INTO perm_role_grants (role_id, branch_id, site_id, agency_id, permission_code, created_by) VALUES (?, ?, ?, ?, ?, ?)',
                [id, g.branch_id, g.site_id, g.agency_id, g.permission_code, actor && actor.id || null]
            );
        }
        await conn.query('UPDATE perm_roles SET updated_by=? WHERE id=?', [actor && actor.id || null, id]);
        await conn.commit();
    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }
    // 先让撤权后的权限缓存生效，再强制相关账号重新登录；刷新失败时缓存为空并 fail-closed。
    await permissions.refresh();
    await invalidateUsers(db, await userIdsOfRole(db, id));
    return { before: current.grants, after: grants, role: (await getRole(db, id)).role };
}

/* ---------------- 用户角色 ---------------- */

async function getUserRoles(db, userId) {
    const [rows] = await db.query(
        `SELECT r.id, r.name, r.description, r.status, ur.expires_at
           FROM perm_user_roles ur
           JOIN perm_roles r ON r.id = ur.role_id
          WHERE ur.user_id=?
          ORDER BY r.id`, [toInt(userId)]);
    return rows.map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description || '',
        status: r.status,
        expires_at: r.expires_at || null,
        expired: !!(r.expires_at && new Date(r.expires_at).getTime() <= Date.now())
    }));
}

function normalizeAssignments(roleIds, assignments) {
    if (Array.isArray(assignments)) {
        return assignments.map((a) => ({
            role_id: toInt(a && (a.role_id != null ? a.role_id : a.id)),
            expires_at: toDate(a && a.expires_at)
        })).filter((a) => a.role_id > 0);
    }
    return (roleIds || []).map((id) => ({ role_id: toInt(id), expires_at: null })).filter((a) => a.role_id > 0);
}

async function setUserRoles(db, userId, roleIds, actor, assignments) {
    const uid = toInt(userId);
    if (!uid) throw bad('账号不存在', 404);
    const [users] = await db.query('SELECT id, username, role, member_id FROM users WHERE id=?', [uid]);
    if (!users.length) throw bad('账号不存在', 404);
    const target = users[0];
    if (permissions.normalizeRole(target.role) === 'superadmin' && !permissions.isSuperAdmin(actor)) {
        throw bad('不能修改超级管理员的权限角色', 403);
    }
    if (!permissions.isSuperAdmin(actor)) {
        const [orgRows] = await db.query(
            `SELECT COALESCE(m.branch_id, s.branch_id) AS branch_id,
                    COALESCE(m.site_id, a.site_id) AS site_id,
                    COALESCE(m.agency_id, 0) AS agency_id
               FROM users u
               LEFT JOIN members m ON m.id = u.member_id
               LEFT JOIN agencies a ON a.id = m.agency_id
               LEFT JOIN sites s ON s.id = COALESCE(m.site_id, a.site_id)
              WHERE u.id = ? LIMIT 1`, [uid]);
        const org = orgRows[0] || {};
        if (!Number(org.branch_id)
            || !permissions.hasPermissionIn(actor, 'org.accounts.manage',
                Number(org.branch_id), Number(org.agency_id) || 0, Number(org.site_id) || 0)) {
            throw bad('只能为授权组织范围内的账号分配权限角色', 403);
        }
    }
    const list = normalizeAssignments(roleIds, assignments);
    const before = await getUserRoles(db, uid);
    for (const item of list) {
        const role = await getRole(db, item.role_id);
        if (role.role.status !== 'active') throw bad('角色「' + role.role.name + '」已停用');
        if (!permissions.canManageRole(actor, item.role_id)) {
            throw bad('不能分配超出自身授权范围的角色「' + role.role.name + '」', 403);
        }
        if (item.expires_at && item.expires_at.getTime() <= Date.now()) {
            throw bad('临时授权到期时间必须晚于当前时间');
        }
    }
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        await conn.query('DELETE FROM perm_user_roles WHERE user_id=?', [uid]);
        for (const item of list) {
            await conn.query(
                'INSERT INTO perm_user_roles (user_id, role_id, assigned_by, expires_at) VALUES (?, ?, ?, ?)',
                [uid, item.role_id, actor && actor.id || null, item.expires_at]
            );
        }
        await conn.commit();
    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }
    // 撤权必须先在权限缓存中生效，再销毁凭证；避免缓存刷新失败时旧权限继续可用。
    await permissions.refresh();
    await invalidateUsers(db, [uid]);
    return { before, after: await getUserRoles(db, uid) };
}

/* ---------------- 成员授权（账号 × 角色） ---------------- */

async function listAccountsWithRoles(db, opts) {
    const search = text(opts && opts.search, 64);
    const where = ['COALESCE(u.disabled, 0) = 0'];
    const args = [];
    if (search) {
        where.push('(u.username LIKE ? OR v.name LIKE ?)');
        args.push('%' + search + '%', '%' + search + '%');
    }
    const [rows] = await db.query(
        `SELECT u.id AS user_id, u.username, u.status, u.member_id, u.role,
                v.name, v.agency, v.badge_number
           FROM users u
           LEFT JOIN members v ON v.id = u.member_id
          WHERE ${where.join(' AND ')}
          ORDER BY v.name IS NULL, v.name, u.username`, args);
    const [roleRows] = await db.query(
        `SELECT ur.user_id, r.id, r.name, ur.expires_at,
                (ur.expires_at IS NOT NULL AND ur.expires_at <= NOW()) AS expired
           FROM perm_user_roles ur
           JOIN perm_roles r ON r.id = ur.role_id
          ORDER BY r.id`);
    const byUser = new Map();
    roleRows.forEach((r) => {
        const key = Number(r.user_id);
        if (!byUser.has(key)) byUser.set(key, []);
        byUser.get(key).push({ id: Number(r.id), name: r.name, expires_at: r.expires_at || null, expired: !!Number(r.expired) });
    });
    return rows.map((r) => ({
        user_id: Number(r.user_id),
        username: r.username || '',
        name: r.name || r.username || '',
        agency: r.agency || '',
        badge_number: r.badge_number || '',
        is_superadmin: permissions.normalizeRole(r.role) === 'superadmin',
        roles: byUser.get(Number(r.user_id)) || []
    }));
}

module.exports = {
    invalidateUsers,
    canonicalGrants,
    normalizeGrants,
    listRoles,
    getRole,
    createRole,
    updateRole,
    deleteRole,
    duplicateRole,
    saveGrants,
    getUserRoles,
    setUserRoles,
    listAccountsWithRoles
};
