/**
 * 04_create_target.js —— 创建目标统一库并建表
 *
 * 安全：
 * - 目标库已存在时：空库可复用；非空库一律拒绝（未确认归属）。
 * - 需要目标账号在 *.* 上具备 CREATE 权限。
 * - 不写业务数据，只建表 + 台账。
 *
 * 用法：MIGRATE_TARGET_HOST=... MIGRATE_TARGET_USER=... MIGRATE_TARGET_PASSWORD=... node scripts/migrate/04_create_target.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { ROOT, targetConfig, logger } = require('./lib');

const log = logger('create-target');

function splitSql(text) {
    return String(text)
        .split(/\r?\n/)
        .filter((line) => !/^\s*--/.test(line))
        .join('\n')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
}

async function main() {
    const tc = targetConfig();
    if (!tc.user) throw new Error('缺少目标库账号');
    const conn = await mysql.createConnection({
        host: tc.host, port: tc.port, user: tc.user, password: tc.password,
        multipleStatements: false, charset: 'utf8mb4', connectTimeout: 15000
    });
    try {
        const [exists] = await conn.query('SELECT SCHEMA_NAME s FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?', [tc.database]);
        if (exists.length) {
            const [tabs] = await conn.query(
                "SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE'", [tc.database]);
            if (tabs.length) {
                throw new Error('目标库 ' + tc.database + ' 已存在且包含 ' + tabs.length + ' 张表，拒绝覆盖；请人工确认归属或使用其他库名');
            }
            log.warn('目标库已存在但为空，复用：' + tc.database);
        } else {
            await conn.query('CREATE DATABASE `' + tc.database + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');
            log.info('已创建数据库 ' + tc.database);
        }
        await conn.query('USE `' + tc.database + '`');
        const schemaFile = path.join(ROOT, 'apps', '_shared', 'sql', 'schema.sql');
        const statements = splitSql(fs.readFileSync(schemaFile, 'utf8'));
        let n = 0;
        for (const stmt of statements) {
            if (!/^CREATE TABLE/i.test(stmt)) continue;
            await conn.query(stmt);
            n += 1;
        }
        log.info('建表完成：' + n + ' 张');
        await conn.query(
            "INSERT INTO schema_migrations (version,name,db_name,applied_by,status,detail,scope) VALUES (?,?,?,?,?,?,?)",
            ['20261115-unify-schema', 'Unified schema baseline', tc.database, 'migration-runner', 'applied',
                JSON.stringify({ tables: n, file: 'apps/_shared/sql/schema.sql' }), 'unified']
        );
        const [cnt] = await conn.query(
            "SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE'", [tc.database]);
        log.info('校验：目标库表数=' + cnt[0].n);
    } finally {
        await conn.end();
    }
}

main().catch((err) => {
    log.error('建库/建表失败：' + (err && err.message ? err.message : err));
    process.exit(1);
});
