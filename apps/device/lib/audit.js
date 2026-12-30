/**
 * 设备域审计：沿用 device_admin_logs，不新建审计表。
 */
'use strict';

function actorName(actor) {
    return actor && actor.username ? String(actor.username).slice(0, 64) : null;
}

async function writeAudit(db, entry) {
    if (!db) return;
    const e = entry || {};
    await db.query(
        `INSERT INTO device_admin_logs
            (device_id, action, actor_user_id, actor_username, before_json, after_json, ip, device, user_agent)
         VALUES (?, ?, ?, ?, CAST(? AS JSON), CAST(? AS JSON), ?, ?, ?)`,
        [
            String(e.deviceNo || '').slice(0, 100),
            String(e.action || '').slice(0, 32),
            e.actor && e.actor.id != null ? e.actor.id : null,
            actorName(e.actor),
            e.before == null ? null : JSON.stringify(e.before),
            e.after == null ? null : JSON.stringify(e.after),
            (e.ctx && e.ctx.ip) || null,
            (e.ctx && e.ctx.device) || null,
            (e.ctx && e.ctx.userAgent) || null
        ]
    );
}

module.exports = { writeAudit };
