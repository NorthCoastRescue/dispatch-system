/**
 * 站内通知存储：按接收人持久化，已读状态保存在服务端（多端一致）。
 * - 只存业务事实（谁、什么类型、指向哪个事件/人员），跳转地址由调用方按接收人权限计算。
 * - dedupe_key 唯一：同一接收人同一业务对象只保留一条，重复触发只更新文案。
 */
let ensured = false;

async function ensureTable(db) {
    if (require('../../_shared/schemaContract').managed()) return true;
    if (!db || ensured) return;
    await db.query(`
        CREATE TABLE IF NOT EXISTS user_notifications (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          user_id INT NOT NULL COMMENT '接收人 users.id',
          kind VARCHAR(32) NOT NULL COMMENT 'event/emergency/arrival/accept/reject/assign/unassign/broadcast/unicast',
          level VARCHAR(16) NOT NULL DEFAULT 'info' COMMENT 'info/success/warning/error',
          category VARCHAR(32) NOT NULL DEFAULT '' COMMENT '铃铛分类',
          title VARCHAR(255) NOT NULL,
          message VARCHAR(500) NOT NULL DEFAULT '',
          event_id INT NULL,
          ref_type VARCHAR(24) NULL,
          ref_id BIGINT NULL,
          dedupe_key VARCHAR(160) NULL,
          actor_user_id INT NULL,
          read_at DATETIME NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uk_un_user_dedupe (user_id, dedupe_key),
          KEY idx_un_user_time (user_id, id),
          KEY idx_un_user_read (user_id, read_at),
          KEY idx_un_created (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    ensured = true;
}

/**
 * 批量写入通知。
 * 返回 [{ userId, id, inserted }]：inserted=false 表示命中去重键、只更新了文案。
 */
async function create(db, entries) {
    const out = [];
    for (const e of entries || []) {
        const userId = Number(e && e.userId);
        if (!userId) continue;
        try {
            const [res] = await db.query(
                `INSERT INTO user_notifications
                   (user_id, kind, level, category, title, message, event_id, ref_type, ref_id, dedupe_key, actor_user_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   id = LAST_INSERT_ID(id),
                   title = VALUES(title),
                   message = VALUES(message),
                   level = VALUES(level),
                   category = VALUES(category)`,
                [
                    userId,
                    String(e.kind || 'system').slice(0, 32),
                    String(e.level || 'info').slice(0, 16),
                    String(e.category || '').slice(0, 32),
                    String(e.title || '通知').slice(0, 255),
                    String(e.message || '').slice(0, 500),
                    e.eventId != null ? Number(e.eventId) : null,
                    e.refType ? String(e.refType).slice(0, 24) : null,
                    e.refId != null ? Number(e.refId) : null,
                    e.dedupeKey ? String(e.dedupeKey).slice(0, 160) : null,
                    e.actorUserId != null ? Number(e.actorUserId) : null
                ]
            );
            out.push({ userId, id: Number(res.insertId) || 0, inserted: res.affectedRows === 1 });
        } catch (err) {
            console.warn('[notifications] 写入失败:', err && err.message ? err.message : err);
        }
    }
    return out;
}

async function listForUser(db, userId, opts) {
    const o = opts || {};
    const limit = Math.max(1, Math.min(200, parseInt(o.limit, 10) || 50));
    const [rows] = await db.query(
        `SELECT id, kind, level, category, title, message, event_id, ref_type, ref_id,
                read_at, created_at
           FROM user_notifications
          WHERE user_id = ?
          ORDER BY id DESC
          LIMIT ?`,
        [Number(userId), limit]
    );
    return rows;
}

async function unreadCount(db, userId) {
    const [rows] = await db.query(
        'SELECT COUNT(*) AS n FROM user_notifications WHERE user_id = ? AND read_at IS NULL',
        [Number(userId)]
    );
    return rows[0] ? Number(rows[0].n) || 0 : 0;
}

async function markRead(db, userId, ids) {
    const list = (Array.isArray(ids) ? ids : []).map((id) => Number(id)).filter((id) => id > 0);
    if (!list.length) return 0;
    const [res] = await db.query(
        `UPDATE user_notifications SET read_at = NOW()
          WHERE user_id = ? AND read_at IS NULL AND id IN (${list.map(() => '?').join(',')})`,
        [Number(userId), ...list]
    );
    return Number(res.affectedRows) || 0;
}

async function markAllRead(db, userId) {
    const [res] = await db.query(
        'UPDATE user_notifications SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL',
        [Number(userId)]
    );
    return Number(res.affectedRows) || 0;
}

module.exports = {
    ensureTable,
    create,
    listForUser,
    unreadCount,
    markRead,
    markAllRead
};
