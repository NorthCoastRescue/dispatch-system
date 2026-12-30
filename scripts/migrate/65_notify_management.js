/**
 * 迁移 65：通知规则配套表（P3/P4）
 * notify_templates / notify_channels / notify_preferences；幂等，仅新增。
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
const VERSION = '20261209-notify-management';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

function cfg() {
    const e = dotenv.parse(fs.readFileSync(path.join(__dirname, '..', '..', '.env')));
    return {
        host: e.DB_HOST, port: Number(e.DB_PORT || 3306),
        user: e.MIGRATE_DB_USER || e.DB_USER,
        password: e.MIGRATE_DB_PASSWORD || e.DB_PASSWORD,
        database: e.DB_NAME
    };
}

const TABLES = {
    notify_templates: `
        CREATE TABLE IF NOT EXISTS notify_templates (
          id int unsigned NOT NULL AUTO_INCREMENT,
          code varchar(64) NOT NULL,
          channel_code varchar(32) NOT NULL,
          subject varchar(255) NOT NULL DEFAULT '',
          body text NOT NULL,
          variables json DEFAULT NULL,
          version int NOT NULL DEFAULT '1',
          enabled tinyint NOT NULL DEFAULT '1',
          created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uk_nt_code_channel_ver (code, channel_code, version)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    notify_channels: `
        CREATE TABLE IF NOT EXISTS notify_channels (
          id int unsigned NOT NULL AUTO_INCREMENT,
          code varchar(32) NOT NULL,
          name varchar(64) NOT NULL,
          kind enum('internal','external') NOT NULL,
          enabled tinyint NOT NULL DEFAULT '1',
          config json DEFAULT NULL,
          capabilities json DEFAULT NULL,
          created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uk_nc_code (code)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    notify_preferences: `
        CREATE TABLE IF NOT EXISTS notify_preferences (
          id int unsigned NOT NULL AUTO_INCREMENT,
          user_id int NOT NULL,
          channel_code varchar(32) NOT NULL,
          module varchar(32) NOT NULL DEFAULT '*',
          enabled tinyint NOT NULL DEFAULT '1',
          quiet_hours json DEFAULT NULL,
          created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uk_np_user_channel_module (user_id, channel_code, module)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
};

async function exists(conn, table) {
    const [rows] = await conn.query(
        'SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [table]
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
            if (item.action === 'CREATE TABLE') await conn.query(TABLES[item.table]);
        }
        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
             ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
            [VERSION, 'Notify management tables (P3/P4)', db.db, SHA, JSON.stringify({ plan })]
        );
        console.log(JSON.stringify({ status: 'APPLIED', created: plan.filter((p) => p.action === 'CREATE TABLE').length }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => { console.error('[migrate 65] 失败:', err && err.message ? err.message : err); process.exit(1); });
