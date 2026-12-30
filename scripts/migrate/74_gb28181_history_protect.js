/**
 * 迁移 74：GB28181 历史数据保护（设备物理删除不级联删除历史报警/通道/下载）。
 *
 * - device_gb28181_alarms：新增设备/组织快照列并回填；移除设备级联外键
 * - device_gb28181_channels / device_gb28181_downloads：移除设备级联外键（保留历史行）
 * - 只加不删历史数据；幂等；默认 dry-run；仅允许对 areon_test 执行 --apply
 *
 * 回滚/恢复方案：本迁移为历史保护性不可逆迁移（移除级联外键并增加快照列）。
 *   不建议自动回滚：重新加回 ON DELETE CASCADE 会在下次设备删除时重新删除历史报警/通道/下载。
 *   如需回退：先完整备份，确认不依赖历史保留策略后再人工恢复外键；新增快照列可保留，删除列会丢失快照。
 *
 * 用法：
 *   node scripts/migrate/74_gb28181_history_protect.js
 *   node scripts/migrate/74_gb28181_history_protect.js --apply --confirm-db=areon_test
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
const VERSION = '20261217-gb28181-history-protect';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const COLUMNS = {
    device_gb28181_alarms: [
        ['device_no_snapshot', 'VARCHAR(100) DEFAULT NULL COMMENT "删除设备时保留的编号快照"'],
        ['device_name_snapshot', 'VARCHAR(255) DEFAULT NULL COMMENT "删除设备时保留的名称快照"'],
        ['branch_id_snapshot', 'INT UNSIGNED DEFAULT NULL COMMENT "删除设备时保留的分局快照"'],
        ['site_id_snapshot', 'INT UNSIGNED DEFAULT NULL COMMENT "删除设备时保留的站点快照"'],
        ['agency_id_snapshot', 'INT UNSIGNED DEFAULT NULL COMMENT "删除设备时保留的单位快照"'],
        ['is_shared_snapshot', 'TINYINT NOT NULL DEFAULT 0 COMMENT "删除设备时保留的共享标记"']
    ]
};

const DROP_FKS = [
    ['device_gb28181_alarms', 'fk_gb_alarm_device'],
    ['device_gb28181_channels', 'fk_gb_channel_device'],
    ['device_gb28181_downloads', 'fk_gb_dl_device']
];

const INDEX = ['device_gb28181_alarms', 'idx_gb_alarm_org_snapshot',
    '(branch_id_snapshot, site_id_snapshot, agency_id_snapshot)'];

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

async function fkExists(conn, table, name) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
          WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=?
            AND CONSTRAINT_TYPE='FOREIGN KEY' LIMIT 1`,
        [table, name]
    );
    return rows.length > 0;
}

async function indexExists(conn, table, name) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? LIMIT 1`,
        [table, name]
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
        const tables = ['device_gb28181_alarms', 'device_gb28181_channels', 'device_gb28181_downloads', 'devices'];
        if (APPLY) await safety.assertTables(conn, tables);
        else for (const t of tables) if (!(await tableExists(conn, t))) {
            console.log(JSON.stringify({ mode: 'DRY_RUN', database: db.db, migration: VERSION, missing_table: t }, null, 2));
            return;
        }

        const plan = { columns: [], backfill: false, dropFks: [], index: null };
        for (const [table, columns] of Object.entries(COLUMNS)) {
            for (const [column, ddl] of columns) {
                const exists = await columnExists(conn, table, column);
                plan.columns.push({ table, column, action: exists ? 'EXISTS' : 'ADD' });
                if (!exists && APPLY) {
                    await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${ddl}`);
                }
            }
        }
        plan.backfill = 'RUN';
        if (APPLY) {
            await conn.query(
                `UPDATE device_gb28181_alarms a
                   JOIN devices d ON d.id = a.device_id
                    SET a.device_no_snapshot = COALESCE(a.device_no_snapshot, d.device_no),
                        a.device_name_snapshot = COALESCE(a.device_name_snapshot, d.name),
                        a.branch_id_snapshot = COALESCE(a.branch_id_snapshot, d.branch_id),
                        a.site_id_snapshot = COALESCE(a.site_id_snapshot, d.site_id),
                        a.agency_id_snapshot = COALESCE(a.agency_id_snapshot, d.agency_id),
                        a.is_shared_snapshot = CASE WHEN d.is_shared = 1 THEN 1 ELSE a.is_shared_snapshot END
                  WHERE a.device_no_snapshot IS NULL`
            );
        }
        for (const [table, name] of DROP_FKS) {
            const exists = await fkExists(conn, table, name);
            plan.dropFks.push({ table, name, action: exists ? 'DROP' : 'ABSENT' });
            if (exists && APPLY) {
                await conn.query(`ALTER TABLE \`${table}\` DROP FOREIGN KEY \`${name}\``);
            }
        }
        const idxExists = await indexExists(conn, INDEX[0], INDEX[1]);
        plan.index = { table: INDEX[0], name: INDEX[1], action: idxExists ? 'EXISTS' : 'ADD' };
        if (!idxExists && APPLY) {
            await conn.query(`ALTER TABLE \`${INDEX[0]}\` ADD INDEX \`${INDEX[1]}\` ${INDEX[2]}`);
        }
        if (APPLY) {
            for (const [table, columns] of Object.entries(COLUMNS)) {
                await safety.assertColumns(conn, table, columns.map((x) => x[0]));
            }
            for (const [table, name] of DROP_FKS) {
                if (await fkExists(conn, table, name)) {
                    throw new Error('迁移后核验失败：外键仍存在 ' + table + '.' + name);
                }
            }
            await safety.assertIndexes(conn, INDEX[0], [INDEX[1]]);
            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',
                    detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'GB28181 history protection (no cascade delete)', db.db, SHA,
                    JSON.stringify({ plan })]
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
    console.error('[migrate 74] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
