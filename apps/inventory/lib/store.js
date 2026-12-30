/**
 * 库存与装备：归属与物资业务逻辑
 *
 * 一个归属节点（分局 / 单位 / 成员 / 装备包）下挂两类物资：
 *   耗材 inv_stock    —— 名称、单位、应备数量、实备数量、有效期
 *   固定装备 inv_assets —— 名称、序列号、状态（正常 / 损坏 / 维修）
 * 物品与装备包都支持整体移动到其他归属。
 */
'use strict';

const systemSettings = require('../../_shared/systemSettings');

const HOLDER_TYPES = ['branch', 'site', 'agency', 'member', 'kit'];
const KIT_OWNER_TYPES = ['branch', 'site', 'agency', 'member'];
const ASSET_STATUS = ['normal', 'damaged', 'repair'];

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

function normalizeDate(v) {
    const s = text(v, 10);
    if (!s) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw bad('有效期格式应为 YYYY-MM-DD');
    return s;
}

/* ---------------- 归属 ---------------- */

async function resolveHolder(db, type, id) {
    if (HOLDER_TYPES.indexOf(type) === -1) throw bad('归属类型无效');
    const hid = toInt(id);
    if (!hid) throw bad('归属 ID 无效');
    if (type === 'branch') {
        const [rows] = await db.query('SELECT id, name FROM branches WHERE id=?', [hid]);
        if (!rows.length) throw bad('分局不存在', 404);
        return { type, id: hid, name: rows[0].name };
    }
    if (type === 'site') {
        const [rows] = await db.query('SELECT id, name FROM sites WHERE id=?', [hid]);
        if (!rows.length) throw bad('站点不存在', 404);
        return { type, id: hid, name: rows[0].name };
    }
    if (type === 'agency') {
        const [rows] = await db.query('SELECT id, name FROM agencies WHERE id=?', [hid]);
        if (!rows.length) throw bad('单位不存在', 404);
        return { type, id: hid, name: rows[0].name };
    }
    if (type === 'member') {
        const [rows] = await db.query('SELECT id, name FROM members WHERE id=?', [hid]);
        if (!rows.length) throw bad('成员不存在', 404);
        return { type, id: hid, name: rows[0].name };
    }
    const [rows] = await db.query('SELECT id, name, code, holder_type, holder_id FROM inv_kits WHERE id=?', [hid]);
    if (!rows.length) throw bad('装备包不存在', 404);
    return {
        type, id: hid, name: rows[0].name, code: rows[0].code,
        owner_type: rows[0].holder_type, owner_id: rows[0].holder_id
    };
}

async function listHolders(db, type) {
    if (type === 'branch') {
        const [rows] = await db.query('SELECT id, name FROM branches WHERE enabled=1 ORDER BY sort_order, id');
        return rows.map((r) => ({ type, id: r.id, name: r.name, label: r.name }));
    }
    if (type === 'site') {
        const [rows] = await db.query(
            `SELECT s.id, s.name, b.name AS branch_name
               FROM sites s JOIN branches b ON b.id = s.branch_id
              WHERE s.enabled = 1
              ORDER BY b.sort_order, s.sort_order, s.name`);
        return rows.map((r) => ({
            type, id: r.id, name: r.name,
            label: r.name + (r.branch_name ? ' ' + r.branch_name : '')
        }));
    }
    if (type === 'agency') {
        const [rows] = await db.query(
            `SELECT a.id, a.name, s.name AS site_name, b.name AS branch_name
               FROM agencies a
               JOIN sites s ON s.id = a.site_id
               JOIN branches b ON b.id = s.branch_id
              WHERE a.enabled = 1
              ORDER BY b.sort_order, s.sort_order, a.sort_order, a.name`);
        return rows.map((r) => ({
            type, id: r.id, name: r.name,
            label: r.name + (r.site_name ? ' ' + r.site_name : '') + (r.branch_name ? ' / ' + r.branch_name : '')
        }));
    }
    if (type === 'member') {
        const [rows] = await db.query(
            "SELECT id, name, agency FROM members WHERE status='active' ORDER BY name LIMIT 1000");
        return rows.map((r) => ({
            type, id: r.id, name: r.name,
            label: r.name + (r.agency ? ' ' + r.agency : '')
        }));
    }
    if (type === 'kit') {
        const [rows] = await db.query('SELECT id, name, code FROM inv_kits ORDER BY name');
        return rows.map((r) => ({
            type, id: r.id, name: r.name,
            label: r.name + (r.code ? '（' + r.code + '）' : '')
        }));
    }
    throw bad('归属类型无效');
}

/** 归属树：分局 → 站点 → 单位 → 成员，各节点下挂装备包 */
async function holderTree(db) {
    const [branches] = await db.query('SELECT id, name FROM branches WHERE enabled=1 ORDER BY sort_order, id');
    const [sites] = await db.query('SELECT id, name, branch_id FROM sites WHERE enabled=1 ORDER BY sort_order, name');
    const [agencies] = await db.query('SELECT id, name, site_id FROM agencies WHERE enabled=1 ORDER BY sort_order, name');
    const [members] = await db.query("SELECT id, name, agency, agency_id, site_id, branch_id FROM members WHERE status='active' ORDER BY name");
    const [kits] = await db.query('SELECT id, name, code, holder_type, holder_id FROM inv_kits ORDER BY name');
    const [stockRows] = await db.query(
        "SELECT holder_type, holder_id, required_qty, actual_qty, DATE_FORMAT(expiry_date,'%Y-%m-%d') expiry_date FROM inv_stock");
    const [assetRows] = await db.query(
        'SELECT holder_type, holder_id, status FROM inv_assets');
    const expirySet = await expirySettings();

    const key = (t, i) => t + ':' + i;
    const direct = new Map();

    function emptyTotals() {
        return {
            stock_count: 0, required_qty: 0, actual_qty: 0, asset_count: 0,
            stat_normal: 0, stat_repair: 0, stat_near: 0, stat_expired: 0, stat_short: 0
        };
    }

    function slot(type, id) {
        const k = key(type, id);
        if (!direct.has(k)) direct.set(k, emptyTotals());
        return direct.get(k);
    }

    for (const r of stockRows) {
        const s = slot(r.holder_type, r.holder_id);
        s.stock_count += 1;
        s.required_qty += toInt(r.required_qty);
        s.actual_qty += toInt(r.actual_qty);
        const ex = expiryStatus(r.expiry_date ? String(r.expiry_date).slice(0, 10) : null, expirySet);
        if (ex.level === 'warn' || ex.level === 'critical') s.stat_near += 1;
        if (ex.level === 'expired') s.stat_expired += 1;
        if (toInt(r.actual_qty) < toInt(r.required_qty)) s.stat_short += 1;
    }
    for (const r of assetRows) {
        const s = slot(r.holder_type, r.holder_id);
        s.asset_count += 1;
        if (r.status === 'normal') s.stat_normal += 1;
        if (r.status === 'repair') s.stat_repair += 1;
    }

    function stats(type, id) {
        const own = direct.get(key(type, id));
        return own ? Object.assign({}, own) : emptyTotals();
    }

    /** 子节点合计到父节点：数量、应备/实备、状态与到期统计全部向上汇总 */
    function addStats(total, child) {
        ['stock_count', 'required_qty', 'actual_qty', 'asset_count',
            'stat_normal', 'stat_repair', 'stat_near', 'stat_expired', 'stat_short'].forEach((k) => {
            total[k] = (total[k] || 0) + (child[k] || 0);
        });
        return total;
    }

    function kitNode(k) {
        const s = stats('kit', k.id);
        return { type: 'kit', id: k.id, name: k.name, code: k.code || '', ...s };
    }

    const kitsByHolder = new Map();
    for (const k of kits) {
        const kk = key(k.holder_type, k.holder_id);
        if (!kitsByHolder.has(kk)) kitsByHolder.set(kk, []);
        kitsByHolder.get(kk).push(kitNode(k));
    }

    const sitesByBranch = new Map();
    const siteIds = new Set();
    for (const s of sites) {
        const bid = Number(s.branch_id) || 0;
        if (!sitesByBranch.has(bid)) sitesByBranch.set(bid, []);
        sitesByBranch.get(bid).push(s);
        siteIds.add(Number(s.id));
    }

    const agenciesBySite = new Map();
    const orphanAgencies = [];
    for (const a of agencies) {
        const sid = Number(a.site_id) || 0;
        if (!siteIds.has(sid)) { orphanAgencies.push(a); continue; }
        if (!agenciesBySite.has(sid)) agenciesBySite.set(sid, []);
        agenciesBySite.get(sid).push(a);
    }

    const membersByAgency = new Map();
    const membersBySite = new Map();
    const directMembersByBranch = new Map();
    const orphanMembers = [];
    for (const m of members) {
        if (m.agency_id) {
            const aid = Number(m.agency_id);
            if (!membersByAgency.has(aid)) membersByAgency.set(aid, []);
            membersByAgency.get(aid).push(m);
            continue;
        }
        if (m.site_id) {
            const sid = Number(m.site_id);
            if (!membersBySite.has(sid)) membersBySite.set(sid, []);
            membersBySite.get(sid).push(m);
            continue;
        }
        if (m.branch_id) {
            const bid = Number(m.branch_id);
            if (!directMembersByBranch.has(bid)) directMembersByBranch.set(bid, []);
            directMembersByBranch.get(bid).push(m);
            continue;
        }
        orphanMembers.push(m);
    }

    function memberNode(m) {
        const kits = (kitsByHolder.get(key('member', m.id)) || []);
        const total = stats('member', m.id);
        kits.forEach((k) => addStats(total, k));
        return { type: 'member', id: m.id, name: m.name, kits, ...total };
    }

    function agencyNode(a) {
        const kits = (kitsByHolder.get(key('agency', a.id)) || []);
        const members = (membersByAgency.get(Number(a.id)) || []).map(memberNode);
        const total = stats('agency', a.id);
        kits.forEach((k) => addStats(total, k));
        members.forEach((m) => addStats(total, m));
        return { type: 'agency', id: a.id, name: a.name, kits, members, ...total };
    }

    function siteNode(s) {
        const kits = (kitsByHolder.get(key('site', s.id)) || []);
        const units = (agenciesBySite.get(Number(s.id)) || []).map(agencyNode);
        const members = (membersBySite.get(Number(s.id)) || []).map(memberNode);
        const total = stats('site', s.id);
        kits.forEach((k) => addStats(total, k));
        units.forEach((u) => addStats(total, u));
        members.forEach((m) => addStats(total, m));
        return { type: 'site', id: s.id, name: s.name, kits, units, members, ...total };
    }

    const tree = branches.map((b) => {
        const kits = (kitsByHolder.get(key('branch', b.id)) || []);
        const sitesNodes = (sitesByBranch.get(Number(b.id)) || []).map(siteNode);
        // 直属分局成员挂在分局节点下，不虚构站点
        const members = (directMembersByBranch.get(Number(b.id)) || []).map(memberNode);
        const total = stats('branch', b.id);
        kits.forEach((k) => addStats(total, k));
        sitesNodes.forEach((s) => addStats(total, s));
        members.forEach((m) => addStats(total, m));
        return { type: 'branch', id: b.id, name: b.name, kits, sites: sitesNodes, members, ...total };
    });

    if (orphanAgencies.length) {
        const units = orphanAgencies.map(agencyNode);
        const site = {
            type: 'site', id: 0, name: '未分配站点', orphan: true,
            kits: [], units, members: [],
            ...units.reduce((acc, u) => addStats(acc, u), emptyTotals())
        };
        tree.push({
            type: 'branch', id: 0, name: '未分配站点', orphan: true,
            kits: [], sites: [site], members: [],
            ...site
        });
    }
    if (orphanMembers.length) {
        const members = orphanMembers.map(memberNode);
        tree.push({
            type: 'branch', id: 0, name: '未分配组织', orphan: true,
            kits: [], sites: [], members,
            ...members.reduce((acc, m) => addStats(acc, m), emptyTotals())
        });
    }
    return tree;
}

/** 归属节点 -> 分局/站点/单位（用于通知接收人组织范围判断） */
async function orgOfHolder(db, type, id) {
    const hid = Number(id) || 0;
    if (!hid) return { branchId: 0, siteId: 0, agencyId: 0 };
    if (type === 'branch') return { branchId: hid, siteId: 0, agencyId: 0 };
    if (type === 'site') {
        const [rows] = await db.query('SELECT branch_id FROM sites WHERE id=?', [hid]);
        return { branchId: rows.length ? Number(rows[0].branch_id) || 0 : 0, siteId: hid, agencyId: 0 };
    }
    if (type === 'agency') {
        const [rows] = await db.query(
            'SELECT a.site_id, s.branch_id FROM agencies a JOIN sites s ON s.id = a.site_id WHERE a.id=?', [hid]);
        return rows.length
            ? { branchId: Number(rows[0].branch_id) || 0, siteId: Number(rows[0].site_id) || 0, agencyId: hid }
            : { branchId: 0, siteId: 0, agencyId: hid };
    }
    if (type === 'member') {
        const [rows] = await db.query(
            `SELECT COALESCE(v.agency_id, 0) AS agency_id,
                    COALESCE(a.site_id, v.site_id, 0) AS site_id,
                    COALESCE(s.branch_id, v.branch_id, 0) AS branch_id
               FROM members v
               LEFT JOIN agencies a ON a.id = v.agency_id
               LEFT JOIN sites s ON s.id = COALESCE(a.site_id, v.site_id)
              WHERE v.id=?`, [hid]);
        if (!rows.length) return { branchId: 0, siteId: 0, agencyId: 0 };
        return {
            branchId: Number(rows[0].branch_id) || 0,
            siteId: Number(rows[0].site_id) || 0,
            agencyId: Number(rows[0].agency_id) || 0
        };
    }
    if (type === 'kit') {
        const [rows] = await db.query('SELECT holder_type, holder_id FROM inv_kits WHERE id=?', [hid]);
        if (!rows.length) return { branchId: 0, siteId: 0, agencyId: 0 };
        return orgOfHolder(db, rows[0].holder_type, rows[0].holder_id);
    }
    return { branchId: 0, siteId: 0, agencyId: 0 };
}

/* ---------------- 有效期 ---------------- */

async function expirySettings() {
    let raw = {};
    try {
        const all = await systemSettings.loadSettings();
        raw = (all && all.inventory) || {};
    } catch (_) { /* 使用默认值 */ }
    const warn = Number(raw.expiry_warn_days);
    const critical = Number(raw.expiry_critical_days);
    const expired = Number(raw.expiry_expired_days);
    const repeat = Number(raw.expiry_repeat_hours);
    return {
        warn: Number.isFinite(warn) ? warn : 30,
        critical: Number.isFinite(critical) ? critical : 7,
        expiredDays: Number.isFinite(expired) ? expired : 30,
        notify: String(raw.expiry_notify == null ? '1' : raw.expiry_notify).trim() !== '0',
        repeatHours: Number.isFinite(repeat) ? repeat : 24
    };
}

function expiryStatus(expiryDate, settings) {
    if (!expiryDate) return { level: 'none', days: null };
    const d = new Date(String(expiryDate) + 'T00:00:00');
    if (isNaN(d.getTime())) return { level: 'none', days: null };
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const days = Math.round((d.getTime() - today.getTime()) / 86400000);
    if (days < 0) return { level: 'expired', days };
    if (days <= settings.critical) return { level: 'critical', days };
    if (days <= settings.warn) return { level: 'warn', days };
    return { level: 'ok', days };
}

/* ---------------- 读取 ---------------- */

async function listStock(db, holderType, holderId) {
    const [rows] = await db.query(
        `SELECT s.id, s.material_id, s.category_id, s.name, s.unit, s.required_qty, s.actual_qty,
                DATE_FORMAT(s.expiry_date,'%Y-%m-%d') expiry_date, s.note,
                m.spec AS material_spec, m.category AS material_category
           FROM inv_stock s LEFT JOIN inv_materials m ON m.id = s.material_id
          WHERE s.holder_type=? AND s.holder_id=? ORDER BY s.name, s.id`,
        [holderType, holderId]);
    const settings = await expirySettings();
    return rows.map((r) => ({
        id: r.id,
        material_id: r.material_id == null ? null : Number(r.material_id),
        category_id: r.category_id == null ? null : Number(r.category_id),
        material_spec: r.material_spec || '',
        material_category: r.material_category || '',
        name: r.name,
        unit: r.unit,
        required_qty: toInt(r.required_qty),
        actual_qty: toInt(r.actual_qty),
        expiry_date: r.expiry_date,
        note: r.note || '',
        expiry: expiryStatus(r.expiry_date, settings)
    }));
}

async function listAssets(db, holderType, holderId) {
    const [rows] = await db.query(
        `SELECT id, category_id, name, serial_no, status, note
           FROM inv_assets WHERE holder_type=? AND holder_id=? ORDER BY name, id`,
        [holderType, holderId]);
    return rows.map((r) => ({
        id: r.id, category_id: r.category_id == null ? null : Number(r.category_id),
        name: r.name, serial_no: r.serial_no || '',
        status: r.status, note: r.note || ''
    }));
}

async function listKits(db, holderType, holderId) {
    const [rows] = await db.query(
        'SELECT id, category_id, name, code, note FROM inv_kits WHERE holder_type=? AND holder_id=? ORDER BY name, id',
        [holderType, holderId]);
    return rows.map((r) => ({
        id: r.id, category_id: r.category_id == null ? null : Number(r.category_id),
        name: r.name, code: r.code || '', note: r.note || ''
    }));
}

/* ---------------- 分类 ---------------- */

const CATEGORY_KINDS = ['stock', 'asset', 'kit'];

async function listCategories(db, holderType, holderId) {
    const [rows] = await db.query(
        `SELECT id, kind, name, sort_order FROM inv_categories
          WHERE holder_type=? AND holder_id=? ORDER BY sort_order, name, id`,
        [holderType, holderId]);
    return rows.map((r) => ({
        id: Number(r.id), kind: r.kind, name: r.name, sort_order: Number(r.sort_order) || 0
    }));
}

async function createCategory(db, body) {
    const kind = CATEGORY_KINDS.indexOf(body.kind) !== -1 ? body.kind : '';
    if (!kind) throw bad('分类类型无效');
    const holder = await resolveHolder(db, body.holder_type, body.holder_id);
    const name = text(body.name, 64);
    if (!name) throw bad('请填写分类名称');
    try {
        const [r] = await db.query(
            'INSERT INTO inv_categories (holder_type, holder_id, kind, name, sort_order) VALUES (?,?,?,?,?)',
            [holder.type, holder.id, kind, name, toInt(body.sort_order)]);
        return { id: r.insertId };
    } catch (err) {
        if (err && err.code === 'ER_DUP_ENTRY') throw bad('该分类已存在');
        throw err;
    }
}

async function deleteCategory(db, id, confirmName, deleteItems, actorUserId) {
    const cid = toInt(id);
    if (!cid) throw bad('分类 ID 无效');
    const [rows] = await db.query('SELECT * FROM inv_categories WHERE id=? LIMIT 1', [cid]);
    if (!rows.length) throw bad('分类不存在', 404);
    const cat = rows[0];
    if (String(confirmName || '').trim() !== String(cat.name).trim()) {
        throw bad('请输入分类名称以确认删除');
    }
    const table = cat.kind === 'stock' ? 'inv_stock' : (cat.kind === 'asset' ? 'inv_assets' : 'inv_kits');
    if (deleteItems && cat.kind === 'stock') {
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();
            const [items] = await conn.query(
                `SELECT id, name, unit, actual_qty, material_id, holder_type, holder_id
                   FROM inv_stock WHERE category_id=? FOR UPDATE`, [cid]);
            for (const item of items) {
                const before = toInt(item.actual_qty);
                if (before > 0) {
                    await writeAdjust(conn, item, before, 0, '删除分类时清空耗材库存', actorUserId, 'category_delete', cid);
                }
            }
            await conn.query('DELETE FROM inv_stock WHERE category_id=?', [cid]);
            await conn.commit();
        } catch (err) {
            try { await conn.rollback(); } catch (_) { /* ignore */ }
            throw err;
        } finally {
            conn.release();
        }
    } else if (deleteItems) {
        await db.query('DELETE FROM `' + table + '` WHERE category_id=?', [cid]);
    } else {
        await db.query('UPDATE `' + table + '` SET category_id=NULL WHERE category_id=?', [cid]);
    }
    await db.query('DELETE FROM inv_categories WHERE id=?', [cid]);
    return { id: cid, kind: cat.kind, items_deleted: !!deleteItems };
}

async function holderDetail(db, type, id) {
    const holder = await resolveHolder(db, type, id);
    const [stock, assets, kits] = await Promise.all([
        listStock(db, type, holder.id),
        listAssets(db, type, holder.id),
        type === 'kit' ? Promise.resolve([]) : listKits(db, type, holder.id)
    ]);
    return { holder, stock, assets, kits, categories: await listCategories(db, type, holder.id) };
}

/* ---------------- 耗材 ---------------- */

function stockPayload(body) {
    const name = text(body.name, 128);
    if (!name) throw bad('请填写耗材名称');
    const materialId = toInt(body.material_id);
    const categoryId = toInt(body.category_id);
    return {
        material_id: materialId > 0 ? materialId : null,
        category_id: categoryId > 0 ? categoryId : null,
        name,
        unit: text(body.unit, 32) || '个',
        required_qty: Math.max(0, toInt(body.required_qty)),
        actual_qty: Math.max(0, toInt(body.actual_qty)),
        expiry_date: normalizeDate(body.expiry_date),
        note: text(body.note, 255) || null
    };
}

/** 库存数量变化必须同时写流水：kind=adjust，便于追溯手工改动 */
async function writeAdjust(conn, stock, before, after, reason, actorUserId, sourceType, sourceId) {
    await conn.query(
        `INSERT INTO inv_movements
           (kind, material_id, stock_id, holder_type, holder_id, name, unit, qty,
            before_qty, after_qty, source_type, source_id, reason, actor_user_id)
         VALUES ('adjust',?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
            stock.material_id || null, stock.id, stock.holder_type, stock.holder_id,
            stock.name, stock.unit || '个', after - before, before, after,
            sourceType || 'stock_edit', sourceId == null ? null : Number(sourceId),
            reason || null, actorUserId == null ? null : Number(actorUserId)
        ]
    );
}

async function createStock(db, body, actorUserId) {
    const holder = await resolveHolder(db, body.holder_type, body.holder_id);
    const p = stockPayload(body);
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [r] = await conn.query(
            `INSERT INTO inv_stock (holder_type, holder_id, material_id, category_id, name, unit, required_qty, actual_qty, expiry_date, note)
             VALUES (?,?,?,?,?,?,?,?,?,?)`,
            [holder.type, holder.id, p.material_id, p.category_id, p.name, p.unit, p.required_qty, p.actual_qty, p.expiry_date, p.note]);
        if (p.actual_qty > 0) {
            await writeAdjust(conn, {
                id: r.insertId, material_id: p.material_id, holder_type: holder.type,
                holder_id: holder.id, name: p.name, unit: p.unit
            }, 0, p.actual_qty, '新增耗材初始库存', actorUserId, 'stock_create', r.insertId);
        }
        await conn.commit();
        return { id: r.insertId };
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
}

async function updateStock(db, id, body, actorUserId) {
    const sid = toInt(id);
    if (!sid) throw bad('耗材 ID 无效');
    const p = stockPayload(body);
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [rows] = await conn.query(
            'SELECT id, name, unit, actual_qty, material_id, holder_type, holder_id FROM inv_stock WHERE id=? FOR UPDATE',
            [sid]);
        if (!rows.length) throw bad('耗材不存在', 404);
        const before = toInt(rows[0].actual_qty);
        await conn.query(
            `UPDATE inv_stock SET material_id=?, category_id=?, name=?, unit=?, required_qty=?, actual_qty=?, expiry_date=?, note=? WHERE id=?`,
            [p.material_id, p.category_id, p.name, p.unit, p.required_qty, p.actual_qty, p.expiry_date, p.note, sid]);
        if (p.actual_qty !== before) {
            await writeAdjust(conn, rows[0], before, p.actual_qty, '手工修改实备数量', actorUserId, 'stock_edit', sid);
        }
        await conn.commit();
        return { id: sid };
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
}

/** 仅有 inventory.stock.adjust 时只允许修改实备数量，不能借接口改主数据。 */
async function adjustStockQuantity(db, id, body, actorUserId) {
    const sid = toInt(id);
    if (!sid) throw bad('耗材 ID 无效');
    if (!Object.prototype.hasOwnProperty.call(body || {}, 'actual_qty')) {
        throw bad('缺少实备数量');
    }
    const after = toInt(body.actual_qty);
    if (after < 0) throw bad('实备数量不能为负');
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [rows] = await conn.query(
            'SELECT id, name, unit, actual_qty, material_id, holder_type, holder_id FROM inv_stock WHERE id=? FOR UPDATE',
            [sid]
        );
        if (!rows.length) throw bad('耗材不存在', 404);
        const before = toInt(rows[0].actual_qty);
        if (before !== after) {
            await conn.query('UPDATE inv_stock SET actual_qty=? WHERE id=?', [after, sid]);
            await writeAdjust(conn, rows[0], before, after, '手工调整实备数量', actorUserId, 'stock_adjust', sid);
        }
        await conn.commit();
        return { id: sid, actual_qty: after };
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
}

async function deleteStock(db, id, actorUserId) {
    const sid = toInt(id);
    if (!sid) throw bad('耗材 ID 无效');
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [rows] = await conn.query(
            'SELECT id, name, unit, actual_qty, material_id, holder_type, holder_id FROM inv_stock WHERE id=? FOR UPDATE',
            [sid]);
        if (!rows.length) throw bad('耗材不存在', 404);
        const before = toInt(rows[0].actual_qty);
        // 删除条目会把在库数量清零，数量变化同样必须留痕
        if (before > 0) {
            await writeAdjust(conn, rows[0], before, 0, '删除耗材条目，库存清零', actorUserId, 'stock_delete', sid);
        }
        await conn.query('DELETE FROM inv_stock WHERE id=?', [sid]);
        await conn.commit();
        return { id: sid };
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
}

/* ---------------- 固定装备 ---------------- */

async function ensureSerialFree(db, serial, exceptId) {
    if (!serial) return;
    const params = [serial];
    let sql = 'SELECT id FROM inv_assets WHERE serial_no=?';
    if (exceptId) { sql += ' AND id<>?'; params.push(exceptId); }
    const [rows] = await db.query(sql + ' LIMIT 1', params);
    if (rows.length) throw bad('序列号已存在：' + serial);
}

function assetPayload(body) {
    const name = text(body.name, 128);
    if (!name) throw bad('请填写装备名称');
    const status = ASSET_STATUS.indexOf(body.status) !== -1 ? body.status : 'normal';
    const categoryId = toInt(body.category_id);
    return {
        name, serial_no: text(body.serial_no, 128) || null, status,
        category_id: categoryId > 0 ? categoryId : null,
        note: text(body.note, 255) || null
    };
}

async function createAsset(db, body) {
    const holder = await resolveHolder(db, body.holder_type, body.holder_id);
    const p = assetPayload(body);
    await ensureSerialFree(db, p.serial_no, 0);
    const [r] = await db.query(
        `INSERT INTO inv_assets (holder_type, holder_id, category_id, name, serial_no, status, note) VALUES (?,?,?,?,?,?,?)`,
        [holder.type, holder.id, p.category_id, p.name, p.serial_no, p.status, p.note]);
    return { id: r.insertId };
}

async function updateAsset(db, id, body) {
    const aid = toInt(id);
    if (!aid) throw bad('装备 ID 无效');
    const p = assetPayload(body);
    await ensureSerialFree(db, p.serial_no, aid);
    const [r] = await db.query(
        `UPDATE inv_assets SET category_id=?, name=?, serial_no=?, status=?, note=? WHERE id=?`,
        [p.category_id, p.name, p.serial_no, p.status, p.note, aid]);
    if (!r.affectedRows) throw bad('装备不存在', 404);
    return { id: aid };
}

async function deleteAsset(db, id) {
    const aid = toInt(id);
    if (!aid) throw bad('装备 ID 无效');
    const [r] = await db.query('DELETE FROM inv_assets WHERE id=?', [aid]);
    if (!r.affectedRows) throw bad('装备不存在', 404);
    return { id: aid };
}

/* ---------------- 装备包 ---------------- */

async function ensureKitCodeFree(db, code, exceptId) {
    if (!code) return null;
    const params = [code];
    let sql = 'SELECT id FROM inv_kits WHERE code=?';
    if (exceptId) { sql += ' AND id<>?'; params.push(exceptId); }
    const [rows] = await db.query(sql + ' LIMIT 1', params);
    if (rows.length) throw bad('装备包编号已存在：' + code);
    return code;
}

async function createKit(db, body) {
    const ownerType = KIT_OWNER_TYPES.indexOf(body.holder_type) !== -1 ? body.holder_type : '';
    if (!ownerType) throw bad('装备包只能归属于分局、单位或成员');
    const holder = await resolveHolder(db, ownerType, body.holder_id);
    const name = text(body.name, 128);
    if (!name) throw bad('请填写装备包名称');
    const code = await ensureKitCodeFree(db, text(body.code, 64) || null, 0);
    const categoryId = toInt(body.category_id);
    const [r] = await db.query(
        'INSERT INTO inv_kits (name, code, holder_type, holder_id, category_id, note) VALUES (?,?,?,?,?,?)',
        [name, code, holder.type, holder.id, categoryId > 0 ? categoryId : null, text(body.note, 255) || null]);
    return { id: r.insertId };
}

async function updateKit(db, id, body) {
    const kid = toInt(id);
    if (!kid) throw bad('装备包 ID 无效');
    const name = text(body.name, 128);
    if (!name) throw bad('请填写装备包名称');
    const code = await ensureKitCodeFree(db, text(body.code, 64) || null, kid);
    const categoryId = toInt(body.category_id);
    const [r] = await db.query(
        'UPDATE inv_kits SET name=?, code=?, category_id=?, note=? WHERE id=?',
        [name, code, categoryId > 0 ? categoryId : null, text(body.note, 255) || null, kid]);
    if (!r.affectedRows) throw bad('装备包不存在', 404);
    return { id: kid };
}

async function deleteKit(db, id) {
    const kid = toInt(id);
    if (!kid) throw bad('装备包 ID 无效');
    const [[s]] = await db.query(
        "SELECT (SELECT COUNT(*) FROM inv_stock WHERE holder_type='kit' AND holder_id=?) s, (SELECT COUNT(*) FROM inv_assets WHERE holder_type='kit' AND holder_id=?) a",
        [kid, kid]);
    if (toInt(s.s) || toInt(s.a)) throw bad('装备包内仍有物资，请先移出或删除');
    const [r] = await db.query('DELETE FROM inv_kits WHERE id=?', [kid]);
    if (!r.affectedRows) throw bad('装备包不存在', 404);
    return { id: kid };
}

/* ---------------- 移动 ---------------- */

async function moveItem(db, body, actorUserId) {
    const kind = body.kind;
    const id = toInt(body.id);
    if (!id) throw bad('物资 ID 无效');
    if (['stock', 'asset', 'kit'].indexOf(kind) === -1) throw bad('物资类型无效');

    const targetType = body.holder_type;
    const target = await resolveHolder(db, targetType, body.holder_id);
    if (kind === 'kit' && target.type === 'kit') throw bad('装备包不能移动到另一个装备包内');

    const table = kind === 'stock' ? 'inv_stock' : (kind === 'asset' ? 'inv_assets' : 'inv_kits');
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [rows] = await conn.query(
            'SELECT id, holder_type, holder_id, name, unit FROM ' + table + ' WHERE id=? FOR UPDATE', [id]);
        if (!rows.length) throw bad('物资不存在', 404);
        const item = rows[0];
        const from = item.holder_type + ':' + item.holder_id;
        await conn.query(
            `UPDATE ${table} SET holder_type=?, holder_id=?, category_id=NULL WHERE id=?`,
            [target.type, target.id, id]);
        // 装备包内部明细的归属随包移动，需要写流水说明去向
        await conn.query(
            `INSERT INTO inv_movements
               (kind, material_id, stock_id, holder_type, holder_id, name, unit, qty,
                before_qty, after_qty, source_type, source_id, reason, actor_user_id)
             VALUES ('move', NULL, ?, ?, ?, ?, ?, 0, 0, 0, 'move', ?, ?, ?)`,
            [
                kind === 'stock' ? id : null,
                target.type, target.id,
                String(item.name || '').slice(0, 128), item.unit || '个',
                id, '从 ' + from + ' 移动', actorUserId == null ? null : Number(actorUserId)
            ]);
        await conn.commit();
        return { id };
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
}

module.exports = {
    HOLDER_TYPES,
    KIT_OWNER_TYPES,
    ASSET_STATUS,
    resolveHolder,
    listHolders,
    orgOfHolder,
    holderTree,
    holderDetail,
    listStock,
    listAssets,
    listKits,
    listCategories,
    createCategory,
    deleteCategory,
    expirySettings,
    createStock,
    updateStock,
    adjustStockQuantity,
    deleteStock,
    createAsset,
    updateAsset,
    deleteAsset,
    createKit,
    updateKit,
    deleteKit,
    moveItem
};
