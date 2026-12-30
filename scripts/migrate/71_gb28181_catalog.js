/**
 * 迁移 71：GB28181 目录同步字段。
 *
 * - device_gb28181：最近同步时间/错误、通道总数与在线数
 * - device_gb28181_channels：目录扩展字段、在线/失效标记
 * - 只加列，不删列；幂等；默认 dry-run；仅允许对 areon_test 执行 --apply
 *
 * 回滚/恢复方案：不提供自动 DROP COLUMN 回滚（会丢失目录同步字段数据）；
 *   如需撤销：先停止 SIP/媒体服务并备份，再由 DBA 按需人工删除列；禁止对存量表自动化 DROP。
 *
 * 用法：
 *   node scripts/migrate/71_gb28181_catalog.js
 *   node scripts/migrate/71_gb28181_catalog.js --apply --confirm-db=<库名>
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
const VERSION = '20261213-gb28181-catalog';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const COLUMNS = {
    device_gb28181: [
        ['last_catalog_at', 'DATETIME DEFAULT NULL COMMENT "最近一次目录同步成功时间"'],
        ['last_catalog_error', 'VARCHAR(255) DEFAULT NULL COMMENT "最近一次目录同步失败原因"'],
        ['catalog_sum', 'INT NOT NULL DEFAULT 0 COMMENT "目录同步声明的通道总数"'],
        ['online_channel_count', 'INT NOT NULL DEFAULT 0 COMMENT "最近一次同步中的在线通道数"']
    ],
    device_gb28181_channels: [
        ['manufacturer', 'VARCHAR(128) DEFAULT NULL'],
        ['model', 'VARCHAR(128) DEFAULT NULL'],
        ['parent_id', 'VARCHAR(64) DEFAULT NULL'],
        ['parental', 'TINYINT NOT NULL DEFAULT 0'],
        ['secrecy', 'TINYINT NOT NULL DEFAULT 0'],
        ['register_way', 'TINYINT NOT NULL DEFAULT 0'],
        ['ip_address', 'VARCHAR(64) DEFAULT NULL'],
        ['port', 'INT DEFAULT NULL'],
        ['is_online', 'TINYINT NOT NULL DEFAULT 0'],
        ['is_stale', 'TINYINT NOT NULL DEFAULT 0 COMMENT "1=最近一次目录中已不存在"'],
        ['extra_json', 'TEXT DEFAULT NULL COMMENT "未映射的扩展字段 JSON"'],
        ['last_seen_at', 'DATETIME DEFAULT NULL']
    ]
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
        const tables = Object.keys(COLUMNS);
        if (APPLY) await safety.assertTables(conn, tables);

        const plan = [];
        for (const [table, columns] of Object.entries(COLUMNS)) {
            if (!(await tableExists(conn, table))) {
                plan.push({ table, action: 'MISSING_TABLE' });
                continue;
            }
            for (const [column, ddl] of columns) {
                const exists = await columnExists(conn, table, column);
                plan.push({ table, column, action: exists ? 'EXISTS' : 'ADD' });
                if (!exists && APPLY) {
                    await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${ddl}`);
                }
            }
        }
        if (APPLY) {
            for (const [table, columns] of Object.entries(COLUMNS)) {
                await safety.assertColumns(conn, table, columns.map((x) => x[0]));
            }
        }

        if (APPLY) {
            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',
                    detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'GB28181 catalog sync fields', db.db, SHA,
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
    console.error('[migrate 71] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
