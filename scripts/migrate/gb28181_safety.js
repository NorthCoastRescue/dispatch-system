'use strict';

/** GB28181 相关迁移的公共安全保护：测试库白名单、前置表/列/索引核验。 */

const TEST_DATABASES = new Set(['areon_test']);

function assertTarget(dbName, apply, confirmDb) {
    if (!apply) return;
    if (confirmDb !== dbName) throw new Error('必须提供 --confirm-db=' + dbName);
    if (!TEST_DATABASES.has(String(dbName || ''))) {
        throw new Error('迁移目标库不在测试白名单（areon_test）：' + dbName + '，拒绝执行');
    }
}

async function assertTables(conn, tables) {
    for (const table of tables || []) {
        const [rows] = await conn.query(
            `SELECT 1 FROM information_schema.TABLES
              WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1`,
            [table]
        );
        if (!rows.length) throw new Error('前置表缺失：' + table + '，拒绝执行且不写入 applied');
    }
}

async function assertColumns(conn, table, columns) {
    for (const column of columns || []) {
        const [rows] = await conn.query(
            `SELECT 1 FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=? LIMIT 1`,
            [table, column]
        );
        if (!rows.length) throw new Error('迁移后核验失败：' + table + '.' + column + ' 不存在，不写入 applied');
    }
}

async function assertIndexes(conn, table, indexes) {
    for (const index of indexes || []) {
        const [rows] = await conn.query(
            `SELECT 1 FROM information_schema.STATISTICS
              WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? LIMIT 1`,
            [table, index]
        );
        if (!rows.length) throw new Error('迁移后核验失败：' + table + ' 索引 ' + index + ' 不存在，不写入 applied');
    }
}

module.exports = { TEST_DATABASES, assertTarget, assertTables, assertColumns, assertIndexes };
