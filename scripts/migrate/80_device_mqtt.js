/**
 * 迁移 80：设备管理 MQTT 接入（原始收发日志）。
 *
 * - 新增 device_mqtt_logs，保留 MQTT 上行/下行原文与解析/发布原因；
 * - 只新增表，不改既有表；幂等；默认 dry-run；仅允许对 areon_test apply（gb28181_safety 白名单）。
 *
 * 用法：
 *   node scripts/migrate/80_device_mqtt.js
 *   node scripts/migrate/80_device_mqtt.js --apply --confirm-db=areon_test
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
const VERSION = '20261222-device-mqtt';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const DDL = [
    {
        table: 'device_mqtt_logs',
        sql: `CREATE TABLE IF NOT EXISTS \`device_mqtt_logs\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`device_id\` int unsigned DEFAULT NULL,
  \`device_no\` varchar(100) NOT NULL,
  \`topic\` varchar(255) NOT NULL,
  \`direction\` varchar(8) NOT NULL DEFAULT 'up' COMMENT 'up/down',
  \`qos\` tinyint unsigned NOT NULL DEFAULT '1',
  \`raw_text\` text,
  \`raw_truncated\` tinyint NOT NULL DEFAULT '0',
  \`byte_length\` int unsigned NOT NULL DEFAULT '0',
  \`status\` varchar(32) NOT NULL DEFAULT 'received',
  \`reason\` varchar(64) DEFAULT NULL,
  \`parser_id\` int unsigned DEFAULT NULL,
  \`points_inserted\` int unsigned NOT NULL DEFAULT '0',
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  KEY \`idx_mqtt_log_device_time\` (\`device_no\`,\`created_at\`),
  KEY \`idx_mqtt_log_created\` (\`created_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='MQTT 原始收发日志（保留原文与解析结果）'`,
        columns: [
            'id', 'device_id', 'device_no', 'topic', 'direction', 'qos', 'raw_text', 'raw_truncated',
            'byte_length', 'status', 'reason', 'parser_id', 'points_inserted', 'created_at'
        ],
        indexes: ['idx_mqtt_log_device_time', 'idx_mqtt_log_created']
    }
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

async function tableExists(conn, table) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.TABLES
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1`,
        [table]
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
        await safety.assertTables(conn, ['devices']);

        const plan = [];
        for (const item of DDL) {
            const existed = await tableExists(conn, item.table);
            plan.push({ table: item.table, action: existed ? 'EXISTS' : 'CREATE_TABLE' });
            if (APPLY && !existed) await conn.query(item.sql);
        }
        if (APPLY) {
            for (const item of DDL) {
                await safety.assertTables(conn, [item.table]);
                await safety.assertColumns(conn, item.table, item.columns);
                await safety.assertIndexes(conn, item.table, item.indexes);
            }
            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',
                    detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'Device MQTT raw logs', db.db, SHA,
                    JSON.stringify({ tables: DDL.map((x) => x.table), plan })]
            );
        }

        console.log(JSON.stringify({
            mode: APPLY ? 'APPLY' : 'DRY_RUN',
            database: db.db,
            migration: VERSION,
            plan
        }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => {
    console.error('[migrate 80] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
