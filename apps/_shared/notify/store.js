/**
 * notify_* 表访问层（P1）。
 * 所有 SQL 参数化；JSON 字段用 CAST(? AS JSON)；不拼接受外部输入的表名/列名。
 */
'use strict';

function jsonOf(v) {
    if (v == null) return null;
    try { return JSON.stringify(v); } catch { return null; }
}

async function insertEvent(db, ev) {
    const [exist] = await db.query('SELECT id FROM notify_events WHERE dedupe_key = ? LIMIT 1', [ev.dedupeKey]);
    if (exist.length) {
        await db.query(
            'UPDATE notify_events SET payload = CAST(? AS JSON), summary = ? WHERE id = ?',
            [jsonOf(ev.payload), ev.summary, exist[0].id]
        );
        return { id: Number(exist[0].id), inserted: false };
    }
    try {
        const [res] = await db.query(
            `INSERT INTO notify_events
               (event_key, module, subject_type, subject_id, organization_scope, severity, occurred_at,
                actor_user_id, actor_username, summary, payload, dedupe_key)
             VALUES (?, ?, ?, ?, CAST(? AS JSON), ?, ?, ?, ?, ?, CAST(? AS JSON), ?)`,
            [
                ev.eventKey, ev.module, ev.subjectType, ev.subjectId, jsonOf(ev.org),
                ev.severity, ev.occurredAt, ev.actor.userId, ev.actor.username,
                ev.summary, jsonOf(ev.payload), ev.dedupeKey
            ]
        );
        return { id: Number(res.insertId), inserted: true };
    } catch (err) {
        if (err && err.code === 'ER_DUP_ENTRY') {
            const [again] = await db.query('SELECT id FROM notify_events WHERE dedupe_key = ? LIMIT 1', [ev.dedupeKey]);
            if (again.length) return { id: Number(again[0].id), inserted: false };
        }
        throw err;
    }
}

async function getEvent(db, id) {
    const [rows] = await db.query('SELECT * FROM notify_events WHERE id = ? LIMIT 1', [Number(id)]);
    return rows[0] || null;
}

async function setEventMatch(db, id, status, ruleId) {
    await db.query(
        'UPDATE notify_events SET match_status = ?, matched_rule_id = ? WHERE id = ?',
        [status, ruleId == null ? null : Number(ruleId), Number(id)]
    );
}

async function listRules(db, module) {
    const [rows] = await db.query(
        `SELECT id, module, event_key, severity_min, internal_enabled, external_enabled,
                channel_codes, template_code, recipient_rule, priority, quiet_hours_respect, enabled
           FROM notify_rules
          WHERE module = ? AND enabled = 1
          ORDER BY priority DESC, id ASC`,
        [String(module)]
    );
    return rows;
}

async function ensureDelivery(db, d) {
    const eventId = Number(d.eventId);
    const channelCode = String(d.channelCode);
    const recipientType = String(d.recipientType);
    const recipientId = String(d.recipientId);
    const [exist] = await db.query(
        `SELECT id FROM notify_deliveries
          WHERE event_id = ? AND channel_code = ? AND recipient_type = ? AND recipient_id = ?
          LIMIT 1`,
        [eventId, channelCode, recipientType, recipientId]
    );
    if (exist.length) return { id: Number(exist[0].id), inserted: false };
    const [res] = await db.query(
        `INSERT INTO notify_deliveries
           (event_id, rule_id, channel_code, recipient_type, recipient_id, user_id, status, detail)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', CAST(? AS JSON))
         ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
        [
            eventId, d.ruleId == null ? null : Number(d.ruleId),
            channelCode, recipientType, recipientId,
            d.userId == null ? null : Number(d.userId), jsonOf(d.detail)
        ]
    );
    return { id: Number(res.insertId), inserted: true };
}

const DELIVERY_PATCH_FIELDS = new Set([
    'status', 'last_error', 'provider_msg_id', 'detail', 'next_attempt_at', 'delivered_at', 'attempt_count'
]);

async function updateDelivery(db, id, patch) {
    const sets = [];
    const params = [];
    Object.keys(patch || {}).forEach((key) => {
        if (!DELIVERY_PATCH_FIELDS.has(key)) return;
        if (key === 'detail') {
            sets.push('detail = CAST(? AS JSON)');
            params.push(jsonOf(patch[key]));
            return;
        }
        sets.push('`' + key + '` = ?');
        params.push(patch[key] == null ? null : patch[key]);
    });
    if (!sets.length) return;
    sets.push('updated_at = NOW()');
    params.push(Number(id));
    await db.query('UPDATE notify_deliveries SET ' + sets.join(', ') + ' WHERE id = ?', params);
}

async function getDelivery(db, id) {
    const [rows] = await db.query('SELECT * FROM notify_deliveries WHERE id = ? LIMIT 1', [Number(id)]);
    return rows[0] || null;
}

async function insertAttempt(db, a) {
    const [res] = await db.query(
        `INSERT INTO notify_delivery_attempts
           (delivery_id, attempt_no, started_at, finished_at, result, provider_msg_id,
            error_code, error_message, response_excerpt, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
        [
            Number(a.deliveryId), Number(a.attemptNo), a.startedAt, a.finishedAt || null, a.result,
            a.providerMsgId || null, a.errorCode || null, a.errorMessage || null,
            a.responseExcerpt || null, a.durationMs == null ? null : Number(a.durationMs)
        ]
    );
    return Number(res.insertId) || 0;
}

async function listAttempts(db, deliveryId) {
    const [rows] = await db.query(
        'SELECT * FROM notify_delivery_attempts WHERE delivery_id = ? ORDER BY attempt_no ASC, id ASC',
        [Number(deliveryId)]
    );
    return rows;
}

async function recentExternalCount(db, eventId, windowMinutes) {
    const minutes = Math.max(1, Math.min(1440, Number(windowMinutes) || 5));
    const [rows] = await db.query(
        `SELECT COUNT(*) AS n FROM notify_deliveries
          WHERE event_id = ? AND channel_code <> 'internal'
            AND created_at >= DATE_SUB(NOW(), INTERVAL ? MINUTE)`,
        [Number(eventId), minutes]
    );
    return rows[0] ? Number(rows[0].n) || 0 : 0;
}

/* ---------------- P3/P4 管理 ---------------- */

async function listAllRules(db) {
    const [rows] = await db.query(
        `SELECT id, module, event_key, severity_min, internal_enabled, external_enabled,
                channel_codes, template_code, recipient_rule, priority, quiet_hours_respect, enabled
           FROM notify_rules ORDER BY module, priority DESC, id`
    );
    return rows;
}

async function saveRule(db, input) {
    const d = input || {};
    const values = [
        String(d.module || '').slice(0, 32), String(d.event_key || '').slice(0, 64),
        ['info', 'warning', 'critical'].includes(d.severity_min) ? d.severity_min : 'info',
        d.internal_enabled ? 1 : 0, d.external_enabled ? 1 : 0,
        jsonOf(Array.isArray(d.channel_codes) ? d.channel_codes : []),
        d.template_code ? String(d.template_code).slice(0, 64) : null,
        d.recipient_rule ? jsonOf(d.recipient_rule) : null,
        Number(d.priority) || 100, d.quiet_hours_respect ? 1 : 0, d.enabled ? 1 : 0
    ];
    if (Number(d.id)) {
        await db.query(
            `UPDATE notify_rules SET module=?, event_key=?, severity_min=?, internal_enabled=?, external_enabled=?,
                    channel_codes=CAST(? AS JSON), template_code=?, recipient_rule=CAST(? AS JSON), priority=?,
                    quiet_hours_respect=?, enabled=? WHERE id=?`,
            [...values, Number(d.id)]
        );
        return Number(d.id);
    }
    const [res] = await db.query(
        `INSERT INTO notify_rules
           (module, event_key, severity_min, internal_enabled, external_enabled, channel_codes,
            template_code, recipient_rule, priority, quiet_hours_respect, enabled)
         VALUES (?, ?, ?, ?, ?, CAST(? AS JSON), ?, CAST(? AS JSON), ?, ?, ?)`,
        values
    );
    return Number(res.insertId);
}

async function deleteRule(db, id) {
    await db.query('DELETE FROM notify_rules WHERE id = ?', [Number(id)]);
}

async function listTemplates(db) {
    const [rows] = await db.query(
        `SELECT id, code, channel_code, subject, body, version, enabled
           FROM notify_templates ORDER BY code, channel_code, version DESC`
    );
    return rows;
}

function on(v) {
    return (v === true || Number(v) === 1) ? 1 : 0;
}

async function saveTemplate(db, input) {
    const d = input || {};
    const code = String(d.code || '').slice(0, 64);
    const channel = String(d.channel_code || 'internal').slice(0, 32);
    const [rows] = await db.query(
        'SELECT COALESCE(MAX(version), 0) AS v FROM notify_templates WHERE code = ? AND channel_code = ?',
        [code, channel]
    );
    const version = Number(rows[0] && rows[0].v) + 1;
    const [res] = await db.query(
        `INSERT INTO notify_templates (code, channel_code, subject, body, version, enabled)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [code, channel, String(d.subject || '').slice(0, 255), String(d.body || ''), version, on(d.enabled)]
    );
    return Number(res.insertId);
}

async function deleteTemplate(db, code, channelCode) {
    await db.query('DELETE FROM notify_templates WHERE code = ? AND channel_code = ?', [String(code), String(channelCode)]);
}

async function getTemplate(db, code, channelCode) {
    const [rows] = await db.query(
        `SELECT id, code, channel_code, subject, body, version
           FROM notify_templates
          WHERE code = ? AND channel_code = ? AND enabled = 1
          ORDER BY version DESC LIMIT 1`,
        [String(code), String(channelCode)]
    );
    return rows[0] || null;
}

async function listChannels(db) {
    const [rows] = await db.query('SELECT id, code, name, kind, enabled FROM notify_channels ORDER BY id');
    return rows;
}

async function saveChannel(db, input) {
    const d = input || {};
    await db.query(
        `INSERT INTO notify_channels (code, name, kind, enabled)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE name = VALUES(name), kind = VALUES(kind), enabled = VALUES(enabled)`,
        [String(d.code || '').slice(0, 32), String(d.name || d.code || '').slice(0, 64),
            d.kind === 'internal' ? 'internal' : 'external', on(d.enabled)]
    );
}

async function getPreference(db, userId, channelCode, module) {
    const [rows] = await db.query(
        `SELECT enabled, quiet_hours FROM notify_preferences
          WHERE user_id = ? AND channel_code = ? AND module = ? LIMIT 1`,
        [Number(userId), String(channelCode), String(module || '*')]
    );
    return rows[0] || null;
}

async function listPreferences(db, userId) {
    const [rows] = await db.query(
        'SELECT id, channel_code, module, enabled, quiet_hours FROM notify_preferences WHERE user_id = ? ORDER BY channel_code',
        [Number(userId)]
    );
    return rows;
}

async function savePreference(db, userId, input) {
    const d = input || {};
    await db.query(
        `INSERT INTO notify_preferences (user_id, channel_code, module, enabled, quiet_hours)
         VALUES (?, ?, ?, ?, CAST(? AS JSON))
         ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), quiet_hours = VALUES(quiet_hours)`,
        [Number(userId), String(d.channel_code || '').slice(0, 32), String(d.module || '*').slice(0, 32),
            on(d.enabled), d.quiet_hours ? jsonOf(d.quiet_hours) : null]
    );
}

async function listDeliveries(db, opts) {
    const o = opts || {};
    const where = [];
    const params = [];
    if (o.status) { where.push('d.status = ?'); params.push(String(o.status)); }
    if (o.channel) { where.push('d.channel_code = ?'); params.push(String(o.channel)); }
    if (o.q) { where.push('e.summary LIKE ?'); params.push('%' + String(o.q).slice(0, 64) + '%'); }
    const limit = Math.max(1, Math.min(200, Number(o.limit) || 50));
    const [rows] = await db.query(
        `SELECT d.id, d.event_id, d.channel_code, d.recipient_type, d.recipient_id, d.user_id,
                d.status, d.attempt_count, d.last_error, d.created_at, d.delivered_at,
                e.event_key, e.summary, e.match_status
           FROM notify_deliveries d
           LEFT JOIN notify_events e ON e.id = d.event_id
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY d.id DESC LIMIT ?`,
        [...params, limit]
    );
    return rows;
}

async function deliveryStats(db) {
    const [status] = await db.query(
        `SELECT status, COUNT(*) n FROM notify_deliveries
          WHERE created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR) GROUP BY status`
    );
    const [channels] = await db.query(
        `SELECT channel_code, COUNT(*) n FROM notify_deliveries
          WHERE created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR) GROUP BY channel_code`
    );
    const [unmatched] = await db.query(
        `SELECT COUNT(*) n FROM notify_events WHERE match_status = 'unmatched'
            AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)`
    );
    return {
        status,
        channels,
        unmatched: unmatched[0] ? Number(unmatched[0].n) : 0
    };
}

module.exports = {
    jsonOf,
    insertEvent,
    getEvent,
    setEventMatch,
    listRules,
    ensureDelivery,
    updateDelivery,
    getDelivery,
    insertAttempt,
    listAttempts,
    recentExternalCount,
    listAllRules,
    saveRule,
    deleteRule,
    listTemplates,
    saveTemplate,
    deleteTemplate,
    getTemplate,
    listChannels,
    saveChannel,
    getPreference,
    listPreferences,
    savePreference,
    listDeliveries,
    deliveryStats
};
