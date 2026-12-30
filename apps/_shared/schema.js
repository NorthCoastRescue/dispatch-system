/**
 * 首次安装 / 启动时自动补表（CREATE IF NOT EXISTS，不改已有结构）
 */
const fs = require('fs');
const path = require('path');

function splitSql(sql) {
    const stripped = String(sql || '')
        .split(/\r?\n/)
        .filter((line) => !/^\s*--/.test(line))
        .join('\n');
    return stripped
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
}

function tableNameFromCreate(stmt) {
    const m = String(stmt || '').match(
        /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(?:public\.)?[`"]?([A-Za-z0-9_]+)/i
    );
    return m ? m[1] : null;
}

function countCreateTables(filePath) {
    const sql = fs.readFileSync(filePath, 'utf8');
    let n = 0;
    for (const stmt of splitSql(sql)) {
        if (tableNameFromCreate(stmt)) n += 1;
    }
    return n;
}

async function runSqlFile(conn, filePath, onTable) {
    const sql = fs.readFileSync(filePath, 'utf8');
    for (const stmt of splitSql(sql)) {
        await conn.query(stmt);
        const name = tableNameFromCreate(stmt);
        if (name && typeof onTable === 'function') {
            await onTable(name);
        }
    }
}

/** [历史留档] 旧 org 库安装基线，统一安装不再使用；仅保留给历史脚本追溯。 */
async function ensureOrgSchema(conn, onTable) {
    await runSqlFile(conn, path.join(__dirname, 'sql', 'org.sql'), onTable);
}

/** [历史留档] 旧 mqttgps 库安装基线，统一安装不再使用；仅保留给历史脚本追溯。 */
async function ensureRtlsSchema(conn, onTable) {
    await runSqlFile(conn, path.join(__dirname, 'sql', 'rtls.sql'), onTable);
}

/** 统一安装基线：一个数据库初始化全部业务表（含 RTLS、库存、表单） */
async function ensureUnifiedSchema(conn, onTable) {
    await runSqlFile(conn, path.join(__dirname, 'sql', 'schema.sql'), onTable);
}

/** WBGT（PostgreSQL）独立基线：与 MySQL 结构完全分离 */
async function ensureWbgtSchema(client, onTable) {
    await runSqlFile(client, path.join(__dirname, '..', 'wbgt', 'sql', 'schema.sql'), onTable);
}

function ident(name, fallback) {
    const s = String(name || '').trim();
    if (/^[A-Za-z0-9_]+$/.test(s)) return s;
    return fallback;
}

module.exports = {
    ensureUnifiedSchema,
    ensureOrgSchema,
    ensureRtlsSchema,
    ensureWbgtSchema,
    countCreateTables,
    ident
};
