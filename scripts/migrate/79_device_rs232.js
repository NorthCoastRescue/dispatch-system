/**
 * 迁移 79：设备管理阶段五（RS232 串口接入）。
 *
 * - 新增 device_serial_links（设备级串口配置，一台设备一条；不含第二套设备身份）；
 * - 新增 device_serial_logs（串口原始收发明细，保留十六进制原文，失败数据不丢弃）；
 * - 只新增表，不改既有表；幂等；默认 dry-run；仅允许对 areon_test apply（gb28181_safety 白名单）。
 *
 * 用法：
 *   node scripts/migrate/79_device_rs232.js
 *   node scripts/migrate/79_device_rs232.js --apply --confirm-db=areon_test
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
const VERSION = '20261222-device-rs232';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const DDL = [
    {
        table: 'device_serial_links',
        sql: `CREATE TABLE IF NOT EXISTS \`device_serial_links\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`device_id\` int unsigned NOT NULL,
  \`port_name\` varchar(128) NOT NULL,
  \`serial_params_json\` json NOT NULL,
  \`enabled\` tinyint NOT NULL DEFAULT '1',
  \`last_status\` varchar(32) NOT NULL DEFAULT 'unknown',
  \`last_error\` varchar(255) DEFAULT NULL,
  \`last_connected_at\` datetime DEFAULT NULL,
  \`last_seen_at\` datetime DEFAULT NULL,
  \`created_by\` varchar(64) DEFAULT NULL,
  \`updated_by\` varchar(64) DEFAULT NULL,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uk_serial_link_device\` (\`device_id\`),
  KEY \`idx_serial_link_port\` (\`port_name\`),
  CONSTRAINT \`fk_serial_link_device\` FOREIGN KEY (\`device_id\`) REFERENCES \`devices\` (\`id\`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='RS232 设备级串口配置（一台设备一条）'`,
        columns: [
            'id', 'device_id', 'port_name', 'serial_params_json', 'enabled', 'last_status',
            'last_error', 'last_connected_at', 'last_seen_at', 'created_by', 'updated_by',
            'created_at', 'updated_at'
        ],
        indexes: ['uk_serial_link_device', 'idx_serial_link_port']
    },
    {
        table: 'device_serial_logs',
        sql: `CREATE TABLE IF NOT EXISTS \`device_serial_logs\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`device_id\` int unsigned DEFAULT NULL,
  \`device_no\` varchar(100) NOT NULL,
  \`port_name\` varchar(128) NOT NULL,
  \`direction\` varchar(8) NOT NULL DEFAULT 'rx' COMMENT 'rx/tx',
  \`raw_hex\` longtext,
  \`raw_text\` text,
  \`byte_length\` int unsigned NOT NULL DEFAULT '0',
  \`raw_truncated\` tinyint NOT NULL DEFAULT '0',
  \`status\` varchar(32) NOT NULL DEFAULT 'received',
  \`reason\` varchar(64) DEFAULT NULL,
  \`parser_id\` int unsigned DEFAULT NULL,
  \`points_inserted\` int unsigned NOT NULL DEFAULT '0',
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  KEY \`idx_serial_log_device_time\` (\`device_no\`,\`created_at\`),
  KEY \`idx_serial_log_port_time\` (\`port_name\`,\`created_at\`),
  KEY \`idx_serial_log_created\` (\`created_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='RS232 串口收发原始日志（保留十六进制原文）'`,
        columns: [
            'id', 'device_id', 'device_no', 'port_name', 'direction', 'raw_hex', 'raw_text',
            'byte_length', 'raw_truncated', 'status', 'reason', 'parser_id', 'points_inserted', 'created_at'
        ],
        indexes: ['idx_serial_log_device_time', 'idx_serial_log_port_time', 'idx_serial_log_created']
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
                [VERSION, 'Device RS232 serial links and raw logs', db.db, SHA,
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
    console.error('[migrate 79] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
