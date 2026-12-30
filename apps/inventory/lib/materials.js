/**
 * 物资主数据 + 库存流水（inv_materials / inv_movements）
 *
 * 表单提交、记录修改都通过本模块扣减/返还库存，禁止直接改 inv_stock 数量。
 * 所有数量变更与流水写入在同一事务内完成，失败整体回滚。
 */
'use strict';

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

/* ---------------- 物资主数据 ---------------- */

async function listMaterials(db, opts) {
    const o = opts || {};
    const q = text(o.q, 64);
    const params = [];
    let where = '';
    if (q) {
        where = 'WHERE (name LIKE ? OR spec LIKE ? OR category LIKE ?)';
        params.push('%' + q + '%', '%' + q + '%', '%' + q + '%');
    }
    if (o.enabledOnly !== false) {
        where = (where ? where + ' AND ' : 'WHERE ') + 'enabled=1';
    }
    const [rows] = await db.query(
        'SELECT id, name, spec, unit, category, enabled FROM inv_materials ' + where + ' ORDER BY name, id LIMIT 500',
        params
    );
    return rows.map((r) => ({
        id: Number(r.id),
        name: r.name,
        spec: r.spec || '',
        unit: r.unit || '个',
        category: r.category || '',
        enabled: Number(r.enabled) === 1
    }));
}

async function saveMaterial(db, body, id) {
    const name = text(body && body.name, 128);
    if (!name) throw bad('请填写物资名称');
    const spec = text(body && body.spec, 128) || null;
    const unit = text(body && body.unit, 32) || '个';
    const category = text(body && body.category, 64) || null;
    const enabled = body && body.enabled === false ? 0 : 1;
    if (id) {
        await db.query(
            'UPDATE inv_materials SET name=?, spec=?, unit=?, category=?, enabled=? WHERE id=?',
            [name, spec, unit, category, enabled, Number(id)]
        );
        return { id: Number(id) };
    }
    const [r] = await db.query(
        'INSERT INTO inv_materials (name, spec, unit, category, enabled) VALUES (?,?,?,?,?)',
        [name, spec, unit, category, enabled]
    );
    return { id: r.insertId };
}

/* ---------------- 归属库存 ---------------- */

/** 指定归属下可用于表单选择的耗材（含主数据规格） */
async function stockOptions(db, holderType, holderId) {
    const [rows] = await db.query(
        `SELECT s.id, s.material_id, s.name, s.unit, s.actual_qty,
                m.name AS material_name, m.spec, m.category
           FROM inv_stock s LEFT JOIN inv_materials m ON m.id = s.material_id
          WHERE s.holder_type=? AND s.holder_id=?
          ORDER BY s.name, s.id`,
        [holderType, holderId]
    );
    return rows.map((r) => ({
        id: Number(r.id),
        material_id: r.material_id == null ? null : Number(r.material_id),
        name: r.material_name || r.name,
        spec: r.spec || '',
        category: r.category || '',
        unit: r.unit || '个',
        available: toInt(r.actual_qty)
    }));
}

/** 表单所属单位：提交人 member -> 单位 / 站点 / 分局 */
async function holderOfUser(db, userId) {
    const [rows] = await db.query(
        `SELECT v.id AS member_id, v.name AS member_name, v.agency,
                v.agency_id, v.site_id, v.branch_id,
                a.name AS agency_name, s.branch_id AS site_branch_id
           FROM users u LEFT JOIN members v ON v.id = u.member_id
           LEFT JOIN agencies a ON a.id = v.agency_id
           LEFT JOIN sites s ON s.id = COALESCE(a.site_id, v.site_id)
          WHERE u.id=? LIMIT 1`,
        [Number(userId) || 0]
    );
    const r = rows[0] || {};
    return {
        memberId: r.member_id == null ? null : Number(r.member_id),
        agencyId: r.agency_id == null ? 0 : Number(r.agency_id),
        siteId: (r.site_id || r.site_branch_id) == null ? 0 : Number(r.site_id || r.site_branch_id),
        branchId: (r.branch_id || r.site_branch_id) == null ? 0 : Number(r.branch_id || r.site_branch_id),
        agencyName: r.agency_name || r.agency || '',
        memberName: r.member_name || ''
    };
}

/** 表单可扣减库存：分局 / 站点 / 单位 / 成员及其名下装备包合并 */
async function stockOptionsForOrg(db, org) {
    const o = org || {};
    const holders = [];
    if (o.branchId) holders.push(['branch', Number(o.branchId)]);
    if (o.siteId) holders.push(['site', Number(o.siteId)]);
    if (o.agencyId) holders.push(['agency', Number(o.agencyId)]);
    if (o.memberId) holders.push(['member', Number(o.memberId)]);
    if (!holders.length) return [];
    // 装备包挂在分局/站点/单位/成员下，库存同样属于该归属，提交表单时一并可选
    const kitWhere = holders.map(() => '(holder_type=? AND holder_id=?)').join(' OR ');
    const kitParams = [];
    holders.forEach(([t, id]) => kitParams.push(t, id));
    const [kits] = await db.query(`SELECT id FROM inv_kits WHERE ${kitWhere}`, kitParams);
    kits.forEach((k) => holders.push(['kit', Number(k.id)]));
    const where = holders.map(() => '(s.holder_type=? AND s.holder_id=?)').join(' OR ');
    const params = [];
    holders.forEach(([t, id]) => params.push(t, id));
    const [rows] = await db.query(
        `SELECT s.id, s.material_id, s.name, s.unit, s.actual_qty, s.holder_type, s.holder_id,
                m.name AS material_name, m.spec, m.category
           FROM inv_stock s LEFT JOIN inv_materials m ON m.id = s.material_id
          WHERE ${where}
          ORDER BY s.name, s.id`,
        params
    );
    return rows.map((r) => ({
        id: Number(r.id),
        material_id: r.material_id == null ? null : Number(r.material_id),
        name: r.material_name || r.name,
        spec: r.spec || '',
        category: r.category || '',
        unit: r.unit || '个',
        available: toInt(r.actual_qty),
        holder_type: r.holder_type,
        holder_id: Number(r.holder_id)
    }));
}

async function listMovements(db, opts) {
    const o = opts || {};
    const limit = Math.max(1, Math.min(200, toInt(o.limit) || 50));
    const where = [];
    const params = [];
    if (o.sourceType) { where.push('source_type=?'); params.push(String(o.sourceType)); }
    if (o.sourceId) { where.push('source_id=?'); params.push(Number(o.sourceId)); }
    if (o.holderType) { where.push('holder_type=?'); params.push(String(o.holderType)); }
    if (o.holderId) { where.push('holder_id=?'); params.push(Number(o.holderId)); }
    const [rows] = await db.query(
        `SELECT id, kind, material_id, stock_id, holder_type, holder_id, name, unit, qty,
                before_qty, after_qty, source_type, source_id, reason, actor_user_id, created_at
           FROM inv_movements ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY id DESC LIMIT ?`,
        [...params, limit]
    );
    return rows.map((r) => ({
        id: Number(r.id),
        kind: r.kind,
        material_id: r.material_id == null ? null : Number(r.material_id),
        stock_id: r.stock_id == null ? null : Number(r.stock_id),
        holder_type: r.holder_type,
        holder_id: Number(r.holder_id),
        name: r.name,
        unit: r.unit,
        qty: Number(r.qty),
        before_qty: Number(r.before_qty),
        after_qty: Number(r.after_qty),
        source_type: r.source_type || '',
        source_id: r.source_id == null ? null : Number(r.source_id),
        reason: r.reason || '',
        actor_user_id: r.actor_user_id == null ? null : Number(r.actor_user_id),
        created_at: r.created_at
    }));
}

/** 某来源（表单提交）已扣减的数量：stockId -> qty */
async function consumedBySource(conn, sourceType, sourceId) {
    // 用前后数量差反推净值，兼容历史数据中 qty 存绝对值的情况
    const [rows] = await conn.query(
        `SELECT stock_id, SUM(before_qty - after_qty) AS qty
           FROM inv_movements
          WHERE source_type=? AND source_id=? AND stock_id IS NOT NULL
            AND kind IN ('consume','return')
          GROUP BY stock_id`,
        [String(sourceType), Number(sourceId)]
    );
    const map = new Map();
    rows.forEach((r) => map.set(Number(r.stock_id), toInt(r.qty)));
    return map;
}

/**
 * 按目标数量校正某来源的库存：新增消耗 / 返还差额。
 * items: [{ stockId, qty }]，qty 为本次提交的最终数量（0 表示不消耗）。
 */
async function reconcile(db, opts) {
    const o = opts || {};
    const sourceType = String(o.sourceType || 'form');
    const sourceId = Number(o.sourceId) || 0;
    if (!sourceId) throw bad('缺少业务来源 ID');
    const items = (Array.isArray(o.items) ? o.items : [])
        .map((it) => ({ stockId: toInt(it.stockId), qty: Math.max(0, toInt(it.qty)) }))
        .filter((it) => it.stockId > 0);
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const previous = await consumedBySource(conn, sourceType, sourceId);
        const ids = new Set([...previous.keys(), ...items.map((i) => i.stockId)]);
        const movements = [];
        for (const stockId of ids) {
            const want = items.filter((i) => i.stockId === stockId).reduce((a, i) => a + i.qty, 0);
            const had = previous.get(stockId) || 0;
            const delta = want - had;
            if (!delta) continue;
            const [rows] = await conn.query(
                `SELECT s.id, s.name, s.unit, s.actual_qty, s.material_id, s.holder_type, s.holder_id
                   FROM inv_stock s WHERE s.id=? FOR UPDATE`,
                [stockId]
            );
            if (!rows.length) throw bad('物资不存在或已删除（ID ' + stockId + '）', 404);
            const row = rows[0];
            const before = toInt(row.actual_qty);
            const after = before - delta;
            if (after < 0) {
                throw bad('库存不足：' + row.name + '（可用 ' + before + '，需要 ' + (delta + before) + '）', 409);
            }
            await conn.query('UPDATE inv_stock SET actual_qty=? WHERE id=?', [after, stockId]);
            const kind = delta > 0 ? 'consume' : 'return';
            const [ins] = await conn.query(
                `INSERT INTO inv_movements
                   (kind, material_id, stock_id, holder_type, holder_id, name, unit, qty,
                    before_qty, after_qty, source_type, source_id, reason, actor_user_id)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [
                    kind, row.material_id, stockId, row.holder_type, row.holder_id,
                    row.name, row.unit || '个', after - before, before, after,
                    sourceType, sourceId, text(o.reason, 255) || null,
                    o.actorUserId == null ? null : Number(o.actorUserId)
                ]
            );
            movements.push({ id: ins.insertId, kind, stockId, name: row.name, qty: after - before, before, after });
        }
        await conn.commit();
        return movements;
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
}

module.exports = {
    listMaterials,
    saveMaterial,
    stockOptions,
    stockOptionsForOrg,
    holderOfUser,
    listMovements,
    reconcile
};
