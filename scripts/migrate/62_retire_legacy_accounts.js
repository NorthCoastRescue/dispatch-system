/** 迁移 62：在新服务验证完成后锁定旧数据库账号，保留账号以便回退。 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const APPLY = process.argv.includes('--apply');
const arg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = arg ? arg.slice('--confirm-db='.length) : '';
const VERSION = '20261205-retire-legacy-accounts';
const LEGACY_USERS = ['ceshi', 'org'];
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

function fileCfg(file) {
    const e = dotenv.parse(fs.readFileSync(file));
    return {
        host: e.DB_HOST,
        port: Number(e.DB_PORT || 3306),
        user: e.MIGRATE_DB_USER || e.DB_USER,
        password: e.MIGRATE_DB_PASSWORD || e.DB_PASSWORD,
        database: e.DB_NAME
    };
}

function adminCfg() {
    if (!process.env.LEGACY_ADMIN_ENV) {
        throw new Error('必须通过 LEGACY_ADMIN_ENV 指向旧管理员环境文件');
    }
    return fileCfg(process.env.LEGACY_ADMIN_ENV);
}

function checkActiveEnv(root) {
    if (!root) return [];
    const files = [
        '.env',
        path.join('apps', 'portal', '.env'),
        path.join('apps', 'rms', '.env'),
        path.join('apps', 'rtls', '.env')
    ];
    const found = [];
    for (const rel of files) {
        const file = path.join(root, rel);
        if (!fs.existsSync(file)) continue;
        const e = dotenv.parse(fs.readFileSync(file));
        if (LEGACY_USERS.includes(e.DB_USER)) found.push({ file, db_user: e.DB_USER });
    }
    return found;
}

async function main() {
    const migrationCfg = fileCfg(path.join(__dirname, '..', '..', '.env'));
    const conn = await mysql.createConnection(migrationCfg);
    const adminCfgValue = adminCfg();
    const admin = await mysql.createConnection(adminCfgValue);
    try {
        const [[identity]] = await admin.query('SELECT DATABASE() db, CURRENT_USER() account, CONNECTION_ID() id');
        if (APPLY && confirmDb !== identity.db) {
            throw new Error('必须提供 --confirm-db=' + identity.db);
        }
        const [[alreadyApplied]] = await conn.query(
            'SELECT status FROM schema_migrations WHERE version=? LIMIT 1',
            [VERSION]
        );
        if (alreadyApplied && alreadyApplied.status === 'applied') {
            console.log(JSON.stringify({ mode: 'ALREADY_APPLIED', version: VERSION }, null, 2));
            return;
        }

        const [[hardening]] = await conn.query(
            "SELECT status FROM schema_migrations WHERE version='20261205-trigger-definer' LIMIT 1"
        );
        if (!hardening || hardening.status !== 'applied') {
            throw new Error('触发器 DEFINER 迁移尚未 applied');
        }

        const [accounts] = await admin.query(
            `SELECT User user, Host host, account_locked locked
               FROM mysql.user
              WHERE User IN (?,?)
              ORDER BY User,Host`,
            LEGACY_USERS
        );
        const [active] = await admin.query(
            `SELECT USER user, HOST host, DB db, COMMAND command, TIME time
               FROM information_schema.PROCESSLIST
              WHERE ID<>? AND USER IN (?,?)
              ORDER BY USER,HOST`,
            [identity.id, ...LEGACY_USERS]
        );
        const [triggers] = await admin.query(
            `SELECT TRIGGER_NAME name, DEFINER definer
               FROM information_schema.TRIGGERS
              WHERE TRIGGER_SCHEMA=DATABASE()
                AND (DEFINER LIKE 'ceshi@%' OR DEFINER LIKE 'org@%')`
        );
        const [routines] = await admin.query(
            `SELECT ROUTINE_NAME name, DEFINER definer
               FROM information_schema.ROUTINES
              WHERE ROUTINE_SCHEMA=DATABASE()
                AND (DEFINER LIKE 'ceshi@%' OR DEFINER LIKE 'org@%')`
        );
        const [events] = await admin.query(
            `SELECT EVENT_NAME name, DEFINER definer
               FROM information_schema.EVENTS
              WHERE EVENT_SCHEMA=DATABASE()
                AND (DEFINER LIKE 'ceshi@%' OR DEFINER LIKE 'org@%')`
        );
        const [views] = await admin.query(
            `SELECT TABLE_NAME name, DEFINER definer
               FROM information_schema.VIEWS
              WHERE TABLE_SCHEMA=DATABASE()
                AND (DEFINER LIKE 'ceshi@%' OR DEFINER LIKE 'org@%')`
        );
        const envDependencies = checkActiveEnv(process.env.AREON_ENV_ROOT);
        const checks = {
            accounts,
            active,
            object_definers: { triggers, routines, events, views },
            env_dependencies: envDependencies
        };

        if (active.length || triggers.length || routines.length || events.length || views.length || envDependencies.length) {
            throw new Error('旧账号仍存在活动连接、对象 DEFINER 或环境依赖：' + JSON.stringify(checks));
        }

        const plan = accounts
            .filter((row) => row.locked !== 'Y')
            .map((row) => ({ user: row.user, host: row.host, action: 'ACCOUNT LOCK' }));
        console.log(JSON.stringify({
            mode: APPLY ? 'APPLY' : 'DRY_RUN',
            database: identity.db,
            checks,
            plan
        }, null, 2));
        if (!APPLY) return;

        for (const item of plan) {
            const user = item.user.replace(/'/g, "''");
            const host = item.host.replace(/'/g, "''");
            await admin.query(`ALTER USER '${user}'@'${host}' ACCOUNT LOCK`);
        }
        const [verified] = await admin.query(
            `SELECT User user, Host host, account_locked locked
               FROM mysql.user
              WHERE User IN (?,?)
              ORDER BY User,Host`,
            LEGACY_USERS
        );
        const unlocked = verified.filter((row) => row.locked !== 'Y');
        if (unlocked.length) {
            throw new Error('旧账号锁定校验失败：' + JSON.stringify(unlocked));
        }

        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')`,
            [
                VERSION,
                'Retire legacy database accounts',
                identity.db,
                SHA,
                JSON.stringify({ accounts: verified, reused: false })
            ]
        );
        console.log(JSON.stringify({ status: 'APPLIED', accounts: verified }, null, 2));
    } finally {
        await admin.end().catch(() => {});
        await conn.end();
    }
}

main().catch((e) => {
    console.error('MIGRATION_FAILED', e.code || '', e.message);
    process.exitCode = 1;
});
