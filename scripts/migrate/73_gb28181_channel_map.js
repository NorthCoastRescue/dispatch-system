/**
 * 迁移 73：GB28181 摄像头通道独立地图位置 + 报警级别。
 *
 * - device_gb28181_channels：通道地图位置（室外经纬度 / 室内建筑楼层平面图坐标）
 * - device_gb28181_alarms：alarm_level（channel=通道级 / device=设备级）
 * - 只加列，不删列；幂等；默认 dry-run；仅允许对 areon_test 执行 --apply
 *
 * 回滚/恢复方案：不提供自动 DROP COLUMN 回滚（会丢失通道地图位置与报警级别数据）；
 *   如需撤销：先停止 SIP/媒体服务并备份，再由 DBA 按需人工删除列；禁止对存量表自动化 DROP。
 *
 * 用法：
 *   node scripts/migrate/73_gb28181_channel_map.js
 *   node scripts/migrate/73_gb28181_channel_map.js --apply --confirm-db=<库名>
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
const VERSION = '20261214-gb28181-channel-map';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const COLUMNS = {
    device_gb28181_channels: [
        ['map_location_type', 'VARCHAR(16) DEFAULT NULL COMMENT "outdoor/indoor；NULL=未配置不上图"'],
        ['map_lat', 'DOUBLE DEFAULT NULL'],
        ['map_lng', 'DOUBLE DEFAULT NULL'],
        ['map_building_id', 'VARCHAR(32) DEFAULT NULL'],
        ['map_floor_id', 'VARCHAR(32) DEFAULT NULL'],
        ['map_floor_plan_id', 'INT UNSIGNED DEFAULT NULL'],
        ['map_x', 'DOUBLE DEFAULT NULL'],
        ['map_y', 'DOUBLE DEFAULT NULL'],
        ['map_zone_id', 'VARCHAR(32) DEFAULT NULL'],
        ['map_location_desc', 'VARCHAR(255) DEFAULT NULL'],
        ['map_updated_at', 'DATETIME DEFAULT NULL'],
        ['map_updated_by', 'VARCHAR(64) DEFAULT NULL']
    ],
    device_gb28181_alarms: [
        ['alarm_level', 'VARCHAR(16) NOT NULL DEFAULT "channel" COMMENT "channel=通道级 device=设备级"']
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
                [VERSION, 'GB28181 channel map location + alarm level', db.db, SHA,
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
    console.error('[migrate 73] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
