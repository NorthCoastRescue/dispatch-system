/**
 * 迁移 75：设备实时定位表（Body Camera / GB28181 MobilePosition）。
 *
 * - device_positions：每台设备最新定位（含来源、定位时间、有效性）；
 * - 只新增表，不改既有表；幂等；默认 dry-run；按 GB28181 迁移安全策略仅允许对 areon_test 执行 --apply。
 *
 * 回滚/恢复方案：不提供自动 DROP TABLE 回滚（会丢失设备定位数据）；
 *   如需撤销：先备份并停用设备定位上报，再由 DBA 按需人工处理；生产未授权不得执行。
 *
 * 用法：
 *   node scripts/migrate/75_device_positions.js
 *   node scripts/migrate/75_device_positions.js --apply --confirm-db=areon_test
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
const VERSION = '20261219-device-positions';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const DDL = `CREATE TABLE IF NOT EXISTS \`device_positions\` (
  \`device_id\` int unsigned NOT NULL,
  \`latitude\` double NOT NULL,
  \`longitude\` double NOT NULL,
  \`accuracy\` double DEFAULT NULL,
  \`speed\` double DEFAULT NULL,
  \`direction\` double DEFAULT NULL,
  \`altitude\` double DEFAULT NULL,
  \`source\` varchar(32) NOT NULL DEFAULT 'gb28181',
  \`located_at\` datetime NOT NULL,
  \`received_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`is_valid\` tinyint NOT NULL DEFAULT '1' COMMENT '0=最近上报无效/过期，不参与地图展示',
  \`raw_json\` text COMMENT '最近一次原始上报字段',
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`device_id\`),
  KEY \`idx_device_positions_located\` (\`located_at\`),
  CONSTRAINT \`fk_device_positions_device\` FOREIGN KEY (\`device_id\`) REFERENCES \`devices\` (\`id\`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备实时定位（最新一条；来源/定位时间/有效性）'`;

const COLUMNS = [
    'device_id', 'latitude', 'longitude', 'accuracy', 'speed', 'direction', 'altitude',
    'source', 'located_at', 'received_at', 'is_valid', 'raw_json', 'updated_at'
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

        const existed = await tableExists(conn, 'device_positions');
        if (APPLY && !existed) {
            await conn.query(DDL);
        }
        if (APPLY) {
            await safety.assertTables(conn, ['device_positions']);
            await safety.assertColumns(conn, 'device_positions', COLUMNS);
            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',
                    detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'Device positions (bodycam GB28181 MobilePosition)', db.db, SHA,
                    JSON.stringify({ table: 'device_positions', created: !existed })]
            );
        }

        console.log(JSON.stringify({
            mode: APPLY ? 'APPLY' : 'DRY_RUN',
            database: db.db,
            migration: VERSION,
            plan: [{ table: 'device_positions', action: existed ? 'EXISTS' : 'CREATE_TABLE' }]
        }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => {
    console.error('[migrate 75] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
