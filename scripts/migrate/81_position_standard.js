/**
 * 迁移 81：统一位置标准扩展（扩展现有 RTLS 位置表，不新建第二套 RTLS）。
 *
 * 现有 positions_latest / positions_samples 缺少 accuracy、altitude、positioning_source、
 * received_at、raw_json 与最新位置 is_valid 标记，无法统一承载 MQTT/RS232/GB28181 定位来源；
 * 因此在原表上补充标准字段与查询索引，历史数据保持不删除。
 *
 * - 幂等：逐列/逐索引检查，已存在跳过；
 * - 默认 dry-run；仅允许对 areon_test apply（gb28181_safety 白名单）。
 *
 * 用法：
 *   node scripts/migrate/81_position_standard.js
 *   node scripts/migrate/81_position_standard.js --apply --confirm-db=areon_test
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
const VERSION = '20261228-position-standard';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const TABLES = {
    positions_latest: {
        columns: [
            { name: 'accuracy', ddl: '`accuracy` double DEFAULT NULL COMMENT \'定位精度\' AFTER `origin`' },
            { name: 'altitude', ddl: '`altitude` double DEFAULT NULL COMMENT \'海拔\' AFTER `accuracy`' },
            {
                name: 'positioning_source', ddl: '`positioning_source` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT \'mqtt\' COMMENT \'定位来源：mqtt/rs232/gb28181/client\' AFTER `altitude`'
            },
            {
                name: 'received_at', ddl: '`received_at` datetime(3) DEFAULT NULL COMMENT \'AREON 接收时间\' AFTER `positioning_source`'
            },
            { name: 'raw_json', ddl: '`raw_json` text COMMENT \'最近一次原始定位数据快照\' AFTER `received_at`' },
            {
                name: 'is_valid', ddl: '`is_valid` tinyint NOT NULL DEFAULT \'1\' COMMENT \'0=最近一次上报无效/异常，不作为有效位置\' AFTER `raw_json`'
            }
        ],
        indexes: [
            {
                name: 'idx_positions_latest_source_time',
                ddl: 'ALTER TABLE `positions_latest` ADD INDEX `idx_positions_latest_source_time` (`positioning_source`,`updated_at`)'
            }
        ]
    },
    positions_samples: {
        columns: [
            { name: 'accuracy', ddl: '`accuracy` double DEFAULT NULL COMMENT \'定位精度\' AFTER `origin`' },
            { name: 'altitude', ddl: '`altitude` double DEFAULT NULL COMMENT \'海拔\' AFTER `accuracy`' },
            {
                name: 'positioning_source', ddl: '`positioning_source` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT \'mqtt\' COMMENT \'定位来源：mqtt/rs232/gb28181/client\' AFTER `altitude`'
            },
            {
                name: 'received_at', ddl: '`received_at` datetime(3) DEFAULT NULL COMMENT \'AREON 接收时间\' AFTER `positioning_source`'
            },
            { name: 'raw_json', ddl: '`raw_json` text COMMENT \'原始定位数据快照\' AFTER `received_at`' }
        ],
        indexes: [
            {
                name: 'idx_pos_device_source_time',
                ddl: 'ALTER TABLE `positions_samples` ADD INDEX `idx_pos_device_source_time` (`device_id`,`positioning_source`,`captured_at`)'
            },
            {
                name: 'idx_pos_sample_branch_time',
                ddl: 'ALTER TABLE `positions_samples` ADD INDEX `idx_pos_sample_branch_time` (`branch_id`,`captured_at`)'
            }
        ]
    }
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

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({
        host: c.host, port: c.port, user: c.user, password: c.password, database: c.database
    });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        safety.assertTarget(db.db, APPLY, confirmDb);
        await safety.assertTables(conn, Object.keys(TABLES));

        const plan = [];
        for (const [table, spec] of Object.entries(TABLES)) {
            const [cols] = await conn.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?`,
                [table]
            );
            const existingCols = new Set(cols.map((r) => r.COLUMN_NAME));
            for (const col of spec.columns) {
                const action = existingCols.has(col.name) ? 'EXISTS' : 'ADD_COLUMN';
                plan.push({ table, type: 'column', name: col.name, action });
                if (APPLY && action === 'ADD_COLUMN') {
                    await conn.query('ALTER TABLE `' + table + '` ADD COLUMN ' + col.ddl);
                }
            }
            const [idxRows] = await conn.query(
                `SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS
                  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?`,
                [table]
            );
            const existingIdx = new Set(idxRows.map((r) => r.INDEX_NAME));
            for (const idx of spec.indexes) {
                const action = existingIdx.has(idx.name) ? 'EXISTS' : 'ADD_INDEX';
                plan.push({ table, type: 'index', name: idx.name, action });
                if (APPLY && action === 'ADD_INDEX') await conn.query(idx.ddl);
            }
        }
        if (APPLY) {
            for (const [table, spec] of Object.entries(TABLES)) {
                await safety.assertColumns(conn, table, spec.columns.map((x) => x.name));
                await safety.assertIndexes(conn, table, spec.indexes.map((x) => x.name));
            }
            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'rtls')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',
                    detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'Unified position standard columns', db.db, SHA, JSON.stringify({ plan })]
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
    console.error('[migrate 81] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
