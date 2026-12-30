/**
 * 迁移 70：GB28181 设备扩展与通道目录。
 *
 * - device_gb28181：一台设备一条，SIP 编号唯一
 * - device_gb28181_channels：通道目录，仅对已登记且授权的设备写入
 * - 只加不删；幂等；默认 dry-run；仅允许对 areon_test 执行 --apply
 *
 * 回滚/恢复方案：不提供自动 DROP 回滚（可能丢失已写入的注册/目录历史）。
 *   如需撤销：先停止 SIP/媒体服务并备份，再由 DBA 按依赖顺序人工处理新增表；禁止对存量表自动化 DROP。
 *
 * 用法：
 *   node scripts/migrate/70_gb28181.js
 *   node scripts/migrate/70_gb28181.js --apply --confirm-db=<库名>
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
const VERSION = '20261213-gb28181';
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
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1`,
        [table]
    );
    return rows.length > 0;
}

const DDL = {
    device_gb28181: `
        CREATE TABLE IF NOT EXISTS device_gb28181 (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            device_id INT UNSIGNED NOT NULL,
            sip_device_id VARCHAR(20) NOT NULL COMMENT '20 位国标设备编号',
            sip_realm VARCHAR(64) DEFAULT NULL,
            sip_username VARCHAR(64) DEFAULT NULL,
            transport VARCHAR(8) NOT NULL DEFAULT 'UDP',
            register_status VARCHAR(16) NOT NULL DEFAULT 'unknown' COMMENT 'unknown/registered/offline/rejected',
            last_register_at DATETIME DEFAULT NULL,
            last_heartbeat_at DATETIME DEFAULT NULL,
            channel_count INT NOT NULL DEFAULT 0,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uk_gb_device (device_id),
            UNIQUE KEY uk_gb_sip (sip_device_id),
            KEY idx_gb_status (register_status, last_heartbeat_at),
            CONSTRAINT fk_gb_device FOREIGN KEY (device_id) REFERENCES devices (id)
                ON DELETE CASCADE ON UPDATE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
          COMMENT='GB28181 设备扩展（SIP 身份与注册状态）'`,
    device_gb28181_channels: `
        CREATE TABLE IF NOT EXISTS device_gb28181_channels (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            device_id INT UNSIGNED NOT NULL,
            channel_id VARCHAR(64) NOT NULL,
            name VARCHAR(128) DEFAULT NULL,
            status VARCHAR(16) NOT NULL DEFAULT 'unknown',
            ptz_type VARCHAR(32) DEFAULT NULL,
            last_sync_at DATETIME DEFAULT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uk_gb_channel (device_id, channel_id),
            KEY idx_gb_channel_status (status),
            CONSTRAINT fk_gb_channel_device FOREIGN KEY (device_id) REFERENCES devices (id)
                ON DELETE CASCADE ON UPDATE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
          COMMENT='GB28181 通道目录'`
};

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({
        host: c.host, port: c.port, user: c.user, password: c.password, database: c.database
    });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        safety.assertTarget(db.db, APPLY, confirmDb);
        if (APPLY) await safety.assertTables(conn, ['devices']);

        const plan = [];
        for (const [table, ddl] of Object.entries(DDL)) {
            const exists = await tableExists(conn, table);
            plan.push({ type: 'table', name: table, action: exists ? 'EXISTS' : 'ADD' });
            if (!exists && APPLY) await conn.query(ddl);
        }
        if (APPLY) {
            await safety.assertColumns(conn, 'device_gb28181', [
                'id', 'device_id', 'sip_device_id', 'sip_realm', 'sip_username', 'transport',
                'register_status', 'last_register_at', 'last_heartbeat_at', 'channel_count',
                'created_at', 'updated_at'
            ]);
            await safety.assertIndexes(conn, 'device_gb28181', ['PRIMARY', 'uk_gb_device', 'uk_gb_sip', 'idx_gb_status']);
            await safety.assertColumns(conn, 'device_gb28181_channels', [
                'id', 'device_id', 'channel_id', 'name', 'status', 'ptz_type', 'last_sync_at',
                'created_at', 'updated_at'
            ]);
            await safety.assertIndexes(conn, 'device_gb28181_channels', ['PRIMARY', 'uk_gb_channel', 'idx_gb_channel_status']);
        }

        const [[devices]] = await conn.query('SELECT COUNT(*) c FROM devices');
        if (APPLY) {
            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',
                    detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'GB28181 device extension', db.db, SHA, JSON.stringify({ plan, devices: devices.c })]
            );
        }

        console.log(JSON.stringify({
            mode: APPLY ? 'APPLY' : 'DRY_RUN',
            database: db.db,
            migration: VERSION,
            plan,
            devices: devices.c
        }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => {
    console.error('[migrate 70] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
