/**
 * Forms 表单系统（/forms）
 *
 * 权限：forms.view / forms.template.manage / forms.record.view /
 *       forms.record.view_all / forms.record.edit / forms.record.void /
 *       forms.file.view / forms.stock.consume
 *
 * 数据：apps/forms/lib/schema.js；库存扣减与流水统一走
 *       apps/inventory/lib/materials.js（同一事务，不直接改库存字段）。
 */
'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { getOrgPool } = require('../_shared/orgDb');
const { ensureUnifiedSession } = require('../_shared/session');
const permissions = require('../_shared/permissions');
const authGuard = require('../_shared/authGuard');
const { loadSettings } = require('../_shared/systemSettings');
const schema = require('./lib/schema');
const invSchema = require('../inventory/lib/schema');
const inventory = require('../inventory/lib/materials');

const db = getOrgPool();
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const UPLOAD_TEMP_DIR = path.join(UPLOAD_DIR, '.tmp');
fs.mkdirSync(UPLOAD_TEMP_DIR, { recursive: true });

const SAFE_MIME = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
    gif: 'image/gif', pdf: 'application/pdf', txt: 'text/plain; charset=utf-8',
    csv: 'text/csv; charset=utf-8', doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    zip: 'application/zip'
};

function safeMime(fileName) {
    const ext = (path.extname(String(fileName || '')).replace('.', '') || '').toLowerCase();
    return SAFE_MIME[ext] || 'application/octet-stream';
}

function hashFile(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('error', reject);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

const FIELD_TYPES = [
    'text', 'textarea', 'number', 'int', 'decimal', 'date', 'time', 'datetime',
    'select', 'radio', 'checkbox', 'switch', 'rating', 'url',
    'image', 'file', 'person', 'org', 'signature'
];

function bad(message, status) {
    const err = new Error(message);
    err.expose = true;
    err.status = status || 400;
    return err;
}
function toInt(v) { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : 0; }
function text(v, max) { return String(v == null ? '' : v).trim().slice(0, max || 255); }
function parseJson(raw, fallback) {
    if (raw == null) return fallback;
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch (_) { return fallback; }
}
function requirePerm(perm) {
    return authGuard.requirePermission(perm, { json: true, denyMessage: '权限不足' });
}
/** 多个权限点任一满足（用于“我的提交 / 全部提交”共用一个查询入口） */
function requireAnyPerm(perms) {
    return function (req, res, next) {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        if (!perms.some((p) => permissions.hasPermission(user, p))) {
            return res.status(403).json({ success: false, message: '权限不足' });
        }
        next();
    };
}
function fail(res, err, fallback) {
    if (err && err.expose) return res.status(err.status || 400).json({ success: false, message: err.message });
    console.error('[forms]', err && err.message ? err.message : err);
    return res.status(500).json({ success: false, message: fallback || '操作失败' });
}

function defaultSettings() {
    return {
        allow_event: true,
        require_location: true,
        signature: false,
        show_on_terminal: true,
        scope: { branch_ids: [], agency_ids: [], user_ids: [], roles: [] },
        limits: { mode: 'none', daily: 10 },
        edit: { allow: true, window_minutes: 0, reason_required: 'always' },
        stock: { mode: 'none', items: [] }
    };
}

function normalizeSettings(raw) {
    const d = defaultSettings();
    const s = raw && typeof raw === 'object' ? raw : {};
    const out = Object.assign({}, d, s);
    out.allow_event = s.allow_event !== false;
    out.require_location = s.require_location !== false;
    out.signature = !!s.signature;
    out.show_on_terminal = s.show_on_terminal !== false;
    out.scope = Object.assign({}, d.scope, s.scope || {});
    ['branch_ids', 'agency_ids', 'user_ids'].forEach((k) => {
        out.scope[k] = (Array.isArray(out.scope[k]) ? out.scope[k] : []).map(toInt).filter((n) => n > 0);
    });
    out.scope.roles = (Array.isArray(out.scope.roles) ? out.scope.roles : []).map((r) => text(r, 24)).filter(Boolean);
    out.limits = Object.assign({}, d.limits, s.limits || {});
    out.limits.mode = ['none', 'event_person', 'daily'].includes(out.limits.mode) ? out.limits.mode : 'none';
    out.limits.daily = Math.max(1, toInt(out.limits.daily) || 10);
    out.edit = Object.assign({}, d.edit, s.edit || {});
    out.edit.allow = s.edit && s.edit.allow === false ? false : true;
    out.edit.window_minutes = Math.max(0, toInt(out.edit.window_minutes) || 0);
    out.edit.reason_required = ['always', 'stock', 'never'].includes(out.edit.reason_required) ? out.edit.reason_required : 'always';
    out.stock = Object.assign({}, d.stock, s.stock || {});
    out.stock.mode = ['none', 'free', 'fixed'].includes(out.stock.mode) ? out.stock.mode : 'none';
    out.stock.items = (Array.isArray(out.stock.items) ? out.stock.items : []).map(toInt).filter((n) => n > 0);
    return out;
}

function normalizeFields(raw) {
    const list = Array.isArray(raw) ? raw : [];
    const seen = new Set();
    return list.map((f, i) => {
        const type = FIELD_TYPES.includes(f && f.type) ? f.type : 'text';
        let key = text(f && f.key, 64);
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key)) key = 'f_' + (i + 1);
        while (seen.has(key)) key = key + '_' + (i + 1);
        seen.add(key);
        const field = {
            key,
            type,
            label: text((f && f.label) || key, 128),
            help: text(f && f.help, 255),
            placeholder: text(f && f.placeholder, 128),
            required: !!(f && f.required),
            options: (Array.isArray(f && f.options) ? f.options : []).map((o) => text(o, 64)).filter(Boolean),
            min: f && f.min !== '' && f.min != null && Number.isFinite(Number(f.min)) ? Number(f.min) : null,
            max: f && f.max !== '' && f.max != null && Number.isFinite(Number(f.max)) ? Number(f.max) : null,
            precision: Math.max(0, Math.min(6, toInt(f && f.precision) || 0)),
            width: f && f.width === 'half' ? 'half' : 'full'
        };
        if (['select', 'radio', 'checkbox'].includes(type) && !field.options.length) {
            field.options = ['选项 1', '选项 2'];
        }
        return field;
    });
}

function validateTemplate(template, fields, settings) {
    if (!template.name) throw bad('请填写表单名称');
    if (!fields.length) throw bad('表单至少需要一个字段');
    fields.forEach((f) => {
        if (!f.label) throw bad('字段标题不能为空');
        if (['select', 'radio', 'checkbox'].includes(f.type) && f.options.length < 1) {
            throw bad('字段「' + f.label + '」缺少选项');
        }
    });
    if (settings.stock.mode !== 'none' && !settings.stock.items.length && settings.stock.mode === 'fixed') {
        throw bad('指定物资模式下请至少选择一个物资');
    }
    return true;
}

function eventAllowedForUser(user, eventId) {
    return new Promise(async (resolve) => {
        try {
            const [rows] = await db.query(
                'SELECT id, title, event_no, status, branch_id, site_id, agency_id FROM events WHERE id=? LIMIT 1',
                [Number(eventId) || 0]
            );
            const ev = rows[0];
            if (!ev) return resolve(null);
            if (permissions.isSuperAdmin(user)) return resolve(ev);
            const [mine] = await db.query('SELECT current_event_id, pending_event_id FROM users WHERE id=? LIMIT 1', [Number(user.id) || 0]);
            const u = mine[0] || {};
            if (Number(u.current_event_id) === Number(ev.id) || Number(u.pending_event_id) === Number(ev.id)) return resolve(ev);
            if (!permissions.hasPermission(user, 'dispatch.view')) return resolve(null);
            const scope = permissions.allowedScopes(user, 'dispatch.view');
            return resolve(permissions.scopeAllows(scope, ev.branch_id, ev.site_id, ev.agency_id) ? ev : null);
        } catch (_) { resolve(null); }
    });
}

function scopeMatches(user, org, settings) {
    const scope = settings.scope || {};
    const hasScope = scope.branch_ids.length || scope.agency_ids.length || scope.user_ids.length || scope.roles.length;
    if (!hasScope) return true;
    if (scope.user_ids.includes(Number(user.id))) return true;
    if (scope.roles.includes(String(user.role || 'member'))) return true;
    if (org.agencyId && scope.agency_ids.includes(org.agencyId)) return true;
    if (org.branchId && scope.branch_ids.includes(org.branchId)) return true;
    return false;
}

async function orgOfUser(userId) {
    const [rows] = await db.query(
        `SELECT u.id, u.username, u.role, u.member_id, v.name AS member_name, v.agency,
                v.agency_id, v.site_id, v.branch_id,
                a.name AS agency_name, s.branch_id AS site_branch_id
           FROM users u LEFT JOIN members v ON v.id = u.member_id
           LEFT JOIN agencies a ON a.id = v.agency_id
           LEFT JOIN sites s ON s.id = COALESCE(a.site_id, v.site_id)
          WHERE u.id=? LIMIT 1`,
        [Number(userId)]
    );
    const r = rows[0] || {};
    return {
        userId: Number(userId),
        username: r.username || '',
        role: r.role || 'member',
        memberId: r.member_id == null ? null : Number(r.member_id),
        memberName: r.member_name || '',
        agencyId: r.agency_id == null ? 0 : Number(r.agency_id),
        siteId: (r.site_id || r.site_branch_id) == null ? 0 : Number(r.site_id || r.site_branch_id),
        branchId: (r.branch_id || r.site_branch_id) == null ? 0 : Number(r.branch_id || r.site_branch_id),
        agencyName: r.agency_name || r.agency || ''
    };
}

function valueText(field, raw) {
    if (raw == null) return '';
    if (Array.isArray(raw)) return raw.join('、');
    if (field.type === 'switch') return raw ? '是' : '否';
    return String(raw);
}

function validateValues(fields, values) {
    const out = {};
    fields.forEach((f) => {
        let v = values ? values[f.key] : undefined;
        if (f.type === 'checkbox') {
            v = Array.isArray(v) ? v.map((x) => text(x, 64)).filter(Boolean) : [];
            if (f.options.length) v = v.filter((x) => f.options.includes(x));
        } else if (f.type === 'switch') {
            v = v === true || v === '1' || v === 1 || v === 'true';
        } else if (f.type === 'rating') {
            v = Math.max(0, Math.min(5, toInt(v)));
        } else if (['number', 'int', 'decimal'].includes(f.type)) {
            if (v === '' || v == null) v = null;
            else {
                const n = Number(v);
                if (!Number.isFinite(n)) throw bad('「' + f.label + '」需要填写数字');
                if (f.type !== 'decimal' && !Number.isInteger(n)) throw bad('「' + f.label + '」需要填写整数');
                if (f.min != null && n < f.min) throw bad('「' + f.label + '」不能小于 ' + f.min);
                if (f.max != null && n > f.max) throw bad('「' + f.label + '」不能大于 ' + f.max);
                v = f.type === 'decimal' ? Number(n.toFixed(f.precision)) : n;
            }
        } else if (['image', 'file', 'signature'].includes(f.type)) {
            v = Array.isArray(v) ? v.map(toInt).filter((n) => n > 0) : [];
        } else {
            v = text(v, 2000);
            if (f.options.length && v && !f.options.includes(v)) throw bad('「' + f.label + '」选项无效');
        }
        const empty = v == null || v === '' || (Array.isArray(v) && !v.length);
        if (f.required && empty) throw bad('请填写「' + f.label + '」');
        out[f.key] = v;
    });
    return out;
}

function diffValues(fields, before, after) {
    const list = [];
    fields.forEach((f) => {
        const a = valueText(f, before ? before[f.key] : '');
        const b = valueText(f, after ? after[f.key] : '');
        if (a !== b) list.push({ key: f.key, label: f.label, before: a, after: b });
    });
    return list;
}

function submissionNo(id) {
    const d = new Date();
    const s = String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    return 'FR' + s + '-' + String(id).padStart(5, '0');
}

function templateRow(row) {
    if (!row) return null;
    return {
        id: Number(row.id),
        code: row.code,
        name: row.name,
        category: row.category || '',
        description: row.description || '',
        intro: row.intro || '',
        submit_tip: row.submit_tip || '',
        status: row.status,
        version: Number(row.current_version) || 0,
        branch_id: Number(row.branch_id) || 0,
        site_id: Number(row.site_id) || 0,
        agency_id: Number(row.agency_id) || 0,
        created_by: row.created_by == null ? null : Number(row.created_by),
        created_at: row.created_at,
        updated_at: row.updated_at
    };
}

function templateOrgAllowed(user, row, code) {
    if (!user || !row) return false;
    if (permissions.isSuperAdmin(user)) return true;
    const b = Number(row.branch_id) || 0;
    if (!b) return false;
    return permissions.hasPermissionIn(user, code || 'forms.template.manage',
        b, Number(row.agency_id) || 0, Number(row.site_id) || 0);
}

function templateReadableByUser(user, row) {
    if (!user || !row) return false;
    if (permissions.isSuperAdmin(user)) return true;
    const b = Number(row.branch_id) || 0;
    // 历史模板（0/0/0）保持可填写；新模板由组织字段约束。
    if (!b) return true;
    return permissions.hasPermissionIn(user, 'forms.view',
        b, Number(row.agency_id) || 0, Number(row.site_id) || 0);
}

async function validateTemplateOrg(branchId, siteId, agencyId) {
    const b = toInt(branchId);
    const s = toInt(siteId);
    const a = toInt(agencyId);
    if ((s || a) && !b) throw bad('站点/单位归属必须同时指定分局');
    if (a && !s) throw bad('单位归属必须同时指定站点');
    if (!b) return { branchId: 0, siteId: 0, agencyId: 0 };
    const [branches] = await db.query('SELECT id FROM branches WHERE id=? LIMIT 1', [b]);
    if (!branches.length) throw bad('表单归属分局不存在');
    if (s) {
        const [sites] = await db.query('SELECT id FROM sites WHERE id=? AND branch_id=? LIMIT 1', [s, b]);
        if (!sites.length) throw bad('表单归属站点不属于所选分局');
    }
    if (a) {
        const [agencies] = await db.query('SELECT id FROM agencies WHERE id=? AND site_id=? LIMIT 1', [a, s]);
        if (!agencies.length) throw bad('表单归属单位不属于所选站点');
    }
    return { branchId: b, siteId: s, agencyId: a };
}

async function templateOrgForWrite(user, body, fallback) {
    const src = body || {};
    const candidate = {
        branchId: src.branch_id != null ? src.branch_id
            : (src.branchId != null ? src.branchId : (fallback && fallback.branchId)),
        siteId: src.site_id != null ? src.site_id
            : (src.siteId != null ? src.siteId : (fallback && fallback.siteId)),
        agencyId: src.agency_id != null ? src.agency_id
            : (src.agencyId != null ? src.agencyId : (fallback && fallback.agencyId))
    };
    let org = await validateTemplateOrg(candidate.branchId, candidate.siteId, candidate.agencyId);
    if (permissions.isSuperAdmin(user) && !org.branchId && fallback
        && !(Number(fallback.branchId) || 0)) {
        return { branchId: 0, siteId: 0, agencyId: 0 };
    }
    if (!org.branchId) {
        const home = await orgOfUser(user.id);
        if (home.branchId && permissions.hasPermissionIn(user, 'forms.template.manage',
            home.branchId, home.agencyId, home.siteId)) {
            org = { branchId: home.branchId, siteId: home.siteId, agencyId: home.agencyId };
        }
    }
    if (!org.branchId) {
        const scope = permissions.allowedScopes(user, 'forms.template.manage');
        for (const [bid, branch] of scope.branches) {
            org = { branchId: bid, siteId: 0, agencyId: 0 };
            if (!branch.all) {
                const site = Array.from(branch.sites.entries()).find(([, s]) => s.all || s.agencies.size);
                if (site) {
                    org.siteId = Number(site[0]) || 0;
                    org.agencyId = org.siteId ? 0 : 0;
                    const aid = Array.from(site[1].agencies)[0];
                    if (aid) org.agencyId = Number(aid) || 0;
                } else {
                    const aid = Array.from(branch.agencies)[0];
                    if (aid) org.agencyId = Number(aid) || 0;
                }
            }
            break;
        }
    }
    if (!org.branchId && permissions.isSuperAdmin(user)) {
        const [rows] = await db.query('SELECT id FROM branches WHERE enabled=1 ORDER BY sort_order, id LIMIT 1');
        if (rows[0]) org = { branchId: Number(rows[0].id), siteId: 0, agencyId: 0 };
    }
    if (!org.branchId || !permissions.hasPermissionIn(user, 'forms.template.manage',
        org.branchId, org.agencyId, org.siteId)) {
        throw bad('没有该组织范围内的表单管理权限', 403);
    }
    return org;
}

/** 已发布版本快照：填写与提交必须使用它，而不是编辑中的 schema */
async function publishedVersion(templateId) {
    const [rows] = await db.query(
        `SELECT version, schema_json, settings_json FROM forms_template_versions
          WHERE template_id=? ORDER BY version DESC LIMIT 1`, [Number(templateId) || 0]);
    return rows[0] || null;
}

function audit(submissionId, templateId, action, actor, detail, ip) {
    return db.query(
        `INSERT INTO forms_audit_logs (submission_id, template_id, action, actor_user_id, actor_name, detail_json, ip)
         VALUES (?,?,?,?,?,?,?)`,
        [submissionId || null, templateId || null, action,
            actor ? Number(actor.id) : null, actor ? (actor.display_name || actor.username || '') : null,
            detail ? JSON.stringify(detail) : null, ip || null]
    ).catch(() => {});
}

function createApp() {
    const app = express();
    app.use(express.json({ limit: '4mb' }));
    app.use(express.urlencoded({ extended: true, limit: '2mb' }));

    app.use('/api', (req, res, next) => {
        if (['GET', 'HEAD', 'OPTIONS'].indexOf(req.method) !== -1) return next();
        const origin = String(req.headers.origin || '');
        if (!origin) return next();
        try { if (new URL(origin).host === String(req.headers.host || '')) return next(); } catch (_) { /* ignore */ }
        return res.status(403).json({ success: false, message: '非法请求来源' });
    });

    app.use('/api', async (req, res, next) => {
        try {
            await schema.ensure(db);
            await invSchema.ensure(db);
            next();
        } catch (err) {
            console.error('[forms] schema', err && err.message ? err.message : err);
            res.status(500).json({ success: false, message: '表单数据结构未就绪' });
        }
    });

    app.use(express.static(path.join(__dirname, 'public')));
    app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

    const viewPerm = requirePerm('forms.view');
    const managePerm = requirePerm('forms.template.manage');
    const recordPerm = requireAnyPerm(['forms.record.view', 'forms.record.view_all']);
    const recordVoidPerm = requirePerm('forms.record.void');

    /* ---------------- 基础信息 ---------------- */

    app.get('/api/bootstrap', viewPerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const org = await orgOfUser(user.id);
            const settings = await loadSettings();
            const forms = settings.forms || {};
            res.json({
                success: true,
                me: { id: user.id, username: user.username, role: user.role, display_name: org.memberName || user.username },
                org,
                perms: {
                    view: true,
                    manage: permissions.hasPermission(user, 'forms.template.manage'),
                    recordView: true,
                    recordViewAll: permissions.hasPermission(user, 'forms.record.view_all'),
                    recordEdit: permissions.hasPermission(user, 'forms.record.edit'),
                    recordVoid: permissions.hasPermission(user, 'forms.record.void'),
                    fileView: permissions.hasPermission(user, 'forms.file.view'),
                    stock: permissions.hasPermission(user, 'forms.stock.consume')
                },
                upload: {
                    types: String(forms.attachment_types || 'jpg,jpeg,png,webp,pdf').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
                    max_mb: toInt(forms.attachment_max_mb) || 10,
                    max_count: toInt(forms.attachment_max_count) || 9
                },
                branches: (await db.query('SELECT id, name FROM branches WHERE enabled=1 ORDER BY sort_order, id'))[0]
                    .map((b) => ({ id: Number(b.id), name: b.name })),
                agencies: await agencyOptions(),
                users: await userOptions(),
                // 表单 person 字段统一使用 Member 实体（Q9）
                members: await memberOptions(),
                roles: ['leader', 'dispatcher', 'member'],
                stock_options: await inventory.stockOptionsForOrg(db, org)
            });
        } catch (err) { fail(res, err, '读取表单基础信息失败'); }
    });

    async function agencyOptions() {
        const [rows] = await db.query(
            `SELECT a.id, a.name, a.site_id, s.branch_id, s.name AS site_name, b.name AS branch_name
               FROM agencies a
               JOIN sites s ON s.id = a.site_id
               JOIN branches b ON b.id = s.branch_id
              WHERE a.enabled=1 ORDER BY b.sort_order, s.sort_order, a.sort_order, a.name`);
        return rows.map((r) => ({
            id: Number(r.id), name: r.name,
            site_id: Number(r.site_id) || 0, site_name: r.site_name || '',
            branch_id: Number(r.branch_id) || 0, branch_name: r.branch_name || ''
        }));
    }
    async function memberOptions() {
        const [rows] = await db.query(
            `SELECT id, name, badge_number FROM members WHERE status='active'
              ORDER BY name LIMIT 2000`);
        return rows.map((r) => ({
            id: Number(r.id),
            name: r.name || r.badge_number || ('成员 ' + r.id)
        }));
    }

    async function userOptions() {
        const [rows] = await db.query(
            `SELECT u.id, IFNULL(NULLIF(TRIM(v.name),''), u.username) AS name, u.role
               FROM users u LEFT JOIN members v ON v.id=u.member_id
              WHERE COALESCE(u.disabled,0)=0 ORDER BY name LIMIT 2000`);
        return rows.map((r) => ({ id: Number(r.id), name: r.name, role: r.role || 'member' }));
    }

    /* ---------------- 模板 ---------------- */

    app.get('/api/templates', viewPerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const manage = permissions.hasPermission(user, 'forms.template.manage');
            const status = String(req.query.status || '');
            const q = text(req.query.q, 64);
            const [rows] = await db.query(
                `SELECT id, code, name, category, description, status, current_version,
                        branch_id, site_id, agency_id, created_by, created_at, updated_at
                   FROM forms_templates ORDER BY updated_at DESC LIMIT 500`);
            const list = rows.filter((row) => {
                if (manage && templateOrgAllowed(user, row)) return true;
                if (!manage && row.status !== 'published') return false;
                if (permissions.isSuperAdmin(user) || !Number(row.branch_id)) return true;
                return permissions.hasPermissionIn(user, 'forms.view',
                    Number(row.branch_id), Number(row.agency_id), Number(row.site_id));
            }).filter((row) => {
                if (status && ['draft', 'published', 'disabled'].includes(status) && row.status !== status) return false;
                if (q && !(String(row.name).includes(q) || String(row.category || '').includes(q))) return false;
                return true;
            }).slice(0, 200);
            res.json({ success: true, templates: list.map(templateRow) });
        } catch (err) { fail(res, err, '读取表单模板失败'); }
    });

    app.get('/api/templates/:id', viewPerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const id = toInt(req.params.id);
            const [rows] = await db.query('SELECT * FROM forms_templates WHERE id=? LIMIT 1', [id]);
            if (!rows.length) throw bad('表单不存在', 404);
            const row = rows[0];
            const manage = permissions.hasPermission(user, 'forms.template.manage');
            if (row.status !== 'published' && !templateOrgAllowed(user, row)) throw bad('表单未发布或超出授权组织范围', 403);
            if (row.status === 'published' && Number(row.branch_id)
                && !permissions.hasPermissionIn(user, 'forms.view',
                    Number(row.branch_id), Number(row.agency_id), Number(row.site_id))
                && !templateOrgAllowed(user, row)) {
                throw bad('表单不在授权组织范围', 403);
            }
            const [versions] = await db.query(
                'SELECT version, published_by, published_at FROM forms_template_versions WHERE template_id=? ORDER BY version DESC',
                [id]);
            const settings = normalizeSettings(parseJson(row.settings_json, {}));
            res.json({
                success: true,
                template: templateRow(row),
                fields: normalizeFields(parseJson(row.schema_json, { fields: [] }).fields),
                settings,
                versions: versions.map((v) => ({ version: Number(v.version), published_at: v.published_at })),
                can_manage: manage && templateOrgAllowed(user, row),
                stock_options: settings.stock.mode === 'none' ? [] : await inventory.stockOptionsForOrg(db, await orgOfUser(user.id))
            });
        } catch (err) { fail(res, err, '读取表单失败'); }
    });

    app.post('/api/templates', managePerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const body = req.body || {};
            const name = text(body.name, 128);
            if (!name) throw bad('请填写表单名称');
            const code = 'F' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase();
            const fields = normalizeFields(body.fields);
            const settings = normalizeSettings(body.settings);
            const org = await templateOrgForWrite(user, body);
            const [r] = await db.query(
                `INSERT INTO forms_templates (code, name, category, description, intro, submit_tip, status,
                    schema_json, settings_json, created_by, updated_by, branch_id, site_id, agency_id)
                 VALUES (?,?,?,?,?,?,'draft',?,?,?,?,?,?,?)`,
                [code, name, text(body.category, 64) || null, text(body.description, 500) || null,
                    text(body.intro, 2000) || null, text(body.submit_tip, 255) || null,
                    JSON.stringify({ fields }), JSON.stringify(settings), Number(user.id), Number(user.id),
                    org.branchId, org.siteId, org.agencyId]
            );
            await audit(null, r.insertId, 'template.create', user, { name }, req.ip);
            res.json({ success: true, id: r.insertId, code });
        } catch (err) { fail(res, err, '新建表单失败'); }
    });

    app.put('/api/templates/:id', managePerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const id = toInt(req.params.id);
            const body = req.body || {};
            const [rows] = await db.query('SELECT * FROM forms_templates WHERE id=? LIMIT 1', [id]);
            if (!rows.length) throw bad('表单不存在', 404);
            if (!templateOrgAllowed(user, rows[0])) throw bad('表单不在授权组织范围', 403);
            const org = await templateOrgForWrite(user, req.body || {}, {
                branchId: Number(rows[0].branch_id) || 0,
                siteId: Number(rows[0].site_id) || 0,
                agencyId: Number(rows[0].agency_id) || 0
            });
            const fields = normalizeFields(body.fields);
            const settings = normalizeSettings(body.settings);
            const name = text(body.name, 128);
            if (!name) throw bad('请填写表单名称');
            await db.query(
                `UPDATE forms_templates SET name=?, category=?, description=?, intro=?, submit_tip=?,
                        schema_json=?, settings_json=?, updated_by=?, branch_id=?, site_id=?, agency_id=? WHERE id=?`,
                [name, text(body.category, 64) || null, text(body.description, 500) || null,
                    text(body.intro, 2000) || null, text(body.submit_tip, 255) || null,
                    JSON.stringify({ fields }), JSON.stringify(settings), Number(user.id),
                    org.branchId, org.siteId, org.agencyId, id]
            );
            await audit(null, id, 'template.save', user, { name }, req.ip);
            res.json({ success: true });
        } catch (err) { fail(res, err, '保存表单失败'); }
    });

    app.post('/api/templates/:id/publish', managePerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const id = toInt(req.params.id);
            const [rows] = await db.query('SELECT * FROM forms_templates WHERE id=? LIMIT 1', [id]);
            if (!rows.length) throw bad('表单不存在', 404);
            const row = rows[0];
            if (!templateOrgAllowed(user, row)) throw bad('表单不在授权组织范围', 403);
            const fields = normalizeFields(parseJson(row.schema_json, { fields: [] }).fields);
            const settings = normalizeSettings(parseJson(row.settings_json, {}));
            validateTemplate({ name: row.name }, fields, settings);
            const version = Number(row.current_version) + 1;
            const snapshot = JSON.stringify({ fields });
            await db.query(
                `INSERT INTO forms_template_versions (template_id, version, schema_json, settings_json, published_by)
                 VALUES (?,?,?,?,?)`,
                [id, version, snapshot, JSON.stringify(settings), Number(user.id)]
            );
            await db.query(
                "UPDATE forms_templates SET status='published', current_version=?, updated_by=? WHERE id=?",
                [version, Number(user.id), id]
            );
            await audit(null, id, 'template.publish', user, { version }, req.ip);
            res.json({ success: true, version });
        } catch (err) { fail(res, err, '发布表单失败'); }
    });

    app.post('/api/templates/:id/disable', managePerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const id = toInt(req.params.id);
            const [rows] = await db.query('SELECT * FROM forms_templates WHERE id=? LIMIT 1', [id]);
            if (!rows.length) throw bad('表单不存在', 404);
            if (!templateOrgAllowed(user, rows[0])) throw bad('表单不在授权组织范围', 403);
            await db.query("UPDATE forms_templates SET status='disabled', updated_by=? WHERE id=?", [Number(user.id), id]);
            await audit(null, id, 'template.disable', user, {}, req.ip);
            res.json({ success: true });
        } catch (err) { fail(res, err, '停用表单失败'); }
    });

    app.post('/api/templates/:id/copy', managePerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const id = toInt(req.params.id);
            const [rows] = await db.query('SELECT * FROM forms_templates WHERE id=? LIMIT 1', [id]);
            if (!rows.length) throw bad('表单不存在', 404);
            const row = rows[0];
            const canReadSource = row.status === 'published' || templateOrgAllowed(user, row);
            if (!canReadSource) throw bad('表单不在授权组织范围', 403);
            const org = await templateOrgForWrite(user, req.body || {}, {
                branchId: Number(row.branch_id) || 0,
                siteId: Number(row.site_id) || 0,
                agencyId: Number(row.agency_id) || 0
            });
            const code = 'F' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase();
            const [r] = await db.query(
                `INSERT INTO forms_templates (code, name, category, description, intro, submit_tip, status,
                    schema_json, settings_json, created_by, updated_by, branch_id, site_id, agency_id)
                 VALUES (?,?,?,?,?,?,'draft',?,?,?,?,?,?,?)`,
                [code, row.name + '（副本）', row.category, row.description, row.intro, row.submit_tip,
                    row.schema_json, row.settings_json, Number(user.id), Number(user.id),
                    org.branchId, org.siteId, org.agencyId]
            );
            await audit(null, r.insertId, 'template.copy', user, { from: id }, req.ip);
            res.json({ success: true, id: r.insertId });
        } catch (err) { fail(res, err, '复制表单失败'); }
    });

    /* ---------------- 填写目录与表单 ---------------- */

    app.get('/api/catalog', viewPerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const org = await orgOfUser(user.id);
            const [rows] = await db.query(
                `SELECT id, code, name, category, description, intro, current_version, updated_at,
                        branch_id, site_id, agency_id
                   FROM forms_templates WHERE status='published' ORDER BY updated_at DESC`);
            const list = [];
            for (const r of rows) {
                if (!templateReadableByUser(user, r)) continue;
                const pv = await publishedVersion(r.id);
                if (!pv) continue;
                const s = normalizeSettings(parseJson(pv.settings_json, {}));
                if (!scopeMatches(user, org, s)) continue;
                list.push({
                    id: Number(r.id), code: r.code, name: r.name, category: r.category || '',
                    description: r.description || '', intro: r.intro || '', version: Number(pv.version),
                    allow_event: s.allow_event, stock_mode: s.stock.mode, signature: s.signature,
                    show_on_terminal: s.show_on_terminal, limits: s.limits
                });
            }
            res.json({ success: true, templates: list });
        } catch (err) { fail(res, err, '读取表单目录失败'); }
    });

    app.get('/api/templates/:id/fill', viewPerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const id = toInt(req.params.id);
            const [rows] = await db.query("SELECT * FROM forms_templates WHERE id=? AND status='published' LIMIT 1", [id]);
            if (!rows.length) throw bad('表单未发布或已停用', 404);
            const row = rows[0];
            if (!templateReadableByUser(user, row)) throw bad('表单不在授权组织范围', 403);
            const pv = await publishedVersion(id);
            if (!pv) throw bad('表单还没有发布版本', 404);
            const settings = normalizeSettings(parseJson(pv.settings_json, {}));
            const org = await orgOfUser(user.id);
            if (!scopeMatches(user, org, settings)) throw bad('你不在该表单的填写范围内', 403);

            let event = null;
            const eventId = toInt(req.query.eventId);
            if (eventId) {
                if (!settings.allow_event) throw bad('该表单不允许关联 Dispatch 事件');
                event = await eventAllowedForUser(user, eventId);
                if (!event) throw bad('无权关联该事件', 403);
            }
            const stockOptions = settings.stock.mode === 'none' ? [] : await inventory.stockOptionsForOrg(db, org);
            const allowedStock = settings.stock.mode === 'fixed'
                ? stockOptions.filter((s) => settings.stock.items.includes(s.id))
                : stockOptions;
            res.json({
                success: true,
                template: templateRow(row),
                fields: normalizeFields(parseJson(pv.schema_json, { fields: [] }).fields),
                settings,
                event: event ? { id: Number(event.id), event_no: event.event_no || '', title: event.title || '', status: event.status } : null,
                org,
                stock_options: allowedStock,
                can_stock: permissions.hasPermission(user, 'forms.stock.consume'),
                limits_used: await limitsUsed(user.id, id, event ? Number(event.id) : 0, settings)
            });
        } catch (err) { fail(res, err, '读取表单失败'); }
    });

    async function limitsUsed(userId, templateId, eventId, settings) {
        const out = { today: 0, event_person: 0 };
        try {
            const [today] = await db.query(
                'SELECT COUNT(*) n FROM forms_submissions WHERE template_id=? AND user_id=? AND status=\'submitted\' AND submitted_at >= CURDATE()',
                [templateId, userId]);
            out.today = Number(today[0].n) || 0;
            if (eventId) {
                const [ep] = await db.query(
                    "SELECT COUNT(*) n FROM forms_submissions WHERE template_id=? AND user_id=? AND event_id=? AND status='submitted'",
                    [templateId, userId, eventId]);
                out.event_person = Number(ep[0].n) || 0;
            }
        } catch (_) { /* ignore */ }
        return out;
    }

    /* ---------------- 上传 ---------------- */

    async function uploadConfig() {
        const settings = await loadSettings();
        const f = settings.forms || {};
        const types = String(f.attachment_types || 'jpg,jpeg,png,webp,pdf')
            .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        return {
            types,
            maxBytes: (toInt(f.attachment_max_mb) || 10) * 1024 * 1024,
            maxCount: toInt(f.attachment_max_count) || 9
        };
    }

    const upload = multer({
        storage: multer.diskStorage({
            destination: (_req, _file, cb) => cb(null, UPLOAD_TEMP_DIR),
            filename: (_req, _file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + '.upload')
        }),
        limits: { fileSize: 30 * 1024 * 1024, files: 20, fields: 12, parts: 32 }
    });

    app.post('/api/uploads', viewPerm, upload.array('files', 20), async (req, res) => {
        const finalPaths = [];
        const insertedIds = [];
        try {
            const user = ensureUnifiedSession(req);
            const cfg = await uploadConfig();
            const files = req.files || [];
            if (!files.length) throw bad('未选择文件');
            if (files.length > cfg.maxCount) throw bad('一次最多上传 ' + cfg.maxCount + ' 个文件');
            const out = [];
            for (const file of files) {
                const ext = (path.extname(file.originalname || '') || '').replace('.', '').toLowerCase();
                if (!cfg.types.includes(ext)) throw bad('不允许的文件类型：' + (ext || '未知'));
                if (file.size > cfg.maxBytes) throw bad('文件超过大小限制（' + Math.round(cfg.maxBytes / 1024 / 1024) + 'MB）');
                const stored = Date.now().toString(36) + '-' + crypto.randomBytes(8).toString('hex') + '.' + ext;
                const finalPath = path.join(UPLOAD_DIR, stored);
                await fs.promises.rename(file.path, finalPath);
                finalPaths.push(finalPath);
                const sha = await hashFile(finalPath);
                const mime = safeMime(stored);
                const [r] = await db.query(
                    `INSERT INTO forms_files (submission_id, version, field_key, file_name, stored_name, mime, size, sha256, created_by)
                     VALUES (NULL, 1, ?, ?, ?, ?, ?, ?, ?)`,
                    [text(req.body && req.body.field_key, 64) || '', text(file.originalname, 255),
                        stored, mime, file.size, sha, Number(user.id)]
                );
                insertedIds.push(r.insertId);
                out.push({ id: r.insertId, name: file.originalname, size: file.size, mime });
            }
            res.json({ success: true, files: out });
        } catch (err) {
            if (insertedIds.length) {
                try { await db.query('DELETE FROM forms_files WHERE id IN (?)', [insertedIds]); } catch (_) { /* ignore */ }
            }
            for (const file of req.files || []) {
                try { if (file.path) await fs.promises.unlink(file.path); } catch (_) { /* ignore */ }
            }
            for (const finalPath of finalPaths) {
                try { await fs.promises.unlink(finalPath); } catch (_) { /* ignore */ }
            }
            fail(res, err, '上传失败');
        }
    });

    app.get('/api/files/:id', requireAnyPerm(['forms.view', 'forms.file.view']), async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const id = toInt(req.params.id);
            const [rows] = await db.query('SELECT * FROM forms_files WHERE id=? LIMIT 1', [id]);
            if (!rows.length) throw bad('文件不存在', 404);
            const file = rows[0];
            if (file.submission_id) {
                const [subs] = await db.query('SELECT * FROM forms_submissions WHERE id=? LIMIT 1', [file.submission_id]);
                const sub = subs[0];
                if (!sub || !canViewSubmission(user, sub, 'forms.file.view')) throw bad('无权查看该文件', 403);
            } else if (Number(file.created_by) !== Number(user.id)) {
                throw bad('无权查看该文件', 403);
            }
            const abs = path.join(UPLOAD_DIR, path.basename(file.stored_name));
            if (!fs.existsSync(abs)) throw bad('文件已丢失', 404);
            const mime = safeMime(file.stored_name || file.file_name);
            const inline = /^image\/(jpeg|png|webp|gif)$|^application\/pdf$/.test(mime);
            res.setHeader('Content-Type', mime);
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
            res.setHeader('Cache-Control', 'private, no-store');
            res.setHeader('Content-Disposition', (inline ? 'inline' : 'attachment')
                + '; filename*=UTF-8\'\'' + encodeURIComponent(file.file_name));
            const stream = fs.createReadStream(abs);
            stream.on('error', () => {
                if (!res.headersSent) res.status(404).end();
                else res.destroy();
            });
            stream.pipe(res);
        } catch (err) { fail(res, err, '读取文件失败'); }
    });

    function submissionSiteId(row) {
        return Number(row && row.site_id)
            || (String(row && row.holder_type || '') === 'site' ? Number(row.holder_id) || 0 : 0);
    }

    function canViewSubmission(user, row, code) {
        if (!user) return false;
        if (Number(row.user_id) === Number(user.id)) return true;
        if (permissions.isSuperAdmin(user)) return true;
        const perm = code || 'forms.record.view_all';
        if (!permissions.hasPermission(user, perm)) return false;
        return permissions.hasPermissionIn(user, perm,
            Number(row.branch_id) || 0, Number(row.agency_id) || 0, submissionSiteId(row));
    }

    /* ---------------- 提交 ---------------- */

    app.post('/api/submissions', viewPerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const body = req.body || {};
            const templateId = toInt(body.templateId);
            const [rows] = await db.query("SELECT * FROM forms_templates WHERE id=? AND status='published' LIMIT 1", [templateId]);
            if (!rows.length) throw bad('表单未发布或已停用', 404);
            const tpl = rows[0];
            if (!templateReadableByUser(user, tpl)) throw bad('表单不在授权组织范围', 403);
            const pv = await publishedVersion(templateId);
            if (!pv) throw bad('表单还没有发布版本', 404);
            const fields = normalizeFields(parseJson(pv.schema_json, { fields: [] }).fields);
            const settings = normalizeSettings(parseJson(pv.settings_json, {}));
            const org = await orgOfUser(user.id);
            if (!scopeMatches(user, org, settings)) throw bad('你不在该表单的填写范围内', 403);

            let eventId = toInt(body.eventId);
            let event = null;
            if (eventId) {
                if (!settings.allow_event) throw bad('该表单不允许关联 Dispatch 事件');
                event = await eventAllowedForUser(user, eventId);
                if (!event) throw bad('无权关联该事件', 403);
            }

            const used = await limitsUsed(user.id, templateId, eventId, settings);
            if (settings.limits.mode === 'event_person' && eventId && used.event_person > 0) {
                throw bad('该事件下本表单每人只能提交一份');
            }
            if (settings.limits.mode === 'daily' && used.today >= settings.limits.daily) {
                throw bad('今日提交次数已达上限（' + settings.limits.daily + ' 份）');
            }

            const values = validateValues(fields, body.values || {});
            const location = normalizeLocation(body.location);

            const stockItems = await resolveStockItems(body.stockItems, settings, org, user);

            const files = await resolveFiles(body.files, user.id);
            // 附件以服务端校验过的文件 ID 为准
            fields.filter((f) => ['image', 'file', 'signature'].includes(f.type)).forEach((f) => {
                const ids = files.filter((x) => x.fieldKey === f.key).map((x) => x.id);
                if (ids.length) values[f.key] = ids;
            });

            const [ins] = await db.query(
                `INSERT INTO forms_submissions
                   (no, template_id, template_version, status, event_id, user_id, member_id,
                    branch_id, site_id, agency_id, holder_type, holder_id, location_json, current_version)
                 VALUES (?,?,?,'submitted',?,?,?,?,?,?,?,?,?,1)`,
                ['TMP-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), templateId, Number(pv.version),
                    eventId || null, Number(user.id), org.memberId, org.branchId, org.siteId, org.agencyId,
                    org.agencyId ? 'agency' : (org.siteId ? 'site' : 'branch'),
                    org.agencyId || org.siteId || org.branchId || 0,
                    JSON.stringify(location)]
            );
            const submissionId = ins.insertId;
            const no = submissionNo(submissionId);
            await db.query('UPDATE forms_submissions SET no=? WHERE id=?', [no, submissionId]);

            const snapshot = {
                template: { id: templateId, name: tpl.name, version: Number(pv.version), category: tpl.category || '' },
                fields,
                settings,
                event: event ? { id: Number(event.id), event_no: event.event_no || '', title: event.title || '' } : null
            };
            await db.query(
                `INSERT INTO forms_submission_versions (submission_id, version, snapshot_json, values_json, editor_user_id)
                 VALUES (?,1,?,?,?)`,
                [submissionId, JSON.stringify(snapshot), JSON.stringify(values), Number(user.id)]
            );
            await bindFiles(submissionId, 1, files, fields);
            if (stockItems.length) {
                await db.query(
                    `INSERT INTO forms_stock_items (submission_id, version, stock_id, material_id, holder_type, holder_id, name, unit, qty)
                     VALUES ` + stockItems.map(() => '(?,?,?,?,?,?,?,?,?)').join(','),
                    stockItems.flatMap((s) => [submissionId, 1, s.stock_id, s.material_id, s.holder_type, s.holder_id, s.name, s.unit, s.qty])
                );
            }

            try {
                await inventory.reconcile(db, {
                    sourceType: 'form',
                    sourceId: submissionId,
                    items: stockItems.map((s) => ({ stockId: s.stock_id, qty: s.qty })),
                    reason: '表单提交：' + tpl.name,
                    actorUserId: user.id
                });
            } catch (err) {
                await db.query('DELETE FROM forms_stock_items WHERE submission_id=?', [submissionId]).catch(() => {});
                await db.query('DELETE FROM forms_submission_versions WHERE submission_id=?', [submissionId]).catch(() => {});
                await db.query('DELETE FROM forms_submissions WHERE id=?', [submissionId]).catch(() => {});
                throw err;
            }
            await audit(submissionId, templateId, 'submission.create', user,
                { no, event_id: eventId || null }, req.ip);
            res.json({
                success: true, id: submissionId, no,
                tip: tpl.submit_tip || '表单已提交'
            });
        } catch (err) { fail(res, err, '提交表单失败'); }
    });

    /** 定位仅作为记录附加信息：失败/拒绝/超时都允许提交，不伪造坐标 */
    function normalizeLocation(raw) {
        const loc = raw && typeof raw === 'object' ? raw : {};
        const out = {
            status: ['ok', 'denied', 'timeout', 'unsupported', 'error', 'manual'].includes(loc.status) ? loc.status : 'error',
            latitude: null, longitude: null, accuracy: null,
            captured_at: loc.captured_at || null,
            source: text(loc.source, 32) || 'browser',
            message: text(loc.message, 200) || ''
        };
        const lat = Number(loc.latitude);
        const lng = Number(loc.longitude);
        if (isFinite(lat) && isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
            out.latitude = Number(lat.toFixed(6));
            out.longitude = Number(lng.toFixed(6));
            const acc = Number(loc.accuracy);
            out.accuracy = isFinite(acc) && acc > 0 ? Math.round(acc) : null;
            if (out.status === 'error') out.status = 'ok';
        }
        return out;
    }

    async function resolveStockItems(raw, settings, org, user) {
        if (settings.stock.mode === 'none') return [];
        if (!permissions.hasPermission(user, 'forms.stock.consume')) throw bad('没有库存联动权限，无法提交含物资消耗的表单', 403);
        const list = (Array.isArray(raw) ? raw : [])
            .map((it) => ({ stockId: toInt(it && it.stockId), qty: Math.max(0, toInt(it && it.qty)) }))
            .filter((it) => it.stockId > 0 && it.qty > 0);
        if (!list.length) throw bad('请至少选择一种消耗物资');
        if (!org.agencyId && !org.siteId && !org.branchId && !org.memberId) throw bad('你尚未归属组织，无法扣减库存', 403);
        const options = await inventory.stockOptionsForOrg(db, org);
        const map = new Map(options.map((o) => [Number(o.id), o]));
        return list.map((it) => {
            const opt = map.get(it.stockId);
            if (!opt) throw bad('物资不在你所属单位的库存中');
            if (settings.stock.mode === 'fixed' && !settings.stock.items.includes(it.stockId)) {
                throw bad('该物资不在表单允许的范围内');
            }
            if (it.qty > opt.available) {
                throw bad('库存不足：' + opt.name + '（可用 ' + opt.available + '，需要 ' + it.qty + '）', 409);
            }
            return {
                stock_id: Number(opt.id),
                material_id: opt.material_id || null,
                // 快照记录实际扣减的持有者（分局 / 站点 / 单位 / 成员）
                holder_type: opt.holder_type || 'agency',
                holder_id: Number(opt.holder_id) || 0,
                name: opt.name,
                unit: opt.unit,
                qty: it.qty
            };
        });
    }

    async function resolveFiles(raw, userId) {
        const list = (Array.isArray(raw) ? raw : [])
            .map((it) => ({ id: toInt(it && it.id), fieldKey: text(it && it.fieldKey, 64) }))
            .filter((it) => it.id > 0);
        if (!list.length) return [];
        const ids = list.map((f) => f.id);
        const [rows] = await db.query(
            'SELECT id, field_key, created_by, submission_id FROM forms_files WHERE id IN (?)',
            [ids]
        );
        const byId = new Map(rows.map((r) => [Number(r.id), r]));
        return list.map((f) => {
            const row = byId.get(f.id);
            if (!row || Number(row.created_by) !== Number(userId) || row.submission_id) {
                throw bad('附件无效，请重新上传');
            }
            return { id: f.id, fieldKey: f.fieldKey || row.field_key || '' };
        });
    }

    async function bindFiles(submissionId, version, files, fields) {
        if (!files.length) return;
        const allowed = new Set(fields.filter((f) => ['image', 'file', 'signature'].includes(f.type)).map((f) => f.key));
        for (const f of files) {
            const key = allowed.has(f.fieldKey) ? f.fieldKey : [...allowed][0];
            if (!key) continue;
            await db.query('UPDATE forms_files SET submission_id=?, version=?, field_key=? WHERE id=?',
                [submissionId, version, key, f.id]);
        }
    }

    /* ---------------- 表格日志（独立权限） ---------------- */

    app.get('/api/logs', requirePerm('forms.log.view'), async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const limit = Math.min(200, Math.max(1, toInt(req.query.limit) || 100));
            const scope = permissions.allowedScopes(user, 'forms.log.view');
            const scoped = scope.all ? { sql: '1=1', params: [] } : permissions.scopeCondition(scope, {
                branch: 'COALESCE(s.branch_id,t.branch_id)',
                site: 'COALESCE(s.site_id,t.site_id)',
                agency: 'COALESCE(s.agency_id,t.agency_id)'
            });
            const [rows] = await db.query(
                `SELECT a.id, a.submission_id, a.template_id, a.action, a.actor_user_id, a.actor_name,
                        a.detail_json, a.ip, a.created_at,
                        s.no AS submission_no, s.user_id, s.branch_id, s.agency_id,
                        s.site_id, s.holder_type, s.holder_id,
                        t.name AS template_name, t.branch_id AS template_branch_id,
                        t.site_id AS template_site_id, t.agency_id AS template_agency_id
                   FROM forms_audit_logs a
                   LEFT JOIN forms_submissions s ON s.id = a.submission_id
                   LEFT JOIN forms_templates t ON t.id = a.template_id
                  WHERE ${scoped.sql}
                  ORDER BY a.id DESC LIMIT 500`, scoped.params);
            const list = rows.filter((r) => {
                if (permissions.isSuperAdmin(user)) return true;
                const branchId = Number(r.branch_id || r.template_branch_id) || 0;
                const siteId = Number(r.site_id || r.template_site_id) || 0;
                const agencyId = Number(r.agency_id || r.template_agency_id) || 0;
                if (!branchId) return false;
                return permissions.hasPermissionIn(user, 'forms.log.view',
                    branchId, agencyId, submissionSiteId({ ...r, site_id: siteId }));
            }).slice(0, limit).map((r) => ({
                id: Number(r.id),
                submission_id: r.submission_id == null ? null : Number(r.submission_id),
                submission_no: r.submission_no || '',
                template_name: r.template_name || '',
                action: r.action,
                actor: r.actor_name || '',
                detail: parseJson(r.detail_json, null),
                ip: r.ip || '',
                created_at: r.created_at
            }));
            res.json({ success: true, logs: list });
        } catch (err) { fail(res, err, '读取表格日志失败'); }
    });

    /* ---------------- 记录 ---------------- */

    app.get('/api/submissions', recordPerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const mine = req.query.mine === '1';
            const page = Math.max(1, toInt(req.query.page) || 1);
            const size = Math.min(50, Math.max(5, toInt(req.query.size) || 20));
            const where = [];
            const params = [];
            if (mine) {
                where.push('s.user_id=?');
                params.push(Number(user.id));
            } else if (!permissions.hasPermission(user, 'forms.record.view_all')) {
                where.push('s.user_id=?');
                params.push(Number(user.id));
            } else if (!permissions.isSuperAdmin(user)) {
                const scope = permissions.allowedScopes(user, 'forms.record.view_all');
                if (!scope.all) {
                    const parts = [];
                    for (const [bid, branch] of scope.branches) {
                        if (branch.all) { parts.push('s.branch_id=?'); params.push(bid); continue; }
                        for (const [sid, site] of branch.sites) {
                            if (site.all) {
                                parts.push("(s.branch_id=? AND (s.agency_id IN (SELECT id FROM agencies WHERE site_id=?) OR (s.holder_type='site' AND s.holder_id=?)))");
                                params.push(bid, sid, sid);
                            } else {
                                for (const aid of site.agencies) {
                                    parts.push('(s.branch_id=? AND s.agency_id=?)');
                                    params.push(bid, aid);
                                }
                            }
                        }
                        for (const aid of branch.agencies) {
                            parts.push('(s.branch_id=? AND s.agency_id=?)');
                            params.push(bid, aid);
                        }
                    }
                    where.push('(' + (parts.length ? parts.join(' OR ') : '1=0') + ')');
                }
            }
            const templateId = toInt(req.query.templateId);
            if (templateId) { where.push('s.template_id=?'); params.push(templateId); }
            const eventId = toInt(req.query.eventId);
            if (eventId) { where.push('s.event_id=?'); params.push(eventId); }
            const status = String(req.query.status || '');
            if (status === 'void' || status === 'submitted') { where.push('s.status=?'); params.push(status); }
            const q = text(req.query.q, 64);
            if (q) {
                where.push('(s.no LIKE ? OR t.name LIKE ? OR e.title LIKE ?)');
                params.push('%' + q + '%', '%' + q + '%', '%' + q + '%');
            }
            const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
            const [countRows] = await db.query(
                `SELECT COUNT(*) n FROM forms_submissions s
                   LEFT JOIN forms_templates t ON t.id=s.template_id
                   LEFT JOIN events e ON e.id=s.event_id ${clause}`, params);
            const total = Number(countRows[0].n) || 0;
            const [rows] = await db.query(
                `SELECT s.id, s.no, s.template_id, s.template_version, s.status, s.event_id,
                        s.user_id, s.branch_id, s.agency_id, s.submitted_at, s.updated_at, s.current_version,
                        t.name AS template_name, t.category,
                        e.event_no, e.title AS event_title,
                        (SELECT COUNT(*) FROM forms_stock_items si WHERE si.submission_id=s.id AND si.version=s.current_version) AS stock_count,
                        (SELECT COUNT(*) FROM forms_files f WHERE f.submission_id=s.id) AS file_count,
                        JSON_EXTRACT(s.location_json, '$.status') AS location_status
                   FROM forms_submissions s
                   LEFT JOIN forms_templates t ON t.id=s.template_id
                   LEFT JOIN events e ON e.id=s.event_id
                   ${clause}
                  ORDER BY s.submitted_at DESC, s.id DESC
                  LIMIT ? OFFSET ?`,
                [...params, size, (page - 1) * size]);
            res.json({
                success: true, total, page, size,
                submissions: rows.map((r) => ({
                    id: Number(r.id), no: r.no, template_id: Number(r.template_id),
                    template_name: r.template_name || ('#' + r.template_id), category: r.category || '',
                    template_version: Number(r.template_version), status: r.status,
                    event_id: r.event_id == null ? null : Number(r.event_id),
                    event_no: r.event_no || '', event_title: r.event_title || '',
                    user_id: Number(r.user_id), current_version: Number(r.current_version),
                    stock_count: Number(r.stock_count) || 0, file_count: Number(r.file_count) || 0,
                    location_status: String(r.location_status || '').replace(/"/g, ''),
                    submitted_at: r.submitted_at, updated_at: r.updated_at
                }))
            });
        } catch (err) { fail(res, err, '读取提交记录失败'); }
    });

    app.get('/api/submissions/:id', recordPerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const id = toInt(req.params.id);
            const [rows] = await db.query(
                `SELECT s.*, t.name AS template_name, t.category, e.event_no, e.title AS event_title,
                        u.username, IFNULL(NULLIF(TRIM(v.name),''), u.username) AS submitter_name
                   FROM forms_submissions s
                   LEFT JOIN forms_templates t ON t.id=s.template_id
                   LEFT JOIN events e ON e.id=s.event_id
                   LEFT JOIN users u ON u.id=s.user_id
                   LEFT JOIN members v ON v.id=u.member_id
                  WHERE s.id=? LIMIT 1`, [id]);
            if (!rows.length) throw bad('记录不存在', 404);
            const sub = rows[0];
            if (!canViewSubmission(user, sub)) throw bad('无权查看该记录', 403);
            const [versions] = await db.query(
                `SELECT version, snapshot_json, values_json, editor_user_id, reason, diff_json, created_at
                   FROM forms_submission_versions WHERE submission_id=? ORDER BY version`, [id]);
            const current = versions.find((v) => Number(v.version) === Number(sub.current_version)) || versions[versions.length - 1];
            const snapshot = parseJson(current && current.snapshot_json, { fields: [] });
            const values = parseJson(current && current.values_json, {});
            const [files] = await db.query(
                'SELECT id, version, field_key, file_name, mime, size, created_at FROM forms_files WHERE submission_id=? ORDER BY id', [id]);
            const [stock] = await db.query(
                'SELECT stock_id, material_id, name, unit, qty, version FROM forms_stock_items WHERE submission_id=? AND version=?',
                [id, Number(sub.current_version)]);
            const movements = await inventory.listMovements(db, { sourceType: 'form', sourceId: id, limit: 100 });
            const [audits] = await db.query(
                'SELECT action, actor_user_id, actor_name, detail_json, created_at FROM forms_audit_logs WHERE submission_id=? ORDER BY id', [id]);
            res.json({
                success: true,
                submission: {
                    id: Number(sub.id), no: sub.no, status: sub.status,
                    template_id: Number(sub.template_id), template_version: Number(sub.template_version),
                    template_name: sub.template_name || '', category: sub.category || '',
                    event_id: sub.event_id == null ? null : Number(sub.event_id),
                    event_no: sub.event_no || '', event_title: sub.event_title || '',
                    user_id: Number(sub.user_id), submitter_name: sub.submitter_name || sub.username || '',
                    branch_id: Number(sub.branch_id), agency_id: Number(sub.agency_id),
                    holder_type: sub.holder_type, holder_id: Number(sub.holder_id),
                    submitted_at: sub.submitted_at, updated_at: sub.updated_at,
                    current_version: Number(sub.current_version),
                    void_reason: sub.void_reason || '', void_at: sub.void_at,
                    location: parseJson(sub.location_json, {})
                },
                snapshot,
                values,
                versions: versions.map((v) => ({
                    version: Number(v.version), created_at: v.created_at, reason: v.reason || '',
                    diff: parseJson(v.diff_json, []), values: parseJson(v.values_json, {})
                })),
                files: files.map((f) => ({
                    id: Number(f.id), version: Number(f.version), field_key: f.field_key,
                    name: f.file_name, mime: f.mime, size: Number(f.size), created_at: f.created_at
                })),
                stock: stock.map((s) => ({
                    stock_id: Number(s.stock_id), material_id: s.material_id == null ? null : Number(s.material_id),
                    name: s.name, unit: s.unit, qty: Number(s.qty)
                })),
                movements,
                audits: audits.map((a) => ({
                    action: a.action, actor: a.actor_name || '', detail: parseJson(a.detail_json, null), created_at: a.created_at
                })),
                can_edit: canEditSubmission(user, sub, snapshot.settings || {}),
                can_void: sub.status === 'submitted' && (Number(sub.user_id) === Number(user.id)
                    || permissions.hasPermission(user, 'forms.record.void'))
            });
        } catch (err) { fail(res, err, '读取记录详情失败'); }
    });

    function canEditSubmission(user, sub, settings) {
        if (sub.status !== 'submitted') return false;
        const isOwner = Number(sub.user_id) === Number(user.id);
        const allowedRole = isOwner || (permissions.hasPermission(user, 'forms.record.edit') && canViewSubmission(user, sub));
        if (!allowedRole) return false;
        const edit = settings.edit || {};
        if (edit.allow === false) return false;
        const minutes = toInt(edit.window_minutes) || 0;
        if (minutes > 0 && isOwner) {
            const elapsed = Date.now() - new Date(sub.submitted_at).getTime();
            if (elapsed > minutes * 60000) return false;
        }
        return true;
    }

    app.post('/api/submissions/:id/edit', viewPerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const id = toInt(req.params.id);
            const body = req.body || {};
            const [rows] = await db.query('SELECT * FROM forms_submissions WHERE id=? LIMIT 1', [id]);
            if (!rows.length) throw bad('记录不存在', 404);
            const sub = rows[0];
            if (!canViewSubmission(user, sub)) throw bad('无权修改该记录', 403);
            if (sub.status !== 'submitted') throw bad('记录已作废，不能修改');
            const [vrows] = await db.query(
                'SELECT * FROM forms_submission_versions WHERE submission_id=? AND version=? LIMIT 1',
                [id, Number(sub.current_version)]);
            if (!vrows.length) throw bad('记录版本缺失', 500);
            const snapshot = parseJson(vrows[0].snapshot_json, { fields: [] });
            const settings = normalizeSettings(snapshot.settings || {});
            if (!canEditSubmission(user, sub, settings)) throw bad('该记录不允许修改');
            const fields = normalizeFields(snapshot.fields);
            const values = validateValues(fields, body.values || {});

            const editSettings = settings.edit || {};
            const reason = text(body.reason, 255);
            const rawStock = body.stockItems === undefined ? await currentStockItems(id) : body.stockItems;
            const hasStockChange = JSON.stringify(stockSignature(rawStock))
                !== JSON.stringify(stockSignature(await currentStockItems(id)));
            if (editSettings.reason_required === 'always' && !reason) throw bad('请填写修改原因');
            if (editSettings.reason_required === 'stock' && hasStockChange && !reason) throw bad('修改物资数量需要填写原因');

            const prevValues = parseJson(vrows[0].values_json, {});
            const diff = diffValues(fields, prevValues, values);

            const org = {
                agencyId: Number(sub.agency_id),
                siteId: submissionSiteId(sub),
                branchId: Number(sub.branch_id),
                memberId: sub.member_id
            };
            const stockItems = settings.stock.mode === 'none' ? []
                : await resolveStockItems(rawStock, settings, org, user);
            // 先校正库存（真实流水），再写入新版本，避免版本与库存不一致
            await inventory.reconcile(db, {
                sourceType: 'form', sourceId: id,
                items: stockItems.map((s) => ({ stockId: s.stock_id, qty: s.qty })),
                reason: reason || '表单修改：' + (snapshot.template ? snapshot.template.name : ''),
                actorUserId: user.id
            });

            const nextVersion = Number(sub.current_version) + 1;
            await db.query(
                `INSERT INTO forms_submission_versions (submission_id, version, snapshot_json, values_json, editor_user_id, reason, diff_json)
                 VALUES (?,?,?,?,?,?,?)`,
                [id, nextVersion, vrows[0].snapshot_json, JSON.stringify(values), Number(user.id), reason || null, JSON.stringify(diff)]
            );
            if (stockItems.length) {
                await db.query('DELETE FROM forms_stock_items WHERE submission_id=? AND version=?', [id, nextVersion]);
                await db.query(
                    `INSERT INTO forms_stock_items (submission_id, version, stock_id, material_id, holder_type, holder_id, name, unit, qty)
                     VALUES ` + stockItems.map(() => '(?,?,?,?,?,?,?,?,?)').join(','),
                    stockItems.flatMap((s) => [id, nextVersion, s.stock_id, s.material_id, s.holder_type, s.holder_id, s.name, s.unit, s.qty])
                );
            }
            await db.query('UPDATE forms_submissions SET current_version=?, updated_at=NOW() WHERE id=?', [nextVersion, id]);
            await audit(id, sub.template_id, 'submission.edit', user, { version: nextVersion, reason, diff }, req.ip);
            res.json({ success: true, version: nextVersion, diff });
        } catch (err) { fail(res, err, '修改记录失败'); }
    });

    function stockSignature(items) {
        const list = (Array.isArray(items) ? items : [])
            .map((it) => ({ id: toInt(it && (it.stockId || it.stock_id)), qty: toInt(it && it.qty) }))
            .filter((it) => it.id > 0).sort((a, b) => a.id - b.id);
        return list;
    }
    async function currentStockItems(submissionId) {
        const [rows] = await db.query(
            `SELECT stock_id, qty FROM forms_stock_items
              WHERE submission_id=? AND version=(SELECT current_version FROM forms_submissions WHERE id=?)`,
            [submissionId, submissionId]);
        return rows.map((r) => ({ stockId: Number(r.stock_id), qty: Number(r.qty) }));
    }

    app.post('/api/submissions/:id/void', recordVoidPerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const id = toInt(req.params.id);
            const reason = text(req.body && req.body.reason, 255) || '作废';
            const [rows] = await db.query('SELECT * FROM forms_submissions WHERE id=? LIMIT 1', [id]);
            if (!rows.length) throw bad('记录不存在', 404);
            const sub = rows[0];
            if (sub.status === 'void') throw bad('记录已作废');
            if (!(Number(sub.user_id) === Number(user.id) || canViewSubmission(user, sub))) throw bad('无权作废该记录', 403);
            await inventory.reconcile(db, {
                sourceType: 'form', sourceId: id, items: [],
                reason: '表单作废返还库存：' + reason, actorUserId: user.id
            });
            await db.query(
                "UPDATE forms_submissions SET status='void', void_by=?, void_at=NOW(), void_reason=? WHERE id=?",
                [Number(user.id), reason, id]
            );
            await audit(id, sub.template_id, 'submission.void', user, { reason }, req.ip);
            res.json({ success: true });
        } catch (err) { fail(res, err, '作废记录失败'); }
    });

    /* ---------------- Dispatch 联动 ---------------- */

    app.get('/api/event/:eventId/forms', viewPerm, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const eventId = toInt(req.params.eventId);
            const event = await eventAllowedForUser(user, eventId);
            if (!event) return res.status(403).json({ success: false, message: '无权查看该事件的表单' });
            const org = await orgOfUser(user.id);
            const [rows] = await db.query(
                `SELECT id, name, category, branch_id, site_id, agency_id
                   FROM forms_templates WHERE status='published' ORDER BY name`);
            const templates = [];
            for (const r of rows) {
                if (!templateReadableByUser(user, r)) continue;
                const pv = await publishedVersion(r.id);
                if (!pv) continue;
                const s = normalizeSettings(parseJson(pv.settings_json, {}));
                if (!s.allow_event) continue;
                if (!scopeMatches(user, org, s)) continue;
                templates.push({ id: Number(r.id), name: r.name, category: r.category || '', stock_mode: s.stock.mode });
            }
            const [subs] = await db.query(
                `SELECT s.id, s.no, s.status, s.user_id, s.branch_id, s.agency_id, s.submitted_at, s.current_version,
                        t.name AS template_name
                   FROM forms_submissions s LEFT JOIN forms_templates t ON t.id=s.template_id
                  WHERE s.event_id=? ORDER BY s.submitted_at DESC`, [eventId]);
            res.json({
                success: true,
                event: { id: Number(event.id), event_no: event.event_no || '', title: event.title || '', status: event.status },
                templates,
                submissions: subs.filter((s) => canViewSubmission(user, s))
                    .map((s) => ({
                        id: Number(s.id), no: s.no, status: s.status, template_name: s.template_name || '',
                        user_id: Number(s.user_id), submitted_at: s.submitted_at, version: Number(s.current_version)
                    }))
            });
        } catch (err) { fail(res, err, '读取事件表单失败'); }
    });

    return app;
}

module.exports = { createApp };
