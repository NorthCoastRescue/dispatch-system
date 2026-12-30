/**
 * 核心组织模型：成员归属与转隶历史
 *
 * 归属规则（三选一，互斥）：
 *   - 单位归属：members.agency_id → agencies.id（站点/分局由 Unit 推导）
 *   - 直属站点：members.site_id → sites.id（分局由 Site 推导）
 *   - 直属分局：members.branch_id → branches.id
 * `members.agency` 仅为兼容旧页面的单位名称镜像，写入统一走本模块，避免与 agency_id 漂移。
 */
'use strict';

let ensured = false;

const ORG_CHANGE_TYPES = ['transfer', 'correction', 'baseline'];

async function columnExists(db, table, column) {
    const [rows] = await db.query(`SHOW COLUMNS FROM \`${table}\` LIKE ?`, [column]);
    return rows.length > 0;
}

async function addColumn(db, table, column, definition) {
    if (await columnExists(db, table, column)) return;
    await db.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
}

async function ensure(db) {
    if (require('./schemaContract').managed()) return true;
    if (!db || ensured) return true;

    await addColumn(db, 'members', 'agency_id', "INT UNSIGNED NULL COMMENT '单位归属 agencies.id' AFTER agency");
    await addColumn(db, 'members', 'site_id', "INT UNSIGNED NULL COMMENT '直属站点 sites.id（与 agency_id/branch_id 互斥）' AFTER agency_id");
    await addColumn(db, 'members', 'branch_id', "INT UNSIGNED NULL COMMENT '直属分局 branches.id（与 agency_id/site_id 互斥）' AFTER site_id");
    await db.query('ALTER TABLE members ADD KEY idx_member_agency (agency_id)').catch((err) => {
        if (!err || err.code !== 'ER_DUP_KEYNAME') throw err;
    });
    await db.query('ALTER TABLE members ADD KEY idx_member_site (site_id)').catch((err) => {
        if (!err || err.code !== 'ER_DUP_KEYNAME') throw err;
    });
    await db.query('ALTER TABLE members ADD KEY idx_member_branch (branch_id)').catch((err) => {
        if (!err || err.code !== 'ER_DUP_KEYNAME') throw err;
    });

    // 一台设备同一时刻只能有一条有效绑定：用生成列 + 唯一键保证
    if (!(await columnExists(db, 'device_bindings', 'active_device_no'))) {
        try {
            await db.query(`ALTER TABLE device_bindings
                ADD COLUMN active_device_no VARCHAR(100)
                GENERATED ALWAYS AS ((CASE WHEN ((is_active = 1) AND (valid_to IS NULL)) THEN device_id ELSE NULL END)) STORED
                COMMENT '仅当前有效绑定有值，用于唯一约束'`);
        } catch (err) {
            console.warn('[orgModel] active_device_no 生成列创建失败：', err.message);
        }
    }
    try {
        await db.query('ALTER TABLE device_bindings ADD UNIQUE KEY uk_bind_one_active (active_device_no)');
    } catch (err) {
        if (!err || err.code !== 'ER_DUP_KEYNAME') {
            console.warn('[orgModel] 设备单活绑定唯一键创建失败：', err.message);
        }
    }

    await db.query(`CREATE TABLE IF NOT EXISTS member_org_changes (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        member_id INT NOT NULL COMMENT 'members.id',
        change_type VARCHAR(16) NOT NULL DEFAULT 'transfer' COMMENT 'transfer/correction/baseline',
        from_branch_id INT UNSIGNED NULL,
        from_site_id INT UNSIGNED NULL,
        from_agency_id INT UNSIGNED NULL,
        from_agency_name VARCHAR(64) NULL,
        to_branch_id INT UNSIGNED NULL,
        to_site_id INT UNSIGNED NULL,
        to_agency_id INT UNSIGNED NULL,
        to_agency_name VARCHAR(64) NULL,
        reason VARCHAR(255) NULL,
        actor_user_id INT NULL,
        actor_username VARCHAR(64) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_moc_member_time (member_id, created_at),
        KEY idx_moc_to_org (to_branch_id, to_site_id, to_agency_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='成员组织归属变更历史'`);
    await addColumn(db, 'member_org_changes', 'from_site_id', 'INT UNSIGNED NULL AFTER from_branch_id');
    await addColumn(db, 'member_org_changes', 'to_site_id', 'INT UNSIGNED NULL AFTER to_branch_id');

    await db.query(`CREATE TABLE IF NOT EXISTS devices (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        device_no VARCHAR(100) NOT NULL COMMENT '设备统一编号（GPS 沿用 device_config.device_id）',
        name VARCHAR(255) NULL,
        device_type VARCHAR(32) NOT NULL DEFAULT 'gps' COMMENT 'gps/camera/bodycam/sensor/other',
        vendor VARCHAR(64) NULL,
        model VARCHAR(64) NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'enabled' COMMENT 'enabled/disabled/retired',
        remark VARCHAR(255) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_device_no (device_no),
        KEY idx_device_type_status (device_type, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='统一设备基础身份'`);

    await db.query(`CREATE TABLE IF NOT EXISTS device_services (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        device_id INT UNSIGNED NOT NULL COMMENT 'devices.id',
        service_type VARCHAR(32) NOT NULL COMMENT 'gps_mqtt/mqtt/rtsp/http/websocket/vendor',
        endpoint VARCHAR(255) NULL,
        config_json JSON NULL,
        enabled TINYINT NOT NULL DEFAULT 1,
        status VARCHAR(16) NOT NULL DEFAULT 'unknown' COMMENT 'unknown/online/offline',
        last_seen_at DATETIME NULL,
        last_error VARCHAR(255) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_service_device_type (device_id, service_type),
        KEY idx_service_status (status, last_seen_at),
        CONSTRAINT fk_service_device FOREIGN KEY (device_id) REFERENCES devices (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='设备接入服务（连接配置与状态，独立于设备身份）'`);

    ensured = true;
    return true;
}

async function defaultBranchId(db) {
    const [rows] = await db.query('SELECT id FROM branches ORDER BY sort_order, id LIMIT 1');
    return rows.length ? Number(rows[0].id) : null;
}

/**
 * 解析目标归属。优先级：单位 > 站点 > 分局；两者都空时落到默认分局。
 * 返回值只保留命中的一级，满足 chk_member_org_scope 的三选一约束。
 * @returns {Promise<{agencyId:number|null, siteId:number|null, branchId:number|null, agencyName:string, siteName:string}>}
 */
async function resolveTarget(db, raw) {
    const target = raw || {};
    const agencyId = parseInt(target.agencyId, 10) || null;
    const siteId = parseInt(target.siteId, 10) || null;
    const branchId = parseInt(target.branchId, 10) || null;
    if (agencyId) {
        const [rows] = await db.query(
            `SELECT a.id, a.name, s.id AS site_id, s.name AS site_name, s.branch_id
               FROM agencies a JOIN sites s ON s.id = a.site_id
              WHERE a.id = ? LIMIT 1`, [agencyId]);
        if (!rows.length) {
            const err = new Error('单位不存在');
            err.expose = true;
            throw err;
        }
        const r = rows[0];
        return {
            agencyId: Number(r.id),
            siteId: null,
            branchId: null,
            agencyName: String(r.name || ''),
            siteName: String(r.site_name || '')
        };
    }
    if (siteId) {
        const [rows] = await db.query('SELECT id, name, branch_id FROM sites WHERE id = ? LIMIT 1', [siteId]);
        if (!rows.length) {
            const err = new Error('站点不存在');
            err.expose = true;
            throw err;
        }
        const r = rows[0];
        return {
            agencyId: null,
            siteId: Number(r.id),
            branchId: null,
            agencyName: '',
            siteName: String(r.name || '')
        };
    }
    const bid = branchId || await defaultBranchId(db);
    if (!bid) {
        const err = new Error('系统尚未配置分局');
        err.expose = true;
        throw err;
    }
    const [rows] = await db.query('SELECT id FROM branches WHERE id = ? LIMIT 1', [bid]);
    if (!rows.length) {
        const err = new Error('分局不存在');
        err.expose = true;
        throw err;
    }
    return { agencyId: null, siteId: null, branchId: Number(bid), agencyName: '', siteName: '' };
}

async function currentOrg(db, memberId) {
    const [rows] = await db.query(
        `SELECT m.agency_id, m.site_id, m.branch_id, m.agency,
                a.name AS agency_name, s.name AS site_name
           FROM members m
           LEFT JOIN agencies a ON a.id = m.agency_id
           LEFT JOIN sites s ON s.id = m.site_id
          WHERE m.id = ? LIMIT 1`,
        [memberId]
    );
    if (!rows.length) return null;
    const r = rows[0];
    return {
        agencyId: r.agency_id == null ? null : Number(r.agency_id),
        siteId: r.site_id == null ? null : Number(r.site_id),
        branchId: r.branch_id == null ? null : Number(r.branch_id),
        agencyName: String(r.agency_name || r.agency || ''),
        siteName: String(r.site_name || '')
    };
}

/**
 * 写入成员归属；归属变化时追加 member_org_changes（保留历史，不覆盖）。
 * @param {object} db
 * @param {number} memberId
 * @param {{agencyId?:number|null, siteId?:number|null, branchId?:number|null}} rawTarget
 * @param {{id?:number, username?:string}} [actor]
 * @param {{reason?:string, changeType?:string}} [opts]
 */
async function setMemberOrg(db, memberId, rawTarget, actor, opts) {
    const vid = parseInt(memberId, 10);
    if (!vid) {
        const err = new Error('缺少成员 ID');
        err.expose = true;
        throw err;
    }
    const target = await resolveTarget(db, rawTarget);
    const before = await currentOrg(db, vid);
    if (!before) {
        const err = new Error('成员不存在');
        err.expose = true;
        throw err;
    }
    const changed = before.agencyId !== target.agencyId || before.siteId !== target.siteId
        || before.branchId !== target.branchId
        || String(before.agencyName || '') !== String(target.agencyName || '');
    if (!changed) return { changed: false, org: before };

    await db.query(
        'UPDATE members SET agency_id = ?, site_id = ?, branch_id = ?, agency = ? WHERE id = ?',
        [target.agencyId, target.siteId, target.branchId, target.agencyName, vid]
    );
    await logOrgChange(db, {
        memberId: vid,
        changeType: (opts && opts.changeType) || 'transfer',
        from: before,
        to: target,
        reason: opts && opts.reason,
        actor
    });
    return { changed: true, org: target };
}

async function logOrgChange(db, entry) {
    const type = ORG_CHANGE_TYPES.indexOf(entry.changeType) !== -1 ? entry.changeType : 'transfer';
    const from = entry.from || {};
    const to = entry.to || {};
    await db.query(
        `INSERT INTO member_org_changes
            (member_id, change_type, from_branch_id, from_site_id, from_agency_id, from_agency_name,
             to_branch_id, to_site_id, to_agency_id, to_agency_name, reason, actor_user_id, actor_username)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            entry.memberId, type,
            from.branchId || null, from.siteId || null, from.agencyId || null, from.agencyName || null,
            to.branchId || null, to.siteId || null, to.agencyId || null, to.agencyName || null,
            entry.reason ? String(entry.reason).slice(0, 255) : null,
            entry.actor && entry.actor.id != null ? entry.actor.id : null,
            entry.actor && entry.actor.username ? String(entry.actor.username).slice(0, 64) : null
        ]
    );
}

async function listOrgChanges(db, memberId, limit) {
    const max = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const [rows] = await db.query(
        `SELECT * FROM member_org_changes WHERE member_id = ? ORDER BY id DESC LIMIT ?`,
        [memberId, max]
    );
    return rows;
}

module.exports = {
    ensure,
    defaultBranchId,
    resolveTarget,
    currentOrg,
    setMemberOrg,
    logOrgChange,
    listOrgChanges,
    ORG_CHANGE_TYPES
};
