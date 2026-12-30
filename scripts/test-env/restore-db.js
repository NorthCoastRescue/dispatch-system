/**
 * 测试库逻辑恢复（只针对 areon_test）。
 *
 * 默认 dry-run；实际恢复需：
 *   node scripts/test-env/restore-db.js --file=<备份.json> --apply --confirm-db=areon_test
 *
 * 触发器创建需要管理员账号（.test-env/admin.env），因为二进制日志下受限账号无 SUPER。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const ROOT = path.join(__dirname, '..', '..');
const TEST_ENV = path.join(ROOT, '_dev', '.test-env', 'test-db.env');
const ADMIN_ENV = path.join(ROOT, '_dev', '.test-env', 'admin.env');
const TARGET_DB = 'areon_test';

const APPLY = process.argv.includes('--apply');
const fileArg = process.argv.find((x) => x.startsWith('--file='));
const confirmArg = process.argv.find((x) => x.startsWith('--confirm-db='));
const CONFIRM = confirmArg ? confirmArg.slice('--confirm-db='.length) : '';
const FILE = fileArg ? path.resolve(fileArg.slice('--file='.length)) : '';

function revive(v) {
    if (v && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, '__buffer_base64')) {
        return Buffer.from(v.__buffer_base64, 'base64');
    }
    return v;
}

(async () => {
    if (!FILE || !fs.existsSync(FILE)) {
        console.error('RESTORE_FAILED 缺少 --file=<备份.json>');
        process.exit(1);
    }
    const dump = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (dump.database !== TARGET_DB) {
        console.error('RESTORE_FAILED 备份不属于 ' + TARGET_DB);
        process.exit(1);
    }
    if (!APPLY) {
        console.log(JSON.stringify({
            mode: 'DRY_RUN',
            target: TARGET_DB,
            tables: dump.tables.length,
            triggers: dump.triggers.length,
            note: '使用 --apply --confirm-db=' + TARGET_DB + ' 执行'
        }, null, 2));
        return;
    }
    if (CONFIRM !== TARGET_DB) {
        console.error('RESTORE_FAILED 必须提供 --confirm-db=' + TARGET_DB);
        process.exit(1);
    }

    const env = dotenv.parse(fs.readFileSync(TEST_ENV));
    const admin = fs.existsSync(ADMIN_ENV) ? dotenv.parse(fs.readFileSync(ADMIN_ENV)) : {};

    const conn = await mysql.createConnection({
        host: env.DB_HOST, port: Number(env.DB_PORT || '3306'),
        user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME,
        multipleStatements: false, supportBigNumbers: true
    });
    let triggerRunner = null;
    if (admin.AREON_TEST_ADMIN_DB_USER && admin.AREON_TEST_ADMIN_DB_PASSWORD) {
        triggerRunner = async (ddl) => {
            const c = await mysql.createConnection({
                host: env.DB_HOST, port: Number(env.DB_PORT || '3306'),
                user: admin.AREON_TEST_ADMIN_DB_USER,
                password: admin.AREON_TEST_ADMIN_DB_PASSWORD,
                database: TARGET_DB
            });
            try { await c.query(ddl); } finally { await c.end(); }
        };
    }
    try {
        const [[who]] = await conn.query('SELECT DATABASE() AS db');
        if (who.db !== TARGET_DB) {
            console.error('RESTORE_FAILED 当前连接不是 ' + TARGET_DB);
            process.exit(1);
        }

        await conn.query('SET FOREIGN_KEY_CHECKS=0');
        const [existing] = await conn.query("SHOW FULL TABLES WHERE Table_type='BASE TABLE'");
        for (const r of existing) {
            const name = Object.values(r)[0];
            await conn.query('DROP TABLE IF EXISTS ??', [name]);
        }

        let rows = 0;
        for (const t of dump.tables) {
            await conn.query(t.ddl);
            if (t.rows.length) {
                const colSql = t.columns.map((c) => '`' + c.replace(/`/g, '``') + '`').join(',');
                const values = t.rows.map((r) => r.map(revive));
                await conn.query('INSERT INTO `' + t.name + '` (' + colSql + ') VALUES ?', [values]);
                rows += values.length;
            }
        }
        await conn.query('SET FOREIGN_KEY_CHECKS=1');

        // 触发器：优先用管理员连接并指定 DEFINER 为运行账号
        let triggers = 0;
        for (const t of dump.triggers) {
            let ddl = t.ddl.replace(/DEFINER=`[^`]*`@`[^`]*`\s*/i, '');
            if (triggerRunner) {
                ddl = ddl.replace(/^CREATE\s+TRIGGER/i,
                    'CREATE DEFINER=`' + env.DB_USER + '`@`%` TRIGGER');
                await triggerRunner(ddl);
            } else {
                await conn.query(ddl);
            }
            triggers += 1;
        }

        console.log(JSON.stringify({
            status: 'RESTORED',
            database: TARGET_DB,
            tables: dump.tables.length,
            rows,
            triggers,
            file: path.relative(ROOT, FILE)
        }, null, 2));
    } finally {
        await conn.end();
    }
})().catch((err) => {
    console.error('RESTORE_ERROR', err && err.code ? err.code : 'error', String(err && err.message || '').slice(0, 200));
    process.exit(1);
});
