/**
 * 测试库逻辑备份（只针对 areon_test，使用受限运行账号，不需要 SUPER）。
 *
 * 输出 JSON（结构 + 数据 + 触发器），存放到 .test-env/backups/（已忽略提交）。
 * 用法：node scripts/test-env/backup-db.js [--out=<file>]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const ROOT = path.join(__dirname, '..', '..');
const TEST_ENV = path.join(ROOT, '_dev', '.test-env', 'test-db.env');
const BACKUP_DIR = path.join(ROOT, '_dev', '.test-env', 'backups');
const TARGET_DB = 'areon_test';

const outArg = process.argv.find((x) => x.startsWith('--out='));
const outFile = outArg
    ? path.resolve(outArg.slice('--out='.length))
    : path.join(BACKUP_DIR, 'areon_test_' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');

function normalize(v) {
    if (v === undefined || v === null) return null;
    if (v instanceof Date) return v.toISOString().slice(0, 19).replace('T', ' ');
    if (Buffer.isBuffer(v)) return { __buffer_base64: v.toString('base64') };
    if (typeof v === 'object') return JSON.stringify(v);
    return v;
}

(async () => {
    if (!fs.existsSync(TEST_ENV)) {
        console.error('BACKUP_FAILED 缺少 .test-env/test-db.env');
        process.exit(1);
    }
    const env = dotenv.parse(fs.readFileSync(TEST_ENV));
    if (env.DB_NAME !== TARGET_DB) {
        console.error('BACKUP_FAILED 仅允许备份 ' + TARGET_DB);
        process.exit(1);
    }
    const conn = await mysql.createConnection({
        host: env.DB_HOST, port: Number(env.DB_PORT || '3306'),
        user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME,
        dateStrings: true, supportBigNumbers: true, bigNumberStrings: true
    });
    try {
        const [[who]] = await conn.query('SELECT DATABASE() AS db');
        if (who.db !== TARGET_DB) {
            console.error('BACKUP_FAILED 当前连接不是 ' + TARGET_DB);
            process.exit(1);
        }
        const [tables] = await conn.query("SHOW FULL TABLES WHERE Table_type='BASE TABLE'");
        const names = tables.map((r) => Object.values(r)[0]);
        const dump = { database: TARGET_DB, created_at: new Date().toISOString(), tables: [], triggers: [] };
        let totalRows = 0;
        for (const name of names) {
            const [[ddlRow]] = await conn.query('SHOW CREATE TABLE ??', [name]);
            const ddl = ddlRow['Create Table'];
            const [cols] = await conn.query('SHOW COLUMNS FROM ??', [name]);
            const usable = cols
                .filter((c) => !/GENERATED/i.test(String(c.Extra || '')))
                .map((c) => c.Field);
            const [rows] = await conn.query('SELECT * FROM ??', [name]);
            const mapped = rows.map((r) => usable.map((c) => normalize(r[c])));
            dump.tables.push({ name, ddl, columns: usable, rows: mapped });
            totalRows += mapped.length;
        }
        const [triggers] = await conn.query('SHOW TRIGGERS');
        for (const t of triggers) {
            const [detail] = await conn.query('SHOW CREATE TRIGGER ??', [t.Trigger]);
            const raw = Object.values(detail[0]).find((v) => typeof v === 'string' && v.startsWith('CREATE'));
            if (raw) dump.triggers.push({ name: t.Trigger, ddl: raw });
        }
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, JSON.stringify(dump), 'utf8');
        console.log(JSON.stringify({
            status: 'BACKUP_OK',
            database: TARGET_DB,
            tables: dump.tables.length,
            rows: totalRows,
            triggers: dump.triggers.length,
            file: path.relative(ROOT, outFile),
            bytes: fs.statSync(outFile).size
        }, null, 2));
    } finally {
        await conn.end();
    }
})().catch((err) => {
    console.error('BACKUP_ERROR', err && err.code ? err.code : 'error', String(err && err.message || '').slice(0, 200));
    process.exit(1);
});
