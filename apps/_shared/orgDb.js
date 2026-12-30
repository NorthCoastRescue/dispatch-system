/**
 * 组织主库连接（统一数据库）
 *
 * 历史名称保留：getOrgPool() 现为统一 Core Pool 的兼容别名。
 * 实际池管理与配置见 apps/_shared/db.js。
 */
'use strict';

const { getCorePool } = require('./db');

function getOrgPool() {
    return getCorePool();
}

async function ensureSessionTables(db) {
    if (require('./schemaContract').managed()) return true;
    const conn = db || getOrgPool();
    await conn.query(`
        CREATE TABLE IF NOT EXISTS sessions (
          session_id VARCHAR(128) NOT NULL,
          expires INT UNSIGNED NOT NULL,
          data MEDIUMTEXT,
          PRIMARY KEY (session_id),
          KEY idx_sessions_expires (expires)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await conn.query(`
        CREATE TABLE IF NOT EXISTS auth_refresh_tokens (
          jti VARCHAR(64) NOT NULL,
          user_id INT NOT NULL,
          username VARCHAR(64) NULL,
          role VARCHAR(32) NULL,
          member_id INT NULL,
          family_id VARCHAR(64) NOT NULL,
          exp INT UNSIGNED NOT NULL,
          revoked TINYINT NOT NULL DEFAULT 0,
          PRIMARY KEY (jti),
          KEY idx_art_user (user_id),
          KEY idx_art_exp (exp)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
}

module.exports = { getOrgPool, ensureSessionTables };
