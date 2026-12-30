/**
 * 设备绑定：GPS 设备 ↔ 人员（队员）/ 单位
 *
 * 规则：
 *   - 一台设备同一时间只有一个有效绑定（is_active=1 且 valid_to 为空）。
 *   - 重新绑定 = 关闭旧绑定（写 released_at/reason）+ 新建一条，保留完整历史。
 *   - 不要求每个队员都有系统账号：subject_type='member' 指向 members.id。
 *   - 单位绑定 subject_type='unit' 指向 agencies.id（人员管理 → 单位分类）。
 *   - 解绑不删除行，只置 is_active=0。
 * 表在 org 库；审计写 rtls.device_admin_logs。
 */
'use strict';

const { getOrgPool } = require('../../_shared/orgDb');

function toInt(v) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
}

function actorName(actor) {
    return actor && actor.username ? String(actor.username).slice(0, 64) : null;
}

async function writeAudit(db, entry) {
    if (!db) return;
    try {
        await db.query(
            `INSERT INTO device_admin_logs (device_id, action, actor_user_id, actor_username, after_json, ip, device, user_agent)
             VALUES (?, ?, ?, ?, CAST(? AS JSON), ?, ?, ?)`,
            [
                String(entry.deviceId).slice(0, 100),
                String(entry.action).slice(0, 32),
                entry.actor && entry.actor.id != null ? entry.actor.id : null,
                actorName(entry.actor),
                entry.after ? JSON.stringify(entry.after) : null,
                entry.ip || null, entry.device || null, entry.userAgent || null
            ]
        );
    } catch (err) {
        console.error('[device_admin_logs]', err && err.message ? err.message : err);
    }
}

async function subjectLabel(db, type, id, fallback, orgConn) {
    const org = orgConn || getOrgPool();
    try {
        if (type === 'member' && id) {
            const [r] = await org.query('SELECT name, agency FROM members WHERE id=? LIMIT 1', [id]);
            if (r.length) return r[0].agency ? r[0].name + ' ' + r[0].agency : r[0].name;
        } else if (type === 'unit' && id) {
            const [r] = await org.query('SELECT name FROM agencies WHERE id=? LIMIT 1', [id]);
            if (r.length) return r[0].name;
        }
    } catch (err) {
        console.error('[binding subject]', err && err.message ? err.message : err);
    }
    return fallback ? String(fallback).slice(0, 128) : (type + ' #' + (id || ''));
}

async function subjectBranch(type, id, orgConn) {
    const org = orgConn || getOrgPool();
    if (!id) return null;
    if (type === 'member') {
        const [rows] = await org.query(
            `SELECT COALESCE(m.branch_id,s.branch_id) AS branch_id
               FROM members m LEFT JOIN agencies a ON a.id=m.agency_id
               LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
              WHERE m.id=? LIMIT 1`, [id]);
        return rows.length && rows[0].branch_id != null ? Number(rows[0].branch_id) : null;
    }
    if (type === 'unit') {
        const [rows] = await org.query(
            'SELECT s.branch_id FROM agencies a JOIN sites s ON s.id=a.site_id WHERE a.id=? LIMIT 1', [id]);
        return rows.length && rows[0].branch_id != null ? Number(rows[0].branch_id) : null;
    }
    return null;
}

/** 当前有效绑定（可按设备过滤） */
async function listActive(deviceId, orgConn) {
    const org = orgConn || getOrgPool();
    const params = [];
    let where = 'is_active=1 AND valid_to IS NULL';
    if (deviceId) { where += ' AND device_id=?'; params.push(String(deviceId)); }
    const [rows] = await org.query(
        'SELECT id, device_id, subject_type, subject_id, subject_label, valid_from, is_active, created_by, created_at FROM device_bindings WHERE ' + where + ' ORDER BY id DESC',
        params
    );
    return rows;
}

/** 历史（含已解除） */
async function history(deviceId, limit, orgConn) {
    const org = orgConn || getOrgPool();
    const max = Math.min(Math.max(toInt(limit) || 50, 1), 200);
    const [rows] = await org.query(
        `SELECT id, device_id, subject_type, subject_id, subject_label, valid_from, valid_to,
                is_active, created_by, reason, released_by, released_at, created_at
           FROM device_bindings WHERE device_id=? ORDER BY id DESC LIMIT ?`,
        [String(deviceId), max]
    );
    return rows;
}

/** 绑定（自动关闭同设备旧绑定） */
async function bind(db, data, actor, ctx, orgConn) {
    const org = orgConn || getOrgPool();
    const deviceId = String(data.device_id || '').trim().slice(0, 100);
    const subjectType = ['member', 'unit'].indexOf(data.subject_type) !== -1 ? data.subject_type : 'member';
    const subjectId = toInt(data.subject_id);
    if (!deviceId) { const e = new Error('缺少设备编号'); e.expose = true; throw e; }
    if (!subjectId && !data.subject_label) { const e = new Error('缺少绑定对象'); e.expose = true; throw e; }

    const [dev] = await db.query(
        'SELECT device_id FROM device_config WHERE device_id COLLATE utf8mb4_unicode_ci = ? LIMIT 1', [deviceId]);
    if (!dev.length) { const e = new Error('设备不存在，请先在设备管理里新增'); e.expose = true; throw e; }

    const label = await subjectLabel(db, subjectType, subjectId, data.subject_label, org);
    const branchId = await subjectBranch(subjectType, subjectId, org);

    // 关闭同设备的其它有效绑定
    await org.query(
        `UPDATE device_bindings SET is_active=0, valid_to=NOW(), released_at=NOW(), released_by=?, reason=?
          WHERE device_id=? AND is_active=1 AND valid_to IS NULL`,
        [actorName(actor), '重新绑定到 ' + label, deviceId]
    );

    const [r] = await org.query(
        `INSERT INTO device_bindings
            (device_id, branch_id, subject_type, subject_id, subject_label, valid_from, is_active, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, NOW(), 1, ?, NOW())`,
        [deviceId, branchId, subjectType, subjectId, label, actorName(actor)]
    );
    await db.query('UPDATE device_config SET branch_id=? WHERE device_id=?', [branchId, deviceId]).catch(() => {});

    await writeAudit(db, {
        deviceId, action: 'bind', actor,
        after: { binding_id: r.insertId, subject_type: subjectType, subject_id: subjectId, subject_label: label },
        ip: ctx && ctx.ip, device: ctx && ctx.device, userAgent: ctx && ctx.userAgent
    });
    return { id: r.insertId, device_id: deviceId, subject_type: subjectType, subject_id: subjectId, subject_label: label };
}

/** 解绑（保留历史） */
async function release(db, id, reason, actor, ctx, orgConn) {
    const org = orgConn || getOrgPool();
    const bindId = toInt(id);
    if (!bindId) { const e = new Error('缺少绑定编号'); e.expose = true; throw e; }
    const [rows] = await org.query('SELECT id, device_id, subject_label FROM device_bindings WHERE id=? LIMIT 1', [bindId]);
    if (!rows.length) { const e = new Error('绑定记录不存在'); e.expose = true; throw e; }
    if (!reason) { const e = new Error('解绑必须填写原因'); e.expose = true; throw e; }
    await org.query(
        `UPDATE device_bindings SET is_active=0, valid_to=NOW(), released_at=NOW(), released_by=?, reason=?
          WHERE id=? AND is_active=1`,
        [actorName(actor), String(reason).slice(0, 255), bindId]
    );
    await db.query(
        `UPDATE device_config d SET d.branch_id=NULL
          WHERE d.device_id=?
            AND NOT EXISTS (SELECT 1 FROM device_bindings b
                            WHERE b.device_id=d.device_id AND b.is_active=1 AND b.valid_to IS NULL)`,
        [rows[0].device_id]
    ).catch(() => {});
    await writeAudit(db, {
        deviceId: rows[0].device_id, action: 'unbind', actor,
        after: { binding_id: bindId, subject_label: rows[0].subject_label, reason: String(reason).slice(0, 255) },
        ip: ctx && ctx.ip, device: ctx && ctx.device, userAgent: ctx && ctx.userAgent
    });
    return true;
}

/** 可绑定对象（人员=members，单位=agencies） */
async function subjectOptions(type, orgConn) {
    const org = orgConn || getOrgPool();
    const t = type || 'member';
    if (t === 'member') {
        const [rows] = await org.query(
            "SELECT id, name, agency, phone FROM members WHERE status='active' ORDER BY name LIMIT 500");
        return rows.map((r) => ({ id: r.id, label: r.agency ? r.name + ' ' + r.agency : r.name, meta: r.phone || '' }));
    }
    if (t === 'unit') {
        try {
            const [rows] = await org.query('SELECT id, name FROM agencies WHERE enabled=1 ORDER BY sort_order ASC, name ASC LIMIT 200');
            return rows.map((r) => ({ id: r.id, label: r.name, meta: '' }));
        } catch (err) {
            console.error('[binding unit options]', err && err.message ? err.message : err);
            return [];
        }
    }
    return [];
}

module.exports = { listActive, history, bind, release, subjectOptions };
