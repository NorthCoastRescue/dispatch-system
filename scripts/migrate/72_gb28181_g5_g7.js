/**
 * 迁移 72：GB28181 G5 录像下载、G6 通道云台能力、G7 视频报警与通知规则。
 *
 * - device_gb28181_channels：人工指定云台能力（NULL=按目录推断）
 * - device_gb28181_alarms：统一视频报警记录（去重键唯一）
 * - device_gb28181_downloads：设备录像下载任务
 * - notify_rules：新增 video 模块报警规则（默认仅站内，外部关闭）
 * - 只加不删；幂等；默认 dry-run；仅允许对 areon_test 执行 --apply
 *
 * 回滚/恢复方案：不提供自动 DROP 回滚（会丢失报警/下载历史与通知规则）；
 *   如需撤销：先停止 SIP/媒体与报警联动并备份，再由 DBA 按依赖顺序人工处理；禁止自动化 DROP 存量表。
 *
 * 用法：
 *   node scripts/migrate/72_gb28181_g5_g7.js
 *   node scripts/migrate/72_gb28181_g5_g7.js --apply --confirm-db=<库名>
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');
const safety = require('./gb28181_safety');

const APPLY = process.argv.includes('--apply');
const arg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = arg ? arg.slice('--confirm-db='.length) : '';
const VERSION = '20261213-gb28181-g5-g7';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const COLUMNS = {
    device_gb28181_channels: [
        ['ptz_capable', 'TINYINT DEFAULT NULL COMMENT "1=支持云台 0=不支持 NULL=按目录推断"']
    ]
};

const DDL = {
    device_gb28181_alarms: `
        CREATE TABLE IF NOT EXISTS device_gb28181_alarms (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            device_id INT UNSIGNED NOT NULL,
            sip_device_id VARCHAR(20) NOT NULL,
            channel_id VARCHAR(64) NOT NULL,
            alarm_time DATETIME NOT NULL,
            alarm_priority VARCHAR(8) DEFAULT NULL,
            alarm_method VARCHAR(16) DEFAULT NULL,
            alarm_type VARCHAR(64) DEFAULT NULL,
            description VARCHAR(500) DEFAULT NULL,
            alarm_status VARCHAR(16) DEFAULT NULL,
            longitude DECIMAL(10,6) DEFAULT NULL,
            latitude DECIMAL(10,6) DEFAULT NULL,
            dedupe_key VARCHAR(64) NOT NULL,
            raw_json TEXT DEFAULT NULL,
            event_id INT UNSIGNED DEFAULT NULL COMMENT '关联的 dispatch 事件 ID',
            handled_status VARCHAR(16) NOT NULL DEFAULT 'new' COMMENT 'new/linked/ignored',
            handled_by VARCHAR(64) DEFAULT NULL,
            handled_at DATETIME DEFAULT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uk_gb_alarm_dedupe (dedupe_key),
            KEY idx_gb_alarm_time (alarm_time),
            KEY idx_gb_alarm_device (device_id, channel_id),
            KEY idx_gb_alarm_event (event_id),
            KEY idx_gb_alarm_status (handled_status),
            CONSTRAINT fk_gb_alarm_device FOREIGN KEY (device_id) REFERENCES devices (id)
                ON DELETE CASCADE ON UPDATE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
          COMMENT='GB28181 视频报警记录'`,
    device_gb28181_downloads: `
        CREATE TABLE IF NOT EXISTS device_gb28181_downloads (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            user_id INT UNSIGNED NOT NULL,
            device_id INT UNSIGNED NOT NULL,
            channel_id VARCHAR(64) NOT NULL,
            session_id VARCHAR(64) NOT NULL,
            record_name VARCHAR(255) DEFAULT NULL,
            start_time DATETIME NOT NULL,
            end_time DATETIME NOT NULL,
            filename VARCHAR(255) NOT NULL,
            total_bytes BIGINT DEFAULT NULL,
            bytes BIGINT NOT NULL DEFAULT 0,
            status VARCHAR(16) NOT NULL DEFAULT 'downloading' COMMENT 'downloading/completed/cancelled/failed',
            error VARCHAR(255) DEFAULT NULL,
            finished_at DATETIME DEFAULT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_gb_dl_user (user_id, created_at),
            KEY idx_gb_dl_session (session_id),
            CONSTRAINT fk_gb_dl_device FOREIGN KEY (device_id) REFERENCES devices (id)
                ON DELETE CASCADE ON UPDATE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
          COMMENT='GB28181 录像下载任务'`
};

const RULE = {
    module: 'video',
    event_key: 'video.alarm.triggered',
    severity_min: 'info',
    internal_enabled: 1,
    external_enabled: 0,
    channel_codes: '[]',
    recipient_rule: JSON.stringify({ permission: 'device.view' }),
    priority: 100,
    quiet_hours_respect: 1
};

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

async function tableExists(conn, table) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.TABLES
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1`,
        [table]
    );
    return rows.length > 0;
}

async function columnExists(conn, table, column) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=? LIMIT 1`,
        [table, column]
    );
    return rows.length > 0;
}

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({
        host: c.host, port: c.port, user: c.user, password: c.password, database: c.database
    });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        safety.assertTarget(db.db, APPLY, confirmDb);
        if (APPLY) await safety.assertTables(conn, ['device_gb28181_channels', 'notify_rules']);

        const plan = [];
        for (const [table, ddl] of Object.entries(DDL)) {
            const exists = await tableExists(conn, table);
            plan.push({ type: 'table', name: table, action: exists ? 'EXISTS' : 'ADD' });
            if (!exists && APPLY) await conn.query(ddl);
        }
        for (const [table, columns] of Object.entries(COLUMNS)) {
            if (!(await tableExists(conn, table))) {
                plan.push({ type: 'column', table, action: 'MISSING_TABLE' });
                continue;
            }
            for (const [column, ddl] of columns) {
                const exists = await columnExists(conn, table, column);
                plan.push({ type: 'column', table, name: column, action: exists ? 'EXISTS' : 'ADD' });
                if (!exists && APPLY) {
                    await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${ddl}`);
                }
            }
        }
        if (APPLY) {
            for (const [table, columns] of Object.entries(COLUMNS)) {
                await safety.assertColumns(conn, table, columns.map((x) => x[0]));
            }
            await safety.assertColumns(conn, 'device_gb28181_alarms', [
                'id', 'device_id', 'sip_device_id', 'channel_id', 'alarm_time', 'alarm_priority',
                'alarm_method', 'alarm_type', 'description', 'alarm_status', 'longitude', 'latitude',
                'dedupe_key', 'raw_json', 'event_id', 'handled_status', 'handled_by', 'handled_at',
                'created_at', 'updated_at'
            ]);
            await safety.assertColumns(conn, 'device_gb28181_downloads', [
                'id', 'user_id', 'device_id', 'channel_id', 'session_id', 'record_name', 'start_time',
                'end_time', 'filename', 'total_bytes', 'bytes', 'status', 'error', 'finished_at',
                'created_at', 'updated_at'
            ]);
        }

        const [ruleRows] = await conn.query(
            'SELECT id FROM notify_rules WHERE module=? AND event_key=? LIMIT 1',
            [RULE.module, RULE.event_key]
        );
        const hasRule = ruleRows.length > 0;
        plan.push({ type: 'rule', name: RULE.event_key, action: hasRule ? 'EXISTS' : 'ADD' });
        if (!hasRule && APPLY) {
            await conn.query(
                `INSERT INTO notify_rules
                    (module, event_key, severity_min, internal_enabled, external_enabled,
                     channel_codes, template_code, recipient_rule, priority, quiet_hours_respect, enabled)
                 VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1)`,
                [RULE.module, RULE.event_key, RULE.severity_min, RULE.internal_enabled,
                    RULE.external_enabled, RULE.channel_codes, RULE.recipient_rule,
                    RULE.priority, RULE.quiet_hours_respect]
            );
        }

        if (APPLY) {
            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',
                    detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'GB28181 G5/G6/G7 records, capability, alarms', db.db, SHA,
                    JSON.stringify({ plan: plan.filter((p) => p.action !== 'EXISTS') })]
            );
        }

        console.log(JSON.stringify({
            mode: APPLY ? 'APPLY' : 'DRY_RUN',
            database: db.db,
            migration: VERSION,
            pending: plan.filter((p) => p.action !== 'EXISTS'),
            total: plan.length
        }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => {
    console.error('[migrate 72] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
