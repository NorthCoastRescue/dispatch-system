/**
 * 迁移 63：统一通知系统 P0 数据库合同补齐（幂等）
 *
 * 1. user_notifications：缺失则建表；已存在只补缺列/缺索引，绝不 DROP/重建、不动数据。
 * 2. dispatch_message_logs.kind：枚举补齐 'emergency'（与代码写入值、schema.sql 一致）。
 *
 * 用法：
 *   node scripts/migrate/63_notify_p0_contract.js                 # 只打印执行计划（默认）
 *   node scripts/migrate/63_notify_p0_contract.js --apply --confirm-db=<DB_NAME>
 *
 * 说明：DDL 需具备权限的账号执行；应用账号 areon_app 无 DDL 权限。
 * 生产执行前必须获得明确授权，并先做备份。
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
const VERSION = '20261209-notify-p0-contract';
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

const UN_COLUMNS = [
    ['user_id', "int NOT NULL COMMENT '接收人 users.id'"],
    ['kind', "varchar(32) NOT NULL COMMENT 'event/emergency/arrival/accept/reject/assign/unassign/broadcast/unicast'"],
    ['level', "varchar(16) NOT NULL DEFAULT 'info' COMMENT 'info/success/warning/error'"],
    ['category', "varchar(32) NOT NULL DEFAULT '' COMMENT '铃铛分类'"],
    ['title', 'varchar(255) NOT NULL'],
    ['message', "varchar(500) NOT NULL DEFAULT ''"],
    ['event_id', 'int DEFAULT NULL'],
    ['ref_type', 'varchar(24) DEFAULT NULL'],
    ['ref_id', 'bigint DEFAULT NULL'],
    ['dedupe_key', 'varchar(160) DEFAULT NULL'],
    ['actor_user_id', 'int DEFAULT NULL'],
    ['read_at', 'datetime DEFAULT NULL'],
    ['created_at', 'datetime NOT NULL DEFAULT CURRENT_TIMESTAMP']
];

const UN_INDEXES = [
    ['uk_un_user_dedupe', 'UNIQUE KEY', '`user_id`,`dedupe_key`'],
    ['idx_un_user_time', 'KEY', '`user_id`,`id`'],
    ['idx_un_user_read', 'KEY', '`user_id`,`read_at`'],
    ['idx_un_created', 'KEY', '`created_at`']
];

async function tableExists(conn, table) {
    const [rows] = await conn.query(
        "SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",
        [table]
    );
    return rows.length > 0;
}

async function columnsOf(conn, table) {
    const [rows] = await conn.query(
        'SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
        [table]
    );
    return new Set(rows.map((r) => r.c));
}

async function indexNamesOf(conn, table) {
    const [rows] = await conn.query(
        'SELECT DISTINCT INDEX_NAME n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
        [table]
    );
    return new Set(rows.map((r) => r.n));
}

async function kindColumnType(conn) {
    const [rows] = await conn.query(
        "SELECT COLUMN_TYPE t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='dispatch_message_logs' AND COLUMN_NAME='kind'"
    );
    return rows[0] ? String(rows[0].t || '') : '';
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
        const unExists = await tableExists(conn, 'user_notifications');
        if (!unExists) {
            plan.push({ action: 'CREATE TABLE', table: 'user_notifications' });
        } else {
            const cols = await columnsOf(conn, 'user_notifications');
            for (const [name, def] of UN_COLUMNS) {
                if (!cols.has(name)) plan.push({ action: 'ADD COLUMN', table: 'user_notifications', column: name, def });
            }
            const idx = await indexNamesOf(conn, 'user_notifications');
            for (const [name, kind, colsSql] of UN_INDEXES) {
                if (!idx.has(name)) plan.push({ action: 'ADD INDEX', table: 'user_notifications', index: name, kind, columns: colsSql });
            }
        }

        const kindType = await kindColumnType(conn);
        const kindNeedsFix = !!kindType && kindType.indexOf("'emergency'") === -1;
        if (!kindType) plan.push({ action: 'WARN', table: 'dispatch_message_logs', message: 'kind 列不存在，需人工核对' });
        if (kindNeedsFix) plan.push({ action: 'MODIFY COLUMN', table: 'dispatch_message_logs', column: 'kind', from: kindType, to: "enum('unicast','broadcast','emergency')" });

        console.log(JSON.stringify({ mode: APPLY ? 'APPLY' : 'DRY_RUN', database: db.db, migration: VERSION, plan }, null, 2));
        if (!APPLY) return;

        if (!unExists) {
            await conn.query(`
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
        } else {
            for (const item of plan.filter((p) => p.action === 'ADD COLUMN')) {
                await conn.query(`ALTER TABLE \`${item.table}\` ADD COLUMN \`${item.column}\` ${item.def}`);
            }
            for (const item of plan.filter((p) => p.action === 'ADD INDEX')) {
                const prefix = item.kind === 'UNIQUE KEY' ? 'ADD UNIQUE KEY' : 'ADD KEY';
                await conn.query(`ALTER TABLE \`${item.table}\` ${prefix} \`${item.index}\` (${item.columns})`);
            }
        }
        if (kindNeedsFix) {
            await conn.query(
                "ALTER TABLE `dispatch_message_logs` MODIFY COLUMN `kind` enum('unicast','broadcast','emergency') COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT 'unicast=单呼 broadcast=广播 emergency=紧急报警'"
            );
        }

        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
             ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
            [VERSION, 'Notify P0 contract: user_notifications + dispatch_message_logs.kind', db.db, SHA, JSON.stringify({ plan })]
        );
        console.log(JSON.stringify({ status: 'APPLIED', actions: plan.length }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => {
    console.error('[migrate 63] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
