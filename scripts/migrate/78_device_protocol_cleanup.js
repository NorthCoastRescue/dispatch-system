/**
 * 迁移 78：设备接入协议字段 + 移除设备扫描/发现残留。
 *
 * - devices 增加 access_protocol（mqtt/gb28181/rs232），按已有 GB28181 绑定与设备类型回填；
 * - 按 access_protocol 归一化 device_services 中的协议服务行；
 * - 删除 device_discoveries / device_scan_tasks（prod 已确认为 0 行）；
 * - 删除 device.scan 权限授权；
 * - 幂等；默认 dry-run；仅允许对 areon_test apply（gb28181_safety 白名单）。
 *
 * 回滚/恢复方案：access_protocol 列可保留；扫描表删除后不可恢复（如需恢复从备份还原）。
 *
 * 用法：
 *   node scripts/migrate/78_device_protocol_cleanup.js
 *   node scripts/migrate/78_device_protocol_cleanup.js --apply --confirm-db=areon_test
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
const VERSION = '20261220-device-protocol-cleanup';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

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
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1`, [table]
    );
    return rows.length > 0;
}

async function columnExists(conn, table, column) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=? LIMIT 1`, [table, column]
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

        const hasProtocol = await columnExists(conn, 'devices', 'access_protocol');
        const hasGb = await tableExists(conn, 'device_gb28181');
        const hasDiscoveries = await tableExists(conn, 'device_discoveries');
        const hasScanTasks = await tableExists(conn, 'device_scan_tasks');
        const hasGrants = await tableExists(conn, 'perm_role_grants');

        const plan = {
            add_access_protocol: !hasProtocol,
            backfill_access_protocol: true,
            sync_device_services: true,
            drop_device_discoveries: hasDiscoveries,
            drop_device_scan_tasks: hasScanTasks,
            delete_device_scan_grants: hasGrants
        };

        if (APPLY) {
            if (!hasProtocol) {
                await conn.query(
                    "ALTER TABLE devices ADD COLUMN access_protocol varchar(16) NOT NULL DEFAULT '' COMMENT 'mqtt/gb28181/rs232'"
                );
            }
            await safety.assertColumns(conn, 'devices', ['access_protocol']);

            const gbCase = hasGb
                ? 'WHEN EXISTS (SELECT 1 FROM device_gb28181 g WHERE g.device_id=d.id) THEN \'gb28181\''
                : '';
            await conn.query(
                `UPDATE devices d SET d.access_protocol = CASE
                    ${gbCase}
                    WHEN d.device_type IN ('camera','bodycam') THEN 'gb28181'
                    ELSE 'mqtt' END
                 WHERE d.access_protocol IS NULL OR d.access_protocol=''`
            );

            const [devices] = await conn.query('SELECT id, device_type, access_protocol FROM devices');
            for (const d of devices) {
                const protocol = ['mqtt', 'gb28181', 'rs232'].indexOf(d.access_protocol) !== -1
                    ? d.access_protocol : 'mqtt';
                const serviceType = protocol === 'mqtt'
                    ? (d.device_type === 'gps' ? 'gps_mqtt' : 'mqtt') : protocol;
                await conn.query(
                    `DELETE FROM device_services
                      WHERE device_id=? AND service_type IN ('gps_mqtt','mqtt','gb28181','rs232')
                        AND service_type<>?`,
                    [d.id, serviceType]
                );
                await conn.query(
                    `INSERT INTO device_services (device_id, service_type, endpoint, enabled, status)
                     VALUES (?, ?, ?, 1, 'unknown')
                     ON DUPLICATE KEY UPDATE enabled=values(enabled)`,
                    [d.id, serviceType, protocol === 'mqtt' ? 'mqtt' : protocol]
                );
            }

            if (hasDiscoveries) await conn.query('DROP TABLE IF EXISTS device_discoveries');
            if (hasScanTasks) await conn.query('DROP TABLE IF EXISTS device_scan_tasks');
            if (hasGrants) {
                await conn.query("DELETE FROM perm_role_grants WHERE permission_code='device.scan'");
            }

            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',
                    detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'Device access protocol and scan cleanup', db.db, SHA, JSON.stringify(plan)]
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
    console.error('[migrate 78] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
