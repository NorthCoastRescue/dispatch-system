const path = require('path');
const fs = require('fs');
const express = require('express');
const multer = require('multer');
const { query } = require('./lib/db');
const { ensureCsrf, verifyCsrf, verifyPassword, hashPassword, passwordMeetsPolicy, passwordPolicyMessage, formatDateInput } = require('./lib/helpers');
const { CERT_DIR, AVATAR_DIR, processAndSaveCertificate, processAndSaveAvatar, deleteCertificateFile, deleteAvatarFile, publicAvatarUrl } = require('./lib/upload');
const { requireLogin, requirePermission } = require('./middleware/auth');
const { ensureUnifiedSession } = require('../_shared/session');
const permissions = require('../_shared/permissions');
const roleStore = require('../_shared/roleStore');
const authTokens = require('../_shared/authTokens');
const rateLimit = require('../_shared/rateLimit');
const authSecurity = require('../_shared/authSecurity');
const authCore = require('../_shared/authCore');
const totp = require('../_shared/totp');
const secretBox = require('../_shared/secretBox');
const viewToken = require('../_shared/viewToken');
const previewSession = require('../_shared/previewSession');
const { getBranding, getBrandingAsync, loadSettings, saveSettings, getCategoryDefs, ensureReady, getAgencyListFromSettings, getNavGroupsFromSettings, DEFAULT_NAV_GROUPS, isPublicSearchEnabled, redactSettingsForClient } = require('../_shared/systemSettings');
const { writeProfileLog, writeSettingsLog } = require('./lib/orgLog');
const { pool } = require('./lib/db');
const idCards = require('./lib/idCards');
const qrLocal = require('./lib/qrLocal');
const mediaToken = require('../_shared/mediaToken');
const deviceInfo = require('../_shared/deviceInfo');
const certSchema = require('../_shared/certSchema');
const orgStructure = require('../_shared/orgStructure');
const orgModel = require('../_shared/orgModel');
const accountLifecycle = require('./lib/accountLifecycle');
const notifyStore = require('../_shared/notify/store');
const notifyMessage = require('../_shared/notify/message');
const memberIntegrity = require('../_shared/memberIntegrity');

/** 一次性初始化凭证只在本次响应展示，不写入 URL 与日志 */
function setAccountInitNotice(req, notice) {
    if (!req.session || !notice) return;
    if (notice.expiresAt && !notice.expiresAtText) {
        const d = new Date(notice.expiresAt);
        notice.expiresAtText = Number.isNaN(d.getTime())
            ? String(notice.expiresAt)
            : d.toLocaleString('zh-CN', { hour12: false });
    }
    req.session.accountInitNotice = notice;
}

function takeAccountInitNotice(req) {
    if (!req.session || !req.session.accountInitNotice) return null;
    const notice = req.session.accountInitNotice;
    delete req.session.accountInitNotice;
    return notice;
}

function actorFromReq(req) {
    const user = ensureUnifiedSession(req);
    const fp = deviceInfo.fromReq(req);
    return {
        actorUserId: user && user.id != null ? user.id : null,
        actorUsername: user && user.username ? user.username : null,
        ip: fp.ip,
        device: fp.device,
        userAgent: fp.userAgent
    };
}

/**
 * 组织节点是否仍被引用（Q13）。
 * 只有不存在成员、下级组织、库存与业务历史引用时才允许物理删除；
 * 未安装模块导致的缺表/缺列按“无引用”处理。
 */
async function orgNodeReferenced(scopeType, id) {
    const checks = {
        branch: [
            'SELECT 1 FROM sites WHERE branch_id=? LIMIT 1',
            'SELECT 1 FROM members WHERE branch_id=? LIMIT 1',
            'SELECT 1 FROM events WHERE branch_id=? LIMIT 1',
            'SELECT 1 FROM event_assignments WHERE branch_id=? LIMIT 1',
            'SELECT 1 FROM event_unit_dispatches WHERE branch_id=? LIMIT 1',
            'SELECT 1 FROM forms_submissions WHERE branch_id=? LIMIT 1',
            "SELECT 1 FROM inv_stock WHERE holder_type='branch' AND holder_id=? LIMIT 1",
            "SELECT 1 FROM inv_kits WHERE holder_type='branch' AND holder_id=? LIMIT 1",
            "SELECT 1 FROM inv_assets WHERE holder_type='branch' AND holder_id=? LIMIT 1",
            'SELECT 1 FROM perm_role_grants WHERE branch_id=? LIMIT 1',
            'SELECT 1 FROM org_admin_scopes WHERE branch_id=? LIMIT 1'
        ],
        site: [
            'SELECT 1 FROM agencies WHERE site_id=? LIMIT 1',
            'SELECT 1 FROM members WHERE site_id=? LIMIT 1',
            'SELECT 1 FROM events WHERE site_id=? LIMIT 1',
            'SELECT 1 FROM event_assignments WHERE site_id=? LIMIT 1',
            'SELECT 1 FROM event_unit_dispatches WHERE site_id=? LIMIT 1',
            'SELECT 1 FROM forms_submissions WHERE site_id=? LIMIT 1',
            "SELECT 1 FROM inv_stock WHERE holder_type='site' AND holder_id=? LIMIT 1",
            "SELECT 1 FROM inv_kits WHERE holder_type='site' AND holder_id=? LIMIT 1",
            "SELECT 1 FROM inv_assets WHERE holder_type='site' AND holder_id=? LIMIT 1",
            'SELECT 1 FROM perm_role_grants WHERE site_id=? LIMIT 1',
            'SELECT 1 FROM org_admin_scopes WHERE site_id=? LIMIT 1'
        ],
        agency: [
            'SELECT 1 FROM members WHERE agency_id=? LIMIT 1',
            'SELECT 1 FROM event_assignments WHERE agency_id=? LIMIT 1',
            'SELECT 1 FROM event_unit_dispatches WHERE agency_id=? LIMIT 1',
            'SELECT 1 FROM forms_submissions WHERE agency_id=? LIMIT 1',
            "SELECT 1 FROM inv_stock WHERE holder_type='agency' AND holder_id=? LIMIT 1",
            "SELECT 1 FROM inv_kits WHERE holder_type='agency' AND holder_id=? LIMIT 1",
            "SELECT 1 FROM inv_assets WHERE holder_type='agency' AND holder_id=? LIMIT 1",
            'SELECT 1 FROM perm_role_grants WHERE agency_id=? LIMIT 1',
            'SELECT 1 FROM org_admin_scopes WHERE agency_id=? LIMIT 1'
        ]
    }[scopeType] || [];
    for (const sql of checks) {
        try {
            const rows = await query(sql, [id]);
            if (rows.length) return true;
        } catch (err) {
            if (err && (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR')) continue;
            throw err;
        }
    }
    return false;
}

/**
 * 成员是否仍被业务/审计历史引用（Q13）：有引用时禁止物理删除，只能离队（停用）。
 */
async function memberBusinessReferenced(memberId) {
    const checks = [
        "SELECT 1 FROM inv_stock WHERE holder_type='member' AND holder_id=? LIMIT 1",
        "SELECT 1 FROM inv_assets WHERE holder_type='member' AND holder_id=? LIMIT 1",
        "SELECT 1 FROM inv_kits WHERE holder_type='member' AND holder_id=? LIMIT 1",
        'SELECT 1 FROM forms_submissions WHERE member_id=? LIMIT 1',
        'SELECT 1 FROM event_assignments WHERE member_id=? LIMIT 1',
        'SELECT 1 FROM member_org_changes WHERE member_id=? LIMIT 1',
        'SELECT 1 FROM org_profile_logs WHERE member_id=? LIMIT 1'
    ];
    for (const sql of checks) {
        try {
            const rows = await query(sql, [memberId]);
            if (rows.length) return true;
        } catch (err) {
            if (err && (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR')) continue;
            throw err;
        }
    }
    return false;
}

/** 导航卡片 -> 所需权限点（按跳转地址识别，未识别返回空串） */
function navPermission(item) {
    const href = String((item && item.href) || '');
    if (href.indexOf('/rms/dispatch') === 0) return 'dispatch.view';
    if (href.indexOf('/rms/map_display') === 0) return 'dispatch.view';
    if (href.indexOf('/rms/display') === 0) return 'display.view';
    if (href.indexOf('/rms/') === 0) return 'dispatch.terminal.use';
    if (href.indexOf('/admin_edit.php') === 0) return 'org.people.view';
    if (href.indexOf('/system_settings.php') === 0) return 'system.settings.view';
    if (href.indexOf('/permissions.php') === 0) return 'org.roles.view';
    if (href.indexOf('/rtls/map_settings') === 0) return 'rtls.map.manage';
    if (href.indexOf('/device/devices') === 0) return 'device.view';
    if (href.indexOf('/rtls/devices') === 0) return 'device.view';
    if (href.indexOf('/inventory') === 0) return 'inventory.view';
    if (href === '/forms' || href.indexOf('/forms/') === 0) return 'forms.view';
    if (href.indexOf('/login_logs.php') === 0) return '__logs_any__';
    if (href.indexOf('/wbgt/') === 0) return 'wbgt.view';
    return '';
}

/** 进入页面：消费 URL 中的一次性令牌，并签发本页图片专用令牌（旧图片直链随即失效） */
function rotatePageToken(req, scope) {
    const pt = String((req.query && req.query.pt) || '');
    if (!pt || !viewToken.isActive(pt) || viewToken.scopeOf(pt) !== scope) return '';
    viewToken.revoke(pt);
    return viewToken.issue(scope);
}

function redirectWithPageToken(res, basePath, params, scope) {
    const pt = viewToken.issue(scope);
    const qs = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
        if (v != null && String(v) !== '') qs.set(k, String(v));
    });
    qs.set('pt', pt);
    return res.redirect(basePath + '?' + qs.toString());
}

/** 资质状态：正常 / 待核实 / 暂停 / 撤销 */
const CERT_STATUSES = {
    active: { label: '正常', color: '#198754' },
    pending: { label: '待核实', color: '#b45309' },
    suspended: { label: '暂停', color: '#6c757d' },
    revoked: { label: '撤销', color: '#b91c1c' }
};

function normalizeCertStatus(raw) {
    const s = String(raw == null ? '' : raw).trim().toLowerCase();
    return CERT_STATUSES[s] ? s : 'active';
}

let certStatusReady = null;
/** 资质表结构：补 cert_status 与 certs_internal.expiry_date（委托共享模块，幂等） */
function ensureCertColumns() {
    if (certStatusReady) return certStatusReady;
    certStatusReady = certSchema.ensureCertColumns().catch((err) => {
        certStatusReady = null;
        throw err;
    });
    return certStatusReady;
}

function createApp() {
const app = express();
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const mime = String(file.mimetype || '').toLowerCase();
        const name = String(file.originalname || '').toLowerCase();
        const okMime = mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/png';
        const okExt = /\.(jpe?g|png)$/i.test(name);
        // 扩展名或 MIME 其一符合即可进入；最终以文件头校验为准
        if (okMime || okExt) return cb(null, true);
        cb(new Error('仅允许上传 JPG 或 PNG 图片'));
    }
});

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
// Session 由统一入口注入，这里不再单独建 Session

app.use('/assets', express.static(path.join(__dirname, 'assets')));

app.use(async (req, res, next) => {
    res.locals.currentPath = req.path;
    if (req.session) res.locals.csrfToken = ensureCsrf(req);
    const viewer = ensureUnifiedSession(req);
    res.locals.canViewNotifyAdmin = !!viewer && permissions.hasPermission(viewer, 'system.settings.view');
    try {
        const settings = await loadSettings();
        res.locals.branding = settings.branding || getBranding();
        res.locals.pwa = settings.pwa || {};
    } catch (err) {
        res.locals.branding = getBranding();
        res.locals.pwa = {};
    }
    next();
});

// 启动时预热 settings（不阻塞挂载）
ensureReady().catch(() => {});

let unitsReady = null;
/** 单位表（沿用 agencies 表）幂等准备：缺失则建表，空表时从队员现有分区回填；同时保证分局结构存在 */
function ensureUnitsTable() {
    if (unitsReady) return unitsReady;
    unitsReady = (async () => {
        try {
            await orgStructure.ensure(pool);
        } catch (err) {
            console.error('[org] 分局结构初始化失败：', err.message);
        }
        const rows = await query('SELECT COUNT(*) AS n FROM agencies');
        if (!(rows[0] && Number(rows[0].n) > 0)) {
            const existing = await query("SELECT DISTINCT agency FROM members WHERE agency IS NOT NULL AND agency <> ''");
            let sort = 10;
            if (existing.length) {
                for (const r of existing) {
                    await insertUnitIfMissing(r.agency, sort);
                    sort += 10;
                }
            } else {
                // 历史数据为空时，用系统设置里的分区列表回填一次
                try {
                    const list = getAgencyListFromSettings(await loadSettings());
                    for (const name of list) {
                        await insertUnitIfMissing(name, sort);
                        sort += 10;
                    }
                } catch (_) { /* ignore */ }
            }
        }
        await syncMemberOrgFromLegacy();
    })().catch((err) => {
        unitsReady = null;
        throw err;
    });
    return unitsReady;
}

async function insertUnitIfMissing(name, sortOrder) {
    const n = String(name || '').trim();
    if (!n) return;
    const found = await query('SELECT id FROM agencies WHERE name = ? LIMIT 1', [n]);
    if (found.length) return;
    const def = await query('SELECT id FROM branches ORDER BY sort_order, id LIMIT 1');
    if (!def.length) return;
    let site = await query('SELECT id FROM sites WHERE branch_id = ? ORDER BY sort_order, id LIMIT 1', [def[0].id]);
    if (!site.length) {
        const [b] = await query('SELECT name FROM branches WHERE id = ?', [def[0].id]);
        const [r] = await query(
            'INSERT INTO sites (organization_id, branch_id, name, sort_order) VALUES ((SELECT organization_id FROM branches WHERE id = ?), ?, ?, 0)',
            [def[0].id, def[0].id, String((b && b.name) || '') + '迁移站点']);
        site = [{ id: r.insertId }];
    }
    await query('INSERT INTO agencies (name, sort_order, site_id) VALUES (?, ?, ?)', [n, sortOrder, site[0].id]);
}

/**
 * 旧库兼容：把 members.agency（单位名）补成 agency_id/site_id；
 * 仍无归属的历史成员落到默认分局（直属分局）。生产迁移会另行写入 baseline 转隶记录。
 */
async function syncMemberOrgFromLegacy() {
    await query(
        `UPDATE members v JOIN agencies a ON a.name = v.agency
            SET v.agency_id = a.id, v.site_id = a.site_id, v.branch_id = NULL
          WHERE v.agency_id IS NULL AND v.branch_id IS NULL AND v.agency IS NOT NULL AND v.agency <> ''`
    );
    const def = await query('SELECT id FROM branches ORDER BY sort_order, id LIMIT 1');
    if (def.length) {
        await query(
            "UPDATE members SET branch_id = ? WHERE agency_id IS NULL AND site_id IS NULL AND branch_id IS NULL AND (agency IS NULL OR agency = '')",
            [def[0].id]
        );
    }
}

/** 登录者按权限码可管理的单位名称集合；null = 全部分局 */
async function scopedAgencyNames(actor, code) {
    if (!actor) return new Set();
    const scopes = permissions.allowedScopes(actor, code);
    if (scopes.all) return null;
    const branchIds = Array.from(scopes.branches.keys());
    if (!branchIds.length) return new Set();
    const rows = await query(
        'SELECT a.id, a.name, s.branch_id, s.id AS site_id FROM agencies a JOIN sites s ON s.id = a.site_id WHERE s.branch_id IN (?)',
        [branchIds]);
    const names = new Set();
    rows.forEach((a) => {
        const branch = scopes.branches.get(Number(a.branch_id));
        if (!branch) return;
        if (branch.all) return names.add(String(a.name || ''));
        const site = branch.sites.get(Number(a.site_id));
        if (site && (site.all || site.agencies.has(Number(a.id)))) names.add(String(a.name || ''));
    });
    return names;
}

/** 整分局授权（branch.all 即为整分局） */
function scopedBranchAllIds(actor, code) {
    if (!actor) return new Set();
    const scopes = permissions.allowedScopes(actor, code);
    if (scopes.all) return null;
    const ids = new Set();
    scopes.branches.forEach((branch, id) => {
        if (branch.all) ids.add(Number(id));
    });
    return ids;
}

/** 登录者按权限码可管理的站点集合 */
function scopedSiteIds(actor, code) {
    if (!actor) return new Set();
    const scopes = permissions.allowedScopes(actor, code);
    if (scopes.all) return null;
    const ids = new Set();
    scopes.branches.forEach((branch) => {
        for (const sid of branch.sites.keys()) ids.add(Number(sid));
    });
    return ids;
}

/** 成员是否在登录者可管理范围内（单位成员按单位名，直属站点/分局按对应授权） */
function memberInScope(vol, scopedAgencies, branchAllIds, siteIds) {
    if (scopedAgencies === null) return true;
    const v = vol || {};
    if (v.agency_id == null && v.branch_id != null && branchAllIds && branchAllIds.has(Number(v.branch_id))) {
        return true;
    }
    if (v.agency_id == null && v.site_id != null && siteIds && siteIds.has(Number(v.site_id))) {
        return true;
    }
    return scopedAgencies.has(String(v.agency || '').trim());
}

/** 成员是否在登录者授权组织范围内（按成员当前组织归属判断） */
async function memberAllowedFor(viewer, memberId, code) {
    if (!viewer) return false;
    if (permissions.isSuperAdmin(viewer)) return true;
    const id = Number(memberId) || 0;
    if (!id) return false;
    const rows = await query(
        `SELECT COALESCE(m.branch_id, s.branch_id) AS branch_id,
                COALESCE(m.site_id, a.site_id) AS site_id,
                COALESCE(m.agency_id, 0) AS agency_id
           FROM members m
           LEFT JOIN agencies a ON a.id = m.agency_id
           LEFT JOIN sites s ON s.id = COALESCE(m.site_id, a.site_id)
          WHERE m.id = ? LIMIT 1`, [id]);
    const org = rows[0] || {};
    if (!Number(org.branch_id)) return false;
    return permissions.hasPermissionIn(viewer, code || 'org.people.view',
        Number(org.branch_id), Number(org.agency_id) || 0, Number(org.site_id) || 0);
}

/** 单位列表 + 成员数（供 admin_edit「单位分类」与成员归属选择使用） */
async function unitsForPage() {
    await ensureUnitsTable();
    const rows = await query(
        `SELECT a.id, a.name, a.sort_order, a.enabled, a.site_id, s.name AS site_name,
                s.branch_id, b.name AS branch_name,
                COUNT(v.id) AS member_count
           FROM agencies a
      LEFT JOIN sites s ON s.id = a.site_id
      LEFT JOIN branches b ON b.id = s.branch_id
      LEFT JOIN members v ON v.agency_id = a.id
       GROUP BY a.id, a.name, a.sort_order, a.enabled, a.site_id, s.name, s.branch_id, b.name
       ORDER BY b.sort_order ASC, s.sort_order ASC, a.sort_order ASC, a.name ASC`
    );
    const unassigned = await query("SELECT COUNT(*) AS n FROM members WHERE agency_id IS NULL AND site_id IS NULL AND branch_id IS NULL");
    return {
        rows: (rows || []).map((r) => ({
            id: Number(r.id),
            name: String(r.name || ''),
            sortOrder: Number(r.sort_order) || 0,
            enabled: Number(r.enabled) === 1,
            siteId: r.site_id == null ? null : Number(r.site_id),
            siteName: String(r.site_name || ''),
            branchId: r.branch_id == null ? null : Number(r.branch_id),
            branchName: String(r.branch_name || ''),
            memberCount: Number(r.member_count) || 0
        })),
        unassigned: Number((unassigned[0] || {}).n) || 0
    };
}

/** 站点列表（供 admin_edit「单位分类」选择上级站点） */
async function sitesForPage() {
    await ensureUnitsTable();
    const rows = await query(
        `SELECT s.id, s.organization_id, s.branch_id, s.name, s.sort_order, s.enabled,
                b.name AS branch_name,
                (SELECT COUNT(*) FROM agencies a WHERE a.site_id = s.id) AS unit_count
           FROM sites s JOIN branches b ON b.id = s.branch_id
          ORDER BY b.sort_order ASC, s.sort_order ASC, s.name ASC`);
    return (rows || []).map((r) => ({
        id: Number(r.id),
        organizationId: Number(r.organization_id),
        branchId: Number(r.branch_id),
        branchName: String(r.branch_name || ''),
        name: String(r.name || ''),
        sortOrder: Number(r.sort_order) || 0,
        enabled: Number(r.enabled) === 1,
        unitCount: Number(r.unit_count) || 0
    }));
}

/** 分局列表（供 admin_edit「单位分类」选择上级分局） */
async function branchesForPage() {
    await ensureUnitsTable();
    const rows = await query(
        `SELECT b.id, b.name, b.sort_order, b.enabled, b.organization_id,
                (SELECT COUNT(*) FROM sites s WHERE s.branch_id = b.id) AS site_count,
                (SELECT COUNT(*) FROM agencies a JOIN sites s2 ON s2.id = a.site_id WHERE s2.branch_id = b.id) AS unit_count
           FROM branches b ORDER BY b.sort_order ASC, b.name ASC`);
    return (rows || []).map((r) => ({
        id: Number(r.id),
        name: String(r.name || ''),
        organizationId: Number(r.organization_id) || 0,
        sortOrder: Number(r.sort_order) || 0,
        enabled: Number(r.enabled) === 1,
        siteCount: Number(r.site_count) || 0,
        unitCount: Number(r.unit_count) || 0
    }));
}

/** 单位启用列表：写回 rms.agency_list，保持旧接口（广播范围/展示页）一致 */
async function syncAgencyListSetting() {
    try {
        const rows = await query('SELECT name FROM agencies WHERE enabled = 1 ORDER BY sort_order ASC, name ASC');
        const value = rows.map((r) => r.name).join('\n');
        await query(
            `INSERT INTO settings (category, setting_key, setting_value)
             VALUES ('rms', 'agency_list', ?)
             ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
            [value]
        );
    } catch (err) {
        console.error('[units] 同步分区设置失败:', err && err.message ? err.message : err);
    }
}

async function agenciesForPage() {
    try {
        await ensureUnitsTable();
        const rows = await query('SELECT name FROM agencies WHERE enabled = 1 ORDER BY sort_order ASC, name ASC');
        if (rows.length) return rows.map((r) => String(r.name));
    } catch (err) {
        console.error('[units] 读取单位失败，回退到系统设置:', err && err.message ? err.message : err);
    }
    try {
        return getAgencyListFromSettings(await loadSettings());
    } catch (_) {
        return [];
    }
}

function currentUser(req) {
    const user = ensureUnifiedSession(req);
    if (!user) return null;
    // 预览身份按角色渲染，保留服务端校验过的草稿范围
    if (user.preview) return user;
    return {
        id: user.id,
        username: user.username,
        role: user.role
    };
}

let memberColsReady = null;
/** 队员联系方式列：邮箱 / 微信 / 紧急联系人（幂等，进程内只执行一次） */
function ensureMemberColumns() {
    if (require('../_shared/schemaContract').managed()) return Promise.resolve(true);
    if (memberColsReady) return memberColsReady;
    memberColsReady = (async () => {
        const cols = [
            ['email', 'VARCHAR(128) NULL'],
            ['wechat', 'VARCHAR(64) NULL'],
            ['emergency_contact', 'VARCHAR(64) NULL'],
            ['emergency_phone', 'VARCHAR(20) NULL']
        ];
        for (const [name, def] of cols) {
            const exists = await query(`SHOW COLUMNS FROM members LIKE '${name}'`);
            if (!exists.length) {
                await query(`ALTER TABLE members ADD COLUMN ${name} ${def}`);
            }
        }
    })().catch((err) => {
        memberColsReady = null;
        throw err;
    });
    return memberColsReady;
}

/** 个人资料页反馈文案 */
const PROFILE_MSGS = {
    saved: { text: '资料已保存', ok: true },
    username_taken: { text: '登录名已被占用，请换一个', ok: false },
    username_bad: { text: '登录名不能为空，且不能包含空格或 < > " \' &', ok: false },
    email_bad: { text: '邮箱格式不正确', ok: false },
    avatar_saved: { text: '头像已更新', ok: true },
    avatar_failed: { text: '头像上传失败，请确认是 JPG / PNG 且不超过 8MB', ok: false },
    cert_ok: { text: '资质已提交，等待管理员核实', ok: true },
    cert_failed: { text: '资质提交失败，请检查资质名称与日期', ok: false },
    no_member: { text: '当前账号未绑定队员档案，请联系管理员', ok: false }
};

/** 页面反馈文案：ok=false 时按错误样式展示 */
function flashMsg(reqQuery) {
    if (reqQuery.msg === 'deleted') return { text: '资质及原图已删除', ok: true };
    if (reqQuery.msg === 'vol_deleted') return { text: '队员档案及关联数据已删除', ok: true };
    if (reqQuery.msg === 'cert_updated') return { text: '资质信息已更新', ok: true };
    if (reqQuery.msg === 'base_updated') return { text: '基础信息已保存', ok: true };
    if (reqQuery.msg === 'id_card_added') return { text: '证件已添加', ok: true };
    if (reqQuery.msg === 'id_card_saved') return { text: '证件已保存', ok: true };
    if (reqQuery.msg === 'id_card_lost') return { text: '已挂失，扫码将显示证件号与挂失提示', ok: true };
    if (reqQuery.msg === 'id_card_restored') return { text: '已解除挂失', ok: true };
    if (reqQuery.msg === 'id_card_deleted') return { text: '证件已删除', ok: true };
    if (reqQuery.msg === 'reauth_fail') return { text: '二次授权失败，操作未执行', ok: false };
    if (reqQuery.msg === '2fa_on') return { text: '双因素认证已开启', ok: true };
    if (reqQuery.msg === '2fa_off') return { text: '双因素认证已关闭', ok: true };
    if (reqQuery.msg === '2fa_bad') return { text: '动态验证码不正确，未能开启 2FA', ok: false };
    if (reqQuery.msg === 'unit_added') return { text: '单位已添加', ok: true };
    if (reqQuery.msg === 'unit_renamed') return { text: '单位已更名，队员归属已同步更新', ok: true };
    if (reqQuery.msg === 'unit_toggled') return { text: '单位启用状态已更新', ok: true };
    if (reqQuery.msg === 'unit_deleted') return { text: '单位已删除', ok: true };
    if (reqQuery.msg === 'unit_name_empty') return { text: '单位名称不能为空', ok: false };
    if (reqQuery.msg === 'unit_dup') return { text: '单位名称已存在', ok: false };
    if (reqQuery.msg === 'unit_in_use') return { text: '该单位下还有队员，请先调整归属后再删除', ok: false };
    if (reqQuery.msg === 'unit_missing') return { text: '单位不存在或已被删除', ok: false };
    if (reqQuery.msg === 'branch_added') return { text: '分局已添加', ok: true };
    if (reqQuery.msg === 'branch_renamed') return { text: '分局已更名', ok: true };
    if (reqQuery.msg === 'branch_deleted') return { text: '分局已删除', ok: true };
    if (reqQuery.msg === 'branch_name_empty') return { text: '分局名称不能为空', ok: false };
    if (reqQuery.msg === 'branch_dup') return { text: '分局名称已存在', ok: false };
    if (reqQuery.msg === 'branch_in_use') return { text: '该分局下还有单位，请先把单位划到其他分局', ok: false };
    if (reqQuery.msg === 'branch_last') return { text: '至少保留一个分局', ok: false };
    if (reqQuery.msg === 'branch_missing') return { text: '分局不存在或已被删除', ok: false };
    if (reqQuery.msg === 'unit_branch_set') return { text: '单位所属分局已更新', ok: true };
    if (reqQuery.msg === 'roles_saved') return { text: '权限角色已保存', ok: true };
    return { text: '', ok: true };
}

function cardScanPayload(cardNo, branding) {
    const base = branding && branding.id_card_scan_base;
    return qrLocal.scanTarget(cardNo, base);
}

function foundCardLinkFromSettings(settings, cardNo) {
    const b = (settings && settings.branding) || {};
    if (String(b.id_card_found_enabled || '0') !== '1') return null;
    const label = String(b.id_card_found_label || '').trim();
    let url = String(b.id_card_found_url || '').trim();
    if (!label || !url) return null;
    if (url.includes('{no}')) {
        url = url.replace(/\{no\}/g, encodeURIComponent(String(cardNo || '')));
    }
    return { label, url };
}

async function loadMemberCerts(memberId, pageToken) {
    const certsIn = (await query(
        'SELECT * FROM certs_internal WHERE member_id = ? ORDER BY issue_date DESC',
        [memberId]
    )).map((c) => ({
        ...c,
        issue_date: formatDateInput(c.issue_date),
        expiry_date: formatDateInput(c.expiry_date),
        cert_src: mediaToken.certUrl(c.image_url, pageToken)
    }));
    const certsOut = (await query(
        'SELECT * FROM certs_external WHERE member_id = ? ORDER BY expiry_date DESC',
        [memberId]
    )).map((c) => ({
        ...c,
        issue_date: formatDateInput(c.issue_date),
        expiry_date: formatDateInput(c.expiry_date),
        cert_src: mediaToken.certUrl(c.image_url, pageToken)
    }));
    return { certsIn, certsOut };
}

async function profileFromMemberRow(row, pageToken) {
    if (!row) {
        return { member: null, certsIn: [], certsOut: [], avatarUrl: '' };
    }
    const member = { ...row, join_date: formatDateInput(row.join_date) };
    const certs = await loadMemberCerts(member.id, pageToken);
    return {
        member,
        certsIn: certs.certsIn,
        certsOut: certs.certsOut,
        avatarUrl: publicAvatarUrl(member.avatar_url, pageToken)
    };
}

async function lookupMemberProfile(q, pageToken) {
    const rows = await query(
        'SELECT id, name, badge_number, blood_type, join_date, status, avatar_url, agency FROM members WHERE name LIKE ? OR badge_number = ? LIMIT 1',
        [`%${q}%`, q]
    );
    return profileFromMemberRow(rows[0] || null, pageToken);
}

async function lookupMemberById(vid, pageToken) {
    const id = Number(vid);
    if (!id) return profileFromMemberRow(null, pageToken);
    const rows = await query(
        'SELECT id, name, badge_number, blood_type, join_date, status, avatar_url, agency FROM members WHERE id = ? LIMIT 1',
        [id]
    );
    return profileFromMemberRow(rows[0] || null, pageToken);
}

function exposeCardErr(err) {
    if (err && err.expose) return err.message;
    return '';
}

function safeRedirectTarget(raw) {
    if (!raw || typeof raw !== 'string') return '/dashboard.php';
    if (!raw.startsWith('/') || raw.startsWith('//')) return '/dashboard.php';
    return raw;
}

// 首页
app.get(['/', '/index.php'], (req, res) => {
    if (ensureUnifiedSession(req)) return res.redirect('/dashboard.php');
    return res.redirect('/login.php');
});

// 登录
app.get('/login.php', (req, res) => {
    if (ensureUnifiedSession(req)) {
        return res.redirect(safeRedirectTarget(req.query.redirect));
    }
    const csrf = ensureCsrf(req);
    const pending = authSecurity.getPending2fa(req);
    if (pending) {
        return res.render('login_2fa', {
            user: null,
            error: '',
            redirect: req.query.redirect || '',
            username: pending.username,
            csrf
        });
    }
    res.render('login', { user: null, error: '', redirect: req.query.redirect || '', csrf });
});

app.post('/login.php', async (req, res) => {
    const username = (req.body.username || '').trim();
    const password = req.body.password || '';
    const redirect = safeRedirectTarget(req.body.redirect || req.query.redirect);
    const csrf = ensureCsrf(req);
    if (!verifyCsrf(req)) {
        return res.status(403).render('login', {
            user: null,
            error: '安全校验失败，请刷新页面后重试。',
            redirect,
            csrf
        });
    }
    try {
        const result = await authCore.login({ req, res, username, password, source: 'portal' });
        if (result.ok) return res.redirect(redirect || '/dashboard.php');
        if (result.need2fa) {
            const pending = authSecurity.getPending2fa(req);
            return res.render('login_2fa', {
                user: null,
                error: '',
                redirect,
                username: (pending && pending.username) || username,
                csrf
            });
        }
        return res.render('login', {
            user: null,
            error: result.status === 401 ? '用户名或密码不正确。' : result.message,
            redirect,
            csrf
        });
    } catch (err) {
        console.error(err);
        res.render('login', { user: null, error: '服务器内部错误，请稍后重试。', redirect, csrf });
    }
});

app.post('/login_2fa.php', async (req, res) => {
    const redirect = safeRedirectTarget(req.body.redirect || req.query.redirect);
    const csrf = ensureCsrf(req);
    const pending = authSecurity.getPending2fa(req);
    if (!pending) {
        return res.redirect('/login.php?redirect=' + encodeURIComponent(redirect));
    }
    if (!verifyCsrf(req)) {
        return res.status(403).render('login_2fa', {
            user: null,
            error: '安全校验失败，请刷新页面后重试。',
            redirect,
            username: pending.username,
            csrf
        });
    }
    try {
        const code = req.body.totp || req.body.code || '';
        const result = await authCore.login({
            req, res, username: pending.username, totp: code || '-', source: 'portal'
        });
        if (result.ok) return res.redirect(redirect || '/dashboard.php');
        if (result.need2fa) {
            return res.render('login_2fa', {
                user: null,
                error: result.status === 401 ? '动态验证码不正确。' : (result.message || ''),
                redirect,
                username: pending.username,
                csrf
            });
        }
        return res.render('login', { user: null, error: result.message, redirect, csrf });
    } catch (err) {
        console.error(err);
        return res.status(500).render('login_2fa', {
            user: null,
            error: '服务器内部错误，请稍后重试。',
            redirect,
            username: pending.username,
            csrf
        });
    }
});

function initTokenErrorText(reason) {
    const map = {
        not_found: '初始化链接无效，请向管理员重新申请。',
        used: '该初始化链接已使用，请直接登录或联系管理员重置密码。',
        revoked: '该初始化链接已被重新发放或撤销，请使用最新链接。',
        expired: '初始化链接已过期，请联系管理员重新发放。',
        already_set: '该账号已完成初始化，请直接登录。'
    };
    return map[reason] || '初始化链接不可用，请联系管理员。';
}

// 账号初始化：成员凭管理员发放的一次性链接自行设置密码
app.get('/account_init.php', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    const csrf = ensureCsrf(req);
    const token = String(req.query.token || '').trim();
    if (!token) {
        return res.status(400).render('account_init', {
            csrf, token: '', state: null, error: initTokenErrorText('not_found'), done: false
        });
    }
    try {
        const state = await accountLifecycle.findInitToken(pool, token);
        if (!state.valid) {
            return res.status(400).render('account_init', {
                csrf, token: '', state: null, error: initTokenErrorText(state.reason), done: false
            });
        }
        return res.render('account_init', { csrf, token, state: state.row, error: '', done: false });
    } catch (err) {
        console.error('[account_init]', err);
        return res.status(500).render('account_init', {
            csrf, token: '', state: null, error: '服务器内部错误，请稍后重试。', done: false
        });
    }
});

app.post('/account_init.php', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    const csrf = ensureCsrf(req);
    if (!verifyCsrf(req)) {
        return res.status(403).render('account_init', {
            csrf, token: '', state: null, error: '安全校验失败，请刷新页面后重试。', done: false
        });
    }
    const token = String(req.body.token || '').trim();
    const password = String(req.body.password || '');
    const confirm = String(req.body.password_confirm || '');
    let state = null;
    try {
        state = await accountLifecycle.findInitToken(pool, token);
    } catch (_) { /* 下方统一提示 */ }
    if (!state || !state.valid) {
        return res.status(400).render('account_init', {
            csrf, token: '', state: null,
            error: initTokenErrorText(state ? state.reason : 'not_found'), done: false
        });
    }
    if (password !== confirm) {
        return res.status(400).render('account_init', {
            csrf, token, state: state.row, error: '两次输入的密码不一致。', done: false
        });
    }
    try {
        const result = await accountLifecycle.redeemInitToken(token, password);
        await writeProfileLog(pool, {
            action: 'init_account_password',
            actorUserId: null,
            actorUsername: 'self_service',
            memberId: result.memberId,
            targetUserId: result.userId,
            entityType: 'user',
            entityId: result.userId,
            summary: `账号 ${result.username} 完成首次密码设置`
        });
        return res.render('account_init', {
            csrf, token: '', state: null, error: '', done: true
        });
    } catch (err) {
        const messages = {
            BAD_PASSWORD: passwordPolicyMessage(),
            TOKEN_EXPIRED: initTokenErrorText('expired'),
            TOKEN_USED: initTokenErrorText('used'),
            TOKEN_INVALID: initTokenErrorText('not_found'),
            ALREADY_SET: initTokenErrorText('already_set')
        };
        if (messages[err.code]) {
            return res.status(400).render('account_init', {
                csrf, token: err.code === 'BAD_PASSWORD' ? token : '',
                state: err.code === 'BAD_PASSWORD' ? state.row : null,
                error: messages[err.code],
                done: false
            });
        }
        console.error('[account_init]', err);
        return res.status(500).render('account_init', {
            csrf, token: '', state: null, error: '服务器内部错误，请稍后重试。', done: false
        });
    }
});

/** 退出登录时释放该用户的视频播放会话（设备模块不可用时忽略）。 */
function cleanupPlayback(user) {
    if (!user || user.id == null) return;
    try {
        const gb = require('../device/lib/gb28181');
        const { getCorePool } = require('../_shared/db');
        gb.revokeUserPlay(getCorePool(), user.id).catch(() => {});
    } catch (_) { /* ignore */ }
}

function finishLogout(req, res) {
    cleanupPlayback(currentUser(req));
    authCore.logout(req, res).finally(() => {
        if (res.headersSent) return;
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        res.redirect('/login.php');
    });
}

app.post('/logout.php', (req, res) => {
    finishLogout(req, res);
});

app.post('/logout-all.php', requireLogin, async (req, res) => {
    if (!verifyCsrf(req)) return res.status(403).send('安全校验失败，请刷新页面后重试。');
    const user = currentUser(req);
    try {
        cleanupPlayback(user);
        if (user && user.id) await authCore.invalidateUser(user.id, 'logout_all');
    } finally {
        authTokens.clearAuthCookies(req, res);
        if (req.session) {
            await new Promise((resolve) => req.session.destroy(() => resolve()));
        }
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        res.redirect('/login.php');
    }
});

app.get('/logout.php', (req, res) => {
    if (authTokens.isCrossSiteGet(req)) {
        res.set('Cache-Control', 'no-store');
        return res.status(400).send(
            '<!DOCTYPE html><meta charset="utf-8"><title>退出</title>'
            + '<p>请确认退出登录。</p>'
            + '<form method="POST" action="/logout.php"><button type="submit">确认退出</button></form>'
        );
    }
    finishLogout(req, res);
});

// 导航页
app.get('/dashboard.php', requireLogin, async (req, res) => {
    let navGroups = [];
    try {
        navGroups = getNavGroupsFromSettings(await loadSettings());
    } catch (_) {
        navGroups = getNavGroupsFromSettings(null);
    }
    const user = currentUser(req);
    // 先按权限过滤卡片；整组都没有可见卡片时由页面直接跳过该分组
    navGroups = navGroups.map((group) => ({
        id: group.id,
        label: group.label,
        items: (group.items || []).filter((it) => {
            if (!it || it.enabled === false) return false;
            // 导航可见性只由「权限管理」的权限码决定，不再使用账号旧角色
            const perm = navPermission(it);
            if (perm === '__superadmin__') {
                if (!permissions.isSuperAdmin(user)) return false;
                it.admin_only = true;
                return true;
            }
            // 日志页由各模块独立日志权限共同控制，命中任一即可显示
            if (perm === '__logs_any__') {
                const ok = ['system.logs.view', 'dispatch.record.view', 'org.log.view', 'system.audit.view']
                    .some((code) => permissions.hasPermission(user, code));
                if (!ok) return false;
                it.admin_only = true;
                return true;
            }
            if (perm) {
                if (!permissions.hasPermission(user, perm)) return false;
                it.admin_only = true;
                return true;
            }
            it.admin_only = false;
            return true;
        })
    }));
    res.render('dashboard', { user, navGroups });
});

app.get('/login_logs.php', requireLogin, (req, res, next) => {
    const viewer = currentUser(req);
    const allowed = ['system.logs.view', 'dispatch.record.view', 'org.log.view', 'system.audit.view', 'device.view']
        .some((code) => permissions.hasPermission(viewer, code));
    if (!allowed) return res.status(403).send('拒绝访问：没有日志查看权限');
    next();
}, async (req, res) => {
    try {
        const viewer = currentUser(req);
        const allKinds = (await authSecurity.listAuditLogs({ kind: 'login', page: 1 })).kinds || [];
        const canSystemLogs = permissions.hasPermission(viewer, 'system.logs.view');
        const canDispatchLogs = permissions.hasPermission(viewer, 'dispatch.record.view');
        const canProfileLogs = permissions.hasPermission(viewer, 'org.log.view');
        const canAuditLogs = permissions.hasPermission(viewer, 'system.audit.view');
        const canDeviceLogs = permissions.hasPermission(viewer, 'device.view');
        const kinds = allKinds.filter((k) => {
            if (k.id === 'login' || k.id === 'settings') return canSystemLogs;
            if (k.id === 'event' || k.id === 'message' || k.id === 'status') return canDispatchLogs;
            if (k.id === 'profile') return canProfileLogs;
            return false;
        });
        if (canDeviceLogs) kinds.push({ id: 'device', label: '设备' });
        if (canAuditLogs) kinds.push({ id: 'permissions', label: '权限审计' });
        let kind = String(req.query.kind || '');
        if (!kind || !kinds.some((k) => k.id === kind)) kind = kinds.length ? kinds[0].id : '';
        if (!kind) {
            return res.status(403).send('拒绝访问：没有该模块日志的查看权限');
        }
        if (kind === 'device') {
            const page = Math.max(1, parseInt(req.query.page, 10) || 1);
            const pageSize = 50;
            const q = String(req.query.q || '').trim();
            const where = [];
            const params = [];
            if (q) {
                const like = '%' + q.slice(0, 64) + '%';
                where.push('(l.device_id LIKE ? OR l.action LIKE ? OR l.actor_username LIKE ? OR l.ip LIKE ? OR l.device LIKE ?)');
                params.push(like, like, like, like, like);
            }
            const deviceScope = permissions.allowedScopes(viewer, 'device.view');
            if (!deviceScope.all) {
                const scoped = permissions.scopeCondition(deviceScope, {
                    branch: 'd.branch_id', site: 'd.site_id', agency: 'd.agency_id'
                });
                where.push(scoped.sql);
                params.push(...scoped.params);
            }
            const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
            const fromSql = 'FROM device_admin_logs l LEFT JOIN devices d ON d.device_no=l.device_id';
            const [countRows] = await pool.query('SELECT COUNT(*) n ' + fromSql + ' ' + clause, params);
            const [rows] = await pool.query(
                `SELECT l.id, DATE_FORMAT(l.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
                        l.device_id, l.action, l.actor_username, l.ip, l.device
                   ${fromSql} ${clause} ORDER BY l.id DESC LIMIT ? OFFSET ?`,
                [...params, pageSize, (page - 1) * pageSize]
            );
            const labels = {
                create: '登记设备', update: '编辑设备', status: '设备状态', delete: '删除设备',
                bind: '绑定', unbind: '解绑', 'service.update': '接入服务',
                'credential.create': '生成接入凭据', 'credential.revoke': '撤销接入凭据',
                'gb28181.bind': '绑定GB28181', 'gb28181.unbind': '解绑GB28181',
                'gb28181.catalog.sync': '同步目录', 'gb28181.credential.create': '生成SIP凭据',
                'gb28181.credential.revoke': '撤销SIP凭据', 'gb28181.media.start': '开始点播',
                'gb28181.media.stop': '停止点播', 'gb28181.ptz': '云台控制',
                'gb28181.record.query': '查询录像', 'gb28181.playback.control': '回放控制',
                'gb28181.download.start': '开始下载', 'gb28181.download.stop': '停止下载',
                'gb28181.capability.update': '通道能力', 'gb28181.channel.location': '通道位置'
            };
            return res.render('login_logs', {
                user: currentUser(req),
                logs: rows.map((r) => ({
                    created_at: r.created_at,
                    actor: r.actor_username || '',
                    summary: (labels[r.action] || r.action || '') + (r.device_id ? '：' + r.device_id : ''),
                    extra: r.action || '',
                    ip: r.ip || '',
                    device: r.device || ''
                })),
                total: Number(countRows[0].n) || 0,
                page,
                pageSize,
                retentionDays: 0,
                q,
                success: '',
                kind: 'device',
                kinds
            });
        }
        if (kind === 'permissions') {
            const page = Math.max(1, parseInt(req.query.page, 10) || 1);
            const pageSize = 30;
            const q = String(req.query.q || '').trim();
            const where = [];
            const params = [];
            if (q) {
                where.push('(actor_username LIKE ? OR target_label LIKE ? OR action LIKE ?)');
                params.push('%' + q + '%', '%' + q + '%', '%' + q + '%');
            }
            const auditScope = permissions.allowedScopes(viewer, 'system.audit.view');
            if (!auditScope.all) {
                const scoped = permissions.scopeCondition(auditScope, {
                    branch: 'branch_id', site: 'site_id', agency: 'agency_id'
                });
                where.push(scoped.sql);
                params.push(...scoped.params);
            }
            const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
            const [countRows] = await pool.query('SELECT COUNT(*) n FROM perm_audit_logs ' + clause, params);
            const [rows] = await pool.query(
                `SELECT action, actor_username, target_type, target_label, result, ip, created_at
                   FROM perm_audit_logs ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
                [...params, pageSize, (page - 1) * pageSize]
            );
            const labels = {
                role_create: '创建角色', role_update: '修改角色', role_disable: '停用角色',
                role_delete: '删除角色', role_duplicate: '复制角色', role_grants_update: '分配权限',
                role_user_assign: '分配用户角色', role_user_remove: '移除用户角色'
            };
            return res.render('login_logs', {
                user: currentUser(req),
                logs: rows.map((r) => ({
                    created_at: r.created_at,
                    actor: r.actor_username || '',
                    summary: (labels[r.action] || r.action) + (r.target_label ? '：' + r.target_label : ''),
                    extra: [r.target_type, r.result].filter(Boolean).join(' / '),
                    ip: r.ip || '',
                    device: ''
                })),
                total: Number(countRows[0].n) || 0,
                page,
                pageSize,
                retentionDays: 0,
                q,
                success: '',
                kind: 'permissions',
                kinds
            });
        }
        const logCode = kind === 'profile' ? 'org.log.view'
            : ((kind === 'event' || kind === 'message' || kind === 'status')
                ? 'dispatch.record.view' : 'system.logs.view');
        const logScope = permissions.allowedScopes(viewer, logCode);
        const data = await authSecurity.listAuditLogs({
            kind,
            page: req.query.page,
            success: req.query.success,
            q: req.query.q,
            scope: logScope
        });
        res.render('login_logs', {
            user: currentUser(req),
            logs: data.rows,
            total: data.total,
            page: data.page,
            pageSize: data.pageSize,
            retentionDays: data.retentionDays,
            q: String(req.query.q || ''),
            success: String(req.query.success || ''),
            kind: data.kind,
            kinds
        });
    } catch (err) {
        console.error(err);
        res.status(500).send('读取日志失败');
    }
});

// 系统设置（查看需 system.settings.view，保存需 system.settings.manage）
app.get('/system_settings.php', requirePermission('system.settings.view'), async (req, res) => {
    const settings = await loadSettings();
    const viewer = currentUser(req);
    const isSuper = permissions.isSuperAdmin(viewer);
    // 角色权限已迁移到独立的权限管理页，此处不再渲染权限矩阵
    // hidden 分类/分组不在设置页展示（如已迁移到人员管理的「分区/单位」），此处做浅拷贝以免污染全局定义
    const categoryDefs = getCategoryDefs();
    const categories = {};
    Object.keys(categoryDefs).forEach((key) => {
        const cat = categoryDefs[key];
        if (!cat || cat.hidden) return;
        const copy = Object.assign({}, cat);
        if (cat.sections) {
            copy.sections = {};
            Object.keys(cat.sections).forEach((groupKey) => {
                const group = cat.sections[groupKey];
                if (group && !group.hidden) copy.sections[groupKey] = group;
            });
        }
        categories[key] = copy;
    });
    const [notifyRules, notifyChannels, notifyTemplates] = await Promise.all([
        notifyStore.listAllRules(pool).catch(() => []),
        notifyStore.listChannels(pool).catch(() => []),
        notifyStore.listTemplates(pool).catch(() => [])
    ]);
    const messageCatalog = notifyMessage.catalog();
    res.render('system_settings', {
        user: viewer,
        csrf: ensureCsrf(req),
        settings: redactSettingsForClient(settings),
        categories,
        navGroups: getNavGroupsFromSettings(settings),
        defaultNavGroups: DEFAULT_NAV_GROUPS,
        actorHas2fa: await authSecurity.userHas2fa((viewer || {}).id),
        isSuperAdmin: isSuper,
        canManageSettings: permissions.hasPermission(viewer, 'system.settings.manage'),
        canManageDeviceAlarms: permissions.hasPermission(viewer, 'device.manage'),
        canManageNotify: permissions.hasPermission(viewer, 'system.settings.manage'),
        rules: notifyRules,
        channels: notifyChannels,
        templates: notifyTemplates,
        messageCatalog,
        saved: String(req.query.saved || ''),
        activeCat: String(req.query.cat || '')
    });
});

// 通知配置已并入系统设置页，旧地址直接跳过去
app.get('/notify_admin.php', requirePermission('system.settings.view'), (req, res) => {
    res.redirect('/system_settings.php?cat=notify');
});

app.post('/notify_admin.php', requirePermission('system.settings.manage'), async (req, res) => {
    if (!verifyCsrf(req)) return res.status(403).send('安全校验失败，请刷新页面后重试。');
    const b = req.body || {};
    const action = String(b.action || '');
    try {
        if (action === 'rule_save') {
            const eventKey = String(b.event_key || '').trim();
            if (!eventKey) return res.status(400).send('请选择要通知的事件');
            const direct = /^dispatch\.(assignment|message)\./.test(eventKey);
            const emergency = eventKey.indexOf('emergency') !== -1;
            const isDeviceEvent = /^(device|video)\./.test(eventKey);
            const isInventoryEvent = /^inventory\./.test(eventKey);
            const codes = ['wecom', 'webhook', 'smtp'].filter((c) => b['ch_' + c] === '1');
            await notifyStore.saveRule(pool, {
                id: b.id,
                module: /^video\./.test(eventKey) ? 'video' : (isDeviceEvent ? 'device' : (isInventoryEvent ? 'inventory' : 'dispatch')),
                event_key: eventKey,
                severity_min: 'info',
                internal_enabled: b.internal_enabled === '1',
                external_enabled: codes.length > 0,
                channel_codes: codes,
                recipient_rule: {
                    permission: direct ? 'dispatch.terminal.use'
                        : (isDeviceEvent ? 'device.view' : (isInventoryEvent ? 'inventory.view' : 'dispatch.view'))
                },
                priority: 100,
                quiet_hours_respect: emergency ? false : true,
                enabled: b.enabled === '1'
            });
        } else if (action === 'rule_delete') {
            await notifyStore.deleteRule(pool, b.id);
        } else if (action === 'template_save') {
            await notifyStore.saveTemplate(pool, b);
        } else if (action === 'template_delete') {
            await notifyStore.deleteTemplate(pool, b.code, b.channel_code);
        } else if (action === 'channel_save') {
            await notifyStore.saveChannel(pool, b);
            const patch = {};
            if (b.code === 'wecom') {
                patch.wecom_app_corp_id = String(b.wecom_app_corp_id || '').trim();
                patch.wecom_app_agent_id = String(b.wecom_app_agent_id || '').trim();
                patch.wecom_app_secret = String(b.wecom_app_secret || '');
                patch.wecom_api_base = String(b.wecom_api_base || '').trim();
                patch.wecom_api_key = String(b.wecom_api_key || '');
            } else if (b.code === 'webhook') {
                patch.webhook_url = String(b.webhook_url || '').trim();
                patch.webhook_secret = String(b.webhook_secret || '');
            } else if (b.code === 'smtp') {
                patch.smtp_host = String(b.smtp_host || '').trim();
                patch.smtp_port = String(b.smtp_port || '').trim();
                patch.smtp_secure = String(b.smtp_secure || 'ssl');
                patch.smtp_user = String(b.smtp_user || '').trim();
                patch.smtp_password = String(b.smtp_password || '');
                patch.smtp_from = String(b.smtp_from || '').trim();
            }
            if (Object.keys(patch).length) {
                const viewer = currentUser(req);
                const result = await saveSettings({ rms: patch }, {
                    actorUserId: viewer && viewer.id,
                    actorUsername: viewer && viewer.username,
                    ip: req.ip
                });
                if (!result.ok) return res.status(400).send('保存失败：' + (result.errors || []).join('；'));
            }
        }
    } catch (err) {
        console.error('[notify_admin]', err);
        return res.status(400).send('保存失败：' + (err && err.message ? err.message : ''));
    }
    res.redirect('/system_settings.php?cat=notify&saved=1');
});

// 个人通知偏好
app.get('/notify_preferences.php', requireLogin, async (req, res) => {
    const viewer = currentUser(req);
    let prefs = [];
    try { prefs = await notifyStore.listPreferences(pool, viewer.id); } catch (err) { console.error('[notify_preferences]', err); }
    res.render('notify_preferences', {
        user: viewer, csrf: ensureCsrf(req), prefs,
        saved: String(req.query.saved || '')
    });
});

app.post('/notify_preferences.php', requireLogin, async (req, res) => {
    if (!verifyCsrf(req)) return res.status(403).send('安全校验失败，请刷新页面后重试。');
    const viewer = currentUser(req);
    const b = req.body || {};
    try {
        await notifyStore.savePreference(pool, viewer.id, {
            channel_code: b.channel_code,
            module: b.module || '*',
            enabled: b.enabled === '1',
            quiet_hours: (b.quiet_start && b.quiet_end) ? { start: b.quiet_start, end: b.quiet_end } : null
        });
    } catch (err) {
        console.error('[notify_preferences]', err);
        return res.status(400).send('保存失败');
    }
    res.redirect('/notify_preferences.php?saved=1');
});

// 权限角色管理（组织优先的三级授权树）
app.get('/permissions.php', requireLogin, async (req, res) => {
    const user = currentUser(req);
    if (!permissions.hasPermission(user, 'org.roles.view')) {
        return res.status(403).send('拒绝访问：没有权限角色查看权限');
    }
    res.render('permissions', {
        user,
        csrf: ensureCsrf(req),
        canManage: permissions.hasPermission(user, 'org.roles.manage'),
        isSuperAdmin: permissions.isSuperAdmin(user),
        canViewAudit: permissions.hasPermission(user, 'system.audit.view')
    });
});

/** 独立新标签页：固定横条 + 真实页面 iframe；模拟身份 = 正在配置的角色 */
app.get('/permission_preview.php', requireLogin, async (req, res) => {
    const user = currentUser(req);
    if (!permissions.hasPermission(user, 'org.roles.view')) {
        return res.status(403).send('拒绝访问：没有权限角色查看权限');
    }
    const token = String(req.query.token || '');
    const sess = previewSession.get(token);
    if (!sess) return res.status(403).send('权限预览已失效，请重新打开预览');
    if (Number(sess.actorUserId) !== Number(user.id)) {
        return res.status(403).send('权限预览令牌与当前管理员不匹配');
    }
    res.render('permission_preview', {
        user,
        csrf: ensureCsrf(req),
        token,
        targetName: sess.roleName,
        draft: sess.draft,
        expireMinutes: Math.round(previewSession.TTL_MS / 60000)
    });
});

/** JSON 接口门禁：登录 + 权限 + CSRF */
function accessApi(perm, opts) {
    const needCsrf = !(opts && opts.readOnly);
    return function (req, res, next) {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        if (perm && !permissions.hasPermission(user, perm)) {
            return res.status(403).json({ success: false, message: '权限不足' });
        }
        if (needCsrf && !verifyCsrf(req)) {
            return res.status(403).json({ success: false, message: '安全校验失败，请刷新页面后重试' });
        }
        req.accessUser = user;
        next();
    };
}

function accessFail(res, err, fallback) {
    if (err && err.expose) return res.status(err.status || 400).json({ success: false, message: err.message });
    console.error('[access]', err && err.message ? err.message : err);
    return res.status(500).json({ success: false, message: fallback || '操作失败' });
}

async function accessOrgTree() {
    const branches = await query('SELECT id, name, sort_order, enabled FROM branches ORDER BY sort_order, id');
    const sites = await query('SELECT id, name, branch_id, enabled FROM sites ORDER BY sort_order, name');
    const agencies = await query('SELECT id, name, site_id, enabled FROM agencies ORDER BY sort_order, name');
    return branches.map((b) => {
        const branchSites = sites.filter((s) => Number(s.branch_id) === Number(b.id));
        const branchAgencies = [];
        const siteNodes = branchSites.map((s) => {
            const units = agencies.filter((a) => Number(a.site_id) === Number(s.id))
                .map((a) => ({ id: a.id, name: a.name, enabled: !!a.enabled, site_id: Number(s.id) }));
            branchAgencies.push(...units);
            return { id: s.id, name: s.name, enabled: !!s.enabled, agencies: units };
        });
        return {
            id: b.id,
            name: b.name,
            enabled: !!b.enabled,
            sites: siteNodes,
            agencies: branchAgencies
        };
    });
}

function grantableSnapshot(actor) {
    if (permissions.isSuperAdmin(actor)) return { all: true, codes: {} };
    const codes = {};
    const cache = permissions.getCache();
    const scopes = (cache.userScopes && cache.userScopes.get(Number(actor.id))) || new Map();
    scopes.forEach((scope, code) => {
        const branches = {};
        scope.branches.forEach((branch, bid) => {
            const sites = {};
            branch.sites.forEach((site, sid) => {
                sites[sid] = { all: site.all, agencies: Array.from(site.agencies) };
            });
            branches[bid] = {
                all: branch.all,
                agencies: Array.from(branch.agencies),
                sites
            };
        });
        codes[code] = { all: scope.all, branches };
    });
    return { all: false, codes };
}

app.get('/api/access/bootstrap', accessApi('org.roles.view', { readOnly: true }), async (req, res) => {
    try {
        const actor = req.accessUser;
        const roles = await roleStore.listRoles(pool, {});
        const manageable = {};
        for (const role of roles) {
            manageable[role.id] = permissions.canManageRole(actor, role.id);
        }
        res.json({
            success: true,
            me: { id: actor.id, username: actor.username, isSuper: permissions.isSuperAdmin(actor) },
            canManage: permissions.hasPermission(actor, 'org.roles.manage'),
            canViewMembers: permissions.hasPermission(actor, 'org.accounts.view'),
            canViewAudit: permissions.hasPermission(actor, 'system.audit.view'),
            isSuperAdmin: permissions.isSuperAdmin(actor),
            isOwner: permissions.isOwner(actor),
            roles,
            manageable,
            org: await accessOrgTree(),
            catalog: {
                modules: permissions.MODULES,
                permissions: permissions.PERMISSIONS
            },
            grantable: grantableSnapshot(actor)
        });
    } catch (err) { accessFail(res, err, '读取权限配置失败'); }
});

app.get('/api/access/roles', accessApi('org.roles.view', { readOnly: true }), async (req, res) => {
    try {
        res.json({
            success: true,
            roles: await roleStore.listRoles(pool, { search: req.query.search, status: req.query.status })
        });
    } catch (err) { accessFail(res, err, '读取角色失败'); }
});

app.get('/api/access/roles/:id', accessApi('org.roles.view', { readOnly: true }), async (req, res) => {
    try {
        const actor = req.accessUser;
        const roleId = parseInt(req.params.id, 10);
        const detail = await roleStore.getRole(pool, roleId);
        if (!permissions.isSuperAdmin(actor)) {
            const grants = detail.grants || [];
            for (const g of grants) {
                if (!permissions.hasPermissionIn(actor, 'org.roles.view',
                    Number(g.branch_id) || 0, Number(g.agency_id) || 0, Number(g.site_id) || 0)) {
                    return res.status(403).json({ success: false, message: '角色授权不在当前查看范围' });
                }
            }
        }
        res.json({ success: true, ...detail });
    } catch (err) { accessFail(res, err, '读取角色失败'); }
});

app.post('/api/access/roles', accessApi('org.roles.manage'), async (req, res) => {
    try {
        const actor = req.accessUser;
        const result = await roleStore.createRole(pool, req.body || {}, actor);
        await permissions.writeAudit(Object.assign(actorFromReq(req), {
            action: 'role_create',
            targetType: 'role',
            targetId: result.role.id,
            targetLabel: result.role.name,
            after: result.role
        }));
        res.json({ success: true, ...result });
    } catch (err) { accessFail(res, err, '创建角色失败'); }
});

app.put('/api/access/roles/:id', accessApi('org.roles.manage'), async (req, res) => {
    try {
        const actor = req.accessUser;
        const id = parseInt(req.params.id, 10);
        if (!permissions.canManageRole(actor, id)) {
            return res.status(403).json({ success: false, message: '不能修改超出自身授权范围的角色' });
        }
        const before = await roleStore.getRole(pool, id);
        const result = await roleStore.updateRole(pool, id, req.body || {}, actor);
        await permissions.writeAudit(Object.assign(actorFromReq(req), {
            action: result.role.status === 'disabled' && before.role.status !== 'disabled'
                ? 'role_disable' : 'role_update',
            targetType: 'role',
            targetId: id,
            targetLabel: result.role.name,
            before: before.role,
            after: result.role
        }));
        res.json({ success: true, ...result });
    } catch (err) { accessFail(res, err, '保存角色失败'); }
});

app.delete('/api/access/roles/:id', accessApi('org.roles.manage'), async (req, res) => {
    try {
        const actor = req.accessUser;
        const id = parseInt(req.params.id, 10);
        if (!permissions.canManageRole(actor, id)) {
            return res.status(403).json({ success: false, message: '不能删除超出自身授权范围的角色' });
        }
        const before = await roleStore.getRole(pool, id);
        const removed = await roleStore.deleteRole(pool, id, actor);
        await permissions.writeAudit(Object.assign(actorFromReq(req), {
            action: 'role_delete',
            targetType: 'role',
            targetId: id,
            targetLabel: before.role.name,
            before: { role: before.role, grants: before.grants, users: before.users },
            detail: { released_users: removed.released_users }
        }));
        res.json({ success: true });
    } catch (err) { accessFail(res, err, '删除角色失败'); }
});

app.post('/api/access/roles/:id/duplicate', accessApi('org.roles.manage'), async (req, res) => {
    try {
        const actor = req.accessUser;
        const id = parseInt(req.params.id, 10);
        if (!permissions.canManageRole(actor, id)) {
            return res.status(403).json({ success: false, message: '不能复制超出自身授权范围的角色' });
        }
        const result = await roleStore.duplicateRole(pool, id, req.body || {}, actor);
        await permissions.writeAudit(Object.assign(actorFromReq(req), {
            action: 'role_duplicate',
            targetType: 'role',
            targetId: result.role.id,
            targetLabel: result.role.name,
            after: { from: id, role: result.role, grants: result.grants }
        }));
        res.json({ success: true, ...result });
    } catch (err) { accessFail(res, err, '复制角色失败'); }
});

app.put('/api/access/roles/:id/grants', accessApi('org.roles.manage'), async (req, res) => {
    try {
        const actor = req.accessUser;
        const id = parseInt(req.params.id, 10);
        if (!permissions.canManageRole(actor, id)) {
            return res.status(403).json({ success: false, message: '不能修改超出自身授权范围的角色' });
        }
        const result = await roleStore.saveGrants(pool, id, req.body || {}, actor);
        await permissions.writeAudit(Object.assign(actorFromReq(req), {
            action: 'role_grants_update',
            targetType: 'role',
            targetId: id,
            targetLabel: result.role.name,
            before: result.before,
            after: result.after,
            detail: { grant_count: result.after.length }
        }));
        res.json({ success: true, grants: result.after });
    } catch (err) { accessFail(res, err, '保存授权失败'); }
});

app.get('/api/access/audit', accessApi('system.audit.view', { readOnly: true }), async (req, res) => {
    try {
        const actor = req.accessUser;
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
        const args = [];
        let where = '';
        if (req.query.action) {
            where = 'WHERE action=?';
            args.push(String(req.query.action).slice(0, 48));
        }
        const scopes = permissions.allowedScopes(actor, 'system.audit.view');
        if (!scopes.all) {
            const scoped = permissions.scopeCondition(scopes, {
                branch: 'branch_id', site: 'site_id', agency: 'agency_id'
            });
            where += (where ? ' AND ' : 'WHERE ') + scoped.sql;
            args.push(...scoped.params);
        }
        args.push(limit);
        const [logs] = await pool.query(
            `SELECT id, action, actor_user_id, actor_username, target_type, target_id, target_label,
                    branch_id, agency_id, result, detail, created_at
               FROM perm_audit_logs ${where}
              ORDER BY id DESC LIMIT ?`, args);
        res.json({ success: true, logs });
    } catch (err) { accessFail(res, err, '读取审计失败'); }
});

/* ---------------- 成员授权（账号 × 权限角色） ---------------- */

/** 账号列表按授权组织范围过滤（用于成员授权页） */
async function filterAccountsForActor(actor, list, code) {
    if (!actor || permissions.isSuperAdmin(actor)) return list || [];
    const scopeCode = code || 'org.accounts.view';
    const ids = (list || []).map((x) => Number(x.user_id)).filter((n) => n > 0);
    if (!ids.length) return [];
    const rows = await query(
        `SELECT u.id AS user_id,
                COALESCE(m.branch_id, s.branch_id) AS branch_id,
                COALESCE(m.site_id, a.site_id) AS site_id,
                COALESCE(m.agency_id, 0) AS agency_id
           FROM users u
           LEFT JOIN members m ON m.id = u.member_id
           LEFT JOIN agencies a ON a.id = m.agency_id
           LEFT JOIN sites s ON s.id = COALESCE(m.site_id, a.site_id)
          WHERE u.id IN (?)`, [ids]);
    const orgMap = new Map(rows.map((r) => [Number(r.user_id), r]));
    return (list || []).filter((item) => {
        const org = orgMap.get(Number(item.user_id));
        if (!org || !Number(org.branch_id)) return false;
        return permissions.hasPermissionIn(actor, scopeCode,
            Number(org.branch_id), Number(org.agency_id) || 0, Number(org.site_id) || 0);
    });
}

app.get('/api/access/members', accessApi('org.accounts.view', { readOnly: true }), async (req, res) => {
    try {
        const actor = req.accessUser;
        const roles = await roleStore.listRoles(pool, { status: 'active' });
        const all = await roleStore.listAccountsWithRoles(pool, { search: req.query.search });
        res.json({
            success: true,
            members: await filterAccountsForActor(actor, all, 'org.accounts.view'),
            roles: roles.filter((r) => permissions.isSuperAdmin(actor) || permissions.canManageRole(actor, r.id)),
            canAssign: permissions.hasPermission(actor, 'org.accounts.manage')
        });
    } catch (err) { accessFail(res, err, '读取成员授权失败'); }
});

app.put('/api/access/members/:id/roles', accessApi('org.accounts.manage'), async (req, res) => {
    try {
        const actor = req.accessUser;
        const uid = parseInt(req.params.id, 10);
        const result = await roleStore.setUserRoles(pool, uid, (req.body || {}).role_ids, actor, (req.body || {}).assignments);
        const owner = await query(
            'SELECT u.username, v.name FROM users u LEFT JOIN members v ON v.id=u.member_id WHERE u.id=? LIMIT 1', [uid]);
        await permissions.writeAudit(Object.assign(actorFromReq(req), {
            action: 'user_roles_update',
            targetType: 'user',
            targetId: uid,
            targetLabel: owner.length ? (owner[0].name || owner[0].username || '') : '',
            before: result.before,
            after: result.after
        }));
        res.json({ success: true, roles: result.after });
    } catch (err) { accessFail(res, err, '保存权限角色失败'); }
});

/** 账号最终有效权限详情（后端真实计算；普通管理员只能看自己可管理范围内的账号） */
app.get('/api/access/users/:id/effective', accessApi('org.roles.view', { readOnly: true }), async (req, res) => {
    try {
        const actor = req.accessUser;
        const uid = parseInt(req.params.id, 10);
        const [rows] = await pool.query('SELECT id, username, role, member_id FROM users WHERE id=? LIMIT 1', [uid]);
        if (!rows.length) return res.status(404).json({ success: false, message: '账号不存在' });
        if (!permissions.isSuperAdmin(actor) && Number(actor.id) !== uid) {
            const [orgRows] = await pool.query(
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
                || !permissions.hasPermissionIn(actor, 'org.roles.view',
                    Number(org.branch_id), Number(org.agency_id) || 0, Number(org.site_id) || 0)) {
                return res.status(403).json({ success: false, message: '该账号不在当前查看范围' });
            }
            const roleIds = permissions.getCache().userRoles.get(Number(uid)) || [];
            for (const rid of roleIds) {
                if (!permissions.canManageRole(actor, rid)) {
                    return res.status(403).json({ success: false, message: '无权查看该账号在其他分局的授权详情' });
                }
            }
        }
        res.json({ success: true, effective: permissions.effectiveForUser(rows[0]) });
    } catch (err) { accessFail(res, err, '读取权限详情失败'); }
});

/** 角色配置实时预览：使用后端同一套范围/并集计算，不写库 */
app.post('/api/access/preview', accessApi('org.roles.view'), async (req, res) => {
    try {
        const actor = req.accessUser;
        const body = req.body || {};
        const superadmin = !!body.superadmin && permissions.isSuperAdmin(actor);
        let grants = [];
        if (Array.isArray(body.grants)) {
            grants = body.grants;
            for (const g of grants) {
                if (!permissions.PERMISSIONS[String(g && g.permission_code || '')]) {
                    return res.status(400).json({ success: false, message: '权限码无效' });
                }
            }
            if (!permissions.canGrant(actor, grants)) {
                return res.status(403).json({ success: false, message: '预览包含超出自身授权范围的权限' });
            }
        } else {
            const roleIds = (Array.isArray(body.role_ids) ? body.role_ids : []).map((x) => parseInt(x, 10)).filter((n) => n > 0);
            for (const rid of roleIds) {
                if (!permissions.isSuperAdmin(actor) && !permissions.canManageRole(actor, rid)) {
                    return res.status(403).json({ success: false, message: '预览包含无权管理的角色' });
                }
                grants = grants.concat(permissions.getCache().roleGrants.get(rid) || []);
            }
        }
        const preview = permissions.previewGrants(grants);
        if (superadmin) {
            preview.codes = permissions.PERMISSION_IDS.slice();
            preview.superadmin = true;
        }
        res.json({ success: true, preview });
    } catch (err) { accessFail(res, err, '权限预览失败'); }
});

/**
 * 创建角色预览会话。
 * 模拟主体 = 正在配置的角色（可携带未保存配置），不是登录账号。
 * 所有权限码与组织范围都在服务端校验后才用于构建预览范围。
 */
app.post('/api/access/preview-session', accessApi('org.roles.view'), async (req, res) => {
    try {
        const actor = req.accessUser;
        const body = req.body || {};
        const roleId = parseInt(body.role_id, 10) || 0;
        const roleName = String(body.role_name || '').trim().slice(0, 64);
        const draft = !!body.draft;
        let grants;
        let name = roleName;

        if (Array.isArray(body.grants)) {
            // 未保存配置：需要角色管理权限，且不得超出操作人可授予范围
            if (!permissions.hasPermission(actor, 'org.roles.manage')) {
                return res.status(403).json({ success: false, message: '需要角色管理权限才能预览未保存配置' });
            }
            const raw = body.grants.map((g) => ({
                branch_id: parseInt(g && g.branch_id, 10) || 0,
                site_id: parseInt(g && g.site_id, 10) || 0,
                agency_id: parseInt(g && g.agency_id, 10) || 0,
                permission_code: String((g && g.permission_code) || '')
            }));
            for (const g of raw) {
                if (!permissions.PERMISSIONS[g.permission_code]) {
                    return res.status(400).json({ success: false, message: '权限码无效：' + g.permission_code });
                }
                if (!g.branch_id) {
                    return res.status(400).json({ success: false, message: '授权必须指定分局' });
                }
                if (g.agency_id) {
                    const [rows] = await pool.query(
                        'SELECT a.site_id, s.branch_id FROM agencies a JOIN sites s ON s.id=a.site_id WHERE a.id=? LIMIT 1',
                        [g.agency_id]);
                    if (!rows.length || Number(rows[0].branch_id) !== g.branch_id
                        || (g.site_id && Number(rows[0].site_id) !== g.site_id)) {
                        return res.status(400).json({ success: false, message: '授权中的单位与站点/分局不匹配' });
                    }
                    g.site_id = Number(rows[0].site_id);
                } else if (g.site_id) {
                    const [rows] = await pool.query('SELECT branch_id FROM sites WHERE id=? LIMIT 1', [g.site_id]);
                    if (!rows.length || Number(rows[0].branch_id) !== g.branch_id) {
                        return res.status(400).json({ success: false, message: '授权中的站点不属于该分局' });
                    }
                }
            }
            if (!permissions.canGrant(actor, raw)) {
                return res.status(403).json({ success: false, message: '预览配置超出自身可授权范围' });
            }
            grants = raw;
        } else {
            if (!roleId) return res.status(400).json({ success: false, message: '缺少角色 ID' });
            const role = permissions.getCache().roles.filter((r) => Number(r.id) === roleId)[0];
            if (!role) return res.status(404).json({ success: false, message: '角色不存在' });
            if (!permissions.isSuperAdmin(actor) && !permissions.canManageRole(actor, roleId)) {
                return res.status(403).json({ success: false, message: '不能预览超出自身管理范围的角色' });
            }
            grants = (permissions.getCache().roleGrants.get(roleId) || []).map((g) => ({
                branch_id: Number(g.branch_id) || 0,
                site_id: Number(g.site_id) || 0,
                agency_id: Number(g.agency_id) || 0,
                permission_code: String(g.permission_code || '')
            }));
            name = String(role.name || '');
        }

        // 预览展示用的组织：优先取最具体的授权节点
        const ranked = grants.filter((g) => g.branch_id).sort((a, b) => {
            const rank = (g) => (g.agency_id ? 2 : (g.site_id ? 1 : 0));
            return rank(b) - rank(a);
        });
        const first = ranked[0];
        const org = first
            ? { branchId: first.branch_id, siteId: first.site_id || 0, agencyId: first.agency_id || 0 }
            : { branchId: 0, siteId: 0, agencyId: 0 };
        const { scopes, adminScope } = permissions.scopesFromGrants(grants);
        const created = previewSession.create(actor.id, {
            id: roleId, name, draft, scopes, adminScope, org
        });
        res.json({
            success: true,
            token: created.token,
            role_name: name || '未命名角色',
            draft,
            expires_at: created.expiresAt,
            url: '/permission_preview.php?token=' + encodeURIComponent(created.token)
        });
    } catch (err) { accessFail(res, err, '创建预览会话失败'); }
});

app.post('/api/access/preview-session/close', accessApi('org.roles.view'), async (req, res) => {
    try {
        const token = String((req.body || {}).token || '');
        const sess = previewSession.get(token);
        if (sess && Number(sess.actorUserId) !== Number(req.accessUser.id)) {
            return res.status(403).json({ success: false, message: '不能关闭其他管理员的预览会话' });
        }
        previewSession.close(token);
        res.json({ success: true });
    } catch (err) { accessFail(res, err, '关闭预览失败'); }
});

/** 预览模拟接口：按预览角色的服务端校验范围做判定，只返回允许/拒绝及原因，不写库 */
app.post('/api/access/preview/action', accessApi('org.roles.view'), async (req, res) => {
    try {
        const body = req.body || {};
        const sess = previewSession.get(String(body.token || ''));
        if (!sess) return res.status(403).json({ success: false, message: '预览已失效，请重新打开预览' });
        if (Number(sess.actorUserId) !== Number(req.accessUser.id)) {
            return res.status(403).json({ success: false, message: '预览令牌与当前管理员不匹配' });
        }
        const code = String(body.permission_code || '');
        if (!code) return res.status(400).json({ success: false, message: '需要权限码' });
        if (!permissions.PERMISSIONS[code]) return res.status(400).json({ success: false, message: '权限码无效' });
        const branchId = parseInt(body.branch_id, 10) || 0;
        const siteId = parseInt(body.site_id, 10) || 0;
        const agencyId = parseInt(body.agency_id, 10) || 0;
        const allowed = permissions.hasPermissionIn(sess.user, code, branchId, agencyId, siteId);
        res.json({
            success: true,
            allowed: !!allowed,
            read_only: true,
            simulated: true,
            role: sess.roleName,
            message: allowed ? '该角色在此范围内拥有该权限' : '该角色在此范围内没有该权限'
        });
    } catch (err) { accessFail(res, err, '预览判定失败'); }
});

/** 仅 System Owner：授予 / 移除 Super Admin 身份（二次验证 + 最后一名保护） */
app.put('/api/access/users/:id/superadmin', accessApi(null), async (req, res) => {
    try {
        const actor = req.accessUser;
        if (!permissions.isOwner(actor)) {
            return res.status(403).json({ success: false, message: '只有 System Owner 可以管理超级管理员身份' });
        }
        if (!authSecurity.hasFreshReauth(req)) {
            return res.status(403).json({ success: false, message: '需要二次验证后才能修改超级管理员身份' });
        }
        const uid = parseInt(req.params.id, 10);
        const enabled = !!(req.body || {}).enabled;
        const [rows] = await pool.query('SELECT id, username, role, is_owner FROM users WHERE id=? LIMIT 1', [uid]);
        if (!rows.length) return res.status(404).json({ success: false, message: '账号不存在' });
        const target = rows[0];
        if (Number(target.is_owner) === 1) {
            return res.status(403).json({ success: false, message: '不能修改 System Owner 的超级管理员身份' });
        }
        const wasSuper = permissions.normalizeRole(target.role) === 'superadmin';
        if (enabled && wasSuper) {
            return res.json({ success: true, role: target.role });
        }
        if (!enabled) {
            if (Number(uid) === Number(actor.id)) {
                return res.status(403).json({ success: false, message: '不能移除自己的超级管理员身份' });
            }
            if (!wasSuper) return res.json({ success: true, role: target.role });
            if (await permissions.countSuperAdmins() <= 1) {
                return res.status(400).json({ success: false, message: '系统至少需要保留一名可用的超级管理员' });
            }
        }
        const nextRole = enabled ? 'superadmin' : 'member';
        await pool.query('UPDATE users SET role=? WHERE id=?', [nextRole, uid]);
        await permissions.refresh();
        await authCore.invalidateUser(uid, 'superadmin_change');
        await permissions.writeAudit(Object.assign(actorFromReq(req), {
            action: enabled ? 'superadmin_grant' : 'superadmin_revoke',
            targetType: 'user',
            targetId: uid,
            targetLabel: target.username || '',
            before: { role: target.role },
            after: { role: nextRole }
        }));
        res.json({ success: true, role: nextRole });
    } catch (err) { accessFail(res, err, '修改超级管理员身份失败'); }
});

// 改密
app.get('/form_pass.php', requireLogin, (req, res) => {
    res.render('form_pass', { user: currentUser(req), csrf: ensureCsrf(req), message: '', error: '' });
});

app.post('/form_pass.php', requireLogin, async (req, res) => {
    const csrf = ensureCsrf(req);
    if (!verifyCsrf(req)) {
        return res.status(403).render('form_pass', {
            user: currentUser(req),
            csrf,
            message: '',
            error: '安全校验失败，请刷新页面后重试。'
        });
    }
    const { old_password, new_password, confirm_password } = req.body;
    if (new_password !== confirm_password) {
        return res.render('form_pass', { user: currentUser(req), csrf, message: '', error: '两次新密码输入不一致。' });
    }
    if (!passwordMeetsPolicy(new_password)) {
        return res.render('form_pass', { user: currentUser(req), csrf, message: '', error: passwordPolicyMessage() });
    }
    try {
        // 身份统一取自认证核心，不直接读会话字段
        const me = ensureUnifiedSession(req) || {};
        const meId = Number(me.id) || Number(req.session.user_id) || 0;
        if (!meId) {
            return res.render('form_pass', { user: currentUser(req), csrf, message: '', error: '系统未能读取到您的账号状态。' });
        }
        const rows = await query('SELECT password_hash FROM users WHERE id = ?', [meId]);
        if (!rows.length) {
            return res.render('form_pass', { user: currentUser(req), csrf, message: '', error: '系统未能读取到您的账号状态。' });
        }
        if (!(await verifyPassword(old_password, rows[0].password_hash))) {
            return res.render('form_pass', { user: currentUser(req), csrf, message: '', error: '旧密码验证失败，请确认您输入了正确的当前密码。' });
        }
        const newHash = await hashPassword(new_password);
        await query('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, meId]);
        // 改密后让该用户全部旧令牌/会话失效（其它设备需重新登录）
        await authCore.invalidateUser(meId, 'password_change');
        authTokens.logoutTokens(req, res);
        const pageUser = currentUser(req);
        req.session.destroy(() => {
            res.set('Refresh', '2; url=/login.php');
            res.render('form_pass', {
                user: pageUser,
                csrf: '',
                message: '密码已修改，2 秒后将重新登录',
                error: ''
            });
        });
    } catch (err) {
        console.error(err);
        res.render('form_pass', { user: currentUser(req), csrf, message: '', error: '数据库更新失败，请稍后再试。' });
    }
});

app.get('/search.php', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    const viewer = ensureUnifiedSession(req);
    // 已登录但无人员档案权限时，与公众一致只返回最小字段
    const canViewFull = !!(viewer && permissions.hasPermission(viewer, 'org.people.view'));
    const settings = await loadSettings();
    // 公众姓名检索默认关闭：仅显式开启时对匿名开放；有档案权限的工作人员不受此开关限制
    if (!canViewFull && !isPublicSearchEnabled(settings)) {
        return res.status(403).render('search', {
            user: currentUser(req),
            q: '',
            member: null,
            certsIn: [],
            certsOut: [],
            avatarUrl: '',
            closed: true,
            error: ''
        });
    }

    const q = (req.query.query || '').trim();
    let member = null;
    let certsIn = [];
    let certsOut = [];
    let avatarUrl = '';

    if (q) {
        const lim = rateLimit.searchGet.hit('ip:' + rateLimit.clientIp(req));
        if (!lim.ok) {
            if (!canViewFull) {
                return res.status(429).render('public_card', {
                    state: 'limited', member: null, photoUrl: '', certs: [], foundLink: null,
                    message: '查询过于频繁，请稍后再试。'
                });
            }
            return res.status(429).render('search', {
                user: currentUser(req),
                q,
                member: null,
                certsIn: [],
                certsOut: [],
                avatarUrl: '',
                closed: false,
                error: '查询过于频繁，请稍后再试。'
            });
        }
        // 每次页面渲染都消费旧令牌并签发新令牌；刷新后旧图片直链立即失效
        const scope = 'search:' + q.toLowerCase();
        const pageToken = rotatePageToken(req, scope);
        if (!pageToken) {
            return redirectWithPageToken(res, '/search.php', { query: q }, scope);
        }
        const found = await lookupMemberProfile(q, pageToken);
        member = found.member;
        certsIn = found.certsIn;
        certsOut = found.certsOut;
        avatarUrl = found.avatarUrl;
        if (canViewFull && member && !(await memberAllowedFor(viewer, member.id))) {
            return res.status(403).render('public_card', {
                state: 'inactive', member: null, photoUrl: '', certs: [], foundLink: null,
                message: '该人员不在您的授权组织范围内。'
            });
        }
    }

    // 未登录或无档案权限：只返回允许公开的最小字段
    if (!canViewFull) {
        if (!member) {
            return res.render('public_card', {
                state: 'missing', member: null, photoUrl: '', certs: [], foundLink: null,
                message: q ? '未检索到符合条件的队员。' : '请扫描证件上的二维码。'
            });
        }
        if (String(member.status || '') !== 'active') {
            return res.render('public_card', {
                state: 'inactive', member: null, photoUrl: '', certs: [], foundLink: null,
                message: '该人员当前不在队，档案不可查看。'
            });
        }
        const today = new Date().toISOString().slice(0, 10);
        const certs = certsIn.concat(certsOut)
            .filter((c) => c && c.cert_name
                && (!c.cert_status || c.cert_status === 'active')
                && (!c.expiry_date || c.expiry_date >= today))
            .map((c) => String(c.cert_name).trim());
        return res.render('public_card', {
            state: 'ok',
            member: { name: String(member.name || '').trim(), badge: String(member.badge_number || '').trim() },
            photoUrl: avatarUrl || '',
            certs: Array.from(new Set(certs)),
            foundLink: null,
            message: ''
        });
    }

    res.render('search', {
        user: currentUser(req),
        q,
        member,
        certsIn,
        certsOut,
        avatarUrl,
        closed: false
    });
});

app.get('/profile.php', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const viewer = ensureUnifiedSession(req);
    if (!viewer) {
        const refNo = String(req.query.no || '').trim();
        if (refNo) return res.redirect('/id_card.php?no=' + encodeURIComponent(refNo));
        const q0 = String(req.query.query || '').trim();
        return res.redirect(q0 ? ('/search.php?query=' + encodeURIComponent(q0)) : '/id_card.php');
    }
    // 完整档案需要人员查看权限；无权限时走公众最小化页面
    if (!permissions.hasPermission(viewer, 'org.people.view')) {
        const refNo = String(req.query.no || '').trim();
        if (refNo) return res.redirect('/id_card.php?no=' + encodeURIComponent(refNo));
        const q0 = String(req.query.query || '').trim();
        return res.redirect(q0 ? ('/search.php?query=' + encodeURIComponent(q0)) : '/id_card.php');
    }
    const q = (req.query.query || '').trim();
    const ref = String(req.query.no || '').trim();
    const settings = await loadSettings();
    let member = null;
    let certsIn = [];
    let certsOut = [];
    let avatarUrl = '';
    let error = '';
    let cardNo = '';
    let foundLink = foundCardLinkFromSettings(settings, ref);

    // 本页仅对具备 org.people.view 的工作人员开放（匿名与无权限已在前面重定向），
    // 因此姓名检索不受「公众姓名检索」开关影响。
    const allowLookup = !!ref || !!q;
    if (allowLookup) {
        const lim = rateLimit.searchGet.hit('ip:' + rateLimit.clientIp(req) + ':profile');
        if (!lim.ok) {
            return res.status(429).render('profile', {
                user: currentUser(req),
                q,
                cardNo,
                member: null,
                certsIn: [],
                certsOut: [],
                avatarUrl: '',
                foundLink,
                error: '查询过于频繁，请稍后再试。'
            });
        }
        const scope = ref ? 'card:' + ref : 'search:' + q.toLowerCase();
        const pageToken = rotatePageToken(req, scope);
        if (!pageToken) {
            return redirectWithPageToken(res, '/profile.php', ref ? { no: ref } : { query: q }, scope);
        }
        let found;
        if (ref) {
            const row = await idCards.getByCardNo(ref);
            if (row && row.vol_id && row.status !== 'lost') {
                found = await lookupMemberById(row.vol_id, pageToken);
                cardNo = row.card_no;
                foundLink = foundCardLinkFromSettings(settings, row.card_no);
            } else {
                found = await profileFromMemberRow(null, pageToken);
            }
        } else {
            found = await lookupMemberProfile(q, pageToken);
        }
        member = found.member;
        certsIn = found.certsIn;
        certsOut = found.certsOut;
        avatarUrl = found.avatarUrl;
        if (member && !(await memberAllowedFor(viewer, member.id))) {
            return res.status(403).render('public_card', {
                state: 'inactive', member: null, photoUrl: '', certs: [], foundLink: null,
                message: '该人员不在您的授权组织范围内。'
            });
        }
        if (!member) error = ref ? '请扫描证件上的二维码。' : '未检索到符合条件的队员。';
    }

    res.render('profile', {
        user: currentUser(req),
        q,
        cardNo,
        member,
        certsIn,
        certsOut,
        avatarUrl,
        foundLink,
        error
    });
});

/** 公众查询可公开的资质：仅当前有效（状态有效且未过期）的资质名称 */
async function publicCardCertNames(memberId) {
    const id = Number(memberId) || 0;
    if (!id) return [];
    try { await ensureCertColumns(); } catch (_) { /* 结构补齐失败时仍按基础列查询 */ }
    const today = new Date().toISOString().slice(0, 10);
    const rows = await query(
        `SELECT cert_name FROM certs_internal
          WHERE member_id=? AND (expiry_date IS NULL OR expiry_date >= ?)
            AND (cert_status IS NULL OR cert_status='active')
         UNION
         SELECT cert_name FROM certs_external
          WHERE member_id=? AND (expiry_date IS NULL OR expiry_date >= ?)
            AND (cert_status IS NULL OR cert_status='active')`,
        [id, today, id, today]
    );
    return rows.map((r) => String(r.cert_name || '').trim()).filter(Boolean);
}

// 实体证件扫码：公众查询页（仅公开 照片 / 工号 / 姓名 / 当前有效资质名称）
app.get('/id_card.php', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    const no = String(req.query.no || '').trim().slice(0, 64);
    // 有人员档案权限的工作人员沿用完整档案页；公众身份只能看本页最小字段
    const viewer = ensureUnifiedSession(req);
    if (no && viewer && permissions.hasPermission(viewer, 'org.people.view')) {
        const card = await idCards.getByCardNo(no);
        if (card && card.vol_id && await memberAllowedFor(viewer, card.vol_id)) {
            return res.redirect('/profile.php?no=' + encodeURIComponent(no));
        }
    }
    const settings = await loadSettings();
    const foundLink = foundCardLinkFromSettings(settings, no);

    const ipLim = rateLimit.cardViewIp.hit('ip:' + rateLimit.clientIp(req));
    if (!ipLim.ok) {
        return res.status(429).render('public_card', {
            state: 'limited',
            member: null,
            photoUrl: '',
            certs: [],
            foundLink,
            message: '查询过于频繁，请稍后再试。'
        });
    }
    if (no) {
        const tokenLim = rateLimit.cardViewToken.hit('card:' + no);
        if (!tokenLim.ok) {
            return res.status(429).render('public_card', {
                state: 'limited',
                member: null,
                photoUrl: '',
                certs: [],
                foundLink,
                message: '查询过于频繁，请稍后再试。'
            });
        }
    }

    const render = (state, message, member, photoUrl, certs) =>
        res.render('public_card', {
            state, message: message || '', member: member || null,
            photoUrl: photoUrl || '', certs: certs || [], foundLink
        });

    if (!no) return render('missing', '请扫描证件上的二维码。');

    // 页面令牌：每次访问/刷新重新签发，保证照片链接被本页绑定且不会长期有效
    const scope = 'card:' + no;
    const pageToken = rotatePageToken(req, scope);
    if (!pageToken) return redirectWithPageToken(res, '/id_card.php', { no }, scope);

    const row = await idCards.getByCardNo(no);
    if (!row) return render('missing', '未找到该证件。');
    if (row.status === 'lost') return render('lost', '该证件已挂失。如拾获请交还组织，不要使用。');
    if (row.status === 'unbound' || !row.vol_id) return render('unbound', '该证件尚未绑定队员。');
    // 仅当前在队人员可被公众查询；管理员单独禁用账号不影响人员档案可见性
    if (String(row.vol_status || '') !== 'active') {
        return render('inactive', '该人员当前不在队，档案不可查看。');
    }

    const member = {
        name: String(row.name || '').trim(),
        badge: String(row.badge_number || '').trim()
    };
    const photoUrl = row.avatar_url ? publicAvatarUrl(row.avatar_url, pageToken) : '';
    let certs = [];
    try {
        certs = await publicCardCertNames(row.vol_id);
    } catch (err) {
        console.error('[id_card] 读取资质失败:', err && err.message ? err.message : err);
    }
    writeProfileLog(pool, {
        action: 'public_card_view',
        actorUserId: null,
        actorUsername: null,
        memberId: Number(row.vol_id) || 0,
        memberName: member.name,
        entityType: 'id_card',
        entityId: Number(row.id) || null,
        summary: '公众证件查询',
        detail: { card_scope: 'public' },
        ip: rateLimit.clientIp(req),
        userAgent: String(req.headers['user-agent'] || '').slice(0, 512)
    }).catch(() => {});
    return render('ok', '', member, photoUrl, certs);
});

// 证件二维码图（本机生成，不走外网脚本）
app.get('/id_card_qr.php', requirePermission('org.people.view'), async (req, res) => {
    const no = String(req.query.no || '').trim();
    if (!no || no.length > 64 || /[<>"'&\s]/.test(no)) {
        return res.status(400).end();
    }
    const lim = rateLimit.searchGet.hit('ip:' + rateLimit.clientIp(req) + ':qr');
    if (!lim.ok) return res.status(429).end();
    try {
        await idCards.ensureScanTokens();
        const row = await idCards.getByCardNo(no);
        const branding = await getBrandingAsync();
        const url = cardScanPayload((row && row.scan_token) || no, branding);
        const svg = qrLocal.toSvg(url, { width: 360 });
        res.setHeader('Cache-Control', 'private, max-age=120');
        res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
        res.send(svg);
    } catch (err) {
        console.error('[id_card_qr]', err && err.message);
        res.status(500).end();
    }
});

// 证书图片
app.get('/get_cert.php', (req, res) => {
    const lim = rateLimit.certGet.hit('ip:' + rateLimit.clientIp(req));
    if (!lim.ok) return res.status(429).end();
    let verified;
    try {
        verified = mediaToken.verifyQuery(req.query);
    } catch (_) {
        return res.status(403).end();
    }
    if (!verified || !viewToken.isActive(verified.pageToken)) return res.status(403).end();
    const filename = verified.file;
    const filePath = path.join(CERT_DIR, filename);
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(path.resolve(CERT_DIR)) || !fs.existsSync(resolved)) {
        return res.status(404).end();
    }
    const ext = path.extname(resolved).toLowerCase().replace('.', '');
    if (!['jpg', 'jpeg', 'png'].includes(ext)) {
        return res.status(403).end();
    }
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, no-store');
    res.sendFile(resolved);
});

// 头像图片（本地 avatars 目录，带时效签名 + 页面令牌）
app.get('/get_avatar.php', (req, res) => {
    const lim = rateLimit.certGet.hit('ip:' + rateLimit.clientIp(req) + ':av');
    if (!lim.ok) return res.status(429).end();
    let verified;
    try {
        verified = mediaToken.verifyQuery(req.query);
    } catch (_) {
        return res.status(403).end();
    }
    if (!verified || !viewToken.isActive(verified.pageToken)) return res.status(403).end();
    const filename = verified.file;
    const filePath = path.join(AVATAR_DIR, filename);
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(path.resolve(AVATAR_DIR)) || !fs.existsSync(resolved)) {
        return res.status(404).end();
    }
    const ext = path.extname(resolved).toLowerCase().replace('.', '');
    if (!['jpg', 'jpeg', 'png'].includes(ext)) {
        return res.status(403).end();
    }
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, no-store');
    res.sendFile(resolved);
});

function getUploadedFile(req, field) {
    if (req.files && req.files[field] && req.files[field][0]) return req.files[field][0];
    return null;
}

// 证书/头像 multipart；普通表单不挂 multer
function optionalImageUpload(req, res, next) {
    const ct = String(req.headers['content-type'] || '');
    if (ct.includes('multipart/form-data')) {
        return upload.fields([
            { name: 'cert_image', maxCount: 1 },
            { name: 'avatar_image', maxCount: 1 }
        ])(req, res, (err) => {
            if (err) {
                const msg = err.code === 'LIMIT_FILE_SIZE'
                    ? '上传失败：文件不能超过 8MB'
                    : ('上传失败：' + (err.message || '仅允许 JPG / PNG'));
                return res.status(400).send(msg);
            }
            return next();
        });
    }
    return next();
}

// 个人资料：本人维护头像、登录账号、联系方式，并提交资质等待管理员核实
app.all('/edit_profile.php', requireLogin, optionalImageUpload, async (req, res) => {
    const csrf = ensureCsrf(req);
    const user = currentUser(req);
    const vid = user && user.preview ? 0 : parseInt(req.session && req.session.member_id, 10);
    try {
        await ensureCertColumns();
        await ensureMemberColumns();
    } catch (err) {
        console.error('[profile] 表结构准备失败:', err && err.message ? err.message : err);
    }

    try {
        if (req.method === 'POST') {
            if (!verifyCsrf(req)) {
                return res.status(403).send('安全校验失败，请刷新页面后重试');
            }
            const body = req.body || {};
            if (!vid) return res.redirect('/edit_profile.php?msg=no_member');

            if (body.update_profile !== undefined) {
                const newUsername = String(body.username || '').trim();
                const email = String(body.email || '').trim().slice(0, 128);
                const wechat = String(body.wechat || '').trim().slice(0, 64);
                const emergencyContact = String(body.emergency_contact || '').trim().slice(0, 64);
                const emergencyPhone = String(body.emergency_phone || '').trim().slice(0, 20);
                if (!newUsername || newUsername.length > 64 || /[<>"'&\s]/.test(newUsername)) {
                    return res.redirect('/edit_profile.php?msg=username_bad');
                }
                if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                    return res.redirect('/edit_profile.php?msg=email_bad');
                }
                const dup = await query('SELECT id FROM users WHERE username=? AND id<>? LIMIT 1', [newUsername, user.id]);
                if (dup.length) return res.redirect('/edit_profile.php?msg=username_taken');

                const beforeRows = await query(
                    'SELECT email, wechat, emergency_contact, emergency_phone FROM members WHERE id=? LIMIT 1',
                    [vid]
                );
                await query(
                    'UPDATE members SET email=?, wechat=?, emergency_contact=?, emergency_phone=? WHERE id=?',
                    [email || null, wechat || null, emergencyContact || null, emergencyPhone || null, vid]
                );

                if (newUsername !== user.username) {
                    await query('UPDATE users SET username=? WHERE id=?', [newUsername, user.id]);
                    // 登录名变化：旧令牌/刷新令牌/会话全部失效，需用新登录名重新登录
                    await authCore.invalidateUser(user.id, 'username_change');
                    writeProfileLog(pool, {
                        ...actorFromReq(req),
                        action: 'update_self_profile',
                        memberId: vid,
                        summary: `本人修改登录名：${user.username} → ${newUsername}`,
                        before: { username: user.username },
                        after: { username: newUsername }
                    });
                    return res.redirect('/login.php');
                }

                writeProfileLog(pool, {
                    ...actorFromReq(req),
                    action: 'update_self_profile',
                    memberId: vid,
                    summary: '本人更新联系方式',
                    before: beforeRows[0] || null,
                    after: {
                        email: email || null,
                        wechat: wechat || null,
                        emergency_contact: emergencyContact || null,
                        emergency_phone: emergencyPhone || null
                    }
                });
                return res.redirect('/edit_profile.php?msg=saved');
            }

            if (body.update_avatar !== undefined) {
                const avatarFile = getUploadedFile(req, 'avatar_image');
                const rows = await query('SELECT id, name, badge_number, avatar_url FROM members WHERE id=?', [vid]);
                if (!avatarFile || !rows.length) return res.redirect('/edit_profile.php?msg=avatar_failed');
                const stored = await processAndSaveAvatar(avatarFile, {
                    badgeNumber: rows[0].badge_number,
                    personName: rows[0].name
                });
                if (!stored) return res.redirect('/edit_profile.php?msg=avatar_failed');
                deleteAvatarFile(rows[0].avatar_url);
                await query('UPDATE members SET avatar_url=? WHERE id=?', [stored, vid]);
                writeProfileLog(pool, {
                    ...actorFromReq(req),
                    action: 'update_self_avatar',
                    memberId: vid,
                    summary: '本人更新头像',
                    before: { avatar_url: rows[0].avatar_url },
                    after: { avatar_url: stored }
                });
                return res.redirect('/edit_profile.php?msg=avatar_saved');
            }

            if (body.add_cert !== undefined) {
                const certName = String(body.cert_name || '').trim().slice(0, 255);
                const issueDate = String(body.issue_date || '').trim();
                const permanent = body.permanent === '1' || body.permanent === 'on';
                const expiryDate = permanent ? null : String(body.expiry_date || '').trim();
                if (!certName || !issueDate || (!permanent && !expiryDate)) {
                    return res.redirect('/edit_profile.php?msg=cert_failed');
                }
                const type = body.type === 'external' ? 'external' : 'internal';
                const volRows = await query('SELECT name, badge_number FROM members WHERE id=?', [vid]);
                if (!volRows.length) return res.redirect('/edit_profile.php?msg=no_member');
                let imageName = '';
                const certFile = getUploadedFile(req, 'cert_image');
                if (certFile) {
                    imageName = await processAndSaveCertificate(certFile, {
                        badgeNumber: volRows[0].badge_number,
                        certName
                    });
                }
                const table = type === 'external' ? 'certs_external' : 'certs_internal';
                // 本人提交一律进「待核实」，由管理员审批后再生效
                await query(
                    `INSERT INTO ${table} (member_id, cert_name, issue_date, expiry_date, image_url, show_on_dispatch, cert_status)
                     VALUES (?, ?, ?, ?, ?, 0, 'pending')`,
                    [vid, certName, issueDate, expiryDate, imageName]
                );
                writeProfileLog(pool, {
                    ...actorFromReq(req),
                    action: 'submit_cert',
                    memberId: vid,
                    memberName: volRows[0].name,
                    entityType: type === 'internal' ? 'cert_internal' : 'cert_external',
                    summary: `本人提交资质待核实：${certName}`,
                    after: { cert_name: certName, type, issue_date: issueDate, expiry_date: expiryDate }
                });
                return res.redirect('/edit_profile.php?msg=cert_ok');
            }
        }

        const meta = PROFILE_MSGS[String(req.query.msg || '')] || { text: '', ok: true };
        const pageToken = viewToken.issue('profile:' + (req.sessionID || 'anon') + ':' + (user ? user.id : ''));
        const volRows = vid
            ? await query(
                'SELECT id, name, badge_number, phone, email, wechat, emergency_contact, emergency_phone, avatar_url, join_date, agency, agency_id, branch_id, blood_type FROM members WHERE id=? LIMIT 1',
                [vid]
            )
            : [];
        const vol = volRows[0] || null;
        let certs = [];
        if (vol) {
            const internal = await query('SELECT * FROM certs_internal WHERE member_id=? ORDER BY issue_date DESC', [vid]);
            const external = await query('SELECT * FROM certs_external WHERE member_id=? ORDER BY issue_date DESC', [vid]);
            certs = internal.map((c) => ({ ...c, type: 'internal' }))
                .concat(external.map((c) => ({ ...c, type: 'external' })))
                .map((c) => {
                    const st = normalizeCertStatus(c.cert_status);
                    return {
                        ...c,
                        issue_date: formatDateInput(c.issue_date),
                        expiry_date: formatDateInput(c.expiry_date),
                        statusLabel: CERT_STATUSES[st].label,
                        statusColor: CERT_STATUSES[st].color
                    };
                });
        }
        return res.render('edit_profile', {
            user,
            csrf,
            vol,
            certs,
            msg: meta.text,
            msgOk: meta.ok,
            avatarSrc: vol ? publicAvatarUrl(vol.avatar_url, pageToken) : ''
        });
    } catch (err) {
        console.error('[profile]', err);
        res.status(500).send('服务器内部错误');
    }
});

// 管理后台
app.all('/admin_edit.php', requirePermission('org.people.view'), optionalImageUpload, async (req, res) => {
    const csrf = ensureCsrf(req);
    const flash = flashMsg(req.query);
    let msg = flash.text;
    let msgOk = flash.ok;
    let listTab = 'people';
    const tabParam = String(req.query.tab || '');
    if (tabParam === 'people' || tabParam === 'cards' || tabParam === 'certs' || tabParam === 'units') listTab = tabParam;
    const actor = currentUser(req);
    // 组织范围：查看、维护、账号三类权限分别取自己的授权范围，避免互相耦合
    const canManagePeople = permissions.hasPermission(actor, 'org.people.manage');
    const viewAgencies = await scopedAgencyNames(actor, 'org.people.view');
    const viewBranchAll = scopedBranchAllIds(actor, 'org.people.view');
    const viewSites = scopedSiteIds(actor, 'org.people.view');
    const viewScoped = viewAgencies !== null;
    const scopedAgencies = await scopedAgencyNames(actor, 'org.people.manage');
    const scopedBranchAll = scopedBranchAllIds(actor, 'org.people.manage');
    const scopedSites = scopedSiteIds(actor, 'org.people.manage');
    const groupScoped = scopedAgencies !== null;
    const accountAgencies = await scopedAgencyNames(actor, 'org.accounts.manage');
    const accountBranchAll = scopedBranchAllIds(actor, 'org.accounts.manage');
    const accountSites = scopedSiteIds(actor, 'org.accounts.manage');
    const accountScoped = accountAgencies !== null;
    const groupAgency = groupScoped ? String(Array.from(scopedAgencies)[0] || '').trim() : '';
    res.locals.groupAgency = groupAgency;
    res.locals.groupScoped = groupScoped;
    res.locals.scopedAgencyList = groupScoped
        ? Array.from(scopedAgencies).map((x) => String(x || '').trim()).filter(Boolean)
        : null;
    res.locals.canManagePeople = canManagePeople;
    res.locals.canManageAccounts = permissions.hasPermission(actor, 'org.accounts.manage');
    res.locals.canViewAccounts = permissions.hasPermission(actor, 'org.accounts.view') || res.locals.canManageAccounts;
    res.locals.isSuperAdmin = permissions.isSuperAdmin(actor);
    res.locals.canManageStructure = permissions.hasPermission(actor, 'org.structure.manage');
    try {
        res.locals.actorHas2fa = await authSecurity.userHas2fa((currentUser(req) || {}).id);
    } catch (_) {
        res.locals.actorHas2fa = false;
    }

    try {
        try {
            await ensureCertColumns();
            await ensureMemberColumns();
            await ensureUnitsTable();
            await accountLifecycle.ensureReady(pool);
        } catch (colErr) {
            console.error('[certs] 表结构准备失败:', colErr && colErr.message ? colErr.message : colErr);
        }
        if (req.method === 'POST') {
            if (!verifyCsrf(req)) {
                return res.status(403).send('安全校验失败，请刷新页面后重试');
            }
            const body = req.body || {};
            const structureAll = permissions.allowedScopes(actor, 'org.structure.manage').all;
            const hasStructureManage = permissions.hasPermission(actor, 'org.structure.manage');
            const canManageOrg = (branchId, siteId, agencyId) => structureAll
                || (!!branchId && permissions.hasPermissionIn(actor, 'org.structure.manage',
                    Number(branchId) || 0, Number(agencyId) || 0, Number(siteId) || 0));
            const isStructureAction = body.unit_add !== undefined || body.unit_rename !== undefined
                || body.unit_toggle !== undefined || body.unit_delete !== undefined
                || body.branch_add !== undefined || body.branch_rename !== undefined
                || body.branch_delete !== undefined || body.unit_set_site !== undefined
                || body.site_add !== undefined || body.site_rename !== undefined
                || body.site_toggle !== undefined || body.site_delete !== undefined
                || body.site_set_branch !== undefined;
            if (isStructureAction && !hasStructureManage) {
                return res.status(403).send('权限不足：没有分局/站点/单位管理权限');
            }
            if (!isStructureAction && !canManagePeople) {
                return res.status(403).send('权限不足：没有人员档案维护权限');
            }
            // 站点维护（分局 → 站点 → 单位）
            if (body.site_add !== undefined || body.site_rename !== undefined
                || body.site_toggle !== undefined || body.site_delete !== undefined
                || body.site_set_branch !== undefined) {
                await ensureUnitsTable();
                const back = '/admin_edit.php?tab=units&msg=';
                const siteName = String(body.site_name || '').trim().slice(0, 64);
                const branchId = parseInt(body.site_branch_id, 10) || 0;
                if (body.site_add !== undefined) {
                    if (!siteName) return res.redirect(back + 'site_name_empty');
                    if (!branchId || !canManageOrg(branchId, 0, 0)) return res.redirect(back + 'branch_missing');
                    const dup = await query('SELECT id FROM sites WHERE branch_id = ? AND name = ? LIMIT 1', [branchId, siteName]);
                    if (dup.length) return res.redirect(back + 'site_dup');
                    const maxRows = await query('SELECT IFNULL(MAX(sort_order), 0) AS m FROM sites WHERE branch_id = ?', [branchId]);
                    const nextSort = (Number((maxRows[0] || {}).m) || 0) + 10;
                    const [b] = await query('SELECT organization_id FROM branches WHERE id = ?', [branchId]);
                    if (!b) return res.redirect(back + 'branch_missing');
                    await query('INSERT INTO sites (organization_id, branch_id, name, sort_order, enabled) VALUES (?, ?, ?, ?, 1)',
                        [b.organization_id, branchId, siteName, nextSort]);
                    return res.redirect(back + 'site_added');
                }
                const siteId = parseInt(body.site_id, 10);
                if (!siteId) return res.redirect(back + 'site_missing');
                const siteRows = await query('SELECT id, name, branch_id FROM sites WHERE id = ? LIMIT 1', [siteId]);
                if (!siteRows.length) return res.redirect(back + 'site_missing');
                const site = siteRows[0];
                if (!canManageOrg(site.branch_id, siteId, 0)) return res.status(403).send('权限不足：不能管理该站点');
                if (body.site_rename !== undefined) {
                    if (!siteName) return res.redirect(back + 'site_name_empty');
                    if (siteName !== site.name) {
                        const dup = await query('SELECT id FROM sites WHERE branch_id = ? AND name = ? AND id <> ? LIMIT 1', [site.branch_id, siteName, siteId]);
                        if (dup.length) return res.redirect(back + 'site_dup');
                        await query('UPDATE sites SET name = ? WHERE id = ?', [siteName, siteId]);
                    }
                    return res.redirect(back + 'site_renamed');
                }
                if (body.site_toggle !== undefined) {
                    await query('UPDATE sites SET enabled = IF(enabled = 1, 0, 1) WHERE id = ?', [siteId]);
                    return res.redirect(back + 'site_toggled');
                }
                if (body.site_delete !== undefined) {
                    if (await orgNodeReferenced('site', siteId)) return res.redirect(back + 'site_in_use');
                    await query('DELETE FROM sites WHERE id = ?', [siteId]);
                    return res.redirect(back + 'site_deleted');
                }
                if (body.site_set_branch !== undefined) {
                    const newBranchId = parseInt(body.site_branch_id, 10);
                    if (!newBranchId || !canManageOrg(newBranchId, 0, 0)) return res.redirect(back + 'branch_missing');
                    const [b] = await query('SELECT organization_id FROM branches WHERE id = ?', [newBranchId]);
                    if (!b) return res.redirect(back + 'branch_missing');
                    await query('UPDATE sites SET branch_id = ?, organization_id = ? WHERE id = ?',
                        [newBranchId, b.organization_id, siteId]);
                    return res.redirect(back + 'site_branch_set');
                }
            }
            // 单位分类维护（单位上级为站点）
            if (body.unit_add !== undefined || body.unit_rename !== undefined
                || body.unit_toggle !== undefined || body.unit_delete !== undefined
                || body.unit_set_site !== undefined) {
                await ensureUnitsTable();
                const back = '/admin_edit.php?tab=units&msg=';
                const unitName = String(body.unit_name || '').trim().slice(0, 64);
                if (body.unit_add !== undefined) {
                    if (!unitName) return res.redirect(back + 'unit_name_empty');
                    const dup = await query('SELECT id FROM agencies WHERE name = ? LIMIT 1', [unitName]);
                    if (dup.length) return res.redirect(back + 'unit_dup');
                    const maxRows = await query('SELECT IFNULL(MAX(sort_order), 0) AS m FROM agencies');
                    const nextSort = (Number((maxRows[0] || {}).m) || 0) + 10;
                    const addSiteId = parseInt(body.unit_site_id, 10);
                    const siteRows = addSiteId ? await query('SELECT id, branch_id FROM sites WHERE id = ? LIMIT 1', [addSiteId]) : [];
                    if (!siteRows.length) return res.redirect(back + 'site_missing');
                    if (!canManageOrg(siteRows[0].branch_id, addSiteId, 0)) return res.status(403).send('权限不足：不能管理该站点');
                    await query('INSERT INTO agencies (name, sort_order, enabled, site_id) VALUES (?, ?, 1, ?)', [unitName, nextSort, addSiteId]);
                    await syncAgencyListSetting();
                    return res.redirect(back + 'unit_added');
                }
                const unitId = parseInt(body.unit_id, 10);
                if (!unitId) return res.redirect(back + 'unit_missing');
                const unitRows = await query('SELECT a.id, a.name, a.site_id, s.branch_id FROM agencies a JOIN sites s ON s.id = a.site_id WHERE a.id = ? LIMIT 1', [unitId]);
                if (!unitRows.length) return res.redirect(back + 'unit_missing');
                const unit = unitRows[0];
                if (!canManageOrg(unit.branch_id, unit.site_id, unitId)) return res.status(403).send('权限不足：不能管理该单位');
                if (body.unit_rename !== undefined) {
                    if (!unitName) return res.redirect(back + 'unit_name_empty');
                    if (unitName !== unit.name) {
                        const dup = await query('SELECT id FROM agencies WHERE name = ? AND id <> ? LIMIT 1', [unitName, unitId]);
                        if (dup.length) return res.redirect(back + 'unit_dup');
                        await query('UPDATE agencies SET name = ? WHERE id = ?', [unitName, unitId]);
                        await query('UPDATE members SET agency = ? WHERE agency = ?', [unitName, unit.name]);
                    }
                    await syncAgencyListSetting();
                    return res.redirect(back + 'unit_renamed');
                }
                if (body.unit_toggle !== undefined) {
                    await query('UPDATE agencies SET enabled = IF(enabled = 1, 0, 1) WHERE id = ?', [unitId]);
                    await syncAgencyListSetting();
                    return res.redirect(back + 'unit_toggled');
                }
                if (body.unit_delete !== undefined) {
                    if (await orgNodeReferenced('agency', unitId)) return res.redirect(back + 'unit_in_use');
                    await query('DELETE FROM agencies WHERE id = ?', [unitId]);
                    await syncAgencyListSetting();
                    return res.redirect(back + 'unit_deleted');
                }
                if (body.unit_set_site !== undefined) {
                    const sid = parseInt(body.unit_site_id, 10);
                    if (!sid) return res.redirect(back + 'site_missing');
                    const [target] = await query('SELECT id, branch_id FROM sites WHERE id = ? LIMIT 1', [sid]);
                    if (!target) return res.redirect(back + 'site_missing');
                    if (!canManageOrg(target.branch_id, sid, 0)) return res.status(403).send('权限不足：不能移动到该站点');
                    await query('UPDATE agencies SET site_id = ? WHERE id = ?', [sid, unitId]);
                    return res.redirect(back + 'unit_site_set');
                }
            }
            // 分局维护（组织 → 分局 → 站点 → 单位 → 成员）
            if (body.branch_add !== undefined || body.branch_rename !== undefined || body.branch_delete !== undefined) {
                await ensureUnitsTable();
                const back = '/admin_edit.php?tab=units&msg=';
                const branchName = String(body.branch_name || '').trim().slice(0, 64);
                if (body.branch_add !== undefined) {
                    if (!structureAll) return res.status(403).send('权限不足：仅全局管理员可新建分局');
                    if (!branchName) return res.redirect(back + 'branch_name_empty');
                    const dup = await query('SELECT id FROM branches WHERE name = ? LIMIT 1', [branchName]);
                    if (dup.length) return res.redirect(back + 'branch_dup');
                    const [org] = await query('SELECT id FROM organizations ORDER BY id LIMIT 1');
                    if (!org) return res.redirect(back + 'branch_missing');
                    const maxRows = await query('SELECT IFNULL(MAX(sort_order), 0) AS m FROM branches');
                    const nextSort = (Number((maxRows[0] || {}).m) || 0) + 10;
                    await query('INSERT INTO branches (organization_id, name, sort_order, enabled) VALUES (?, ?, ?, 1)',
                        [org.id, branchName, nextSort]);
                    return res.redirect(back + 'branch_added');
                }
                const branchId = parseInt(body.branch_id, 10);
                if (!branchId) return res.redirect(back + 'branch_missing');
                const branchRows = await query('SELECT id, name, organization_id FROM branches WHERE id = ? LIMIT 1', [branchId]);
                if (!branchRows.length) return res.redirect(back + 'branch_missing');
                if (!canManageOrg(branchId, 0, 0)) return res.status(403).send('权限不足：不能管理该分局');
                if (body.branch_rename !== undefined) {
                    if (!branchName) return res.redirect(back + 'branch_name_empty');
                    if (branchName !== branchRows[0].name) {
                        const dup = await query('SELECT id FROM branches WHERE name = ? AND id <> ? LIMIT 1', [branchName, branchId]);
                        if (dup.length) return res.redirect(back + 'branch_dup');
                        await query('UPDATE branches SET name = ? WHERE id = ?', [branchName, branchId]);
                    }
                    return res.redirect(back + 'branch_renamed');
                }
                if (body.branch_delete !== undefined) {
                    if (await orgNodeReferenced('branch', branchId)) return res.redirect(back + 'branch_in_use');
                    const total = await query('SELECT COUNT(*) AS n FROM branches');
                    if ((Number((total[0] || {}).n) || 0) <= 1) return res.redirect(back + 'branch_last');
                    await query('DELETE FROM branches WHERE id = ?', [branchId]);
                    return res.redirect(back + 'branch_deleted');
                }
            }
            // 账号相关操作需要额外的账号管理权限
            const accountActions = ['create_account', 'update_account', 'start_2fa', 'confirm_2fa', 'cancel_2fa_setup', 'disable_2fa',
                'issue_init_token', 'disable_account', 'enable_account', 'delete_account'];
            if (accountActions.some((k) => body[k] !== undefined)
                && !permissions.hasPermission(actor, 'org.accounts.manage')) {
                return res.status(403).send('权限不足：需要账号管理权限');
            }
            // 组织范围：人员维护按 org.people.manage，账号操作按 org.accounts.manage
            const isAccountAction = accountActions.some((k) => body[k] !== undefined);
            const targetScoped = isAccountAction ? accountScoped : groupScoped;
            const targetAgencies = isAccountAction ? accountAgencies : scopedAgencies;
            const targetBranchAll = isAccountAction ? accountBranchAll : scopedBranchAll;
            const targetSites = isAccountAction ? accountSites : scopedSites;
            if (targetScoped) {
                if (!targetAgencies.size) {
                    return res.status(403).send('权限不足：当前账号未获得任何单位的授权，请联系管理员');
                }
                const targetVids = new Set();
                ['vid', 'new_card_vid', 'card_vid'].forEach((key) => {
                    const v = parseInt(body[key], 10);
                    if (v) targetVids.add(v);
                });
                if (body.card_id && (body.save_id_card !== undefined || body.lose_id_card !== undefined
                    || body.restore_id_card !== undefined || body.delete_id_card !== undefined)) {
                    const cardRows = await query('SELECT member_id FROM id_cards WHERE id=? LIMIT 1', [parseInt(body.card_id, 10)]);
                    if (cardRows[0] && cardRows[0].member_id) targetVids.add(Number(cardRows[0].member_id));
                }
                for (const targetVid of targetVids) {
                    const rows = await query('SELECT agency, agency_id, site_id, branch_id FROM members WHERE id=? LIMIT 1', [targetVid]);
                    if (rows.length && !memberInScope(rows[0], targetAgencies, targetBranchAll, targetSites)) {
                        return res.status(403).send('权限不足：只能管理授权单位内的队员');
                    }
                }
            }
            if (authSecurity.isSensitiveAdminBody(body)) {
                const re = await authSecurity.verifyReauth(req, body, verifyPassword);
                if (!re.ok) {
                    const vid = parseInt(body.vid, 10);
                    if (body.delete_id_card !== undefined) {
                        return res.redirect('/admin_edit.php?tab=cards&msg=reauth_fail');
                    }
                    if (body.update_account !== undefined || body.create_account !== undefined || body.disable_2fa !== undefined
                        || body.issue_init_token !== undefined || body.disable_account !== undefined
                        || body.enable_account !== undefined || body.delete_account !== undefined) {
                        return res.redirect('/admin_edit.php?account_id=' + (vid || '') + '&msg=reauth_fail');
                    }
                    if (vid) return res.redirect('/admin_edit.php?edit_id=' + vid + '&msg=reauth_fail');
                    return res.redirect('/admin_edit.php?msg=reauth_fail');
                }
            }
            if (
                body.add_id_card !== undefined
                || body.save_id_card !== undefined
                || body.lose_id_card !== undefined
                || body.restore_id_card !== undefined
                || body.delete_id_card !== undefined
            ) {
                listTab = 'cards';
            }

            if (body.add_member !== undefined) {
                const newName = String(body.new_name || '').trim().slice(0, 50);
                const newBadge = String(body.new_badge || '').trim().slice(0, 20);
                if (!newName || !newBadge) {
                    msg = '建档失败：姓名与编号不能为空';
                } else {
                    const newAgency = groupScoped
                        ? String((scopedAgencies.size === 1 ? Array.from(scopedAgencies)[0] : groupAgency) || '')
                        : String(body.new_agency || '').trim();
                    if (groupScoped && !newAgency) {
                        return res.status(403).send('权限不足：当前账号未获得任何单位的授权');
                    }
                    let orgTarget = { branchId: await orgModel.defaultBranchId(pool) };
                    if (newAgency) {
                        const unitRows = await query('SELECT id FROM agencies WHERE name = ? LIMIT 1', [newAgency]);
                        if (unitRows.length) orgTarget = { agencyId: Number(unitRows[0].id) };
                    }
                    const org = await orgModel.resolveTarget(pool, orgTarget);
                    const conn = await pool.getConnection();
                    try {
                        await conn.beginTransaction();
                        await memberIntegrity.beginMemberInsert(conn);
                        const [ins] = await conn.query(
                            "INSERT INTO members (name, badge_number, status, join_date, agency, agency_id, site_id, branch_id) VALUES (?, ?, 'active', ?, ?, ?, ?, ?)",
                            [newName, newBadge, body.new_join_date || null, org.agencyName, org.agencyId, org.siteId, org.branchId]
                        );
                        const vid = ins.insertId;
                        const created = await accountLifecycle.createUserForMember(conn, {
                            memberId: vid,
                            badgeNumber: newBadge,
                            actor: { id: actor && actor.id, username: actor && actor.username }
                        });
                        await writeProfileLog(conn, {
                            ...actorFromReq(req),
                            action: 'add_member',
                            memberId: vid,
                            memberName: newName,
                            entityType: 'member',
                            entityId: vid,
                            summary: `新建队员档案并开通账号 ${created.username}`,
                            after: {
                                name: newName,
                                badge_number: newBadge,
                                agency_id: org.agencyId,
                                branch_id: org.branchId,
                                username: created.username
                            }
                        });
                        await conn.commit();
                        if (created.token) {
                            setAccountInitNotice(req, {
                                memberId: vid,
                                memberName: newName,
                                username: created.username,
                                url: '/account_init.php?token=' + encodeURIComponent(created.token),
                                expiresAt: created.expiresAt
                            });
                        }
                        msg = `新队员档案已创建，登录账号为 ${created.username}`
                            + (created.token ? '，请发放下方一次性初始化链接。' : '。');
                    } catch (err) {
                        try { await conn.rollback(); } catch (_) { /* ignore */ }
                        if (err && (err.code === 'ER_DUP_ENTRY' || err.code === 'ACCOUNT_EXISTS')) {
                            msg = '建档失败：编号或登录名已存在，请核对后重试';
                        } else {
                            throw err;
                        }
                    } finally {
                        try { await memberIntegrity.clear(conn); } catch (_) { /* ignore */ }
                        conn.release();
                    }
                }
                listTab = 'people';
            }

            if (body.add_id_card !== undefined) {
                try {
                    const newId = await idCards.createCard({
                        cardNo: body.new_card_no,
                        note: body.new_card_note,
                        memberId: body.new_card_vid
                    });
                    writeProfileLog(pool, {
                        ...actorFromReq(req),
                        action: 'add_id_card',
                        memberId: parseInt(body.new_card_vid, 10) || 0,
                        entityType: 'id_card',
                        entityId: newId,
                        summary: `新增证件：${String(body.new_card_no || '').trim()}`,
                        after: {
                            card_no: String(body.new_card_no || '').trim(),
                            note: String(body.new_card_note || '').trim(),
                            member_id: body.new_card_vid || null
                        }
                    });
                    return res.redirect('/admin_edit.php?tab=cards&msg=id_card_added');
                } catch (err) {
                    msg = exposeCardErr(err) || '添加证件失败';
                }
            }

            if (body.save_id_card !== undefined) {
                try {
                    await idCards.saveCard({
                        id: body.card_id,
                        note: body.card_note,
                        memberId: body.card_vid
                    });
                    writeProfileLog(pool, {
                        ...actorFromReq(req),
                        action: 'save_id_card',
                        memberId: parseInt(body.card_vid, 10) || 0,
                        entityType: 'id_card',
                        entityId: parseInt(body.card_id, 10) || null,
                        summary: `保存证件绑定/备注`,
                        after: {
                            note: String(body.card_note || '').trim(),
                            member_id: body.card_vid || null
                        }
                    });
                    return res.redirect('/admin_edit.php?tab=cards&msg=id_card_saved');
                } catch (err) {
                    msg = exposeCardErr(err) || '保存证件失败';
                }
            }

            if (body.lose_id_card !== undefined) {
                try {
                    const card = await idCards.loseCard(body.card_id);
                    writeProfileLog(pool, {
                        ...actorFromReq(req),
                        action: 'lose_id_card',
                        memberId: card.member_id || 0,
                        entityType: 'id_card',
                        entityId: card.id,
                        summary: `挂失证件：${card.card_no}`
                    });
                    return res.redirect('/admin_edit.php?tab=cards&msg=id_card_lost');
                } catch (err) {
                    msg = exposeCardErr(err) || '挂失失败';
                }
            }

            if (body.restore_id_card !== undefined) {
                try {
                    const card = await idCards.restoreCard(body.card_id);
                    writeProfileLog(pool, {
                        ...actorFromReq(req),
                        action: 'restore_id_card',
                        memberId: card.member_id || 0,
                        entityType: 'id_card',
                        entityId: card.id,
                        summary: `解除挂失：${card.card_no}`
                    });
                    return res.redirect('/admin_edit.php?tab=cards&msg=id_card_restored');
                } catch (err) {
                    msg = exposeCardErr(err) || '解除挂失失败';
                }
            }

            if (body.delete_id_card !== undefined) {
                try {
                    const card = await idCards.deleteCard(body.card_id);
                    writeProfileLog(pool, {
                        ...actorFromReq(req),
                        action: 'delete_id_card',
                        memberId: card.member_id || 0,
                        entityType: 'id_card',
                        entityId: card.id,
                        summary: `删除证件：${card.card_no}`
                    });
                    return res.redirect('/admin_edit.php?tab=cards&msg=id_card_deleted');
                } catch (err) {
                    msg = exposeCardErr(err) || '删除证件失败';
                }
            }

            // 兼容：按钮名 / 隐藏域 / 带 phone 的基础信息表单
            const isUpdateBase = body.update_base !== undefined || (
                body.vid != null
                && body.phone !== undefined
                && body.status !== undefined
                && body.add_cert === undefined
                && body.add_member === undefined
                && body.create_account === undefined
                && body.update_account === undefined
                && body.update_cert_info === undefined
                && body.start_2fa === undefined
                && body.confirm_2fa === undefined
                && body.cancel_2fa_setup === undefined
                && body.disable_2fa === undefined
                && body.add_id_card === undefined
                && body.save_id_card === undefined
                && body.lose_id_card === undefined
                && body.restore_id_card === undefined
                && body.delete_id_card === undefined
            );

            if (isUpdateBase) {
                const vid = parseInt(body.vid, 10);
                const phone = String(body.phone || '').trim();
                if (!vid) {
                    return res.status(400).send('保存失败：缺少队员 ID');
                }

                const phoneCols = await query("SHOW COLUMNS FROM members LIKE 'phone'");
                if (!phoneCols.length) {
                    return res.status(500).send(
                        '保存失败：当前数据库 members 表没有 phone 字段。<br>'
                        + '请在<strong>正在连接的那台 MySQL</strong>执行：<br>'
                        + '<code>ALTER TABLE members ADD COLUMN phone VARCHAR(20) NULL COMMENT \'企业微信绑定手机号\' AFTER blood_type;</code>'
                    );
                }

                const agencyCols = await query("SHOW COLUMNS FROM members LIKE 'agency'");
                if (!agencyCols.length) {
                    return res.status(500).send(
                        '保存失败：当前数据库 members 表没有 agency 字段。<br>'
                        + '请执行：<br>'
                        + '<code>ALTER TABLE members ADD COLUMN agency VARCHAR(64) NOT NULL DEFAULT \'\' COMMENT \'分区/Agency名称\';</code>'
                    );
                }

                const existing = await query('SELECT id, name, badge_number, avatar_url, agency, agency_id, site_id, branch_id FROM members WHERE id=?', [vid]);
                if (!existing.length) {
                    return res.status(404).send('保存失败：未找到该队员 id=' + vid);
                }

                let avatarStored = existing[0].avatar_url || null;
                const avatarFile = getUploadedFile(req, 'avatar_image');
                if (avatarFile) {
                    const newAvatar = await processAndSaveAvatar(avatarFile, {
                        badgeNumber: existing[0].badge_number,
                        personName: existing[0].name
                    });
                    if (newAvatar) {
                        deleteAvatarFile(existing[0].avatar_url);
                        avatarStored = newAvatar;
                    }
                }

                const allowedAgencies = await agenciesForPage();
                const prevAgency = String(existing[0].agency || '').trim();
                // 组织归属：org_scope = agency:<id> | site:<id> | branch:<id>；旧客户端仍可提交 agency 名称
                let targetAgencyId = null;
                let targetSiteId = null;
                let targetBranchId = null;
                const rawScope = String(body.org_scope || '').trim();
                if (rawScope.indexOf('agency:') === 0) {
                    targetAgencyId = parseInt(rawScope.slice(7), 10) || null;
                } else if (rawScope.indexOf('site:') === 0) {
                    targetSiteId = parseInt(rawScope.slice(5), 10) || null;
                } else if (rawScope.indexOf('branch:') === 0) {
                    targetBranchId = parseInt(rawScope.slice(7), 10) || null;
                } else if (String(body.agency || '').trim()) {
                    const unitRows = await query('SELECT id FROM agencies WHERE name = ? LIMIT 1', [String(body.agency).trim()]);
                    targetAgencyId = unitRows.length ? Number(unitRows[0].id) : null;
                } else if (groupScoped) {
                    // 表单禁用了归属选择：保持现有归属，避免把成员误落到默认分局
                    targetAgencyId = existing[0].agency_id == null ? null : Number(existing[0].agency_id);
                    targetSiteId = existing[0].site_id == null ? null : Number(existing[0].site_id);
                    targetBranchId = existing[0].branch_id == null ? null : Number(existing[0].branch_id);
                } else {
                    targetBranchId = parseInt(body.branch_id, 10) || await orgModel.defaultBranchId(pool);
                }
                if (!targetAgencyId && !targetSiteId && !targetBranchId) {
                    targetAgencyId = existing[0].agency_id == null ? null : Number(existing[0].agency_id);
                    targetSiteId = existing[0].site_id == null ? null : Number(existing[0].site_id);
                    targetBranchId = existing[0].branch_id == null ? null : Number(existing[0].branch_id);
                }
                const targetUnitRow = targetAgencyId
                    ? await query(
                        'SELECT a.id, a.name, a.site_id, s.branch_id FROM agencies a JOIN sites s ON s.id = a.site_id WHERE a.id = ? LIMIT 1',
                        [targetAgencyId])
                    : [];
                const targetSiteRow = !targetUnitRow.length && targetSiteId
                    ? await query('SELECT id, name, branch_id FROM sites WHERE id = ? LIMIT 1', [targetSiteId])
                    : [];
                const targetAgencyName = targetUnitRow.length ? String(targetUnitRow[0].name || '') : '';
                if (targetUnitRow.length) {
                    targetSiteId = Number(targetUnitRow[0].site_id);
                    targetBranchId = Number(targetUnitRow[0].branch_id);
                } else if (targetSiteRow.length) {
                    targetBranchId = Number(targetSiteRow[0].branch_id);
                }
                const branchAllIds = groupScoped ? scopedBranchAllIds(actor, 'org.people.manage') : null;
                const siteScopeIds = groupScoped ? scopedSiteIds(actor, 'org.people.manage') : null;
                // 分局/站点管理员不能把成员移出本管理范围
                if (groupScoped) {
                    const prevAllowed = memberInScope(existing[0], scopedAgencies, branchAllIds, siteScopeIds);
                    if (!prevAllowed) {
                        return res.status(403).send('权限不足：只能管理授权单位内的队员');
                    }
                    if (targetAgencyId) {
                        if (scopedAgencies.size === 1) {
                            const onlyName = String(Array.from(scopedAgencies)[0] || '');
                            if (targetAgencyName !== onlyName) {
                                const only = await query('SELECT id, name FROM agencies WHERE name = ? LIMIT 1', [onlyName]);
                                targetAgencyId = only.length ? Number(only[0].id) : null;
                            }
                        } else if (targetAgencyName && !scopedAgencies.has(targetAgencyName) && targetAgencyName !== prevAgency) {
                            return res.status(403).send('保存失败：不能把队员调整到未授权的单位');
                        }
                    } else if (targetSiteId && !(siteScopeIds && siteScopeIds.has(Number(targetSiteId)))) {
                        return res.status(403).send('保存失败：不能把队员调整到未授权的站点');
                    } else if (targetBranchId && !(branchAllIds && branchAllIds.has(Number(targetBranchId)))) {
                        return res.status(403).send('保存失败：不能把队员调整到未授权的分局');
                    }
                }
                if (targetAgencyId && !targetUnitRow.length) {
                    return res.status(400).send('保存失败：归属单位不存在。');
                }
                if (targetSiteId && !targetUnitRow.length && !targetSiteRow.length) {
                    return res.status(400).send('保存失败：归属站点不存在。');
                }
                if (
                    targetAgencyName
                    && allowedAgencies.length
                    && !allowedAgencies.includes(targetAgencyName)
                    && targetAgencyName !== prevAgency
                ) {
                    return res.status(400).send('保存失败：分区不在系统设置列表中，请先到「系统设置 → RMS → Agency / 分区」添加。');
                }

                // 保护最后一个超级管理员：不能把唯一可登录的超级管理员停用
                if (String(body.status || '').trim() !== 'active') {
                    const sups = await query("SELECT id FROM users WHERE member_id=? AND role='superadmin'", [vid]);
                    if (sups.length && !permissions.isSuperAdmin(actor)) {
                        return res.status(403).send('权限不足：只有超级管理员可以停用超级管理员账号');
                    }
                    if (sups.length && sups.length >= (await permissions.countSuperAdmins())) {
                        return res.status(400).send('系统至少需要保留一名可登录的超级管理员');
                    }
                }

                const conn = await pool.getConnection();
                let memberSync = null;
                let revokedRoles = 0;
                try {
                    await conn.beginTransaction();
                    await conn.query(
                        'UPDATE members SET blood_type=?, avatar_url=?, status=?, join_date=?, phone=?, email=?, wechat=?, emergency_contact=?, emergency_phone=? WHERE id=?',
                        [
                            body.blood_type || null,
                            avatarStored,
                            body.status,
                            body.join_date || null,
                            phone || null,
                            String(body.email || '').trim().slice(0, 128) || null,
                            String(body.wechat || '').trim().slice(0, 64) || null,
                            String(body.emergency_contact || '').trim().slice(0, 64) || null,
                            String(body.emergency_phone || '').trim().slice(0, 20) || null,
                            vid
                        ]
                    );
                    await orgModel.setMemberOrg(conn, vid, {
                        agencyId: targetAgencyId,
                        siteId: targetSiteId,
                        branchId: targetBranchId
                    }, { id: actor && actor.id, username: actor && actor.username }, {
                        reason: body.transfer_reason
                    });
                    // 成员状态联动账号：停用→账号禁用；恢复→解除成员联动禁用（不恢复管理员禁用）
                    memberSync = await accountLifecycle.syncMemberAccountState(conn, vid, body.status);
                    // Q14：离队（非在职）即撤销模块权限角色，重新加入必须重新授权
                    if (String(body.status || '') !== 'active' && memberSync && memberSync.userId) {
                        const [revoked] = await conn.query('DELETE FROM perm_user_roles WHERE user_id=?', [memberSync.userId]);
                        revokedRoles = Number(revoked.affectedRows) || 0;
                    }
                    await conn.commit();
                } catch (orgErr) {
                    try { await conn.rollback(); } catch (_) { /* ignore */ }
                    throw orgErr;
                } finally {
                    conn.release();
                }
                // 联动禁用后旧令牌/会话/Socket 立即失效
                if (memberSync && memberSync.becameDisabled) {
                    await accountLifecycle.invalidateAccount(pool, [memberSync.userId]);
                }
                // 归属变化会影响该账号的分局/单位范围，刷新权限缓存
                await permissions.refresh();
                // 成员在职状态与账号登录状态：仅由成员状态联动 member_inactive，不覆盖管理员禁用
                const check = await query('SELECT id, agency, agency_id, site_id, branch_id FROM members WHERE id=?', [vid]);
                console.log('[admin_edit] update_base', {
                    vid,
                    agencyId: targetAgencyId,
                    branchId: targetBranchId,
                    avatar: avatarStored,
                    dbAgencyId: check[0] ? check[0].agency_id : null,
                    dbBranchId: check[0] ? check[0].branch_id : null,
                    bodyKeys: Object.keys(body)
                });
                writeProfileLog(pool, {
                    ...actorFromReq(req),
                    action: 'update_member',
                    memberId: vid,
                    memberName: existing[0].name,
                    entityType: 'member',
                    entityId: vid,
                    summary: `更新队员档案：${existing[0].name}`,
                    before: {
                        phone: existing[0].phone,
                        agency_id: existing[0].agency_id,
                        branch_id: existing[0].branch_id,
                        agency: existing[0].agency,
                        avatar_url: existing[0].avatar_url,
                        status: existing[0].status
                    },
                    after: {
                        phone: phone || null,
                        agency_id: targetAgencyId,
                        branch_id: targetBranchId,
                        agency: targetAgencyName,
                        avatar_url: avatarStored,
                        status: body.status,
                        blood_type: body.blood_type || null,
                        join_date: body.join_date || null,
                        account: memberSync ? memberSync.after : null,
                        roles_revoked: revokedRoles
                    }
                });
                return res.redirect(`/admin_edit.php?edit_id=${vid}&msg=base_updated`);
            }

            if (body.add_cert !== undefined) {
                let imageName = body.image_url_fallback || '';
                const certFile = getUploadedFile(req, 'cert_image');
                if (certFile) {
                    const volRows = await query('SELECT badge_number FROM members WHERE id=?', [body.vid]);
                    const badgeNumber = volRows[0] ? volRows[0].badge_number : '';
                    imageName = await processAndSaveCertificate(certFile, {
                        badgeNumber,
                        certName: body.cert_name
                    });
                }
                const showOnDispatch = body.show_on_dispatch === '1' || body.show_on_dispatch === 'on' ? 1 : 0;
                // 勾选「永久有效」时不写截止日期（存 NULL，展示为永久有效）
                const certExpiry = body.permanent === '1' ? null : (body.expiry_date || null);
                const newCertStatus = normalizeCertStatus(body.cert_status);
                if (body.type === 'internal') {
                    await query(
                        'INSERT INTO certs_internal (member_id, cert_name, issue_date, expiry_date, image_url, show_on_dispatch, cert_status) VALUES (?, ?, ?, ?, ?, ?, ?)',
                        [body.vid, body.cert_name, body.issue_date, certExpiry, imageName, showOnDispatch, newCertStatus]
                    );
                } else {
                    await query(
                        'INSERT INTO certs_external (member_id, cert_name, issue_date, expiry_date, image_url, show_on_dispatch, cert_status) VALUES (?, ?, ?, ?, ?, ?, ?)',
                        [body.vid, body.cert_name, body.issue_date, certExpiry, imageName, showOnDispatch, newCertStatus]
                    );
                }
                const volNameRows = await query('SELECT name FROM members WHERE id=?', [body.vid]);
                writeProfileLog(pool, {
                    ...actorFromReq(req),
                    action: 'add_cert',
                    memberId: parseInt(body.vid, 10),
                    memberName: volNameRows[0] ? volNameRows[0].name : null,
                    entityType: body.type === 'internal' ? 'cert_internal' : 'cert_external',
                    summary: `新增资质：${body.cert_name}`,
                    after: {
                        cert_name: body.cert_name,
                        type: body.type,
                        issue_date: body.issue_date,
                        expiry_date: certExpiry,
                        cert_status: newCertStatus,
                        show_on_dispatch: showOnDispatch
                    }
                });
                msg = '资质与附件已保存';
            }

            if (body.create_account !== undefined) {
                // 账号权限统一由「权限管理」的角色授权决定，账号本身不再设置角色
                const vid = parseInt(body.vid, 10);
                const wanted = String(body.username || '').trim();
                const vols = vid ? await query('SELECT id, name, badge_number FROM members WHERE id=?', [vid]) : [];
                const existing = vid ? await query('SELECT id FROM users WHERE member_id=?', [vid]) : [];
                if (!vid || !vols.length) {
                    msg = '开通失败：成员不存在';
                } else if (existing.length) {
                    msg = '开通失败：该成员已有账号，不能重复绑定';
                } else if (wanted && !/^[A-Za-z0-9_.-]{3,50}$/.test(wanted)) {
                    msg = '开通失败：登录名只能用字母、数字、下划线、点或短横线（3～50 位）';
                } else if (body.password && !passwordMeetsPolicy(body.password)) {
                    msg = '开通失败：' + passwordPolicyMessage();
                } else {
                    const conn = await pool.getConnection();
                    try {
                        await conn.beginTransaction();
                        const created = await accountLifecycle.createUserForMember(conn, {
                            memberId: vid,
                            username: wanted || null,
                            badgeNumber: vols[0].badge_number,
                            password: body.password || null,
                            actor: { id: actor && actor.id, username: actor && actor.username }
                        });
                        await writeProfileLog(conn, {
                            ...actorFromReq(req),
                            action: 'create_account',
                            memberId: vid,
                            memberName: vols[0].name,
                            targetUserId: created.userId,
                            summary: `开通账号 ${created.username}`,
                            after: { username: created.username, password_pending: !!created.token }
                        });
                        await conn.commit();
                        if (created.token) {
                            setAccountInitNotice(req, {
                                memberId: vid,
                                memberName: vols[0].name,
                                username: created.username,
                                url: '/account_init.php?token=' + encodeURIComponent(created.token),
                                expiresAt: created.expiresAt
                            });
                        }
                        msg = `系统账号已创建：${created.username}` + (created.token ? '，请发放一次性初始化链接。' : '。');
                    } catch (err) {
                        try { await conn.rollback(); } catch (_) { /* ignore */ }
                        if (err && (err.code === 'ER_DUP_ENTRY' || err.code === 'ACCOUNT_EXISTS')) {
                            msg = '开通失败：登录名或成员绑定已存在';
                        } else {
                            throw err;
                        }
                    } finally {
                        conn.release();
                    }
                }
            }

            if (body.issue_init_token !== undefined) {
                const vid = parseInt(body.vid, 10);
                const uid = parseInt(body.uid, 10);
                const rows = await query('SELECT id, username, disabled, role FROM users WHERE id=? AND member_id=?', [uid, vid]);
                if (!rows.length) {
                    msg = '发放失败：账号与成员不匹配';
                } else if (permissions.normalizeRole(rows[0].role) === 'superadmin' && !permissions.isSuperAdmin(actor)) {
                    msg = '发放失败：只有超级管理员可以重置超级管理员账号';
                } else {
                    const account = rows[0];
                    const issued = await accountLifecycle.issueInitToken(pool, uid, { id: actor && actor.id, username: actor && actor.username });
                    await authCore.invalidateUser(uid, 'init_token_issued');
                    setAccountInitNotice(req, {
                        memberId: vid,
                        memberName: (await query('SELECT name FROM members WHERE id=?', [vid]))[0]?.name || '',
                        username: account.username,
                        url: '/account_init.php?token=' + encodeURIComponent(issued.token),
                        expiresAt: issued.expiresAt
                    });
                    writeProfileLog(pool, {
                        ...actorFromReq(req),
                        action: 'issue_init_token',
                        memberId: vid,
                        targetUserId: uid,
                        summary: `发放账号初始化凭证 ${account.username}`,
                        after: { expires_at: issued.expiresAt, ttl_hours: issued.ttlHours }
                    });
                    msg = `初始化凭证已生成（${issued.ttlHours} 小时内有效，仅显示一次），旧密码与登录状态已失效。`;
                }
            }

            if (body.disable_account !== undefined || body.enable_account !== undefined) {
                const vid = parseInt(body.vid, 10);
                const uid = parseInt(body.uid, 10);
                const disable = body.disable_account !== undefined;
                const rows = await query('SELECT id, username, role, is_owner FROM users WHERE id=? AND member_id=?', [uid, vid]);
                if (!rows.length) {
                    msg = '操作失败：账号与成员不匹配';
                } else if (Number(rows[0].is_owner) === 1) {
                    msg = '操作失败：System Owner 账号不能禁用或删除';
                } else if (disable && permissions.normalizeRole(rows[0].role) === 'superadmin' && !permissions.isSuperAdmin(actor)) {
                    msg = '操作失败：只有超级管理员可以禁用超级管理员账号';
                } else {
                    // 禁用原因区分：admin_disabled 独立于 member_inactive，成员恢复不会解除管理员禁用
                    const result = await accountLifecycle.setAdminDisabled(uid, disable);
                    if (!result.ok && result.code === 'MEMBER_INACTIVE') {
                        msg = '操作失败：该成员已停用，不能单独启用账号；请先把成员状态恢复为有效';
                    } else if (!result.ok) {
                        msg = '操作失败：账号不存在';
                    } else {
                        writeProfileLog(pool, {
                            ...actorFromReq(req),
                            action: disable ? 'disable_account' : 'enable_account',
                            memberId: vid,
                            targetUserId: uid,
                            summary: `${disable ? '禁用' : '启用'}登录账号 ${rows[0].username}（${disable ? 'admin_disabled' : 'admin_enabled'}）`,
                            before: result.before,
                            after: Object.assign({ reason: disable ? 'admin_disabled' : 'admin_enabled' }, result.after)
                        });
                        msg = disable
                            ? '账号已禁用（管理员主动禁用，成员状态未改变）'
                            : '账号已启用（成员状态未改变；若成员已停用则无法启用）';
                    }
                }
            }

            if (body.delete_account !== undefined) {
                const vid = parseInt(body.vid, 10);
                const uid = parseInt(body.uid, 10);
                const rows = await query('SELECT id, username, role, is_owner FROM users WHERE id=? AND member_id=?', [uid, vid]);
                if (!rows.length) {
                    msg = '操作失败：账号与成员不匹配';
                } else if (Number(rows[0].is_owner) === 1) {
                    msg = '操作失败：System Owner 账号不能删除';
                } else if (permissions.normalizeRole(rows[0].role) === 'superadmin' && !permissions.isSuperAdmin(actor)) {
                    msg = '操作失败：只有超级管理员可以删除超级管理员账号';
                } else if (permissions.normalizeRole(rows[0].role) === 'superadmin'
                    && (await query("SELECT id FROM users WHERE role='superadmin' AND disabled=0")).length <= 1) {
                    msg = '操作失败：系统至少需要保留一名可登录的超级管理员';
                } else {
                    // 物理删除会破坏“成员必须有账号”的模型，且可能丢失历史引用；统一按停用处理
                    const assignedRoles = await query(
                        `SELECT r.id, r.name FROM perm_user_roles ur JOIN perm_roles r ON r.id=ur.role_id WHERE ur.user_id=?`,
                        [uid]
                    );
                    await query('DELETE FROM perm_user_roles WHERE user_id=?', [uid]);
                    // 软删除视为管理员主动禁用：成员恢复后也不会被自动启用
                    await query('UPDATE users SET disabled=1, disabled_admin=1, totp_pending=NULL WHERE id=?', [uid]);
                    await query('UPDATE user_init_tokens SET revoked_at=NOW() WHERE user_id=? AND used_at IS NULL AND revoked_at IS NULL', [uid]);
                    await authCore.invalidateUser(uid, 'user_soft_delete');
                    await permissions.refresh();
                    await permissions.writeAudit(Object.assign(actorFromReq(req), {
                        action: 'user_soft_delete',
                        targetType: 'user',
                        targetId: uid,
                        targetLabel: rows[0].username || '',
                        before: { roles: assignedRoles },
                        after: { roles: [], disabled: true, disabled_admin: true }
                    }));
                    writeProfileLog(pool, {
                        ...actorFromReq(req),
                        action: 'delete_account',
                        memberId: vid,
                        targetUserId: uid,
                        summary: `删除登录账号 ${rows[0].username}（停用保留档案与历史，解除角色授权）`,
                        after: { mode: 'soft_delete', disabled: true, disabled_admin: true, released_roles: assignedRoles }
                    });
                    msg = '账号已删除并停用；成员档案、事件与表单历史均保留。如需重新登录请重新发放初始化凭证。';
                }
            }

            if (body.update_account !== undefined) {
                const uid = parseInt(body.uid, 10);
                const vid = parseInt(body.vid, 10);
                const nextUsername = String(body.username || '').trim();
                const oldRows = await query('SELECT username, role, member_id FROM users WHERE id=? AND member_id=? LIMIT 1', [uid, vid]);
                const exists = await query('SELECT id FROM users WHERE username=? AND id != ?', [nextUsername, uid]);
                const oldRole = oldRows.length ? permissions.normalizeRole(oldRows[0].role) : '';
                let accountUpdated = false;
                if (!oldRows.length) {
                    msg = '更新失败：账号不存在或与成员不匹配';
                } else if (exists.length) {
                    msg = '更新失败：该登录名已被占用';
                } else if (!/^[A-Za-z0-9_.-]{3,50}$/.test(nextUsername)) {
                    msg = '更新失败：登录名只能用字母、数字、下划线、点或短横线（3～50 位）';
                } else if (oldRole === 'superadmin' && !permissions.isSuperAdmin(actor)) {
                    msg = '更新失败：只有超级管理员可以修改超级管理员账号';
                } else if (body.new_password && !passwordMeetsPolicy(body.new_password)) {
                    msg = '更新失败：' + passwordPolicyMessage();
                } else if (body.new_password) {
                    const hash = await hashPassword(body.new_password);
                    await query(
                        'UPDATE users SET username=?, password_hash=?, password_pending=0 WHERE id=?',
                        [nextUsername, hash, uid]
                    );
                    msg = '账号信息已更新';
                    accountUpdated = true;
                } else {
                    await query(
                        'UPDATE users SET username=? WHERE id=?',
                        [nextUsername, uid]
                    );
                    msg = '账号信息已更新';
                    accountUpdated = true;
                }
                if (accountUpdated) {
                    const changed = !!body.new_password
                        || String(oldRows[0].username) !== nextUsername;
                    if (changed) {
                        // 账号/密码/角色变化：旧令牌与旧会话全部失效
                        await authCore.invalidateUser(uid, 'account_update');
                    }
                    const vn = await query('SELECT name FROM members WHERE id=?', [body.vid]);
                    writeProfileLog(pool, {
                        ...actorFromReq(req),
                        action: 'update_account',
                        memberId: parseInt(body.vid, 10) || 0,
                        memberName: vn[0] ? vn[0].name : null,
                        targetUserId: uid,
                        summary: `更新账号 ${nextUsername}`,
                        after: { username: nextUsername, password_reset: !!(body.new_password) }
                    });
                }
            }

            if (body.start_2fa !== undefined) {
                const uid = parseInt(body.uid, 10);
                const secret = totp.generateSecret();
                await query('UPDATE users SET totp_pending=? WHERE id=? AND member_id=?', [secretBox.encrypt(secret), uid, body.vid]);
                return res.redirect('/admin_edit.php?account_id=' + encodeURIComponent(body.vid) + '&setup_2fa=1');
            }

            if (body.confirm_2fa !== undefined) {
                const uid = parseInt(body.uid, 10);
                const rows = await query('SELECT totp_pending FROM users WHERE id=? AND member_id=?', [uid, body.vid]);
                const pendingStored = rows[0] && rows[0].totp_pending;
                const pendingSecret = secretBox.decrypt(pendingStored || '');
                if (!pendingSecret || !totp.verifyTotp(pendingSecret, body.totp_setup)) {
                    return res.redirect('/admin_edit.php?account_id=' + encodeURIComponent(body.vid) + '&setup_2fa=1&msg=2fa_bad');
                }
                await query(
                    'UPDATE users SET totp_secret=?, totp_enabled=1, totp_pending=NULL, totp_last_step=NULL WHERE id=? AND member_id=?',
                    [secretBox.encrypt(pendingSecret), uid, body.vid]
                );
                writeProfileLog(pool, {
                    ...actorFromReq(req),
                    action: 'enable_2fa',
                    memberId: parseInt(body.vid, 10) || 0,
                    targetUserId: uid,
                    summary: '开启 2FA'
                });
                return res.redirect('/admin_edit.php?account_id=' + encodeURIComponent(body.vid) + '&msg=2fa_on');
            }

            if (body.cancel_2fa_setup !== undefined) {
                const uid = parseInt(body.uid, 10);
                await query('UPDATE users SET totp_pending=NULL WHERE id=? AND member_id=? AND totp_enabled=0', [uid, body.vid]);
                return res.redirect('/admin_edit.php?account_id=' + encodeURIComponent(body.vid));
            }

            if (body.disable_2fa !== undefined) {
                const uid = parseInt(body.uid, 10);
                await query('UPDATE users SET totp_secret=NULL, totp_pending=NULL, totp_enabled=0, totp_last_step=NULL WHERE id=? AND member_id=?', [uid, body.vid]);
                writeProfileLog(pool, {
                    ...actorFromReq(req),
                    action: 'disable_2fa',
                    memberId: parseInt(body.vid, 10) || 0,
                    targetUserId: uid,
                    summary: '关闭 2FA'
                });
                return res.redirect('/admin_edit.php?account_id=' + encodeURIComponent(body.vid) + '&msg=2fa_off');
            }

            // 管理员审批本人提交的资质：通过 -> 正常，驳回 -> 撤销
            if (body.review_cert !== undefined) {
                const certId = parseInt(body.review_cert, 10);
                const table = body.type === 'internal' ? 'certs_internal' : 'certs_external';
                const approve = body.decision === 'approve';
                const rows = await query(
                    `SELECT id, member_id, cert_name, cert_status FROM ${table} WHERE id=? LIMIT 1`,
                    [certId]
                );
                if (!rows.length) return res.status(404).send('资质记录不存在');
                const vid = parseInt(body.vid, 10) || 0;
                if (!vid || Number(rows[0].member_id) !== vid) {
                    return res.status(403).send('权限不足：资质不属于目标成员');
                }
                const newStatus = approve ? 'active' : 'revoked';
                await query(`UPDATE ${table} SET cert_status=? WHERE id=? AND member_id=?`, [newStatus, certId, vid]);
                const volRows = await query('SELECT name FROM members WHERE id=?', [vid]);
                writeProfileLog(pool, {
                    ...actorFromReq(req),
                    action: approve ? 'approve_cert' : 'reject_cert',
                    memberId: vid,
                    memberName: volRows[0] ? volRows[0].name : null,
                    entityType: body.type === 'internal' ? 'cert_internal' : 'cert_external',
                    entityId: certId,
                    summary: `${approve ? '通过' : '驳回'}资质核实：${rows[0].cert_name}`,
                    before: { cert_status: normalizeCertStatus(rows[0].cert_status) },
                    after: { cert_status: newStatus }
                });
                return res.redirect(body.review_back === 'certs'
                    ? '/admin_edit.php?tab=certs&msg=cert_updated'
                    : `/admin_edit.php?edit_id=${body.vid}&msg=cert_updated#vol-certs`);
            }

            if (body.update_cert_info !== undefined) {
                const table = body.type === 'internal' ? 'certs_internal' : 'certs_external';
                const vid = parseInt(body.vid, 10) || 0;
                const certId = parseInt(body.cert_id, 10) || 0;
                const certRows = certId
                    ? await query(`SELECT id, member_id, image_url FROM ${table} WHERE id=? LIMIT 1`, [certId])
                    : [];
                if (!certRows.length) return res.status(404).send('资质记录不存在');
                if (!vid || Number(certRows[0].member_id) !== vid) {
                    return res.status(403).send('权限不足：资质不属于目标成员');
                }
                const showOnDispatch = body.show_on_dispatch === '1' || body.show_on_dispatch === 'on' ? 1 : 0;
                const certStatus = normalizeCertStatus(body.cert_status);
                const expiryDate = body.permanent === '1' ? null : (body.expiry_date || null);
                await query(
                    `UPDATE ${table} SET cert_name=?, issue_date=?, expiry_date=?, show_on_dispatch=?, cert_status=? WHERE id=? AND member_id=?`,
                    [body.cert_name, body.issue_date, expiryDate, showOnDispatch, certStatus, certId, vid]
                );
                if (getUploadedFile(req, 'cert_image')) {
                    deleteCertificateFile(certRows[0].image_url);
                    const volRows = await query('SELECT badge_number FROM members WHERE id=?', [vid]);
                    const badgeNumber = volRows[0] ? volRows[0].badge_number : '';
                    const newImg = await processAndSaveCertificate(getUploadedFile(req, 'cert_image'), {
                        badgeNumber,
                        certName: body.cert_name
                    });
                    if (newImg) {
                        await query(`UPDATE ${table} SET image_url=? WHERE id=? AND member_id=?`, [newImg, certId, vid]);
                    }
                }
                return res.redirect(`?edit_id=${body.vid}&msg=cert_updated`);
            }

            if (body.del_cert !== undefined) {
                const table = body.type === 'internal' ? 'certs_internal' : 'certs_external';
                const certId = parseInt(body.del_cert, 10) || 0;
                const vid = parseInt(body.vid, 10) || 0;
                const rows = certId
                    ? await query(`SELECT id, member_id, image_url FROM ${table} WHERE id=? LIMIT 1`, [certId])
                    : [];
                if (!rows.length) return res.status(404).send('资质记录不存在');
                if (!vid || Number(rows[0].member_id) !== vid) {
                    return res.status(403).send('权限不足：资质不属于目标成员');
                }
                deleteCertificateFile(rows[0].image_url);
                await query(`DELETE FROM ${table} WHERE id=? AND member_id=?`, [certId, vid]);
                writeProfileLog(pool, {
                    ...actorFromReq(req),
                    action: 'delete_cert',
                    memberId: vid,
                    entityType: body.type,
                    entityId: parseInt(certId, 10) || null,
                    summary: '删除资质'
                });
                return res.redirect(`?edit_id=${body.vid}&msg=deleted`);
            }

            if (body.delete_member !== undefined) {
                const vid = parseInt(body.vid, 10);
                if (!vid) return res.status(400).send('缺少队员 ID');
                const boundAccounts = await query('SELECT id, role, is_owner FROM users WHERE member_id=?', [vid]);
                const boundSupers = boundAccounts.filter((u) => permissions.normalizeRole(u.role) === 'superadmin');
                if (boundAccounts.some((u) => Number(u.is_owner) === 1)) {
                    return res.status(400).send('System Owner 账号不能删除');
                }
                if (boundSupers.length && !permissions.isSuperAdmin(actor)) {
                    return res.status(403).send('权限不足：只有超级管理员可以删除绑定超级管理员的队员');
                }
                if (boundSupers.length && boundSupers.length >= (await permissions.countSuperAdmins())) {
                    return res.status(400).send('系统至少需要保留一名超级管理员');
                }
                const volRows = await query('SELECT avatar_url, name FROM members WHERE id=?', [vid]);
                if (await memberBusinessReferenced(vid)) {
                    return res.status(400).send('该成员存在库存、表单、调度或审计历史引用，禁止物理删除；请将状态改为离队（停用）以保留档案');
                }
                writeProfileLog(pool, {
                    ...actorFromReq(req),
                    action: 'delete_member',
                    memberId: vid,
                    memberName: volRows[0] ? volRows[0].name : null,
                    summary: '删除队员档案'
                });
                for (const tbl of ['certs_internal', 'certs_external']) {
                    const imgs = await query(`SELECT image_url FROM ${tbl} WHERE member_id=?`, [vid]);
                    imgs.forEach((r) => deleteCertificateFile(r.image_url));
                    await query(`DELETE FROM ${tbl} WHERE member_id=?`, [vid]);
                }
                for (const u of boundAccounts) {
                    await authCore.invalidateUser(u.id, 'member_delete');
                }
                await idCards.unbindCardsOfDeletedMember(vid);
                // Member 与 User 必须成对删除：数据库触发器只放行显式成对删除流程
                const delConn = await pool.getConnection();
                try {
                    await delConn.beginTransaction();
                    await memberIntegrity.beginPairDelete(delConn);
                    if (boundAccounts.length) {
                        await delConn.query('DELETE FROM perm_user_roles WHERE user_id IN (?)', [boundAccounts.map((u) => Number(u.id))]);
                    }
                    await delConn.query('DELETE FROM users WHERE member_id=?', [vid]);
                    await delConn.query('DELETE FROM members WHERE id=?', [vid]);
                    await delConn.commit();
                } catch (err) {
                    try { await delConn.rollback(); } catch (_) { /* ignore */ }
                    throw err;
                } finally {
                    try { await memberIntegrity.clear(delConn); } catch (_) { /* ignore */ }
                    delConn.release();
                }
                if (boundAccounts.length) {
                    await permissions.refresh();
                }
                if (volRows[0]) deleteAvatarFile(volRows[0].avatar_url);
                return res.redirect('/admin_edit.php?tab=people&msg=vol_deleted');
            }
        }

        // 页面渲染
        // 失败类文案统一按错误样式展示（不再依赖前缀符号区分）
        if (msg && /失败|无法读取|不正确|未执行/.test(msg)) msgOk = false;
        res.locals.msgOk = msgOk;
        // 管理页图片同样绑定一次性页面令牌：刷新页面后旧直链失效
        const adminPageToken = viewToken.issue('admin:' + (req.sessionID || 'anon'));
        const accountInitNotice = takeAccountInitNotice(req);
        if (req.query.edit_id) {
            const vid = parseInt(req.query.edit_id, 10);
            const vols = await query('SELECT * FROM members WHERE id=?', [vid]);
            if (!vols.length) return res.status(404).send('未找到该队员');
            if (viewScoped
                && !memberInScope(vols[0], viewAgencies, viewBranchAll, viewSites)) {
                return res.status(403).send('权限不足：只能查看授权单位内的队员');
            }
            const vol = {
                ...vols[0],
                join_date: formatDateInput(vols[0].join_date),
                phone: vols[0].phone != null ? String(vols[0].phone) : '',
                agency: vols[0].agency != null ? String(vols[0].agency) : '',
                avatar_src: publicAvatarUrl(vols[0].avatar_url, adminPageToken)
            };
            const internal = await query('SELECT * FROM certs_internal WHERE member_id=?', [vid]);
            const external = await query('SELECT * FROM certs_external WHERE member_id=?', [vid]);
            const certs = [
                ...internal.map((c) => {
                    const st = normalizeCertStatus(c.cert_status);
                    const expiry = formatDateInput(c.expiry_date);
                    return {
                        ...c,
                        issue_date: formatDateInput(c.issue_date),
                        expiry_date: expiry,
                        type: 'internal',
                        label: '[队内]',
                        color: '#0056b3',
                        dateInfo: expiry ? `(至 ${expiry})` : '(永久有效)',
                        cert_status: st,
                        statusLabel: CERT_STATUSES[st].label,
                        statusColor: CERT_STATUSES[st].color,
                        show_on_dispatch: Number(c.show_on_dispatch) === 1,
                        cert_src: mediaToken.certUrl(c.image_url, adminPageToken)
                    };
                }),
                ...external.map((c) => {
                    const expiry = formatDateInput(c.expiry_date);
                    const st = normalizeCertStatus(c.cert_status);
                    return {
                        ...c,
                        issue_date: formatDateInput(c.issue_date),
                        expiry_date: expiry,
                        type: 'external',
                        label: '[通用]',
                        color: '#28a745',
                        dateInfo: expiry ? `(至 ${expiry})` : '(永久有效)',
                        cert_status: st,
                        statusLabel: CERT_STATUSES[st].label,
                        statusColor: CERT_STATUSES[st].color,
                        show_on_dispatch: Number(c.show_on_dispatch) === 1,
                        cert_src: mediaToken.certUrl(c.image_url, adminPageToken)
                    };
                })
            ];
            return res.render('admin_edit', {
                user: currentUser(req),
                csrf,
                msg,
                mode: 'edit_vol',
                vol,
                certs,
                agencies: await agenciesForPage(),
                units: await unitsForPage(),
                branches: await branchesForPage(),
                sites: await sitesForPage(),
                members: [],
                idCards: [],
                cardPublicBase: '',
                cert: null,
                accountUser: null,
                accountInitNotice,
                vid,
                type: ''
            });
        }

        if (req.query.edit_cert_id) {
            const certId = parseInt(req.query.edit_cert_id, 10);
            const type = req.query.type;
            const table = type === 'internal' ? 'certs_internal' : 'certs_external';
            const rows = await query(`SELECT * FROM ${table} WHERE id=?`, [certId]);
            if (!rows.length) return res.status(404).send('未找到对应资质记录');
            if (viewScoped && rows[0].member_id) {
                const owner = await query('SELECT agency, agency_id, site_id, branch_id FROM members WHERE id=? LIMIT 1', [rows[0].member_id]);
                if (owner.length && !memberInScope(owner[0], viewAgencies, viewBranchAll, viewSites)) {
                    return res.status(403).send('权限不足：只能查看授权单位队员的资质');
                }
            }
            const cert = {
                ...rows[0],
                issue_date: formatDateInput(rows[0].issue_date),
                expiry_date: formatDateInput(rows[0].expiry_date),
                show_on_dispatch: Number(rows[0].show_on_dispatch) === 1,
                cert_src: mediaToken.certUrl(rows[0].image_url, adminPageToken)
            };
            return res.render('admin_edit', {
                user: currentUser(req),
                csrf,
                msg,
                mode: 'edit_cert',
                cert,
                type,
                vid: req.query.vid,
                vol: null,
                certs: [],
                agencies: [],
                members: [],
                idCards: [],
                cardPublicBase: '',
                accountUser: null,
                accountInitNotice
            });
        }

        if (req.query.account_id) {
            const vid = parseInt(req.query.account_id, 10);
            const vols = await query('SELECT id, name, agency, agency_id, site_id, branch_id FROM members WHERE id=?', [vid]);
            if (!vols.length) return res.status(404).send('未找到该队员');
            if (viewScoped
                && !memberInScope(vols[0], viewAgencies, viewBranchAll, viewSites)) {
                return res.status(403).send('权限不足：只能查看授权单位内队员的账号');
            }
            const users = await query(
                'SELECT id, username, role, totp_enabled, totp_pending, disabled, password_pending, last_login FROM users WHERE member_id=?',
                [vid]
            );
            const accountUser = users[0] || null;
            const accountState = accountUser ? await accountLifecycle.accountState(pool, accountUser.id) : null;
            let totpQr = '';
            let totpSecret = '';
            const showSetup = String(req.query.setup_2fa || '') === '1' && accountUser && accountUser.totp_pending;
            if (showSetup) {
                totpSecret = secretBox.decrypt(accountUser.totp_pending || '');
                const issuer = (res.locals.branding && res.locals.branding.internal_platform_name) || 'AREON';
                totpQr = qrLocal.toDataUri(totp.otpauthUrl(totpSecret, accountUser.username, issuer), { width: 220 });
            }
            return res.render('admin_edit', {
                user: currentUser(req),
                csrf,
                msg,
                mode: 'account',
                vol: vols[0],
                accountUser,
                accountState,
                accountInitNotice,
                totpQr,
                totpSecret,
                showSetup: !!showSetup,
                certs: [],
                agencies: [],
                members: [],
                idCards: [],
                cardPublicBase: '',
                cert: null,
                vid,
                type: ''
            });
        }

        const members = await query('SELECT * FROM members ORDER BY id DESC');
        // 组织范围：列表只展示授权分局/单位内的队员
        const visibleMembers = viewScoped
            ? members.filter((v) => memberInScope(v, viewAgencies, viewBranchAll, viewSites))
            : members;
        const visibleMemberIds = new Set(visibleMembers.map((v) => Number(v.id)));
        let cards = [];
        try {
            cards = await idCards.listCards();
        } catch (err) {
            console.error('[id_cards]', err.message);
            if (!msg) msg = '无法读取证件表，请确认 org.id_cards 已创建';
        }
        let scanBase = '';
        try {
            const branding = await getBrandingAsync();
            scanBase = branding && branding.id_card_scan_base;
        } catch (_) { /* ignore */ }
        cards = (cards || []).map((c) => {
            const scanUrl = cardScanPayload(c.scan_token || c.card_no, { id_card_scan_base: scanBase });
            let qrDataUri = '';
            try {
                qrDataUri = qrLocal.toDataUri(scanUrl, { width: 240 });
            } catch (err) {
                console.error('[id_card_qr]', err && err.message);
            }
            return { ...c, scanUrl, qrDataUri };
        });
        if (groupScoped) {
            cards = cards.filter((c) => c.member_id && visibleMemberIds.has(Number(c.member_id)));
        }
        // 资质总览：按状态与剩余有效期分桶统计
        let certOverview = null;
        if (listTab === 'certs') {
            const settings = await loadSettings();
            const rawWarn = parseInt((settings.records || {}).cert_expiry_warn_days, 10);
            const warnDays = Math.min(365, Math.max(1, rawWarn || 30));
            const certRows = await query(
                `SELECT c.id, c.cert_name, c.issue_date, c.expiry_date, c.cert_status, 'internal' AS type,
                        v.id AS member_id, v.name AS member_name, v.badge_number
                   FROM certs_internal c LEFT JOIN members v ON v.id = c.member_id
                 UNION ALL
                 SELECT c.id, c.cert_name, c.issue_date, c.expiry_date, c.cert_status, 'external' AS type,
                        v.id AS member_id, v.name AS member_name, v.badge_number
                   FROM certs_external c LEFT JOIN members v ON v.id = c.member_id`
            );
            const scopedCertRows = groupScoped
                ? certRows.filter((r) => r.member_id && visibleMemberIds.has(Number(r.member_id)))
                : certRows;
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            const buckets = { expired: [], expiring: [], inactive: [], pending: [] };
            scopedCertRows.forEach((r) => {
                let daysLeft = null;
                if (r.expiry_date) {
                    const d = new Date(r.expiry_date);
                    d.setHours(0, 0, 0, 0);
                    daysLeft = Math.round((d.getTime() - today.getTime()) / 86400000);
                }
                const status = normalizeCertStatus(r.cert_status);
                const item = {
                    id: r.id,
                    type: r.type,
                    certName: r.cert_name,
                    memberId: r.member_id,
                    memberName: r.member_name || '（队员已删除）',
                    badgeNumber: r.badge_number || '',
                    issueDate: formatDateInput(r.issue_date),
                    expiryDate: formatDateInput(r.expiry_date),
                    daysLeft,
                    status,
                    statusLabel: CERT_STATUSES[status].label,
                    statusColor: CERT_STATUSES[status].color
                };
                if (status === 'suspended' || status === 'revoked') {
                    buckets.inactive.push(item);
                    return;
                }
                if (status === 'pending') {
                    buckets.pending.push(item);
                    return;
                }
                if (daysLeft == null || daysLeft > warnDays) return; // 永久有效 / 未到期且不在预警范围
                if (daysLeft < 0) buckets.expired.push(item);
                else buckets.expiring.push(item);
            });
            const byDaysLeft = (a, b) => (a.daysLeft == null ? 1e9 : a.daysLeft) - (b.daysLeft == null ? 1e9 : b.daysLeft);
            buckets.expired.sort(byDaysLeft);
            buckets.expiring.sort(byDaysLeft);
            certOverview = {
                warnDays,
                counts: {
                    expired: buckets.expired.length,
                    expiring: buckets.expiring.length,
                    inactive: buckets.inactive.length,
                    pending: buckets.pending.length
                },
                buckets
            };
        }

        return res.render('admin_edit', {
            user: currentUser(req),
            csrf,
            msg,
            mode: 'list',
            members: visibleMembers,
            idCards: cards,
            cardPublicBase: scanBase || '',
            cardScanBase: scanBase || '',
            listTab,
            certOverview,
            agencies: await agenciesForPage(),
            units: await unitsForPage(),
            branches: await branchesForPage(),
            sites: await sitesForPage(),
            canManageUnits: permissions.hasPermission(actor, 'org.structure.manage'),
            canManagePeople: canManagePeople,
            vol: null,
            certs: [],
            cert: null,
            accountUser: null,
            accountInitNotice,
            vid: null,
            type: ''
        });
    } catch (err) {
        console.error(err);
        res.status(500).send('服务器内部错误');
    }
});

return app;
}

module.exports = { createApp };
module.exports.createApp = createApp;
// 兼容：默认导出 app 工厂结果需由入口创建
