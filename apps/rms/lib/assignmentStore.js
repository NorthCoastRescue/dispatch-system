/**
 * 事件指派（任务）落库：event_assignments
 *
 * 背景：历史上「谁被派给了哪个事件」只存在于 users.current_event_id /
 * users.pending_event_id 与 events.responder_id 三处，无法表达多人协同与改派历史。
 * 本模块在既有写日志的同一入口做双写，不改动原有字段与行为，
 * 任何失败都只记录日志，不影响业务主流程。
 */
'use strict';

/** 日志动作 → 指派状态 */
const ACTION_STATUS = {
    assign_event: 'offered',
    batch_assign_event: 'offered',
    accept_assign: 'accepted',
    arrive_scene: 'arrived',
    reject_assign: 'declined',
    unassign_event: 'cancelled',
    stop_responding: 'cancelled'
};

/** 事件级动作：影响该事件下所有未完成指派 */
const EVENT_LEVEL = {
    complete_event: 'completed'
};

function toInt(v) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
}

/**
 * 依据日志条目同步指派表（幂等）。
 * @param {object} db 组织库连接
 * @param {object} entry writeEventLog 收到的同一条 entry
 */
async function syncFromAction(db, entry) {
    if (!db || !entry) return;
    const eventId = toInt(entry.eventId);
    if (!eventId) return;
    try {
        const action = String(entry.action || '');
        const wholeEvent = EVENT_LEVEL[action];
        if (wholeEvent) {
            await db.query(
                "UPDATE event_assignments SET status = ?, updated_at = NOW() WHERE event_id = ? AND status IN ('offered','accepted','arrived')",
                [wholeEvent, eventId]
            );
            return;
        }
        const status = ACTION_STATUS[action];
        if (!status) return;
        const userId = toInt(entry.targetUserId);
        if (!userId) return;

        const assignedAt = new Date();
        const respondedAt = status === 'accepted' ? new Date() : null;
        const arrivedAt = status === 'arrived' ? new Date() : null;

        // 旧流程的指派不挂在任务上：task_id IS NULL 即为事件级指派
        const [old] = await db.query(
            'SELECT id FROM event_assignments WHERE event_id=? AND user_id=? AND task_id IS NULL LIMIT 1',
            [eventId, userId]
        );

        if (status === 'offered') {
            // 仅「派发」允许新建指派行
            if (old.length) {
                await db.query(
                    `UPDATE event_assignments
                        SET status = IF(status='completed', status, 'offered'),
                            subject_type='user', subject_id=?,
                            assigned_at = COALESCE(assigned_at, ?),
                            updated_at = NOW()
                      WHERE id = ?`,
                    [userId, assignedAt, old[0].id]
                );
            } else {
                await db.query(
                    `INSERT INTO event_assignments
                        (event_id, user_id, subject_type, subject_id, status, assigned_at, source, created_at)
                     VALUES (?, ?, 'user', ?, 'offered', ?, 'live', NOW())`,
                    [eventId, userId, userId, assignedAt]
                );
            }
            return;
        }

        if (!old.length) return; // 无记录说明该用户从未被派发，不凭空造数据

        // 其余动作只更新既有指派行
        await db.query(
            `UPDATE event_assignments
                SET status = IF(status='completed', status, ?),
                    subject_type='user', subject_id=?,
                    responded_at = COALESCE(?, responded_at),
                    arrived_at = COALESCE(?, arrived_at),
                    completed_at = IF(?='completed', COALESCE(completed_at, NOW()), completed_at),
                    updated_at = NOW()
              WHERE id = ?`,
            [status, userId, respondedAt, arrivedAt, status, old[0].id]
        );
    } catch (err) {
        console.error('[event_assignments]', err && err.message ? err.message : err);
    }
}

module.exports = { syncFromAction, ACTION_STATUS, EVENT_LEVEL };
