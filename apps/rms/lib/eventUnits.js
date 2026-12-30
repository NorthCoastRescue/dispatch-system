/**
 * 事件单位派遣与成员响应
 *
 * 模型：
 *   event_unit_dispatches  一条单位派遣记录（单位状态独立）
 *   event_assignments      每位成员的响应记录（unit_dispatch_id 指向派遣记录；NULL 为个人直接指派）
 *
 * 快照：单位被派遣时把该单位当时的在职成员写入成员记录（姓名/单位/分局随记录保存），
 *       之后成员转隶或单位调整不会改写历史名单。
 * 状态：业务四态与库内取值映射见 MEMBER_STATUS（沿用既有 offered/accepted/arrived，避免破坏旧页面）。
 */
'use strict';

const { writeEventLog } = require('./dispatchLog');

const BUSINESS_STATUS = { pending: '待处理', active: '进行中', ended: '已结束' };

const MEMBER_STATUS = {
    dispatched: 'offered',
    responded: 'accepted',
    en_route: 'en_route',
    arrived: 'arrived'
};
const MEMBER_LABEL = {
    offered: '已派遣',
    accepted: '已响应',
    en_route: '已出发',
    arrived: '已到场',
    declined: '已拒绝',
    cancelled: '已移除',
    completed: '已完成'
};
const ACTIVE_STATUS = ['offered', 'accepted', 'en_route', 'arrived'];
const UNIT_STATUS = ['dispatched', 'responded', 'en_route', 'arrived'];
const UNIT_LABEL = { dispatched: '已派遣', responded: '已响应', en_route: '已出发', arrived: '已到场' };

let ensured = false;

function toInt(v) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
}

async function columnExists(db, table, column) {
    const [rows] = await db.query(`SHOW COLUMNS FROM \`${table}\` LIKE ?`, [column]);
    return rows.length > 0;
}

async function ensure(db) {
    if (require('../../_shared/schemaContract').managed()) return true;
    if (!db || ensured) return true;
    await db.query(`CREATE TABLE IF NOT EXISTS event_unit_dispatches (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        event_id INT NOT NULL,
        branch_id INT UNSIGNED NULL,
        site_id INT UNSIGNED NULL,
        site_name VARCHAR(64) NULL,
        agency_id INT UNSIGNED NOT NULL,
        agency_name VARCHAR(64) NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'dispatched',
        dispatched_by_user_id INT NULL,
        dispatched_by_username VARCHAR(64) NULL,
        dispatched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        released_at DATETIME NULL,
        release_reason VARCHAR(255) NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_eud_event (event_id, id),
        KEY idx_eud_agency (agency_id, dispatched_at),
        CONSTRAINT fk_eud_event FOREIGN KEY (event_id) REFERENCES events (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='事件单位派遣记录（与成员响应记录分离）'`);

    const cols = [
        ['en_route_at', 'DATETIME NULL'],
        ['member_id', 'INT NULL'],
        ['member_name', 'VARCHAR(128) NULL'],
        ['branch_id', 'INT UNSIGNED NULL'],
        ['site_id', 'INT UNSIGNED NULL'],
        ['site_name', 'VARCHAR(64) NULL'],
        ['agency_id', 'INT UNSIGNED NULL'],
        ['agency_name', 'VARCHAR(64) NULL'],
        ['unit_dispatch_id', 'BIGINT UNSIGNED NULL'],
        ['is_active', 'TINYINT NOT NULL DEFAULT 1'],
        ['removed_at', 'DATETIME NULL'],
        ['removed_by_user_id', 'INT NULL'],
        ['remove_reason', 'VARCHAR(255) NULL']
    ];
    for (const [col, def] of cols) {
        if (!(await columnExists(db, 'event_assignments', col))) {
            await db.query(`ALTER TABLE event_assignments ADD COLUMN \`${col}\` ${def}`);
        }
    }
    for (const [col, def] of [
        ['site_id', 'INT UNSIGNED NULL'],
        ['site_name', 'VARCHAR(64) NULL']
    ]) {
        if (!(await columnExists(db, 'event_unit_dispatches', col))) {
            await db.query(`ALTER TABLE event_unit_dispatches ADD COLUMN \`${col}\` ${def}`);
        }
    }
    for (const [name, def] of [
        ['idx_assign_event_active', 'event_id, is_active, status'],
        ['idx_assign_unit', 'unit_dispatch_id'],
        ['idx_assign_member', 'member_id']
    ]) {
        const [rows] = await db.query('SHOW INDEX FROM event_assignments WHERE Key_name = ?', [name]);
        if (!rows.length) await db.query(`ALTER TABLE event_assignments ADD KEY ${name} (${def})`);
    }
    ensured = true;
    return true;
}

/** 事件业务状态：待处理 / 进行中 / 已结束（派生，不新增字段） */
async function businessStatus(db, event) {
    if (!event) return BUSINESS_STATUS.pending;
    if (String(event.status) === '已完成' || ['completed', 'closed'].indexOf(String(event.lifecycle)) !== -1) {
        return BUSINESS_STATUS.ended;
    }
    const [rows] = await db.query(
        `SELECT COUNT(*) AS n FROM event_assignments
          WHERE event_id = ? AND is_active = 1 AND status IN ('offered','accepted','en_route','arrived')`,
        [event.id]
    );
    return Number(rows[0] && rows[0].n) > 0 ? BUSINESS_STATUS.active : BUSINESS_STATUS.pending;
}

async function activeMembers(db, eventId) {
    const [rows] = await db.query(
        `SELECT id, user_id, member_id, subject_type, subject_id, member_name, agency_id, agency_name,
                branch_id, site_id, site_name, unit_dispatch_id, status, is_active
           FROM event_assignments
          WHERE event_id = ? AND is_active = 1 AND status IN ('offered','accepted','en_route','arrived')`,
        [eventId]
    );
    return rows;
}

function memberDto(r) {
    return {
        id: Number(r.id),
        user_id: r.user_id == null ? null : Number(r.user_id),
        member_id: r.member_id == null ? null : Number(r.member_id),
        name: r.member_name || '',
        agency_id: r.agency_id == null ? null : Number(r.agency_id),
        agency_name: r.agency_name || '',
        branch_id: r.branch_id == null ? null : Number(r.branch_id),
        site_id: r.site_id == null ? null : Number(r.site_id),
        site_name: r.site_name || '',
        unit_dispatch_id: r.unit_dispatch_id == null ? null : Number(r.unit_dispatch_id),
        status: r.status,
        status_label: MEMBER_LABEL[r.status] || r.status,
        is_active: Number(r.is_active) === 1
    };
}

/** 单位派遣列表 + 成员（含已移除成员，便于追溯） */
async function listEventUnits(db, eventId) {
    const [units] = await db.query(
        `SELECT * FROM event_unit_dispatches WHERE event_id = ? ORDER BY id ASC`,
        [eventId]
    );
    if (!units.length) return { units: [], responders: [] };
    const [members] = await db.query(
        `SELECT * FROM event_assignments WHERE event_id = ? ORDER BY id ASC`,
        [eventId]
    );
    const byUnit = new Map();
    const responders = [];
    members.forEach((m) => {
        const dto = memberDto(m);
        if (m.unit_dispatch_id != null) {
            const key = Number(m.unit_dispatch_id);
            if (!byUnit.has(key)) byUnit.set(key, []);
            byUnit.get(key).push(dto);
        } else if (m.task_id == null) {
            responders.push(dto);
        }
    });
    return {
        units: units.map((u) => ({
            id: Number(u.id),
            agency_id: Number(u.agency_id),
            agency_name: u.agency_name,
            branch_id: u.branch_id == null ? null : Number(u.branch_id),
            site_id: u.site_id == null ? null : Number(u.site_id),
            site_name: u.site_name || '',
            status: u.status,
            status_label: UNIT_LABEL[u.status] || u.status,
            dispatched_by: u.dispatched_by_username || '',
            dispatched_at: u.dispatched_at,
            released_at: u.released_at,
            release_reason: u.release_reason || '',
            members: (byUnit.get(Number(u.id)) || []).filter((m) => m.is_active)
        })),
        responders
    };
}

async function getMemberForDispatch(db, memberId) {
    const [rows] = await db.query(
        `SELECT v.id, v.name, v.status, v.agency_id, v.site_id, v.branch_id, v.agency,
                a.name AS agency_name, a.site_id AS agency_site_id, s.branch_id AS agency_branch_id,
                s.name AS site_name,
                u.id AS user_id, u.username, u.pending_event_id, u.current_event_id, u.disabled
           FROM members v
           LEFT JOIN agencies a ON a.id = v.agency_id
           LEFT JOIN sites s ON s.id = COALESCE(a.site_id, v.site_id)
           LEFT JOIN users u ON u.member_id = v.id
          WHERE v.id = ? LIMIT 1`,
        [memberId]
    );
    return rows.length ? rows[0] : null;
}

async function alreadyActive(db, eventId, memberId, userId) {
    const [rows] = await db.query(
        `SELECT id FROM event_assignments
          WHERE event_id = ? AND is_active = 1 AND status IN ('offered','accepted','en_route','arrived')
            AND (member_id = ? OR (user_id IS NOT NULL AND user_id = ?)
                 OR (subject_type = 'member' AND subject_id = ?))
          LIMIT 1`,
        [eventId, memberId, userId || 0, memberId]
    );
    return rows.length ? Number(rows[0].id) : null;
}

async function insertMember(db, eventId, member, extra, actor) {
    const userId = member.user_id == null ? null : Number(member.user_id);
    const isUser = !!userId;
    const [r] = await db.query(
        `INSERT INTO event_assignments
            (event_id, user_id, member_id, subject_type, subject_id, member_name,
             branch_id, site_id, site_name, agency_id, agency_name, unit_dispatch_id,
             status, assigned_by_user_id, assigned_at, source, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'offered', ?, NOW(), 'live', 1, NOW())`,
        [
            eventId, userId, member.id,
            isUser ? 'user' : 'member', isUser ? userId : member.id,
            String(member.name || '').slice(0, 128),
            (extra && extra.branchId) || member.agency_branch_id || member.branch_id || null,
            (extra && extra.siteId) || member.agency_site_id || member.site_id || null,
            (extra && extra.siteName) || member.site_name || null,
            (extra && extra.agencyId) || member.agency_id || null,
            (extra && extra.agencyName) || member.agency_name || member.agency || null,
            extra && extra.unitDispatchId ? extra.unitDispatchId : null,
            actor && actor.id != null ? actor.id : null
        ]
    );
    return Number(r.insertId);
}

/**
 * 单位派遣：写入单位派遣记录，并把派遣时该单位在职成员写入成员响应记录。
 * 已在事件中的成员跳过（不重复创建有效响应）。
 */
async function dispatchAgency(db, eventId, agencyId, actor, ctx) {
    const eid = toInt(eventId);
    const aid = toInt(agencyId);
    if (!eid || !aid) { const e = new Error('缺少事件或单位'); e.expose = true; throw e; }
    const [evs] = await db.query('SELECT id, title, status FROM events WHERE id = ? LIMIT 1', [eid]);
    if (!evs.length) { const e = new Error('事件不存在'); e.expose = true; throw e; }
    if (evs[0].status === '已完成') { const e = new Error('事件已结束，不能继续派遣'); e.expose = true; throw e; }
    const [ags] = await db.query(
        `SELECT a.id, a.name, a.site_id, s.branch_id, s.name AS site_name
           FROM agencies a JOIN sites s ON s.id = a.site_id
          WHERE a.id = ? LIMIT 1`, [aid]);
    if (!ags.length) { const e = new Error('单位不存在'); e.expose = true; throw e; }
    const agency = ags[0];

    const [dup] = await db.query(
        `SELECT id FROM event_unit_dispatches
          WHERE event_id = ? AND agency_id = ? AND released_at IS NULL LIMIT 1`,
        [eid, aid]
    );
    if (dup.length) { const e = new Error('该单位已在本次事件中派遣'); e.expose = true; throw e; }

    const [r] = await db.query(
        `INSERT INTO event_unit_dispatches
            (event_id, branch_id, site_id, site_name, agency_id, agency_name, status,
             dispatched_by_user_id, dispatched_by_username, dispatched_at)
         VALUES (?, ?, ?, ?, ?, ?, 'dispatched', ?, ?, NOW())`,
        [eid, agency.branch_id || null, agency.site_id || null, agency.site_name || null, agency.id, agency.name,
            actor && actor.id != null ? actor.id : null,
            actor && actor.username ? String(actor.username).slice(0, 64) : null]
    );
    const unitDispatchId = Number(r.insertId);

    const [vols] = await db.query(
        `SELECT v.id, v.name, v.agency_id, v.site_id, v.branch_id, v.agency,
                u.id AS user_id, u.username
           FROM members v LEFT JOIN users u ON u.member_id = v.id
          WHERE v.agency_id = ? AND v.status = 'active'
          ORDER BY v.id`,
        [aid]
    );
    const added = [];
    const skipped = [];
    for (const v of vols) {
        const dupId = await alreadyActive(db, eid, v.id, v.user_id);
        if (dupId) { skipped.push({ id: v.id, name: v.name, assignment_id: dupId, reason: 'already_active' }); continue; }
        const assignmentId = await insertMember(db, eid, v, {
            unitDispatchId,
            agencyId: agency.id,
            agencyName: agency.name,
            branchId: agency.branch_id || null,
            siteId: agency.site_id || null,
            siteName: agency.site_name || null
        }, actor);
        added.push({ id: v.id, name: v.name, user_id: v.user_id || null, assignment_id: assignmentId });
        if (v.user_id) {
            await db.query(
                'UPDATE users SET pending_event_id = ? WHERE id = ? AND (pending_event_id IS NULL OR pending_event_id = ?)',
                [eid, v.user_id, eid]
            ).catch(() => {});
        }
    }

    await writeEventLog(db, {
        action: 'event_unit_dispatch',
        actorUserId: actor && actor.id != null ? actor.id : null,
        actorUsername: actor && actor.username ? actor.username : null,
        eventId: eid,
        eventTitle: evs[0].title || null,
        summary: `派遣单位「${agency.name}」：纳入 ${added.length} 人` + (skipped.length ? `（已在本事件 ${skipped.length} 人）` : ''),
        detail: {
            unit_dispatch_id: unitDispatchId,
            agency_id: agency.id,
            agency_name: agency.name,
            members: added,
            skipped
        },
        ip: ctx && ctx.ip, device: ctx && ctx.device, userAgent: ctx && ctx.userAgent
    });
    return { unit_dispatch_id: unitDispatchId, agency_id: agency.id, agency_name: agency.name, added, skipped };
}

async function getUnit(db, dispatchId) {
    const [rows] = await db.query('SELECT * FROM event_unit_dispatches WHERE id = ? LIMIT 1', [dispatchId]);
    return rows.length ? rows[0] : null;
}

/** 撤销单位派遣：单位记录标记撤销，成员记录标记移除（历史保留） */
async function releaseUnit(db, dispatchId, reason, actor, ctx) {
    const unit = await getUnit(db, dispatchId);
    if (!unit) { const e = new Error('单位派遣记录不存在'); e.expose = true; throw e; }
    if (unit.released_at) { const e = new Error('该单位派遣已撤销'); e.expose = true; throw e; }
    const text = reason ? String(reason).slice(0, 255) : null;
    await db.query(
        'UPDATE event_unit_dispatches SET released_at = NOW(), release_reason = ? WHERE id = ?',
        [text, dispatchId]
    );
    await db.query(
        `UPDATE event_assignments
            SET status = 'cancelled', is_active = 0, removed_at = NOW(),
                removed_by_user_id = ?, remove_reason = ?, updated_at = NOW()
          WHERE unit_dispatch_id = ? AND is_active = 1`,
        [actor && actor.id != null ? actor.id : null, text || '单位派遣已撤销', dispatchId]
    );
    // 成员终端的待确认/当前事件同步清空，避免遗留“仍在响应”
    await db.query(
        `UPDATE users u JOIN event_assignments a ON a.user_id = u.id AND a.unit_dispatch_id = ?
            SET u.pending_event_id = NULL
          WHERE u.pending_event_id = ?`,
        [dispatchId, unit.event_id]
    ).catch(() => {});
    await db.query(
        `UPDATE users u JOIN event_assignments a ON a.user_id = u.id AND a.unit_dispatch_id = ?
            SET u.current_event_id = NULL, u.status = 1
          WHERE u.current_event_id = ?`,
        [dispatchId, unit.event_id]
    ).catch(() => {});
    await writeEventLog(db, {
        action: 'event_unit_release',
        actorUserId: actor && actor.id != null ? actor.id : null,
        actorUsername: actor && actor.username ? actor.username : null,
        eventId: unit.event_id,
        eventTitle: null,
        summary: `撤销单位派遣「${unit.agency_name}」` + (text ? `（原因：${text}）` : ''),
        detail: { unit_dispatch_id: Number(dispatchId), agency_id: Number(unit.agency_id), reason: text },
        ip: ctx && ctx.ip, device: ctx && ctx.device, userAgent: ctx && ctx.userAgent
    });
    return true;
}

async function setUnitStatus(db, dispatchId, status, actor, ctx) {
    if (UNIT_STATUS.indexOf(status) === -1) { const e = new Error('未知单位状态'); e.expose = true; throw e; }
    const unit = await getUnit(db, dispatchId);
    if (!unit) { const e = new Error('单位派遣记录不存在'); e.expose = true; throw e; }
    if (unit.released_at) { const e = new Error('单位派遣已撤销'); e.expose = true; throw e; }
    await db.query('UPDATE event_unit_dispatches SET status = ? WHERE id = ?', [status, dispatchId]);
    await writeEventLog(db, {
        action: 'event_unit_status',
        actorUserId: actor && actor.id != null ? actor.id : null,
        actorUsername: actor && actor.username ? actor.username : null,
        eventId: unit.event_id,
        summary: `单位「${unit.agency_name}」状态调整为「${UNIT_LABEL[status]}」`,
        detail: { unit_dispatch_id: Number(dispatchId), from: unit.status, to: status },
        ip: ctx && ctx.ip, device: ctx && ctx.device, userAgent: ctx && ctx.userAgent
    });
    return true;
}

/** 单位派遣后单独增加成员 */
async function addMember(db, dispatchId, memberId, actor, ctx) {
    const unit = await getUnit(db, dispatchId);
    if (!unit) { const e = new Error('单位派遣记录不存在'); e.expose = true; throw e; }
    if (unit.released_at) { const e = new Error('单位派遣已撤销'); e.expose = true; throw e; }
    const v = await getMemberForDispatch(db, memberId);
    if (!v) { const e = new Error('成员不存在'); e.expose = true; throw e; }
    if (v.status !== 'active') { const e = new Error('成员不是在职状态'); e.expose = true; throw e; }
    const existing = await alreadyActive(db, unit.event_id, v.id, v.user_id);
    if (existing) { const e = new Error('该成员已在本次事件中'); e.expose = true; throw e; }
    const assignmentId = await insertMember(db, unit.event_id, v, {
        unitDispatchId: Number(dispatchId),
        agencyId: unit.agency_id,
        agencyName: unit.agency_name,
        branchId: unit.branch_id,
        siteId: unit.site_id,
        siteName: unit.site_name
    }, actor);
    await writeEventLog(db, {
        action: 'event_member_add',
        actorUserId: actor && actor.id != null ? actor.id : null,
        actorUsername: actor && actor.username ? actor.username : null,
        eventId: unit.event_id,
        summary: `在单位「${unit.agency_name}」派遣中增加成员：${v.name}`,
        detail: { unit_dispatch_id: Number(dispatchId), assignment_id: assignmentId, member_id: v.id },
        ip: ctx && ctx.ip, device: ctx && ctx.device, userAgent: ctx && ctx.userAgent
    });
    return { assignment_id: assignmentId };
}

/** 从单位派遣名单移除成员：不删除历史响应记录 */
async function removeMember(db, assignmentId, reason, actor, ctx) {
    const [rows] = await db.query(
        `SELECT a.*, u.username FROM event_assignments a
           LEFT JOIN users u ON u.id = a.user_id
          WHERE a.id = ? LIMIT 1`,
        [assignmentId]
    );
    if (!rows.length) { const e = new Error('成员响应记录不存在'); e.expose = true; throw e; }
    const a = rows[0];
    if (!Number(a.is_active)) { const e = new Error('该成员已不在有效名单中'); e.expose = true; throw e; }
    const text = reason ? String(reason).slice(0, 255) : null;
    await db.query(
        `UPDATE event_assignments
            SET status = 'cancelled', is_active = 0, removed_at = NOW(),
                removed_by_user_id = ?, remove_reason = ?, updated_at = NOW()
          WHERE id = ?`,
        [actor && actor.id != null ? actor.id : null, text, assignmentId]
    );
    if (a.user_id) {
        await db.query(
            'UPDATE users SET pending_event_id = NULL WHERE id = ? AND pending_event_id = ?',
            [a.user_id, a.event_id]
        ).catch(() => {});
        await db.query(
            'UPDATE users SET current_event_id = NULL, status = 1 WHERE id = ? AND current_event_id = ?',
            [a.user_id, a.event_id]
        ).catch(() => {});
    }
    await writeEventLog(db, {
        action: 'event_member_remove',
        actorUserId: actor && actor.id != null ? actor.id : null,
        actorUsername: actor && actor.username ? actor.username : null,
        targetUserId: a.user_id || null,
        targetUsername: a.member_name || a.username || null,
        eventId: a.event_id,
        summary: `移除事件成员：${a.member_name || a.username || ('#' + a.id)}` + (text ? `（原因：${text}）` : ''),
        detail: {
            assignment_id: Number(assignmentId),
            unit_dispatch_id: a.unit_dispatch_id == null ? null : Number(a.unit_dispatch_id),
            member_id: a.member_id == null ? null : Number(a.member_id),
            from_status: a.status,
            reason: text
        },
        ip: ctx && ctx.ip, device: ctx && ctx.device, userAgent: ctx && ctx.userAgent
    });
    return true;
}

/** 个人直接指派成员（不经单位） */
async function assignMemberDirect(db, eventId, memberId, actor, ctx) {
    const eid = toInt(eventId);
    const v = await getMemberForDispatch(db, memberId);
    if (!eid || !v) { const e = new Error('缺少事件或成员'); e.expose = true; throw e; }
    const [evs] = await db.query('SELECT id, title, status FROM events WHERE id = ? LIMIT 1', [eid]);
    if (!evs.length) { const e = new Error('事件不存在'); e.expose = true; throw e; }
    if (evs[0].status === '已完成') { const e = new Error('事件已结束，不能再指派'); e.expose = true; throw e; }
    const existing = await alreadyActive(db, eid, v.id, v.user_id);
    if (existing) { const e = new Error('该成员已在本次事件中'); e.expose = true; throw e; }
    const assignmentId = await insertMember(db, eid, v, null, actor);
    if (v.user_id) {
        await db.query(
            'UPDATE users SET pending_event_id = ? WHERE id = ? AND (pending_event_id IS NULL OR pending_event_id = ?)',
            [eid, v.user_id, eid]
        ).catch(() => {});
    }
    await writeEventLog(db, {
        action: 'event_member_direct',
        actorUserId: actor && actor.id != null ? actor.id : null,
        actorUsername: actor && actor.username ? actor.username : null,
        targetUserId: v.user_id || null,
        targetUsername: v.name,
        eventId: eid,
        eventTitle: evs[0].title || null,
        summary: `直接指派成员：${v.name}`,
        detail: { assignment_id: assignmentId, member_id: v.id, agency_id: v.agency_id || null },
        ip: ctx && ctx.ip, device: ctx && ctx.device, userAgent: ctx && ctx.userAgent
    });
    return { assignment_id: assignmentId };
}

function normalizeMemberStatus(status) {
    const raw = String(status || '').trim();
    if (MEMBER_STATUS[raw]) return MEMBER_STATUS[raw];
    if (ACTIVE_STATUS.indexOf(raw) !== -1) return raw;
    return null;
}

/** 单个成员响应状态 */
async function setMemberStatus(db, assignmentId, status, actor, ctx) {
    const target = normalizeMemberStatus(status);
    if (!target) { const e = new Error('未知成员状态'); e.expose = true; throw e; }
    const [rows] = await db.query('SELECT * FROM event_assignments WHERE id = ? LIMIT 1', [assignmentId]);
    if (!rows.length) { const e = new Error('成员响应记录不存在'); e.expose = true; throw e; }
    const a = rows[0];
    if (!Number(a.is_active)) { const e = new Error('该成员已不在有效名单中'); e.expose = true; throw e; }
    if (a.status === target) return true;
    const timeCol = target === 'accepted' ? 'responded_at' : (target === 'en_route' ? 'en_route_at' : (target === 'arrived' ? 'arrived_at' : null));
    const sets = ['status = ?', 'updated_at = NOW()'];
    const params = [target];
    if (timeCol) { sets.push(`${timeCol} = COALESCE(${timeCol}, NOW())`); }
    params.push(assignmentId);
    await db.query(`UPDATE event_assignments SET ${sets.join(', ')} WHERE id = ?`, params);
    await writeEventLog(db, {
        action: 'event_member_status',
        actorUserId: actor && actor.id != null ? actor.id : null,
        actorUsername: actor && actor.username ? actor.username : null,
        targetUserId: a.user_id || null,
        targetUsername: a.member_name || null,
        eventId: a.event_id,
        summary: `成员「${a.member_name || ('#' + a.id)}」状态：${MEMBER_LABEL[a.status] || a.status} → ${MEMBER_LABEL[target]}`,
        detail: { assignment_id: Number(assignmentId), from: a.status, to: target, unit_dispatch_id: a.unit_dispatch_id || null },
        ip: ctx && ctx.ip, device: ctx && ctx.device, userAgent: ctx && ctx.userAgent
    });
    return true;
}

/** 结束事件时批量调整仍然有效的成员状态（逐人记录） */
async function batchAdjustMembers(db, eventId, status, actor, ctx) {
    const target = normalizeMemberStatus(status);
    if (!target) { const e = new Error('未知成员状态'); e.expose = true; throw e; }
    const [rows] = await db.query(
        `SELECT * FROM event_assignments
          WHERE event_id = ? AND is_active = 1 AND status IN ('offered','accepted','en_route','arrived')`,
        [eventId]
    );
    const changed = [];
    for (const a of rows) {
        if (a.status === target) continue;
        const timeCol = target === 'accepted' ? 'responded_at' : (target === 'en_route' ? 'en_route_at' : (target === 'arrived' ? 'arrived_at' : null));
        const sets = ['status = ?', 'updated_at = NOW()'];
        if (timeCol) sets.push(`${timeCol} = COALESCE(${timeCol}, NOW())`);
        await db.query(`UPDATE event_assignments SET ${sets.join(', ')} WHERE id = ?`, [target, a.id]);
        changed.push({ assignment_id: Number(a.id), name: a.member_name || '', from: a.status, to: target });
        await writeEventLog(db, {
            action: 'event_member_batch_status',
            actorUserId: actor && actor.id != null ? actor.id : null,
            actorUsername: actor && actor.username ? actor.username : null,
            targetUserId: a.user_id || null,
            targetUsername: a.member_name || null,
            eventId: Number(eventId),
            summary: `结束事件批量调整：${a.member_name || ('#' + a.id)} ${MEMBER_LABEL[a.status] || a.status} → ${MEMBER_LABEL[target]}`,
            detail: { assignment_id: Number(a.id), from: a.status, to: target, batch: true },
            ip: ctx && ctx.ip, device: ctx && ctx.device, userAgent: ctx && ctx.userAgent
        });
    }
    return changed;
}

module.exports = {
    BUSINESS_STATUS,
    MEMBER_STATUS,
    MEMBER_LABEL,
    UNIT_STATUS,
    UNIT_LABEL,
    ACTIVE_STATUS,
    ensure,
    businessStatus,
    activeMembers,
    listEventUnits,
    dispatchAgency,
    releaseUnit,
    setUnitStatus,
    addMember,
    removeMember,
    assignMemberDirect,
    setMemberStatus,
    batchAdjustMembers
};
