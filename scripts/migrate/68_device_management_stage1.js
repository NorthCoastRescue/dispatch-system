/**
 * 迁移 68：设备管理阶段一（统一设备档案）
 *
 * - devices 增加组织/生命周期/操作者/共享标记字段
 * - 新增 device_tombstones、device_external_revocations
 * - 回填 devices.branch_id（仅来自 device_config，未知保持 NULL）
 * - 只加不删；幂等；默认只做 dry-run
 *
 * 用法：
 *   node scripts/migrate/68_device_management_stage1.js
 *   node scripts/migrate/68_device_management_stage1.js --apply --confirm-db=<库名>
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const APPLY = process.argv.includes('--apply');
const arg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = arg ? arg.slice('--confirm-db='.length) : '';
const VERSION = '20261212-device-management-stage1';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const COLUMNS = [
    ['branch_id', 'int unsigned DEFAULT NULL COMMENT "组织归属：分局 branches.id"'],
    ['site_id', 'int unsigned DEFAULT NULL COMMENT "组织归属：站点 sites.id"'],
    ['agency_id', 'int unsigned DEFAULT NULL COMMENT "组织归属：单位 agencies.id"'],
    ['is_shared', 'tinyint NOT NULL DEFAULT 0 COMMENT "1=共享基础设施设备，仅系统级管理员可维护"'],
    ['enabled_at', 'datetime DEFAULT NULL'],
    ['disabled_at', 'datetime DEFAULT NULL'],
    ['retired_at', 'datetime DEFAULT NULL'],
    ['created_by', 'varchar(64) DEFAULT NULL'],
    ['updated_by', 'varchar(64) DEFAULT NULL']
];

const INDEXES = [
    ['idx_devices_org', '(`branch_id`,`site_id`,`agency_id`)'],
    ['idx_devices_shared', '(`is_shared`,`status`)']
];

const FKS = [
    ['fk_devices_branch', 'branch_id', 'branches', 'id'],
    ['fk_devices_site', 'site_id', 'sites', 'id'],
    ['fk_devices_agency', 'agency_id', 'agencies', 'id']
];

function cfg() {
    const e = dotenv.parse(fs.readFileSync(path.join(__dirname, '..', '..', '.env')));
    return {
        host: process.env.AREON_DB_HOST || e.DB_HOST,
        port: Number(process.env.AREON_DB_PORT || e.DB_PORT || 3306),
        user: process.env.AREON_DB_USER || e.MIGRATE_DB_USER || e.DB_USER,
        password: process.env.AREON_DB_PASSWORD !== undefined
            ? process.env.AREON_DB_PASSWORD
            : (e.MIGRATE_DB_PASSWORD || e.DB_PASSWORD),
        database: process.env.AREON_DB_NAME || e.DB_NAME
    };
}

async function columnExists(conn, table, column) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=? LIMIT 1`,
        [table, column]
    );
    return rows.length > 0;
}

async function indexExists(conn, table, name) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? LIMIT 1`,
        [table, name]
    );
    return rows.length > 0;
}

async function constraintExists(conn, table, name) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
          WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=? LIMIT 1`,
        [table, name]
    );
    return rows.length > 0;
}

async function tableExists(conn, table) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.TABLES
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1`,
        [table]
    );
    return rows.length > 0;
}

async function createTables(conn) {
    await conn.query(`
        CREATE TABLE IF NOT EXISTS device_tombstones (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            device_no VARCHAR(100) NOT NULL,
            name VARCHAR(255) DEFAULT NULL,
            device_type VARCHAR(32) DEFAULT NULL,
            branch_id INT UNSIGNED DEFAULT NULL,
            site_id INT UNSIGNED DEFAULT NULL,
            agency_id INT UNSIGNED DEFAULT NULL,
            deleted_by VARCHAR(64) DEFAULT NULL,
            deleted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            reason VARCHAR(255) DEFAULT NULL,
            snapshot_json JSON DEFAULT NULL,
            PRIMARY KEY (id),
            KEY idx_dt_no_time (device_no, deleted_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
          COMMENT='设备档案物理删除来源快照'
    `);
    await conn.query(`
        CREATE TABLE IF NOT EXISTS device_external_revocations (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            device_no VARCHAR(100) NOT NULL,
            provider VARCHAR(16) NOT NULL,
            credential_ref VARCHAR(255) DEFAULT NULL,
            status VARCHAR(16) NOT NULL DEFAULT 'pending',
            attempts INT NOT NULL DEFAULT 0,
            last_error VARCHAR(500) DEFAULT NULL,
            next_retry_at DATETIME DEFAULT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            resolved_by VARCHAR(64) DEFAULT NULL,
            resolved_at DATETIME DEFAULT NULL,
            PRIMARY KEY (id),
            KEY idx_der_status (status, next_retry_at),
            KEY idx_der_device (device_no, provider)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
          COMMENT='外部接入凭据撤销任务'
    `);
}

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({
        host: c.host, port: c.port, user: c.user, password: c.password, database: c.database
    });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        if (APPLY && confirmDb !== db.db) throw new Error('必须提供 --confirm-db=' + db.db);

        const plan = [];
        for (const table of ['device_tombstones', 'device_external_revocations']) {
            const exists = await tableExists(conn, table);
            plan.push({ type: 'table', name: table, action: exists ? 'EXISTS' : 'ADD' });
        }
        if (APPLY) await createTables(conn);
        for (const [name, ddl] of COLUMNS) {
            const exists = await columnExists(conn, 'devices', name);
            plan.push({ type: 'column', name, action: exists ? 'EXISTS' : 'ADD' });
            if (!exists && APPLY) await conn.query(`ALTER TABLE devices ADD COLUMN \`${name}\` ${ddl}`);
        }
        for (const [name, cols] of INDEXES) {
            const exists = await indexExists(conn, 'devices', name);
            plan.push({ type: 'index', name, action: exists ? 'EXISTS' : 'ADD' });
            if (!exists && APPLY) await conn.query(`ALTER TABLE devices ADD KEY \`${name}\` ${cols}`);
        }
        for (const [name, column, refTable, refCol] of FKS) {
            const exists = await constraintExists(conn, 'devices', name);
            plan.push({ type: 'foreign_key', name, action: exists ? 'EXISTS' : 'ADD' });
            if (!exists && APPLY) {
                await conn.query(
                    `ALTER TABLE devices ADD CONSTRAINT \`${name}\`
                     FOREIGN KEY (\`${column}\`) REFERENCES \`${refTable}\` (\`${refCol}\`)
                     ON DELETE SET NULL ON UPDATE RESTRICT`
                );
            }
        }

        const [[before]] = await conn.query('SELECT COUNT(*) AS c FROM devices');
        const [[bound]] = await conn.query(
            'SELECT COUNT(*) AS c FROM device_config WHERE branch_id IS NOT NULL'
        );

        let backfilled = 0;
        let enabledAt = 0;
        if (APPLY) {
            const [r1] = await conn.query(
                `UPDATE devices d
                   JOIN device_config c ON c.device_id = d.device_no COLLATE utf8mb4_unicode_ci
                    SET d.branch_id = c.branch_id,
                        d.updated_by = COALESCE(d.updated_by, 'migration:68')
                  WHERE d.branch_id IS NULL AND c.branch_id IS NOT NULL`
            );
            backfilled = r1.affectedRows || 0;
            const [r2] = await conn.query(
                `UPDATE devices SET enabled_at = created_at
                  WHERE enabled_at IS NULL AND status = 'enabled'`
            );
            enabledAt = r2.affectedRows || 0;
        }

        const [[after]] = await conn.query('SELECT COUNT(*) AS c FROM devices');
        if (APPLY) {
            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',
                    detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'Device management stage 1', db.db, SHA, JSON.stringify({
                    plan, before: before.c, after: after.c, backfilled, enabled_at: enabledAt
                })]
            );
        }

        console.log(JSON.stringify({
            mode: APPLY ? 'APPLY' : 'DRY_RUN',
            database: db.db,
            migration: VERSION,
            plan,
            counts: { devices_before: before.c, devices_after: after.c, config_with_branch: bound.c },
            backfilled: APPLY ? backfilled : null,
            enabled_at_filled: APPLY ? enabledAt : null
        }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => {
    console.error('[migrate 68] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
