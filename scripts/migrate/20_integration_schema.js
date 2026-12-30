/**
 * 20_integration_schema.js —— Dispatch + RTLS 整合期数据库变更（幂等）
 *
 * 约束：
 * - 只做增量变更（ADD COLUMN / CREATE TABLE IF NOT EXISTS），不删除、不改写既有业务数据；
 * - 每步先查 information_schema，已存在则跳过；
 * - 完成后写入 schema_migrations 台账（version 为主键，重复执行只更新状态）。
 *
 * 用法：node scripts/migrate/20_integration_schema.js [--dry-run]
 */
'use strict';

const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { loadLocalEnv, envGet } = require('../../apps/_shared/env');

const ROOT = path.join(__dirname, '..', '..');
const DRY_RUN = process.argv.indexOf('--dry-run') !== -1;

const rootEnv = loadLocalEnv(ROOT);
const portalEnv = loadLocalEnv(path.join(ROOT, 'apps', 'portal'));
const rtlsEnv = loadLocalEnv(path.join(ROOT, 'apps', 'rtls'));

function pick(envs, key, fallback) {
    for (const env of envs) {
        if (env && env[key] !== undefined && env[key] !== '') return env[key];
    }
    if (process.env[key] !== undefined && process.env[key] !== '') return process.env[key];
    return fallback;
}

const config = {
    host: pick([rootEnv, portalEnv], 'DB_HOST', '127.0.0.1'),
    port: Number(pick([rootEnv, portalEnv], 'DB_PORT', '3306')) || 3306,
    user: pick([rootEnv, portalEnv], 'DB_USER', ''),
    password: pick([rootEnv, portalEnv], 'DB_PASSWORD', ''),
    database: pick([rootEnv, portalEnv], 'DB_NAME', 'beian')
};

async function columnExists(conn, table, column) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
        [table, column]
    );
    return rows.length > 0;
}

async function indexExists(conn, table, index) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
        [table, index]
    );
    return rows.length > 0;
}

async function tableExists(conn, table) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
        [table]
    );
    return rows.length > 0;
}

/** KML 文件库：启用标记（室外地图只显示已启用轨迹，可同时多条） */
async function stepKmlEnabled(conn) {
    if (!(await tableExists(conn, 'indoor_kml_files'))) {
        return { skipped: true, reason: 'indoor_kml_files 尚未创建（首次使用时由 kmlFiles.ensure 建表）' };
    }
    if (await columnExists(conn, 'indoor_kml_files', 'is_enabled')) {
        return { skipped: true, reason: 'indoor_kml_files.is_enabled 已存在' };
    }
    if (DRY_RUN) return { dry_run: true, sql: 'ALTER TABLE indoor_kml_files ADD COLUMN is_enabled ...' };
    await conn.query(
        `ALTER TABLE indoor_kml_files
           ADD COLUMN is_enabled TINYINT(1) NOT NULL DEFAULT 0
           COMMENT '1=在地图上显示（可多条同时启用）'
           AFTER point_count`
    );
    if (!(await indexExists(conn, 'indoor_kml_files', 'idx_kml_enabled'))) {
        await conn.query('ALTER TABLE indoor_kml_files ADD KEY idx_kml_enabled (is_enabled)');
    }
    return { added: 'indoor_kml_files.is_enabled + idx_kml_enabled' };
}

/** 人员类型：把「临时活动人员」纳入人员库，而不是写在 GPS 备注里 */
async function stepPersonnelType(conn) {
    if (await columnExists(conn, 'volunteers', 'personnel_type')) {
        return { skipped: true, reason: 'volunteers.personnel_type 已存在' };
    }
    if (DRY_RUN) return { dry_run: true, sql: 'ALTER TABLE volunteers ADD COLUMN personnel_type ...' };
    await conn.query(
        `ALTER TABLE volunteers
           ADD COLUMN personnel_type VARCHAR(16) NOT NULL DEFAULT 'formal'
           COMMENT '人员类型：formal 正式 / temporary 临时活动 / volunteer 志愿者 / other 其他'
           AFTER agency`
    );
    return { added: 'volunteers.personnel_type' };
}

/** 人员类型 + 状态联合筛选（调度台人员列表） */
async function stepPersonnelTypeIndex(conn) {
    if (await indexExists(conn, 'volunteers', 'idx_vol_personnel_type')) {
        return { skipped: true, reason: 'idx_vol_personnel_type 已存在' };
    }
    if (DRY_RUN) return { dry_run: true, sql: 'CREATE INDEX idx_vol_personnel_type ...' };
    await conn.query('CREATE INDEX idx_vol_personnel_type ON volunteers (personnel_type, status)');
    return { added: 'idx_vol_personnel_type' };
}

/** 活动成员：人员（volunteers）与 GPS 设备纳入活动，支持领用/归还/解绑 */
async function stepActivityMembers(conn) {
    if (DRY_RUN) return { dry_run: true, sql: 'CREATE TABLE rtls_activity_members ...' };
    await conn.query(`
        CREATE TABLE IF NOT EXISTS rtls_activity_members (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            activity_id INT UNSIGNED NOT NULL COMMENT 'rtls_activities.id',
            subject_type VARCHAR(16) NOT NULL COMMENT 'volunteer=人员 / device=GPS 设备',
            subject_id VARCHAR(100) NOT NULL COMMENT 'volunteers.id 或 device_config.device_id',
            subject_label VARCHAR(128) NULL,
            joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            left_at DATETIME NULL,
            is_active TINYINT NOT NULL DEFAULT 1,
            created_by VARCHAR(64) NULL,
            released_by VARCHAR(64) NULL,
            release_reason VARCHAR(255) NULL,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uk_activity_subject (activity_id, subject_type, subject_id),
            KEY idx_member_subject (subject_type, subject_id, is_active)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
          COMMENT='活动人员与定位设备关联（不替代人员档案与设备绑定）'
    `);
    return { created: 'rtls_activity_members' };
}

const STEPS = [
    {
        version: '20261115-task1-personnel-type',
        name: 'Dispatch+RTLS integration: volunteers.personnel_type',
        scope: 'core',
        run: stepPersonnelType
    },
    {
        version: '20261115-task1-personnel-type-index',
        name: 'Dispatch+RTLS integration: volunteers personnel_type index',
        scope: 'core',
        run: stepPersonnelTypeIndex
    },
    {
        version: '20261115-task6-activity-members',
        name: 'Dispatch+RTLS integration: activity members',
        scope: 'rtls',
        run: stepActivityMembers
    },
    {
        version: '20261115-kml-enabled',
        name: 'KML library: enabled flag for outdoor tracks',
        scope: 'rtls',
        run: stepKmlEnabled
    }
];

async function record(conn, step, result) {
    const checksum = crypto.createHash('md5').update(step.version + '|' + step.name).digest('hex');
    await conn.query(
        `INSERT INTO schema_migrations (version, name, db_name, checksum, applied_by, status, detail, scope)
         VALUES (?, ?, DATABASE(), ?, 'integration-runner', 'applied', CAST(? AS JSON), ?)
         ON DUPLICATE KEY UPDATE status = VALUES(status), detail = VALUES(detail), checksum = VALUES(checksum)`,
        [step.version, step.name, checksum, JSON.stringify(result || {}), step.scope]
    );
}

async function main() {
    if (!config.user || !config.password) {
        throw new Error('缺少 DB_USER / DB_PASSWORD（请在根 .env 或环境变量中配置）');
    }
    const conn = await mysql.createConnection({
        host: config.host, port: config.port, user: config.user,
        password: config.password, database: config.database,
        multipleStatements: false
    });
    const [dbRows] = await conn.query('SELECT DATABASE() AS db');
    console.log('[schema] database =', dbRows[0] && dbRows[0].db, DRY_RUN ? '(dry-run)' : '');
    for (const step of STEPS) {
        const result = await step.run(conn);
        if (!DRY_RUN) await record(conn, step, result);
        console.log('[schema]', step.version, '→', JSON.stringify(result));
    }
    await conn.end();
    console.log('[schema] 完成');
}

main().catch((err) => {
    console.error('[schema] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
