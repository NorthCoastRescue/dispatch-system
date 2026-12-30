/**
 * 库存与装备：归属与物资（/inventory）
 *
 * 权限：
 *   inventory.view         查看
 *   inventory.stock.manage 耗材增改删
 *   inventory.asset.manage 装备增改删
 *   inventory.kit.manage   装备包增改删
 *   inventory.move         移动物资与装备包
 * 所有写操作同时校验目标归属（分局/单位）是否在授权范围内。
 */
'use strict';

const express = require('express');
const path = require('path');
const { getOrgPool } = require('../_shared/orgDb');
const { ensureUnifiedSession } = require('../_shared/session');
const permissions = require('../_shared/permissions');
const authGuard = require('../_shared/authGuard');
const schema = require('./lib/schema');
const store = require('./lib/store');
const materials = require('./lib/materials');

const db = getOrgPool();

function requirePerm(perm) {
    return authGuard.requirePermission(perm, { json: true, denyMessage: '权限不足' });
}

function requireAnyPerm(codes, message) {
    return function requireAnyPermission(req, res, next) {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        if (!(codes || []).some((code) => permissions.hasPermission(user, code))) {
            return res.status(403).json({ success: false, message: message || '权限不足' });
        }
        next();
    };
}

function fail(res, err, fallback) {
    if (err && err.expose) return res.status(err.status || 400).json({ success: false, message: err.message });
    console.error('[inventory]', err && err.message ? err.message : err);
    return res.status(500).json({ success: false, message: fallback || '操作失败' });
}

/** 归属节点 -> 分局/站点/单位 */
async function orgOfHolder(type, id) {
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
        return orgOfHolder(rows[0].holder_type, rows[0].holder_id);
    }
    return { branchId: 0, siteId: 0, agencyId: 0 };
}

async function holderAllowed(user, code, type, id) {
    if (!user) return false;
    if (permissions.isSuperAdmin(user)) return true;
    const org = await orgOfHolder(type, id);
    return permissions.hasPermissionIn(user, code, org.branchId, org.agencyId, org.siteId);
}

/** 按授权范围裁剪归属树；返回 null 表示无权查看 */
function filterTree(tree, scopes) {
    if (scopes.all) return tree;
    const out = [];
    for (const branch of tree) {
        if (branch.orphan) continue;
        const branchScope = scopes.branches.get(Number(branch.id));
        if (!branchScope) continue;
        if (branchScope.all) {
            out.push(branch);
            continue;
        }
        const sites = [];
        for (const site of branch.sites || []) {
            const siteScope = branchScope.sites.get(Number(site.id));
            const siteAll = !!(siteScope && siteScope.all);
            const units = (site.units || []).filter((u) =>
                siteAll || (siteScope && siteScope.agencies.has(Number(u.id))) || branchScope.agencies.has(Number(u.id)));
            if (!siteAll && !units.length) continue;
            sites.push(Object.assign({}, site, {
                // 站点自身持有的装备包与直属成员仅整站点授权时可见
                kits: siteAll ? site.kits : [],
                members: siteAll ? site.members : [],
                units
            }));
        }
        if (!sites.length) continue;
        out.push(Object.assign({}, branch, { kits: [], members: [], sites }));
    }
    return out;
}

async function itemRow(table, id) {
    const [rows] = await db.query(`SELECT id, holder_type, holder_id FROM ${table} WHERE id=?`, [Number(id) || 0]);
    return rows[0] || null;
}

function createApp() {
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use(express.urlencoded({ extended: true, limit: '1mb' }));

    app.use('/api', (req, res, next) => {
        if (['GET', 'HEAD', 'OPTIONS'].indexOf(req.method) !== -1) return next();
        const origin = String(req.headers.origin || '');
        if (!origin) return next();
        try {
            if (new URL(origin).host === String(req.headers.host || '')) return next();
        } catch (_) { /* ignore */ }
        return res.status(403).json({ success: false, message: '非法请求来源' });
    });

    app.use('/api', async (req, res, next) => {
        try {
            await schema.ensure(db);
            next();
        } catch (err) {
            console.error('[inventory] schema', err.message);
            res.status(500).json({ success: false, message: '库存数据结构未就绪' });
        }
    });

    app.use(express.static(path.join(__dirname, 'public')));

    const viewOnly = requirePerm('inventory.view');
    const stockEdit = requireAnyPerm(
        ['inventory.stock.adjust', 'inventory.stock.manage'],
        '需要耗材数量调整或耗材管理权限'
    );
    const stockManage = requirePerm('inventory.stock.manage');
    const assetManage = requirePerm('inventory.asset.manage');
    const kitManage = requirePerm('inventory.kit.manage');
    const moveManage = requirePerm('inventory.move');
    const logView = requirePerm('inventory.log.view');

    app.get('/api/bootstrap', viewOnly, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const tree = filterTree(await store.holderTree(db), permissions.allowedScopes(user, 'inventory.view'));
            res.json({
                success: true,
                me: { id: user.id, username: user.username },
                perms: {
                    view: true,
                    stock: permissions.hasPermission(user, 'inventory.stock.manage'),
                    stockAdjust: permissions.hasPermission(user, 'inventory.stock.adjust'),
                    asset: permissions.hasPermission(user, 'inventory.asset.manage'),
                    kit: permissions.hasPermission(user, 'inventory.kit.manage'),
                    move: permissions.hasPermission(user, 'inventory.move'),
                    log: permissions.hasPermission(user, 'inventory.log.view')
                },
                expiry: await store.expirySettings(),
                tree
            });
        } catch (err) { fail(res, err, '读取归属树失败'); }
    });

    app.get('/api/tree', viewOnly, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            res.json({
                success: true,
                tree: filterTree(await store.holderTree(db), permissions.allowedScopes(user, 'inventory.view'))
            });
        } catch (err) { fail(res, err, '读取归属树失败'); }
    });

    app.get('/api/holder', viewOnly, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const type = String(req.query.type || '');
            const id = Number(req.query.id) || 0;
            if (!(await holderAllowed(user, 'inventory.view', type, id))) {
                return res.status(403).json({ success: false, message: '无权查看该归属' });
            }
            res.json({ success: true, ...(await store.holderDetail(db, type, id)) });
        } catch (err) { fail(res, err, '读取归属详情失败'); }
    });

    app.get('/api/holders', viewOnly, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const type = String(req.query.type || '');
            const holders = await store.listHolders(db, type);
            const allowed = [];
            for (const h of holders) {
                if (await holderAllowed(user, 'inventory.move', type, h.id)) allowed.push(h);
            }
            res.json({ success: true, holders: allowed });
        } catch (err) { fail(res, err, '读取归属列表失败'); }
    });

    /* ---------- 物资主数据与库存流水（供库存页与 Forms 共用） ---------- */

    app.get('/api/materials', viewOnly, async (req, res) => {
        try {
            res.json({
                success: true,
                materials: await materials.listMaterials(db, { q: req.query.q, enabledOnly: req.query.all !== '1' })
            });
        } catch (err) { fail(res, err, '读取物资主数据失败'); }
    });

    app.post('/api/materials', stockManage, async (req, res) => {
        try {
            res.json({ success: true, ...(await materials.saveMaterial(db, req.body || {})) });
        } catch (err) { fail(res, err, '保存物资失败'); }
    });

    app.put('/api/materials/:id', stockManage, async (req, res) => {
        try {
            res.json({ success: true, ...(await materials.saveMaterial(db, req.body || {}, req.params.id)) });
        } catch (err) { fail(res, err, '保存物资失败'); }
    });

    app.get('/api/movements', viewOnly, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const holderType = String(req.query.holder_type || '');
            const holderId = Number(req.query.holder_id) || 0;
            if (holderType && holderId && !(await holderAllowed(user, 'inventory.view', holderType, holderId))) {
                return res.status(403).json({ success: false, message: '无权查看该归属流水' });
            }
            let movements = await materials.listMovements(db, {
                holderType: holderType || undefined,
                holderId: holderId || undefined,
                sourceType: req.query.source_type || undefined,
                sourceId: Number(req.query.source_id) || undefined,
                limit: req.query.limit
            });
            // 未指定归属时，只能看到授权组织范围内的流水
            if (!holderType || !holderId) {
                const filtered = [];
                for (const row of movements) {
                    if (await holderAllowed(user, 'inventory.view', row.holder_type, row.holder_id)) filtered.push(row);
                }
                movements = filtered;
            }
            res.json({ success: true, movements });
        } catch (err) { fail(res, err, '读取库存流水失败'); }
    });

    /* ---------------- 库存日志（独立权限） ---------------- */

    app.get('/api/logs', logView, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
            let movements = await materials.listMovements(db, {
                holderType: req.query.holder_type || undefined,
                holderId: Number(req.query.holder_id) || undefined,
                sourceType: req.query.source_type || undefined,
                sourceId: Number(req.query.source_id) || undefined,
                limit: Math.min(500, limit * 4)
            });
            const filtered = [];
            for (const row of movements) {
                if (await holderAllowed(user, 'inventory.log.view', row.holder_type, row.holder_id)) filtered.push(row);
            }
            res.json({ success: true, logs: filtered.slice(0, limit) });
        } catch (err) { fail(res, err, '读取库存日志失败'); }
    });

    /* ---------- 分类（按归属 + 物资类型） ---------- */

    function categoryPerm(kind) {
        return kind === 'asset' ? 'inventory.asset.manage'
            : (kind === 'kit' ? 'inventory.kit.manage' : 'inventory.stock.manage');
    }

    app.get('/api/categories', viewOnly, async (req, res) => {
        try {
            const type = String(req.query.type || '');
            const id = Number(req.query.id) || 0;
            if (!(await holderAllowed(ensureUnifiedSession(req), 'inventory.view', type, id))) {
                return res.status(403).json({ success: false, message: '无权查看该归属分类' });
            }
            res.json({ success: true, categories: await store.listCategories(db, type, id) });
        } catch (err) { fail(res, err, '读取分类失败'); }
    });

    app.post('/api/categories', async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            if (!user) return res.status(401).json({ success: false, message: '未登录' });
            const body = req.body || {};
            const perm = categoryPerm(body.kind);
            if (!permissions.hasPermission(user, perm)) {
                return res.status(403).json({ success: false, message: '权限不足' });
            }
            if (!(await holderAllowed(user, perm, body.holder_type, body.holder_id))) {
                return res.status(403).json({ success: false, message: '无权在该归属下创建分类' });
            }
            res.json({ success: true, ...(await store.createCategory(db, body)) });
        } catch (err) { fail(res, err, '创建分类失败'); }
    });

    app.delete('/api/categories/:id', async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            if (!user) return res.status(401).json({ success: false, message: '未登录' });
            const body = req.body || {};
            const [rows] = await db.query('SELECT holder_type, holder_id, kind FROM inv_categories WHERE id=? LIMIT 1', [Number(req.params.id) || 0]);
            if (!rows.length) return res.status(404).json({ success: false, message: '分类不存在' });
            const perm = categoryPerm(rows[0].kind);
            if (!permissions.hasPermission(user, perm)) {
                return res.status(403).json({ success: false, message: '权限不足' });
            }
            if (!(await holderAllowed(user, perm, rows[0].holder_type, rows[0].holder_id))) {
                return res.status(403).json({ success: false, message: '无权删除该分类' });
            }
            res.json({
                success: true,
                ...(await store.deleteCategory(db, req.params.id, body.confirm_name, !!body.delete_items, user && user.id))
            });
        } catch (err) { fail(res, err, '删除分类失败'); }
    });

    app.post('/api/stock', stockManage, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const body = req.body || {};
            if (!(await holderAllowed(user, 'inventory.stock.manage', body.holder_type, body.holder_id))) {
                return res.status(403).json({ success: false, message: '无权在该归属下新增耗材' });
            }
            res.json({ success: true, ...(await store.createStock(db, body, user && user.id)) });
        } catch (err) { fail(res, err, '新增耗材失败'); }
    });

    app.put('/api/stock/:id', stockEdit, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const row = await itemRow('inv_stock', req.params.id);
            if (!row) return res.status(404).json({ success: false, message: '耗材不存在' });
            const canManage = permissions.hasPermission(user, 'inventory.stock.manage');
            const code = canManage ? 'inventory.stock.manage' : 'inventory.stock.adjust';
            if (!(await holderAllowed(user, code, row.holder_type, row.holder_id))) {
                return res.status(403).json({ success: false, message: '无权修改该归属下的耗材' });
            }
            const result = canManage
                ? await store.updateStock(db, req.params.id, req.body || {}, user && user.id)
                : await store.adjustStockQuantity(db, req.params.id, req.body || {}, user && user.id);
            res.json({ success: true, ...result });
        } catch (err) { fail(res, err, '保存耗材失败'); }
    });

    app.delete('/api/stock/:id', stockManage, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const row = await itemRow('inv_stock', req.params.id);
            if (!row) return res.status(404).json({ success: false, message: '耗材不存在' });
            if (!(await holderAllowed(user, 'inventory.stock.manage', row.holder_type, row.holder_id))) {
                return res.status(403).json({ success: false, message: '无权删除该归属下的耗材' });
            }
            res.json({ success: true, ...(await store.deleteStock(db, req.params.id, user && user.id)) });
        } catch (err) { fail(res, err, '删除耗材失败'); }
    });

    app.post('/api/assets', assetManage, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const body = req.body || {};
            if (!(await holderAllowed(user, 'inventory.asset.manage', body.holder_type, body.holder_id))) {
                return res.status(403).json({ success: false, message: '无权在该归属下新增装备' });
            }
            res.json({ success: true, ...(await store.createAsset(db, body)) });
        } catch (err) { fail(res, err, '新增装备失败'); }
    });

    app.put('/api/assets/:id', assetManage, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const row = await itemRow('inv_assets', req.params.id);
            if (!row) return res.status(404).json({ success: false, message: '装备不存在' });
            if (!(await holderAllowed(user, 'inventory.asset.manage', row.holder_type, row.holder_id))) {
                return res.status(403).json({ success: false, message: '无权修改该归属下的装备' });
            }
            res.json({ success: true, ...(await store.updateAsset(db, req.params.id, req.body || {})) });
        } catch (err) { fail(res, err, '保存装备失败'); }
    });

    app.delete('/api/assets/:id', assetManage, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const row = await itemRow('inv_assets', req.params.id);
            if (!row) return res.status(404).json({ success: false, message: '装备不存在' });
            if (!(await holderAllowed(user, 'inventory.asset.manage', row.holder_type, row.holder_id))) {
                return res.status(403).json({ success: false, message: '无权删除该归属下的装备' });
            }
            res.json({ success: true, ...(await store.deleteAsset(db, req.params.id)) });
        } catch (err) { fail(res, err, '删除装备失败'); }
    });

    app.post('/api/kits', kitManage, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const body = req.body || {};
            if (!(await holderAllowed(user, 'inventory.kit.manage', body.holder_type, body.holder_id))) {
                return res.status(403).json({ success: false, message: '无权在该归属下新增装备包' });
            }
            res.json({ success: true, ...(await store.createKit(db, body)) });
        } catch (err) { fail(res, err, '新增装备包失败'); }
    });

    app.put('/api/kits/:id', kitManage, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const row = await itemRow('inv_kits', req.params.id);
            if (!row) return res.status(404).json({ success: false, message: '装备包不存在' });
            if (!(await holderAllowed(user, 'inventory.kit.manage', row.holder_type, row.holder_id))) {
                return res.status(403).json({ success: false, message: '无权修改该归属下的装备包' });
            }
            res.json({ success: true, ...(await store.updateKit(db, req.params.id, req.body || {})) });
        } catch (err) { fail(res, err, '保存装备包失败'); }
    });

    app.delete('/api/kits/:id', kitManage, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const row = await itemRow('inv_kits', req.params.id);
            if (!row) return res.status(404).json({ success: false, message: '装备包不存在' });
            if (!(await holderAllowed(user, 'inventory.kit.manage', row.holder_type, row.holder_id))) {
                return res.status(403).json({ success: false, message: '无权删除该归属下的装备包' });
            }
            res.json({ success: true, ...(await store.deleteKit(db, req.params.id)) });
        } catch (err) { fail(res, err, '删除装备包失败'); }
    });

    app.post('/api/move', moveManage, async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const body = req.body || {};
            const kind = String(body.kind || '');
            const table = kind === 'stock' ? 'inv_stock' : (kind === 'asset' ? 'inv_assets' : (kind === 'kit' ? 'inv_kits' : ''));
            if (!table) return res.status(400).json({ success: false, message: '物资类型无效' });
            const row = await itemRow(table, body.id);
            if (!row) return res.status(404).json({ success: false, message: '物资不存在' });
            if (!(await holderAllowed(user, 'inventory.move', row.holder_type, row.holder_id))) {
                return res.status(403).json({ success: false, message: '无权移动该归属下的物资' });
            }
            if (!(await holderAllowed(user, 'inventory.move', body.holder_type, body.holder_id))) {
                return res.status(403).json({ success: false, message: '无权移动到该归属' });
            }
            res.json({ success: true, ...(await store.moveItem(db, body, user && user.id)) });
        } catch (err) { fail(res, err, '移动失败'); }
    });

    return app;
}

module.exports = { createApp };
