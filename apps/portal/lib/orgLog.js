/**
 * Portal / org 库日志：系统设置、档案资质
 */
const { SECRET_SETTING_KEYS } = require('../../_shared/systemSettings');

let ensured = false;

function orgValues(value) {
    const v = value || {};
    return {
        branchId: Number(v.branchId != null ? v.branchId : v.branch_id) || 0,
        siteId: Number(v.siteId != null ? v.siteId : v.site_id) || 0,
        agencyId: Number(v.agencyId != null ? v.agencyId : v.agency_id) || 0
    };
}

async function userOrg(db, userId) {
    if (!userId) return { branchId: 0, siteId: 0, agencyId: 0 };
    const [rows] = await db.query(
        `SELECT COALESCE(m.branch_id,s.branch_id) AS branch_id,
                COALESCE(m.site_id,a.site_id) AS site_id,
                COALESCE(m.agency_id,0) AS agency_id
           FROM users u LEFT JOIN members m ON m.id=u.member_id
           LEFT JOIN agencies a ON a.id=m.agency_id
           LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
          WHERE u.id=? LIMIT 1`,
        [Number(userId) || 0]
    );
    return orgValues(rows[0]);
}

async function memberOrg(db, memberId) {
    if (!memberId) return { branchId: 0, siteId: 0, agencyId: 0 };
    const [rows] = await db.query(
        `SELECT COALESCE(m.branch_id,s.branch_id) AS branch_id,
                COALESCE(m.site_id,a.site_id) AS site_id,
                COALESCE(m.agency_id,0) AS agency_id
           FROM members m LEFT JOIN agencies a ON a.id=m.agency_id
           LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
          WHERE m.id=? LIMIT 1`,
        [Number(memberId) || 0]
    );
    return orgValues(rows[0]);
}

function toJson(val) {
    if (val == null) return null;
    if (typeof val === 'string') return val.slice(0, 12000);
    try {
        return JSON.stringify(val).slice(0, 12000);
    } catch (_) {
        return String(val).slice(0, 12000);
    }
}

/** 历史设置日志脱敏：把密钥字段值替换为 ***（新日志已在写入前脱敏） */
function scrubSecretValues(value) {
    if (Array.isArray(value)) return value.map(scrubSecretValues);
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, val] of Object.entries(value)) {
            if (SECRET_SETTING_KEYS.has(key)) {
                out[key] = String(val || '').trim() ? '***' : '';
            } else {
                out[key] = scrubSecretValues(val);
            }
        }
        return out;
    }
    return value;
}

function parseJsonValue(value) {
    if (typeof value !== 'string') return value;
    try {
        return JSON.parse(value);
    } catch (_) {
        return value;
    }
}

/** 启动时执行一次即可；幂等，已脱敏的数据不会重复写 */
async function scrubSettingsLogSecrets(db) {
    if (!db) return { updated: 0 };
    let updated = 0;
    let lastId = 0;
    try {
        for (;;) {
            const [rows] = await db.query(
                'SELECT id, before_json, after_json FROM org_settings_logs WHERE id > ? ORDER BY id ASC LIMIT 500',
                [lastId]
            );
            if (!rows.length) break;
            for (const row of rows) {
                lastId = row.id;
                const beforeRaw = parseJsonValue(row.before_json);
                const afterRaw = parseJsonValue(row.after_json);
                const before = scrubSecretValues(beforeRaw);
                const after = scrubSecretValues(afterRaw);
                if (JSON.stringify(before) === JSON.stringify(beforeRaw)
                    && JSON.stringify(after) === JSON.stringify(afterRaw)) {
                    continue;
                }
                await db.query(
                    'UPDATE org_settings_logs SET before_json = CAST(? AS JSON), after_json = CAST(? AS JSON) WHERE id = ?',
                    [
                        before == null ? null : JSON.stringify(before),
                        after == null ? null : JSON.stringify(after),
                        row.id
                    ]
                );
                updated += 1;
            }
        }
    } catch (err) {
        console.warn('[org_settings_logs] 历史密钥脱敏失败:', err.message);
    }
    return { updated };
}

async function ensureOrgLogTables(db) {
    if (require('../../_shared/schemaContract').managed()) return true;
    if (!db || ensured) return;
    const q = typeof db.query === 'function' ? db.query.bind(db) : null;
    if (!q) return;
    await q(`
        CREATE TABLE IF NOT EXISTS org_settings_logs (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          action VARCHAR(64) NOT NULL DEFAULT 'update_settings',
          actor_user_id INT NULL,
          actor_username VARCHAR(64) NULL,
          category VARCHAR(64) NULL,
          summary VARCHAR(500) NOT NULL,
          before_json JSON NULL,
          after_json JSON NULL,
          detail JSON NULL,
          ip VARCHAR(64) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY idx_osl_time (created_at),
          KEY idx_osl_actor (actor_user_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await q(`
        CREATE TABLE IF NOT EXISTS org_profile_logs (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          action VARCHAR(64) NOT NULL,
          actor_user_id INT NULL,
          actor_username VARCHAR(64) NULL,
          member_id INT NOT NULL,
          member_name VARCHAR(128) NULL,
          target_user_id INT NULL,
          entity_type VARCHAR(32) NULL,
          entity_id INT NULL,
          summary VARCHAR(500) NOT NULL,
          before_json JSON NULL,
          after_json JSON NULL,
          detail JSON NULL,
          ip VARCHAR(64) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY idx_opl_vol_time (member_id, created_at),
          KEY idx_opl_action_time (action, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    for (const table of ['org_settings_logs', 'org_profile_logs']) {
        for (const [col, def] of [
            ['device', 'VARCHAR(255) NULL'],
            ['user_agent', 'VARCHAR(512) NULL'],
            ['branch_id', 'INT UNSIGNED NULL'],
            ['site_id', 'INT UNSIGNED NULL'],
            ['agency_id', 'INT UNSIGNED NULL']
        ]) {
            try {
                await q(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
            } catch (err) {
                if (!err || err.code !== 'ER_DUP_FIELDNAME') throw err;
            }
        }
    }
    ensured = true;
}

async function writeSettingsLog(db, entry = {}) {
    if (!db) return;
    try {
        await ensureOrgLogTables(db);
        const org = entry.branchId != null || entry.branch_id != null
            ? orgValues(entry) : await userOrg(db, entry.actorUserId);
        await db.query(
            `INSERT INTO org_settings_logs
             (action, actor_user_id, actor_username, category, summary, before_json, after_json, detail, ip, device,
              user_agent, branch_id, site_id, agency_id)
             VALUES (?, ?, ?, ?, ?, CAST(? AS JSON), CAST(? AS JSON), CAST(? AS JSON), ?, ?, ?, ?, ?, ?)`,
            [
                String(entry.action || 'update_settings').slice(0, 64),
                entry.actorUserId != null ? entry.actorUserId : null,
                entry.actorUsername != null ? String(entry.actorUsername).slice(0, 64) : null,
                entry.category != null ? String(entry.category).slice(0, 64) : null,
                String(entry.summary || '更新系统设置').slice(0, 500),
                toJson(entry.before),
                toJson(entry.after),
                toJson(entry.detail),
                entry.ip != null ? String(entry.ip).slice(0, 64) : null,
                entry.device != null ? String(entry.device).slice(0, 255) : null,
                entry.userAgent != null ? String(entry.userAgent).slice(0, 512) : null,
                org.branchId || null, org.siteId || null, org.agencyId || null
            ]
        );
    } catch (err) {
        console.error('[org_settings_logs]', err.message);
    }
}

async function writeProfileLog(db, entry = {}) {
    if (!db || entry.memberId == null) return;
    try {
        await ensureOrgLogTables(db);
        const org = entry.branchId != null || entry.branch_id != null
            ? orgValues(entry) : await memberOrg(db, entry.memberId);
        await db.query(
            `INSERT INTO org_profile_logs
             (action, actor_user_id, actor_username, member_id, member_name, target_user_id,
              entity_type, entity_id, summary, before_json, after_json, detail, ip, device, user_agent,
              branch_id, site_id, agency_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), CAST(? AS JSON), CAST(? AS JSON), ?, ?, ?, ?, ?, ?)`,
            [
                String(entry.action || 'update_member').slice(0, 64),
                entry.actorUserId != null ? entry.actorUserId : null,
                entry.actorUsername != null ? String(entry.actorUsername).slice(0, 64) : null,
                entry.memberId,
                entry.memberName != null ? String(entry.memberName).slice(0, 128) : null,
                entry.targetUserId != null ? entry.targetUserId : null,
                entry.entityType != null ? String(entry.entityType).slice(0, 32) : null,
                entry.entityId != null ? entry.entityId : null,
                String(entry.summary || entry.action || '档案变更').slice(0, 500),
                toJson(entry.before),
                toJson(entry.after),
                toJson(entry.detail),
                entry.ip != null ? String(entry.ip).slice(0, 64) : null,
                entry.device != null ? String(entry.device).slice(0, 255) : null,
                entry.userAgent != null ? String(entry.userAgent).slice(0, 512) : null,
                org.branchId || null, org.siteId || null, org.agencyId || null
            ]
        );
    } catch (err) {
        console.error('[org_profile_logs]', err.message);
    }
}

module.exports = {
    ensureOrgLogTables,
    writeSettingsLog,
    writeProfileLog,
    scrubSettingsLogSecrets
};
