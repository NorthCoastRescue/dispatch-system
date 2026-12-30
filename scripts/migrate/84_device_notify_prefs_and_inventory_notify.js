/**
 * 迁移 84：设备通知开关表 + 库存到期通知规则。
 *
 * - device_notify_prefs：按设备保存设备告警 / 离线通知开关（关闭只停通知，告警记录照常保留）；
 * - 播种 inventory.stock.expiring / inventory.stock.expired 通知规则（站内默认开启，外部渠道由管理员按需开启）；
 * - 幂等；默认 dry-run；仅允许 areon_test apply（生产通过包装脚本显式 --confirm-db=beian）。
 *
 * 用法：
 *   node scripts/migrate/84_device_notify_prefs_and_inventory_notify.js
 *   node scripts/migrate/84_device_notify_prefs_and_inventory_notify.js --apply --confirm-db=areon_test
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
const VERSION = '20261230-device-notify-prefs-inventory-expiry';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const NEW_TABLES = [
    {
        table: 'device_notify_prefs',
        sql: `CREATE TABLE IF NOT EXISTS \`device_notify_prefs\` (
  \`device_no\` varchar(100) NOT NULL,
  \`alarm_enabled\` tinyint NOT NULL DEFAULT '1' COMMENT '设备告警通知开关（低电量/故障/视频报警/告警恢复）',
  \`offline_enabled\` tinyint NOT NULL DEFAULT '1' COMMENT '设备离线通知开关（含离线恢复）',
  \`updated_by\` varchar(64) DEFAULT NULL,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`device_no\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备通知开关（关闭只影响通知，告警记录保留）'`,
        columns: ['device_no', 'alarm_enabled', 'offline_enabled', 'updated_by', 'updated_at'],
        indexes: []
    }
];

const NOTIFY_RULES = [
    {
        module: 'inventory', event_key: 'inventory.stock.expiring', severity_min: 'info',
        internal_enabled: 1, external_enabled: 0, channel_codes: '[]',
        recipient_rule: JSON.stringify({ permission: 'inventory.view' }), priority: 100, quiet_hours_respect: 1
    },
    {
        module: 'inventory', event_key: 'inventory.stock.expired', severity_min: 'info',
        internal_enabled: 1, external_enabled: 0, channel_codes: '[]',
        recipient_rule: JSON.stringify({ permission: 'inventory.view' }), priority: 100, quiet_hours_respect: 1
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
        `SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1`,
        [table]
    );
    return rows.length > 0;
}

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        safety.assertTarget(db.db, APPLY, confirmDb);
        await safety.assertTables(conn, ['devices', 'settings', 'notify_rules', 'schema_migrations']);

        const plan = [];
        for (const item of NEW_TABLES) {
            const existed = await tableExists(conn, item.table);
            plan.push({ table: item.table, type: 'table', action: existed ? 'EXISTS' : 'CREATE_TABLE' });
            if (APPLY && !existed) await conn.query(item.sql);
        }

        for (const rule of NOTIFY_RULES) {
            const [rows] = await conn.query(
                'SELECT id FROM notify_rules WHERE module=? AND event_key=? LIMIT 1',
                [rule.module, rule.event_key]
            );
            plan.push({ type: 'notify_rule', name: rule.event_key, action: rows.length ? 'EXISTS' : 'INSERT' });
            if (APPLY && !rows.length) {
                await conn.query(
                    `INSERT INTO notify_rules
                        (module, event_key, severity_min, internal_enabled, external_enabled, channel_codes,
                         template_code, recipient_rule, priority, quiet_hours_respect, enabled)
                     VALUES (?, ?, ?, ?, ?, CAST(? AS JSON), NULL, CAST(? AS JSON), ?, ?, 1)`,
                    [rule.module, rule.event_key, rule.severity_min, rule.internal_enabled,
                        rule.external_enabled, rule.channel_codes, rule.recipient_rule,
                        rule.priority, rule.quiet_hours_respect]
                );
            }
        }

        if (APPLY) {
            for (const item of NEW_TABLES) {
                await safety.assertTables(conn, [item.table]);
                await safety.assertColumns(conn, item.table, item.columns);
            }
            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'Device notify prefs and inventory expiry notify rules', db.db, SHA,
                    JSON.stringify({ plan: plan.filter((p) => p.action !== 'EXISTS') })]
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
    console.error('[migrate 84] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
