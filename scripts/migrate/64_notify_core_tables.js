/**
 * 迁移 64：统一通知核心表（P1）
 *
 * 幂等创建 notify_events / notify_rules / notify_deliveries / notify_delivery_attempts。
 * 已存在则跳过，不修改、不清空任何数据；不挂外键（与 dispatch_message_logs 一致）。
 *
 * 用法：
 *   node scripts/migrate/64_notify_core_tables.js
 *   node scripts/migrate/64_notify_core_tables.js --apply --confirm-db=<DB_NAME>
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
const VERSION = '20261209-notify-core-tables';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

function cfg() {
    const e = dotenv.parse(fs.readFileSync(path.join(__dirname, '..', '..', '.env')));
    return {
        host: e.DB_HOST,
        port: Number(e.DB_PORT || 3306),
        user: e.MIGRATE_DB_USER || e.DB_USER,
        password: e.MIGRATE_DB_PASSWORD || e.DB_PASSWORD,
        database: e.DB_NAME
    };
}

const TABLES = {
    notify_events: `
        CREATE TABLE IF NOT EXISTS notify_events (
          id bigint unsigned NOT NULL AUTO_INCREMENT,
          event_key varchar(64) NOT NULL,
          module varchar(32) NOT NULL,
          subject_type varchar(24) NOT NULL DEFAULT '',
          subject_id bigint DEFAULT NULL,
          organization_scope json DEFAULT NULL COMMENT '{branchId,siteId,agencyId}',
          severity enum('info','warning','critical') NOT NULL DEFAULT 'info',
          occurred_at datetime NOT NULL,
          actor_user_id int DEFAULT NULL,
          actor_username varchar(64) DEFAULT NULL,
          summary varchar(500) NOT NULL DEFAULT '',
          payload json DEFAULT NULL,
          dedupe_key varchar(191) NOT NULL,
          match_status enum('pending','matched','matched_default','unmatched') NOT NULL DEFAULT 'pending',
          matched_rule_id int unsigned DEFAULT NULL,
          created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uk_ne_dedupe (dedupe_key),
          KEY idx_ne_key_time (event_key, occurred_at),
          KEY idx_ne_match (match_status, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    notify_rules: `
        CREATE TABLE IF NOT EXISTS notify_rules (
          id int unsigned NOT NULL AUTO_INCREMENT,
          module varchar(32) NOT NULL,
          event_key varchar(64) NOT NULL COMMENT '支持 * 通配',
          severity_min enum('info','warning','critical') NOT NULL DEFAULT 'info',
          internal_enabled tinyint NOT NULL DEFAULT '1',
          external_enabled tinyint NOT NULL DEFAULT '0',
          channel_codes json DEFAULT NULL,
          template_code varchar(64) DEFAULT NULL,
          recipient_rule json DEFAULT NULL,
          priority int NOT NULL DEFAULT '100',
          quiet_hours_respect tinyint NOT NULL DEFAULT '1',
          enabled tinyint NOT NULL DEFAULT '1',
          created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY idx_nr_match (module, event_key, enabled, priority)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    notify_deliveries: `
        CREATE TABLE IF NOT EXISTS notify_deliveries (
          id bigint unsigned NOT NULL AUTO_INCREMENT,
          event_id bigint unsigned NOT NULL,
          rule_id int unsigned DEFAULT NULL,
          channel_code varchar(32) NOT NULL,
          recipient_type enum('user','group','endpoint','device') NOT NULL,
          recipient_id varchar(191) NOT NULL,
          user_id int DEFAULT NULL,
          status enum('pending','sending','delivered','failed','skipped','throttled') NOT NULL DEFAULT 'pending',
          attempt_count int NOT NULL DEFAULT '0',
          last_error varchar(500) DEFAULT NULL,
          provider_msg_id varchar(128) DEFAULT NULL,
          detail json DEFAULT NULL,
          next_attempt_at datetime DEFAULT NULL,
          delivered_at datetime DEFAULT NULL,
          created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uk_nd_event_channel_recipient (event_id, channel_code, recipient_type, recipient_id),
          KEY idx_nd_status_time (status, next_attempt_at),
          KEY idx_nd_user_time (user_id, created_at),
          KEY idx_nd_event (event_id),
          KEY idx_nd_recipient (recipient_type, recipient_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
          COMMENT='通知投递审计（主记录）；不挂外键'`,
    notify_delivery_attempts: `
        CREATE TABLE IF NOT EXISTS notify_delivery_attempts (
          id bigint unsigned NOT NULL AUTO_INCREMENT,
          delivery_id bigint unsigned NOT NULL,
          attempt_no tinyint unsigned NOT NULL DEFAULT '1',
          started_at datetime(3) NOT NULL,
          finished_at datetime(3) DEFAULT NULL,
          result enum('success','retryable_error','final_error','skipped','timeout') NOT NULL,
          provider_msg_id varchar(128) DEFAULT NULL,
          error_code varchar(64) DEFAULT NULL,
          error_message varchar(500) DEFAULT NULL,
          response_excerpt varchar(500) DEFAULT NULL,
          duration_ms int unsigned DEFAULT NULL,
          created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uk_nda_delivery_attempt (delivery_id, attempt_no),
          KEY idx_nda_delivery_time (delivery_id, started_at),
          KEY idx_nda_created (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
          COMMENT='每次投递尝试的不可变历史；不挂外键'`
};

async function exists(conn, table) {
    const [rows] = await conn.query(
        'SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
        [table]
    );
    return rows.length > 0;
}

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        if (APPLY && confirmDb !== db.db) throw new Error('必须提供 --confirm-db=' + db.db);
        const plan = [];
        for (const table of Object.keys(TABLES)) {
            plan.push({ table, action: (await exists(conn, table)) ? 'EXISTS' : 'CREATE TABLE' });
        }
        console.log(JSON.stringify({ mode: APPLY ? 'APPLY' : 'DRY_RUN', database: db.db, migration: VERSION, plan }, null, 2));
        if (!APPLY) return;
        for (const item of plan) {
            if (item.action !== 'CREATE TABLE') continue;
            await conn.query(TABLES[item.table]);
        }
        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
             ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
            [VERSION, 'Unified notify core tables (P1)', db.db, SHA, JSON.stringify({ plan })]
        );
        console.log(JSON.stringify({ status: 'APPLIED', created: plan.filter((p) => p.action === 'CREATE TABLE').length }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => {
    console.error('[migrate 64] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
