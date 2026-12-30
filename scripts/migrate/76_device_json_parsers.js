/**
 * 迁移 76：设备管理中心阶段三（JSON 解析模板与标准化数据）。
 *
 * - 新增 device_parsers（组织级、版本化模板）；
 * - 新增 device_parser_bindings（设备→生效模板版本，一台设备一条绑定）；
 * - 新增 device_data_points（标准化数据，保留 device_no/名称快照、parser 版本与原始消息 raw_json）；
 * - 只新增表，不改既有表；幂等；默认 dry-run；仅允许对 areon_test apply（gb28181_safety 白名单）。
 *
 * 回滚/恢复方案：不提供自动 DROP TABLE 回滚（会丢失模板、绑定与历史标准化数据）；
 *   如需撤销：先备份并由 DBA 按需人工处理；生产未授权不得执行。
 *
 * 用法：
 *   node scripts/migrate/76_device_json_parsers.js
 *   node scripts/migrate/76_device_json_parsers.js --apply --confirm-db=areon_test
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
const VERSION = '20261219-device-json-parsers';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const DDL = [
    {
        table: 'device_parsers',
        sql: `CREATE TABLE IF NOT EXISTS \`device_parsers\` (
  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
  \`branch_id\` int unsigned NOT NULL DEFAULT '0' COMMENT '组织范围：0=全局',
  \`site_id\` int unsigned NOT NULL DEFAULT '0',
  \`agency_id\` int unsigned NOT NULL DEFAULT '0',
  \`parser_key\` varchar(64) NOT NULL,
  \`version\` int unsigned NOT NULL DEFAULT '1',
  \`name\` varchar(128) NOT NULL,
  \`description\` varchar(255) DEFAULT NULL,
  \`format\` varchar(16) NOT NULL DEFAULT 'json',
  \`schema_json\` json NOT NULL,
  \`mapping_json\` json NOT NULL,
  \`checksum\` char(64) NOT NULL,
  \`status\` varchar(16) NOT NULL DEFAULT 'draft' COMMENT 'draft/active/disabled',
  \`created_by\` varchar(64) DEFAULT NULL,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  \`published_at\` datetime DEFAULT NULL,
  \`disabled_at\` datetime DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uk_parser_scope_key_version\` (\`branch_id\`,\`site_id\`,\`agency_id\`,\`parser_key\`,\`version\`),
  KEY \`idx_parser_key_status\` (\`parser_key\`,\`status\`),
  KEY \`idx_parser_scope\` (\`branch_id\`,\`site_id\`,\`agency_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备 JSON 解析模板（组织级、版本化）'`,
        columns: [
            'id', 'branch_id', 'site_id', 'agency_id', 'parser_key', 'version', 'name', 'description',
            'format', 'schema_json', 'mapping_json', 'checksum', 'status', 'created_by', 'created_at',
            'updated_at', 'published_at', 'disabled_at'
        ],
        indexes: ['uk_parser_scope_key_version', 'idx_parser_key_status', 'idx_parser_scope']
    },
    {
        table: 'device_parser_bindings',
        sql: `CREATE TABLE IF NOT EXISTS \`device_parser_bindings\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`device_id\` int unsigned NOT NULL,
  \`parser_id\` int unsigned NOT NULL,
  \`enabled\` tinyint NOT NULL DEFAULT '1',
  \`created_by\` varchar(64) DEFAULT NULL,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uk_parser_binding_device\` (\`device_id\`),
  KEY \`idx_parser_binding_parser\` (\`parser_id\`),
  CONSTRAINT \`fk_parser_binding_device\` FOREIGN KEY (\`device_id\`) REFERENCES \`devices\` (\`id\`)
    ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT \`fk_parser_binding_parser\` FOREIGN KEY (\`parser_id\`) REFERENCES \`device_parsers\` (\`id\`)
    ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备解析模板绑定（一台设备一个生效版本）'`,
        columns: ['id', 'device_id', 'parser_id', 'enabled', 'created_by', 'created_at', 'updated_at'],
        indexes: ['uk_parser_binding_device', 'idx_parser_binding_parser']
    },
    {
        table: 'device_data_points',
        sql: `CREATE TABLE IF NOT EXISTS \`device_data_points\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`device_id\` int unsigned DEFAULT NULL COMMENT '设备档案删除后置空，历史保留',
  \`device_no\` varchar(100) NOT NULL COMMENT '设备编号快照',
  \`device_name\` varchar(255) DEFAULT NULL COMMENT '设备名称快照',
  \`metric_code\` varchar(64) NOT NULL,
  \`value_num\` double DEFAULT NULL,
  \`value_text\` varchar(512) DEFAULT NULL,
  \`unit\` varchar(32) DEFAULT NULL,
  \`captured_at\` datetime NOT NULL,
  \`captured_at_source\` varchar(16) NOT NULL DEFAULT 'received' COMMENT 'device/received',
  \`source\` varchar(16) NOT NULL COMMENT 'mqtt/gb28181/rs232',
  \`parser_id\` int unsigned DEFAULT NULL,
  \`raw_json\` longtext NOT NULL COMMENT '原始消息快照（用于追溯）',
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  KEY \`idx_ddp_device_time\` (\`device_no\`,\`captured_at\`),
  KEY \`idx_ddp_metric_time\` (\`metric_code\`,\`captured_at\`),
  KEY \`idx_ddp_device_id\` (\`device_id\`,\`captured_at\`),
  KEY \`idx_ddp_parser\` (\`parser_id\`),
  CONSTRAINT \`fk_ddp_device\` FOREIGN KEY (\`device_id\`) REFERENCES \`devices\` (\`id\`)
    ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT \`fk_ddp_parser\` FOREIGN KEY (\`parser_id\`) REFERENCES \`device_parsers\` (\`id\`)
    ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备标准化数据点（保留原始消息与模板版本快照）'`,
        columns: [
            'id', 'device_id', 'device_no', 'device_name', 'metric_code', 'value_num', 'value_text',
            'unit', 'captured_at', 'captured_at_source', 'source', 'parser_id', 'raw_json', 'created_at'
        ],
        indexes: ['idx_ddp_device_time', 'idx_ddp_metric_time', 'idx_ddp_device_id', 'idx_ddp_parser']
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
                [VERSION, 'Device JSON parsers and standardized data points', db.db, SHA,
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
    console.error('[migrate 76] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
