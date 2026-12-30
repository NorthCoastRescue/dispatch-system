/**
 * 统一权限引擎（角色 + 组织范围）
 *
 * 模型：
 *   perm_roles          权限角色（自定义，可停用/删除）
 *   perm_role_grants    角色授权：角色 × 组织（分局/单位）× 权限码
 *   perm_user_roles     用户 × 角色（多对多）
 *
 * 计算规则：
 *   - 超级管理员（users.role='superadmin'）拥有全部权限、全部分局。
 *   - 其他用户 = 所有有效角色的授权并集；没有授权即无权限（默认拒绝）。
 *   - 授权按组织隔离：分局授权覆盖其下全部单位；单位授权只覆盖本单位。
 *   - 权限码来自 permissionCatalog，管理员不能创建目录外的权限码。
 */
'use strict';

const { getOrgPool } = require('./orgDb');
const catalog = require('./permissionCatalog');
const authEvents = require('./authEvents');

const ROLES = {
    superadmin: { label: '超级管理员', level: 5, fixed: true },
    admin: { label: '管理员', level: 4, fixed: false },
    leader: { label: '分区管理员', level: 3, fixed: false },
    dispatcher: { label: '调度员', level: 2, fixed: false },
    member: { label: '普通成员', level: 1, fixed: false }
};
const ROLE_IDS = ['superadmin', 'admin', 'leader', 'dispatcher', 'member'];
const CONFIGURABLE_ROLES = ['leader', 'dispatcher', 'member'];

const PERMISSIONS = catalog.PERMISSIONS;
const PERMISSION_IDS = catalog.PERMISSION_IDS;
const MODULES = catalog.MODULES;
const MODULE_VIEW = catalog.MODULE_VIEW;

const PERMISSION_LEVELS = {
    everyone: { label: '所有人', desc: '本部门全部成员可用' },
    admins: { label: '仅管理员', desc: '超级管理员与管理员可用' },
    admins_group: { label: '管理员 + 分区管理员', desc: '管理员与分区管理员可用' },
    roles: { label: '管理员 + 指定角色', desc: '管理员与勾选的角色可用' }
};
const PERMISSION_LEVEL_IDS = ['everyone', 'admins', 'admins_group', 'roles'];

const GROUP_SCOPED_PERMISSIONS = ['org.people.manage', 'inventory.stock.manage', 'inventory.asset.manage', 'inventory.kit.manage', 'inventory.move', 'dispatch.view'];
const DEFAULT_PERMISSION_MATRIX = {};
PERMISSION_IDS.forEach((code) => { DEFAULT_PERMISSION_MATRIX[code] = { level: 'admins', roles: [], group_only: false }; });
const DEFAULT_ROLE_PERMS = { admin: PERMISSION_IDS.slice(), leader: [], dispatcher: [], member: [] };

let pool = null;
function emptyPermissionCache() {
    return {
        loaded: true,
        roles: [],
        roleGrants: new Map(),
        userRoles: new Map(),
        userRoleExpiry: new Map(),
        userScopes: new Map(),
        userOrg: new Map(),
        userAdminScopes: new Map(),
        superAdmins: new Set(),
        owners: new Set()
    };
}

let cache = {
    loaded: false,
    roles: [],
    roleGrants: new Map(),
    userRoles: new Map(),
    userRoleExpiry: new Map(),
    userScopes: new Map(),
    userOrg: new Map(),
    superAdmins: new Set(),
    owners: new Set()
};
let refreshPending = false;

function scheduleCacheRefresh() {
    if (refreshPending) return;
    refreshPending = true;
    refresh()
        .catch((err) => console.warn('[permissions] 到期重载失败:', err && err.message ? err.message : err))
        .finally(() => { refreshPending = false; });
}

/** 临时授权到期后先按 fail-closed 拒绝，再异步重载去掉已过期角色。 */
function accessFresh(user) {
    if (!user || user.previewScopes) return true;
    const expiry = cache.userRoleExpiry.get(Number(user.id));
    if (!expiry || expiry > Date.now()) return true;
    if (cache.loaded) scheduleCacheRefresh();
    return false;
}

function configure(opts) {
    if (opts && opts.pool) pool = opts.pool;
}

function getPool() {
    return pool || getOrgPool();
}

function normalizeRole(role) {
    const r = String(role == null ? '' : role).trim().toLowerCase();
    if (!r || r === 'user') return 'member';
    return ROLES[r] ? r : 'member';
}

/**
 * 超级管理员判定只信服务端缓存（来源 = 数据库 users.role，随 refresh() 更新），
 * 不再读取会话/JWT 中的 role 快照，避免降权后旧令牌仍按超管放行。
 */
function isSuperAdmin(user) {
    if (!user) return false;
    const id = Number(user.id);
    if (!id) return false;
    return cache.superAdmins.has(id);
}

/** System Owner：安装主控账户，仅用于超级管理员身份管理，不参与业务授权 */
function isOwner(user) {
    return !!(user && cache.owners.has(Number(user.id)));
}

/* ---------------- 表结构 ---------------- */

async function ensureTables(db) {
    if (require('./schemaContract').managed()) return true;
    const q = db || getPool();
    async function addColumn(table, column, definition) {
        try {
            await q.query('ALTER TABLE `' + table + '` ADD COLUMN ' + definition);
        } catch (err) {
            if (!err || err.code !== 'ER_DUP_FIELDNAME') throw err;
        }
    }
    await q.query(`
        CREATE TABLE IF NOT EXISTS perm_roles (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            name VARCHAR(64) NOT NULL,
            description VARCHAR(255) NULL,
            status ENUM('active','disabled') NOT NULL DEFAULT 'active',
            is_system TINYINT NOT NULL DEFAULT 0,
            created_by INT NULL,
            updated_by INT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uk_perm_role_name (name),
            KEY idx_perm_role_status (status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='权限角色'`);

    await q.query(`
        CREATE TABLE IF NOT EXISTS perm_role_grants (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            role_id INT UNSIGNED NOT NULL,
            branch_id INT UNSIGNED NOT NULL DEFAULT 0,
            site_id INT UNSIGNED NOT NULL DEFAULT 0,
            agency_id INT UNSIGNED NOT NULL DEFAULT 0,
            permission_code VARCHAR(64) NOT NULL,
            created_by INT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uk_perm_grant (role_id, branch_id, site_id, agency_id, permission_code),
            KEY idx_perm_grant_role (role_id),
            KEY idx_perm_grant_scope (branch_id, site_id, agency_id),
            KEY idx_perm_grant_code (permission_code),
            CONSTRAINT fk_perm_grant_role FOREIGN KEY (role_id) REFERENCES perm_roles (id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='角色授权（组织范围）'`);
    await addColumn('perm_role_grants', 'site_id', "`site_id` INT UNSIGNED NOT NULL DEFAULT 0 AFTER `branch_id`");

    await q.query(`
        CREATE TABLE IF NOT EXISTS org_admin_scopes (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            user_id INT NOT NULL,
            scope_type ENUM('branch','site','agency') NOT NULL,
            branch_id INT UNSIGNED NULL,
            site_id INT UNSIGNED NULL,
            agency_id INT UNSIGNED NULL,
            created_by INT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uk_admin_scope (user_id, scope_type, branch_id, site_id, agency_id),
            KEY idx_admin_scope_user (user_id),
            KEY idx_admin_scope_org (branch_id, site_id, agency_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='组织管理范围（独立于模块权限）'`);

    await q.query(`
        CREATE TABLE IF NOT EXISTS perm_user_roles (
            user_id INT NOT NULL,
            role_id INT UNSIGNED NOT NULL,
            assigned_by INT NULL,
            assigned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id, role_id),
            KEY idx_pur_role (role_id),
            CONSTRAINT fk_pur_role FOREIGN KEY (role_id) REFERENCES perm_roles (id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='用户权限角色'`);

    await q.query(`
        CREATE TABLE IF NOT EXISTS perm_audit_logs (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            action VARCHAR(48) NOT NULL,
            actor_user_id INT NULL,
            actor_username VARCHAR(64) NULL,
            target_type VARCHAR(24) NULL,
            target_id VARCHAR(64) NULL,
            target_label VARCHAR(191) NULL,
            branch_id INT UNSIGNED NULL,
            site_id INT UNSIGNED NULL,
            agency_id INT UNSIGNED NULL,
            before_json JSON NULL,
            after_json JSON NULL,
            result VARCHAR(16) NOT NULL DEFAULT 'ok',
            detail JSON NULL,
            ip VARCHAR(64) NULL,
            user_agent VARCHAR(255) NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_pal_time (created_at),
            KEY idx_pal_actor (actor_user_id, created_at),
            KEY idx_pal_target (target_type, target_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='权限审计'`);

    // 临时授权到期时间；System Owner 标记（仅安装主控账户）
    await addColumn('perm_user_roles', 'expires_at', "`expires_at` DATETIME NULL COMMENT '临时授权到期时间；NULL=永久'");
    // 旧库权限审计表补站点范围列（新安装由建表语句直接包含）
    await addColumn('perm_audit_logs', 'site_id', '`site_id` INT UNSIGNED NULL AFTER `branch_id`');
    await addColumn('users', 'is_owner', "`is_owner` TINYINT NOT NULL DEFAULT 0 COMMENT '1=System Owner（唯一主控账户）'");

    return true;
}

/** 兼容旧调用点（settings 表由 systemSettings 负责） */
async function ensureTable() {
    return true;
}

/* ---------------- 缓存 ---------------- */

async function refresh() {
    const db = getPool();
    try {
        const [roles] = await db.query(
            'SELECT id, name, description, status, is_system, created_by, created_at, updated_at FROM perm_roles ORDER BY id');
        const [grants] = await db.query(
            `SELECT g.role_id, g.branch_id, g.site_id, g.agency_id, g.permission_code
               FROM perm_role_grants g
               JOIN perm_roles r ON r.id = g.role_id
              WHERE r.status = 'active'`);
        const [links] = await db.query(
            `SELECT user_id, role_id, expires_at FROM perm_user_roles
              WHERE expires_at IS NULL OR expires_at > NOW()`);
        const [supers] = await db.query("SELECT id FROM users WHERE role='superadmin'");
        const [owners] = await db.query('SELECT id FROM users WHERE is_owner=1');
        const [orgs] = await db.query(
            `SELECT u.id, m.agency_id, m.site_id AS member_site_id,
                    COALESCE(m.branch_id, s.branch_id) AS branch_id,
                    COALESCE(m.site_id, a.site_id) AS site_id
               FROM users u
               LEFT JOIN members m ON m.id = u.member_id
               LEFT JOIN agencies a ON a.id = m.agency_id
               LEFT JOIN sites s ON s.id = COALESCE(m.site_id, a.site_id)`);
        const [adminScopes] = await db.query(
            'SELECT user_id, scope_type, branch_id, site_id, agency_id FROM org_admin_scopes');

        const roleGrants = new Map();
        for (const g of grants) {
            if (!roleGrants.has(g.role_id)) roleGrants.set(g.role_id, []);
            roleGrants.get(g.role_id).push({
                branch_id: Number(g.branch_id) || 0,
                site_id: Number(g.site_id) || 0,
                agency_id: Number(g.agency_id) || 0,
                permission_code: String(g.permission_code || '')
            });
        }

        const userRoles = new Map();
        const userRoleExpiry = new Map();
        for (const l of links) {
            if (!userRoles.has(l.user_id)) userRoles.set(l.user_id, []);
            userRoles.get(l.user_id).push(l.role_id);
            if (l.expires_at) {
                const at = new Date(l.expires_at).getTime();
                if (Number.isFinite(at)) {
                    const current = userRoleExpiry.get(Number(l.user_id));
                    if (!current || at < current) userRoleExpiry.set(Number(l.user_id), at);
                }
            }
        }

        const activeRoleIds = new Set(roles.filter((r) => r.status === 'active').map((r) => r.id));
        const userScopes = new Map();
        for (const [userId, roleIds] of userRoles) {
            const scopes = buildScopes(roleIds.filter((id) => activeRoleIds.has(id)), roleGrants);
            userScopes.set(userId, scopes);
        }

        const userOrg = new Map();
        for (const row of orgs) {
            userOrg.set(row.id, {
                branchId: row.branch_id ? Number(row.branch_id) : 0,
                siteId: row.site_id ? Number(row.site_id) : 0,
                agencyId: row.agency_id ? Number(row.agency_id) : 0
            });
        }

        const userAdminScopes = new Map();
        for (const s of adminScopes) {
            if (!userAdminScopes.has(s.user_id)) userAdminScopes.set(s.user_id, []);
            userAdminScopes.get(s.user_id).push({
                scope_type: s.scope_type,
                branch_id: s.branch_id ? Number(s.branch_id) : 0,
                site_id: s.site_id ? Number(s.site_id) : 0,
                agency_id: s.agency_id ? Number(s.agency_id) : 0
            });
        }

        cache = {
            loaded: true,
            roles,
            roleGrants,
            userRoles,
            userRoleExpiry,
            userScopes,
            userOrg,
            userAdminScopes,
            superAdmins: new Set(supers.map((r) => Number(r.id))),
            owners: new Set(owners.map((r) => Number(r.id)))
        };
    } catch (err) {
        console.warn('[permissions] 读取角色授权失败:', err.message);
        // 运行期刷新失败时不能继续使用可能已过期的撤权前缓存。
        cache = emptyPermissionCache();
        throw err;
    }
    return cache;
}

function emptyScope() {
    return { all: false, branches: new Map() };
}

function emptyBranchScope() {
    return { all: false, sites: new Map(), agencies: new Set() };
}

function emptySiteScope() {
    return { all: false, agencies: new Set() };
}

function mergeScopeInto(target, source) {
    if (!source) return target;
    if (source.all) { target.all = true; return target; }
    for (const [bid, branch] of source.branches) {
        if (!target.branches.has(bid)) target.branches.set(bid, emptyBranchScope());
        const dst = target.branches.get(bid);
        if (branch.all) dst.all = true;
        (branch.agencies || new Set()).forEach((a) => dst.agencies.add(a));
        for (const [sid, site] of branch.sites || []) {
            if (!dst.sites.has(sid)) dst.sites.set(sid, emptySiteScope());
            const ds = dst.sites.get(sid);
            if (site.all) ds.all = true;
            site.agencies.forEach((a) => ds.agencies.add(a));
        }
    }
    return target;
}

/** 权限码的有效范围：查看权限还会合并同模块操作权限的范围（操作隐式包含查看） */
function scopeForCode(scopes, code) {
    const out = emptyScope();
    mergeScopeInto(out, scopes.get(code));
    for (const dep of catalog.impliedCodes(code)) mergeScopeInto(out, scopes.get(dep));
    return out;
}

function buildScopes(roleIds, roleGrants) {
    const scopes = new Map();
    for (const roleId of roleIds) {
        const list = roleGrants.get(roleId) || [];
        for (const g of list) {
            // 历史授权码（rms.control / rtls.manage / rtls.device.manage 等）在计算时映射为新权限码
            const codes = Array.from(new Set(
                catalog.storedCodes(g.permission_code).concat(catalog.aliasTargets(g.permission_code))
            ));
            for (const code of codes) {
                if (!scopes.has(code)) scopes.set(code, emptyScope());
                const scope = scopes.get(code);
                if (!g.branch_id) {
                    scope.all = true;
                    continue;
                }
                if (!scope.branches.has(g.branch_id)) scope.branches.set(g.branch_id, emptyBranchScope());
                const branch = scope.branches.get(g.branch_id);
                if (!g.site_id && !g.agency_id) {
                    branch.all = true;
                    continue;
                }
                if (g.site_id && !g.agency_id) {
                    if (!branch.sites.has(g.site_id)) branch.sites.set(g.site_id, emptySiteScope());
                    branch.sites.get(g.site_id).all = true;
                    continue;
                }
                if (g.site_id) {
                    if (!branch.sites.has(g.site_id)) branch.sites.set(g.site_id, emptySiteScope());
                    branch.sites.get(g.site_id).agencies.add(g.agency_id);
                } else {
                    branch.agencies.add(g.agency_id);
                }
            }
        }
    }
    return scopes;
}

/** 未加载时返回空权限（默认拒绝）；服务启动时会先 await refresh() */
function ensureCache() {
    return cache;
}

function userScopes(userId) {
    return cache.userScopes.get(Number(userId)) || null;
}

/** 预览身份自带服务端校验过的草稿范围，不复用管理员缓存 */
function scopesOf(user) {
    if (user && user.previewScopes) return user.previewScopes;
    return userScopes(user && user.id);
}

/** 由一组已校验授权构建权限范围（预览用，复用正式 buildScopes） */
function scopesFromGrants(grants) {
    const map = new Map();
    map.set(0, (grants || []).map((g) => ({
        branch_id: Number(g.branch_id) || 0,
        site_id: Number(g.site_id) || 0,
        agency_id: Number(g.agency_id) || 0,
        permission_code: String(g.permission_code || '')
    })));
    const scopes = buildScopes([0], map);
    const adminScope = emptyScope();
    for (const scope of scopes.values()) mergeScopeInto(adminScope, scope);
    return { scopes, adminScope };
}

/** 权限码在某组织范围内是否命中 */
function scopeAllows(scope, branchId, siteId, agencyId) {
    if (!scope) return false;
    if (scope.all) return true;
    const b = Number(branchId) || 0;
    if (!b) return false;
    const branch = scope.branches.get(b);
    if (!branch) return false;
    if (branch.all) return true;
    const s = Number(siteId) || 0;
    const a = Number(agencyId) || 0;
    if (s) {
        const site = branch.sites.get(s);
        if (!site) return false;
        if (site.all) return true;
        return a ? site.agencies.has(a) : false;
    }
    if (a) {
        if (branch.agencies.has(a)) return true;
        for (const site of branch.sites.values()) if (site.agencies.has(a)) return true;
    }
    return false;
}

/**
 * 将权限范围转换为 SQL 条件。列名只允许由服务端代码传入，不能来自请求。
 * @param {{branch:string,site:string,agency:string}} cols
 * @returns {{sql:string,params:Array}}
 */
function scopeCondition(scope, cols) {
    if (!scope) return { sql: '1=0', params: [] };
    if (scope.all) return { sql: '1=1', params: [] };
    const columns = cols || {};
    if (!columns.branch || !columns.site || !columns.agency) {
        return { sql: '1=0', params: [] };
    }
    const parts = [];
    const params = [];
    for (const [bid, branch] of scope.branches) {
        if (branch.all) {
            parts.push('(' + columns.branch + '=?)');
            params.push(Number(bid) || 0);
            continue;
        }
        for (const [sid, site] of branch.sites) {
            if (site.all) {
                parts.push('(' + columns.branch + '=? AND ' + columns.site + '=?)');
                params.push(Number(bid) || 0, Number(sid) || 0);
                continue;
            }
            for (const aid of site.agencies) {
                parts.push('(' + columns.branch + '=? AND ' + columns.site + '=? AND ' + columns.agency + '=?)');
                params.push(Number(bid) || 0, Number(sid) || 0, Number(aid) || 0);
            }
        }
        for (const aid of branch.agencies) {
            parts.push('(' + columns.branch + '=? AND ' + columns.agency + '=?)');
            params.push(Number(bid) || 0, Number(aid) || 0);
        }
    }
    return { sql: '(' + (parts.length ? parts.join(' OR ') : '1=0') + ')', params };
}

function codeAllowed(user, code) {
    if (!user || !code) return false;
    if (isSuperAdmin(user)) return true;
    if (!accessFresh(user)) return false;
    const scopes = scopesOf(user);
    if (!scopes) return false;
    return !isScopeEmpty(scopeForCode(scopes, code));
}

function isScopeEmpty(scope) {
    if (!scope) return true;
    // 全范围授权没有 branch 明细，必须在遍历前判定，否则会被误判为空
    if (scope.all) return false;
    if (!scope.branches.size) return true;
    for (const branch of scope.branches.values()) {
        if (branch.all || branch.agencies.size || branch.sites.size) return false;
    }
    return true;
}

/** 是否拥有权限（任意组织范围） */
function hasPermission(user, code) {
    if (!user || !code) return false;
    if (isSuperAdmin(user)) return true;
    const codes = catalog.expand(code);
    if (!codes.length) return false;
    return codes.some((c) => codeAllowed(user, c));
}

/** 是否在指定组织范围内拥有权限；siteId 可选，agencyId 为 0 表示站点级 */
function hasPermissionIn(user, code, branchId, agencyId, siteId) {
    if (!user || !code) return false;
    if (isSuperAdmin(user)) return true;
    if (!accessFresh(user)) return false;
    const codes = catalog.expand(code);
    const scopes = scopesOf(user);
    if (!scopes) return false;
    return codes.some((c) => scopeAllows(scopeForCode(scopes, c), branchId, siteId, agencyId));
}

/** 汇总某权限码的授权范围 */
function allowedScopes(user, code) {
    const out = emptyScope();
    if (!user || !code) return out;
    if (isSuperAdmin(user)) { out.all = true; return out; }
    if (!accessFresh(user)) return out;
    const scopes = scopesOf(user) || new Map();
    for (const c of catalog.expand(code)) {
        mergeScopeInto(out, scopeForCode(scopes, c));
    }
    return out;
}

/** 汇总多个权限码的并集范围（用于展示页等只读聚合场景） */
function allowedScopesFor(user, codes) {
    const out = emptyScope();
    if (!user || !Array.isArray(codes) || !codes.length) return out;
    if (isSuperAdmin(user)) { out.all = true; return out; }
    if (!accessFresh(user)) return out;
    const scopes = scopesOf(user) || new Map();
    for (const raw of codes) {
        for (const c of catalog.expand(raw)) {
            mergeScopeInto(out, scopeForCode(scopes, c));
        }
    }
    return out;
}

/** 兼容旧接口：'all' | 'branch' | 'site' | 'agency' | null */
function permissionScope(user, code) {
    if (!hasPermission(user, code)) return null;
    const scopes = allowedScopes(user, code);
    if (scopes.all) return 'all';
    let hasSite = false;
    let hasAgency = false;
    for (const branch of scopes.branches.values()) {
        if (branch.all) return 'branch';
        if (branch.sites.size) hasSite = true;
        if (branch.agencies.size) hasAgency = true;
    }
    if (hasSite) return 'site';
    return hasAgency ? 'agency' : null;
}

/** 可见分局 ID 列表；null = 全部分局 */
function allowedBranchIds(user, code) {
    const scopes = allowedScopes(user, code);
    if (scopes.all) return null;
    return Array.from(scopes.branches.keys());
}

/** 某分局内允许的站点 ID；null = 全部分局内全部站点 */
function allowedSiteIds(user, code, branchId) {
    const scopes = allowedScopes(user, code);
    if (scopes.all) return null;
    const branch = scopes.branches.get(Number(branchId));
    if (!branch) return [];
    if (branch.all) return null;
    return Array.from(branch.sites.keys());
}

/** 某分局/站点内允许的单位 ID；null = 全部 */
function allowedAgencyIds(user, code, branchId, siteId) {
    const scopes = allowedScopes(user, code);
    if (scopes.all) return null;
    const branch = scopes.branches.get(Number(branchId));
    if (!branch) return [];
    if (branch.all) return null;
    const sid = Number(siteId) || 0;
    if (sid) {
        const site = branch.sites.get(sid);
        if (!site) return [];
        if (site.all) return null;
        return Array.from(site.agencies);
    }
    const out = new Set(branch.agencies);
    for (const site of branch.sites.values()) site.agencies.forEach((a) => out.add(a));
    return Array.from(out);
}

function permissionsForUser(user) {
    if (!user) return [];
    if (isSuperAdmin(user)) return PERMISSION_IDS.slice();
    if (!accessFresh(user)) return [];
    const scopes = scopesOf(user);
    if (!scopes) return [];
    return PERMISSION_IDS.filter((code) => !isScopeEmpty(scopeForCode(scopes, code)));
}

/** 角色授予的权限码（用于管理页展示） */
function rolePermissionCodes(roleId) {
    const list = cache.roleGrants.get(Number(roleId)) || [];
    return Array.from(new Set(list.map((g) => g.permission_code)));
}

/** 兼容旧接口：返回空的模块级矩阵，避免旧页面报错 */
function getPermissionMatrix() {
    return { version: 3, permissions: {} };
}

function permissionConfig() {
    return null;
}

async function savePermissionMatrix() {
    return getPermissionMatrix();
}

async function saveMatrix() {
    return getPermissionMatrix();
}

function getMatrix() {
    return { admin: PERMISSION_IDS.slice(), leader: [], dispatcher: [], member: [] };
}

function normalizeMatrix(raw) {
    return raw && typeof raw === 'object' ? raw : {};
}

function normalizePermissionMatrix(raw) {
    return raw && typeof raw === 'object' ? raw : { version: 3, permissions: {} };
}

function matrixFromLegacy() {
    return getPermissionMatrix();
}

/* ---------------- 用户组织 ---------------- */

function getUserOrg(user) {
    if (!user) return { branchId: 0, siteId: 0, agencyId: 0 };
    if (user.previewOrg) return user.previewOrg;
    return cache.userOrg.get(Number(user.id)) || { branchId: 0, siteId: 0, agencyId: 0 };
}

async function getUserAgency(user) {
    if (!user) return '';
    const org = getUserOrg(user);
    if (!org.agencyId) {
        if (!user.member_id) return '';
        try {
            const [rows] = await getPool().query('SELECT agency FROM members WHERE id=? LIMIT 1', [user.member_id]);
            return rows[0] && rows[0].agency != null ? String(rows[0].agency).trim() : '';
        } catch (_) {
            return '';
        }
    }
    try {
        const [rows] = await getPool().query('SELECT name FROM agencies WHERE id=? LIMIT 1', [org.agencyId]);
        return rows[0] ? String(rows[0].name || '') : '';
    } catch (_) {
        return '';
    }
}

/* ---------------- 委派边界 ---------------- */

/** 组织管理范围：独立于模块权限 */
function canManageOrg(user, branchId, siteId, agencyId) {
    if (!user) return false;
    if (isSuperAdmin(user)) return true;
    const b = Number(branchId) || 0;
    const s = Number(siteId) || 0;
    const a = Number(agencyId) || 0;
    // 预览身份：管理范围 = 角色已配置授权覆盖的组织节点（不收窄也不扩大）
    if (user.previewScopes) {
        const scope = user.previewAdminScope;
        if (!b || !scope) return false;
        if (scope.all) return true;
        const branch = scope.branches.get(b);
        if (!branch) return false;
        if (branch.all) return true;
        if (s) {
            const site = branch.sites.get(s);
            if (!site) return false;
            return a ? site.agencies.has(a) : site.all;
        }
        return a ? branch.agencies.has(a) : false;
    }
    const list = cache.userAdminScopes.get(Number(user.id)) || [];
    if (!list.length) return false;
    if (!b) return false;
    return list.some((row) => {
        if (row.branch_id !== b) return false;
        if (row.scope_type === 'branch') return true;
        if (row.scope_type === 'site') return row.site_id === s;
        return row.site_id === s && row.agency_id === a;
    });
}

/**
 * 管理员能否授予这些授权（角色保存 / 角色复制时调用）
 * grants: [{ branch_id, site_id, agency_id, permission_code }]
 */
function canGrant(actor, grants) {
    if (!actor) return false;
    if (isSuperAdmin(actor)) return true;
    if (!hasPermission(actor, 'org.roles.manage')) return false;
    for (const g of grants || []) {
        const code = String(g.permission_code || '');
        if (!catalog.PERMISSIONS[code]) return false;
        const branchId = Number(g.branch_id) || 0;
        const siteId = Number(g.site_id) || 0;
        const agencyId = Number(g.agency_id) || 0;
        if (!branchId) return false;
        if (!hasPermissionIn(actor, code, branchId, agencyId, siteId)) return false;
    }
    return true;
}

/** 管理员能否管理某角色（角色全部授权都在其范围内） */
function canManageRole(actor, roleId) {
    if (!actor) return false;
    if (isSuperAdmin(actor)) return true;
    if (!hasPermission(actor, 'org.roles.manage')) return false;
    const grants = cache.roleGrants.get(Number(roleId)) || [];
    return canGrant(actor, grants);
}

/* ---------------- 审计 ---------------- */

function toJson(val) {
    if (val == null) return null;
    try { return JSON.stringify(val).slice(0, 20000); } catch (_) { return null; }
}

async function writeAudit(entry) {
    if (!entry) return;
    try {
        await getPool().query(
            `INSERT INTO perm_audit_logs
             (action, actor_user_id, actor_username, target_type, target_id, target_label,
              branch_id, site_id, agency_id, before_json, after_json, result, detail, ip, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), CAST(? AS JSON), ?, CAST(? AS JSON), ?, ?)`,
            [
                String(entry.action || 'unknown').slice(0, 48),
                entry.actorUserId != null ? entry.actorUserId : null,
                entry.actorUsername ? String(entry.actorUsername).slice(0, 64) : null,
                entry.targetType ? String(entry.targetType).slice(0, 24) : null,
                entry.targetId != null ? String(entry.targetId).slice(0, 64) : null,
                entry.targetLabel ? String(entry.targetLabel).slice(0, 191) : null,
                entry.branchId != null ? Number(entry.branchId) : null,
                entry.siteId != null ? Number(entry.siteId) : null,
                entry.agencyId != null ? Number(entry.agencyId) : null,
                toJson(entry.before),
                toJson(entry.after),
                entry.result ? String(entry.result).slice(0, 16) : 'ok',
                toJson(entry.detail),
                entry.ip ? String(entry.ip).slice(0, 64) : null,
                entry.userAgent ? String(entry.userAgent).slice(0, 255) : null
            ]
        );
    } catch (err) {
        console.error('[perm_audit_logs]', err.message);
        throw err;
    }
}

/* ---------------- 启动迁移 ---------------- */

/** 保留 users.role 旧值合法化，不做自动授权（用户选择从空白角色开始） */
async function ensureRoles() {
    const db = getPool();
    let normalized = 0;
    try {
        const [fix] = await db.query(
            "UPDATE users SET role='member' WHERE role IS NULL OR role='' OR role='user'"
        );
        normalized = fix && fix.affectedRows ? fix.affectedRows : 0;
    } catch (err) {
        console.warn('[permissions] 角色值归一失败:', err.message);
    }
    return { normalized, promoted: 0 };
}

async function countSuperAdmins() {
    try {
        const [rows] = await getPool().query("SELECT COUNT(*) AS n FROM users WHERE role='superadmin' AND COALESCE(disabled,0)=0");
        return rows[0] ? Number(rows[0].n) || 0 : 0;
    } catch (_) {
        return 0;
    }
}

/** 临时授权到期：定期重算缓存，并让已过期授权的账号重新认证（最大延迟=轮询间隔） */
let expiryTimer = null;
const expiredNotified = new Set();
function startExpiryLoop(intervalMs) {
    if (expiryTimer) return expiryTimer;
    const ms = Math.max(10000, Number(intervalMs) || 60000);
    expiryTimer = setInterval(async () => {
        try {
            const db = getPool();
            const [rows] = await db.query(
                `SELECT user_id, MAX(expires_at) AS last_exp FROM perm_user_roles
                  WHERE expires_at IS NOT NULL AND expires_at <= NOW() GROUP BY user_id`);
            await refresh();
            const fresh = rows.filter((r) => {
                const sig = Number(r.user_id) + ':' + new Date(r.last_exp).getTime();
                if (!(Number(r.user_id) > 0) || expiredNotified.has(sig)) return false;
                expiredNotified.add(sig);
                return true;
            });
            if (fresh.length) authEvents.emitUserInvalidated(fresh.map((r) => Number(r.user_id)), 'assignment_expired');
        } catch (_) { /* 下一轮重试 */ }
    }, ms);
    if (expiryTimer.unref) expiryTimer.unref();
    return expiryTimer;
}

/** 把范围对象序列化为前端可读结构 */
function describeScope(scope) {
    const out = { all: !!(scope && scope.all), branches: {} };
    if (!scope) return out;
    for (const [bid, branch] of scope.branches) {
        out.branches[bid] = { all: !!branch.all, agencies: Array.from(branch.agencies), sites: {} };
        for (const [sid, site] of branch.sites || []) {
            out.branches[bid].sites[sid] = { all: !!site.all, agencies: Array.from(site.agencies) };
        }
    }
    return out;
}

/** 根据一组授权计算有效权限与各自范围（预览用，不写库） */
function previewGrants(grants) {
    const map = new Map();
    map.set(0, (grants || []).map((g) => ({
        branch_id: Number(g.branch_id) || 0,
        site_id: Number(g.site_id) || 0,
        agency_id: Number(g.agency_id) || 0,
        permission_code: String(g.permission_code || '')
    })));
    const scopes = buildScopes([0], map);
    const codes = PERMISSION_IDS.filter((code) => !isScopeEmpty(scopeForCode(scopes, code)));
    const scopeMap = {};
    PERMISSION_IDS.forEach((code) => { scopeMap[code] = describeScope(scopeForCode(scopes, code)); });
    return { codes, scopes: scopeMap };
}

/** 某账号的有效权限详情（含每个角色贡献，超管单独标记） */
function effectiveForUser(user) {
    if (!user) return null;
    const superAdmin = isSuperAdmin(user);
    const roleIds = cache.userRoles.get(Number(user.id)) || [];
    const roles = roleIds.map((rid) => {
        const role = cache.roles.find((r) => Number(r.id) === Number(rid));
        const grants = (cache.roleGrants.get(Number(rid)) || []).map((g) => ({
            branch_id: g.branch_id, site_id: g.site_id, agency_id: g.agency_id, permission_code: g.permission_code
        }));
        return {
            id: Number(rid),
            name: role ? role.name : '',
            grants,
            permissions: Array.from(new Set(grants.map((g) => g.permission_code))).sort()
        };
    });
    return {
        user_id: Number(user.id),
        username: user.username || '',
        superadmin: superAdmin,
        owner: isOwner(user),
        roles,
        permissions: superAdmin ? PERMISSION_IDS.slice() : permissionsForUser(user),
        scopes: superAdmin ? null : permissionsForUser(user).reduce((acc, code) => {
            const scopes = userScopes(user.id) || new Map();
            acc[code] = describeScope(scopeForCode(scopes, code));
            return acc;
        }, {})
    };
}

module.exports = {
    ROLES,
    ROLE_IDS,
    CONFIGURABLE_ROLES,
    PERMISSION_LEVELS,
    PERMISSION_LEVEL_IDS,
    PERMISSIONS,
    PERMISSION_IDS,
    MODULES,
    MODULE_VIEW,
    GROUP_SCOPED_PERMISSIONS,
    DEFAULT_PERMISSION_MATRIX,
    DEFAULT_ROLE_PERMS,
    configure,
    normalizeRole,
    normalizeMatrix,
    normalizePermissionMatrix,
    matrixFromLegacy,
    ensureTable,
    ensureTables,
    refresh,
    getMatrix,
    getPermissionMatrix,
    permissionConfig,
    saveMatrix,
    savePermissionMatrix,
    rolePermissionCodes,
    permissionsForUser,
    hasPermission,
    hasPermissionIn,
    permissionScope,
    allowedScopes,
    allowedScopesFor,
    allowedBranchIds,
    allowedSiteIds,
    allowedAgencyIds,
    scopeAllows,
    scopeCondition,
    getUserOrg,
    getUserAgency,
    scopesFromGrants,
    isSuperAdmin,
    isOwner,
    canManageOrg,
    canGrant,
    canManageRole,
    writeAudit,
    ensureRoles,
    countSuperAdmins,
    startExpiryLoop,
    previewGrants,
    effectiveForUser,
    getCache: () => cache
};
