/**
 * 事件生命周期与到场联动（保留的最小集合）
 *
 * 任务功能已从产品中移除：任务 CRUD、任务指派接口与任务展示均不再存在。
 * 本文件仅保留事件生命周期推进与「人员到达现场」自动联动所需的函数，
 * 它们仍会读取/更新 event_assignments.task_id 与 event_tasks（历史数据兼容）。
 *
 * 不做的事：不直接发 socket，不校验页面权限（由路由层负责）。
 */
'use strict';

const lifecycle = require('./lifecycle');
const { writeEventLog } = require('./dispatchLog');

function toInt(v) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
}

async function getEvent(db, eventId) {
    const [r] = await db.query(
        'SELECT id, title, lifecycle, status, created_at, completed_at, closed_at FROM events WHERE id=? LIMIT 1', [eventId]);
    return r.length ? r[0] : null;
}

async function writeTaskLog(db, entry) {
    try {
        await writeEventLog(db, {
            action: entry.action,
            actorUserId: entry.actor && entry.actor.id != null ? entry.actor.id : null,
            actorUsername: entry.actor && entry.actor.username ? entry.actor.username : null,
            targetUserId: entry.subjectType === 'user' ? entry.subjectId : null,
            targetUsername: entry.subjectLabel || null,
            eventId: entry.eventId,
            eventTitle: entry.eventTitle || null,
            summary: entry.summary,
            detail: entry.detail,
            ip: entry.ip || null,
            device: entry.device || null,
            userAgent: entry.userAgent || null
        });
    } catch (err) {
        console.error('[task_log]', err && err.message ? err.message : err);
    }
}

/** 根据任务动作推动事件状态（只前进，不自动完成/结案） */
async function advanceEvent(db, eventId, to) {
    if (!to) return false;
    try {
        const ev = await getEvent(db, eventId);
        if (!ev) return false;
        let from = ev.lifecycle || 'pending';
        if (from === 'pending') {
            await lifecycle.advance(db, { eventId, from, to: 'accepted' }, writeEventLog);
            from = 'accepted';
        }
        if (from === 'accepted' && to !== 'accepted') {
            await lifecycle.advance(db, { eventId, from, to: 'dispatched' }, writeEventLog);
            from = 'dispatched';
        }
        await lifecycle.advance(db, { eventId, from, to }, writeEventLog);
        return true;
    } catch (err) {
        console.error('[task lifecycle]', err && err.message ? err.message : err);
        return false;
    }
}

/**
 * 执行人「到达现场」自动联动（由用户状态变更 status=4 触发）：
 *  - 该执行对象在当前事件的任务指派 → arrived，任务状态同步 arrived（不再需要手动点「到场」）
 *  - 事件生命周期前进到 arrived（不自动完成/结案）
 * 幂等：已完成/已取消的指派与任务不受影响。
 *
 * @param {object} db
 * @param {number} eventId
 * @param {object} subjects { userIds: number[], memberIds: number[] }
 * @param {object} actor { id, username }
 */
async function markArrival(db, eventId, subjects, actor) {
    const eid = toInt(eventId);
    const userIds = ((subjects && subjects.userIds) || []).map(toInt).filter(Boolean);
    const memberIds = ((subjects && subjects.memberIds) || []).map(toInt).filter(Boolean);
    const result = { assignments: 0, tasks: 0, eventAdvanced: false };
    if (!eid || (!userIds.length && !memberIds.length)) return result;
    const ev = await getEvent(db, eid);
    if (!ev || ev.status === '已完成') return result;

    const conds = [];
    const params = [eid];
    if (userIds.length) {
        conds.push("(subject_type='user' AND subject_id IN (" + userIds.map(() => '?').join(',') + '))');
        params.push(...userIds);
    }
    if (memberIds.length) {
        conds.push("(subject_type='member' AND subject_id IN (" + memberIds.map(() => '?').join(',') + '))');
        params.push(...memberIds);
    }
    const [rows] = await db.query(
        `SELECT id, task_id FROM event_assignments
          WHERE event_id = ? AND task_id IS NOT NULL
            AND status IN ('offered', 'accepted') AND (${conds.join(' OR ')})`,
        params
    );
    if (rows.length) {
        const ids = rows.map((r) => r.id);
        const [upd] = await db.query(
            `UPDATE event_assignments
                SET status='arrived', arrived_at=COALESCE(arrived_at, NOW()), updated_at=NOW()
              WHERE id IN (${ids.map(() => '?').join(',')}) AND status IN ('offered', 'accepted')`,
            ids);
        result.assignments = upd.affectedRows || 0;
    }

    const taskIds = Array.from(new Set(rows.map((r) => Number(r.task_id)).filter(Boolean)));
    if (taskIds.length) {
        const [tupd] = await db.query(
            `UPDATE event_tasks SET status='arrived', arrived_at=COALESCE(arrived_at, NOW())
              WHERE id IN (${taskIds.map(() => '?').join(',')})
                AND status IN ('pending', 'dispatched', 'accepted')`,
            taskIds);
        result.tasks = tupd.affectedRows || 0;
        if (result.tasks) {
            const [arrived] = await db.query(
                `SELECT id, task_no FROM event_tasks
                  WHERE id IN (${taskIds.map(() => '?').join(',')}) AND status='arrived'`, taskIds);
            for (const t of arrived) {
                await writeTaskLog(db, {
                    action: 'task_arrive', eventId: eid, eventTitle: ev.title, actor,
                    summary: `任务 ${t.task_no} 已到场（人员标记到达现场自动同步）`,
                    detail: { task_id: t.id, auto: true }
                });
            }
        }
    }

    result.eventAdvanced = await advanceEvent(db, eid, 'arrived');
    return result;
}

module.exports = { getEvent, advanceEvent, markArrival };
