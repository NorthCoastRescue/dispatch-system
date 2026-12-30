/**
 * 迁移 69：设备级接入凭据（阶段二 2B）
 *
 * 新增 device_credentials：
 *   - 每设备每凭据类型只允许一条生效记录（active_key 生成列唯一）
 *   - 密文保存，不存明文
 *   - 记录版本、轮换、撤销与操作者
 *
 * 只加不删；幂等；默认 dry-run。
 * 用法：
 *   node scripts/migrate/69_device_credentials.js
 *   node scripts/migrate/69_device_credentials.js --apply --confirm-db=<库名>
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const APPLY = process.argv.includes('--apply');
const arg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = arg ? arg.slice('--confirm-db='.length) : '';
const VERSION = '20261212-device-credentials';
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

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({
        host: c.host, port: c.port, user: c.user, password: c.password, database: c.database
    });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        if (APPLY && confirmDb !== db.db) throw new Error('必须提供 --confirm-db=' + db.db);

        const exists = await tableExists(conn, 'device_credentials');
        const plan = [{ type: 'table', name: 'device_credentials', action: exists ? 'EXISTS' : 'ADD' }];
        if (!exists && APPLY) {
            await conn.query(`
                CREATE TABLE device_credentials (
                    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
                    device_id INT UNSIGNED NOT NULL,
                    credential_type VARCHAR(32) NOT NULL,
                    username VARCHAR(64) DEFAULT NULL,
                    secret_ciphertext TEXT NOT NULL,
                    version INT NOT NULL DEFAULT 1,
                    is_active TINYINT NOT NULL DEFAULT 1,
                    active_key VARCHAR(140) DEFAULT NULL COMMENT '生效唯一键：device_id:credential_type；撤销时置 NULL',
                    created_by VARCHAR(64) DEFAULT NULL,
                    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    rotated_at DATETIME DEFAULT NULL,
                    revoked_at DATETIME DEFAULT NULL,
                    PRIMARY KEY (id),
                    UNIQUE KEY uk_cred_active (active_key),
                    KEY idx_cred_device (device_id, credential_type),
                    KEY idx_cred_username (username),
                    CONSTRAINT fk_cred_device FOREIGN KEY (device_id) REFERENCES devices (id)
                        ON DELETE CASCADE ON UPDATE RESTRICT
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
                  COMMENT='设备接入凭据（密文，仅一条生效）'
            `);
        }

        const [[counts]] = await conn.query('SELECT COUNT(*) AS c FROM devices');
        if (APPLY) {
            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',
                    detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'Device credentials', db.db, SHA, JSON.stringify({ plan, devices: counts.c })]
            );
        }

        console.log(JSON.stringify({
            mode: APPLY ? 'APPLY' : 'DRY_RUN',
            database: db.db,
            migration: VERSION,
            plan,
            devices: counts.c
        }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => {
    console.error('[migrate 69] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
