/**
 * 建立隔离测试库 areon_test（默认 dry-run）。
 *
 * 安全边界：
 * - 源库只执行 SELECT / SHOW；绝不写入源库。
 * - 目标库名硬编码为 areon_test；源库名等于目标库名时拒绝。
 * - 写操作必须 --apply 且 --confirm-source-db=<源库名>。
 * - 不复制 users 密码、会话、Token、通知密钥、settings、设备凭据。
 * - 测试账号只授予 areon_test.* 权限。
 * - 测试库密码、测试管理员密码只写入 .test-env（已在 .gitignore），不打印。
 *
 * 用法：
 *   node scripts/test-env/setup-db.js
 *   node scripts/test-env/setup-db.js --apply --confirm-source-db=beian
 *   node scripts/test-env/setup-db.js --apply --reset --confirm-source-db=beian
 *
 * 管理员凭据（仅创建库/用户时需要，不写入任何文件、不打印）：
 *   AREON_TEST_ADMIN_DB_USER / AREON_TEST_ADMIN_DB_PASSWORD
 *   也可临时写入 .test-env/admin.env（已忽略提交），执行完请删除。
 * 已由 DBA 建好库和账号时：
 *   AREON_TEST_DB_USER / AREON_TEST_DB_PASSWORD
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');

const ROOT = path.join(__dirname, '..', '..');
const TEST_ROOT = path.join(ROOT, '_dev', '.test-env');
const TEST_APP = path.join(TEST_ROOT, 'app');
const TARGET_DB = 'areon_test';
// 运行账号与管理员账号分离：管理员仅用于建库/建号，应用只使用受限运行账号
const RUNTIME_USER = 'areon_test_app';

const APPLY = process.argv.includes('--apply');
const RESET = process.argv.includes('--reset');
const confirmArg = process.argv.find((x) => x.startsWith('--confirm-source-db='));
const CONFIRM_SOURCE = confirmArg ? confirmArg.slice('--confirm-source-db='.length) : '';

function readEnv(file) {
    try { return dotenv.parse(fs.readFileSync(file)); } catch (_) { return {}; }
}

const rootEnv = readEnv(path.join(ROOT, '.env'));
const portalEnv = readEnv(path.join(ROOT, 'apps', 'portal', '.env'));
const pick = (k, fallback) => (rootEnv[k] !== undefined && rootEnv[k] !== ''
    ? rootEnv[k]
    : (portalEnv[k] !== undefined && portalEnv[k] !== '' ? portalEnv[k] : fallback));

const source = {
    host: pick('DB_HOST', '127.0.0.1'),
    port: Number(pick('DB_PORT', '3306')),
    database: pick('DB_NAME', ''),
    user: pick('MIGRATE_DB_USER', '') || pick('DB_USER', ''),
    password: pick('MIGRATE_DB_PASSWORD', '') || pick('DB_PASSWORD', '')
};

function fail(message) {
    console.error('SETUP_FAILED', message);
    process.exit(1);
}

function randomSecret() {
    return crypto.randomBytes(24).toString('base64url');
}

async function connect(cfg) {
    return mysql.createConnection({
        host: cfg.host, port: cfg.port, user: cfg.user,
        password: cfg.password, database: cfg.database || undefined,
        multipleStatements: false
    });
}

async function tableNames(conn) {
    const [rows] = await conn.query("SHOW FULL TABLES WHERE Table_type='BASE TABLE'");
    return rows.map((r) => Object.values(r)[0]);
}

async function copyStructure(sourceConn, targetConn, triggerOpts) {
    const tables = await tableNames(sourceConn);
    await targetConn.query('SET FOREIGN_KEY_CHECKS=0');
    for (const table of tables) {
        const [rows] = await sourceConn.query('SHOW CREATE TABLE ??', [table]);
        const ddl = rows[0]['Create Table'];
        await targetConn.query(ddl);
    }
    await targetConn.query('SET FOREIGN_KEY_CHECKS=1');

    let triggers = 0;
    const [tr] = await sourceConn.query('SHOW TRIGGERS');
    for (const row of tr) {
        const name = row.Trigger;
        const [detail] = await sourceConn.query('SHOW CREATE TRIGGER ??', [name]);
        const raw = Object.values(detail[0]).find((v) => typeof v === 'string' && v.startsWith('CREATE'));
        if (!raw) continue;
        let ddl = raw.replace(/DEFINER=`[^`]*`@`[^`]*`\s*/i, '');
        // 二进制日志开启时，普通账号无法创建触发器；改由管理员连接、并把 DEFINER 指向运行账号
        if (triggerOpts && triggerOpts.run) {
            const d = triggerOpts.definer;
            ddl = ddl.replace(/^CREATE\s+TRIGGER/i,
                'CREATE DEFINER=`' + d.user + '`@`' + d.host + '` TRIGGER');
            await triggerOpts.run(ddl);
        } else {
            await targetConn.query(ddl);
        }
        triggers += 1;
    }
    return { tables: tables.length, triggers };
}

async function columnNames(conn, table) {
    const [cols] = await conn.query('SHOW COLUMNS FROM ??', [table]);
    return cols
        .filter((c) => !/GENERATED/i.test(String(c.Extra || '')))
        .map((c) => c.Field);
}

function normalize(v) {
    if (v === undefined) return null;
    if (v && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v)) {
        return JSON.stringify(v);
    }
    return v;
}

async function copyTable(sourceConn, targetConn, table) {
    const cols = await columnNames(sourceConn, table);
    const [rows] = await sourceConn.query('SELECT * FROM ??', [table]);
    if (!rows.length) return 0;
    const colSql = cols.map((c) => '`' + c.replace(/`/g, '``') + '`').join(',');
    const chunk = 200;
    for (let i = 0; i < rows.length; i += chunk) {
        const values = rows.slice(i, i + chunk).map((r) => cols.map((c) => normalize(r[c])));
        await targetConn.query('INSERT INTO `' + table + '` (' + colSql + ') VALUES ?', [values]);
    }
    return rows.length;
}

async function seedTestData(sourceConn, targetConn) {
    const [branches] = await targetConn.query('SELECT id FROM branches ORDER BY id LIMIT 1');
    const branchId = branches.length ? Number(branches[0].id) : null;

    let devices = 0;
    for (let i = 1; i <= 3; i += 1) {
        const no = 'TEST-GPS-' + String(i).padStart(2, '0');
        const name = '测试定位终端 ' + i;
        const [r] = await targetConn.query(
            `INSERT INTO devices (device_no, name, device_type, status, remark)
             VALUES (?, ?, 'gps', 'enabled', '测试环境合成设备')`,
            [no, name]
        );
        await targetConn.query(
            `INSERT INTO device_config (branch_id, device_id, nickname, role, is_enabled, icon_type, remark)
             VALUES (?, ?, ?, 'default', 1, '0', '测试环境合成设备')`,
            [branchId, no, name]
        );
        await targetConn.query(
            `INSERT INTO device_services (device_id, service_type, endpoint, enabled, status)
             VALUES (?, 'gps_mqtt', 'mqtt', 1, 'unknown')`,
            [r.insertId]
        );
        devices += 1;
    }

    if (branchId) {
        // members 表有「禁止独立创建 Member」触发器，需在同一会话显式放行
        await targetConn.query('SET @dispatch_member_insert_ok = 1');
        await targetConn.query(
            `INSERT INTO members (name, agency, badge_number, status, branch_id)
             VALUES ('测试队员', '测试单位', 'TEST-0001', 'active', ?)`,
            [branchId]
        );
        await targetConn.query('SET @dispatch_member_insert_ok = NULL');
    }

    const adminPassword = 'Tst!' + crypto.randomBytes(9).toString('base64url');
    const hash = bcrypt.hashSync(adminPassword, 10);
    await targetConn.query(
        `INSERT INTO users
            (username, password_hash, role, status, member_id, disabled, password_pending, totp_enabled, is_owner)
         VALUES ('testadmin', ?, 'superadmin', 6, NULL, 0, 0, 0, 0)`,
        [hash]
    );
    fs.writeFileSync(path.join(TEST_ROOT, 'test-admin.txt'),
        'username=testadmin\npassword=' + adminPassword + '\n', 'utf8');

    return { devices, branch_id: branchId, admin_created: true };
}

function envText(dbPassword, sessionSecret, authKey, dbUser, gbKey) {
    return [
        'NODE_ENV=test',
        'AREON_ENV=test',
        'PORT=12001',
        'TRUST_PROXY=0',
        'SESSION_SECRET=' + sessionSecret,
        'TOKEN_ACCESS_TTL_SEC=900',
        'TOKEN_REFRESH_TTL_SEC=86400',
        'JWT_ISSUER=areon-dispatch-test',
        'JWT_AUDIENCE=areon-dispatch-test',
        'DB_HOST=' + source.host,
        'DB_PORT=' + source.port,
        'DB_NAME=' + TARGET_DB,
        'DB_USER=' + (dbUser || RUNTIME_USER),
        'DB_PASSWORD=' + dbPassword,
        'DB_UNIFIED=1',
        'SCHEMA_MANAGED=1',
        'DB_EXPECT_NAME=' + TARGET_DB,
        'DB_TIMEZONE=+08:00',
        'DB_POOL_CORE=4',
        'DB_POOL_TELEMETRY=2',
        'DEVICE_AUTH_KEY=' + authKey,
        'GB28181_SERVICE_KEY=' + gbKey,
        ''
    ].join('\n');
}

function writeTestEnv(dbPassword, dbUser) {
    const sessionSecret = crypto.randomBytes(32).toString('hex');
    const authKey = crypto.randomBytes(24).toString('base64url');
    const gbKey = crypto.randomBytes(24).toString('base64url');
    const text = envText(dbPassword, sessionSecret, authKey, dbUser, gbKey);
    fs.writeFileSync(path.join(TEST_ROOT, 'test-db.env'), text, 'utf8');
    if (fs.existsSync(TEST_APP)) {
        fs.writeFileSync(path.join(TEST_APP, '.env'), text, 'utf8');
        const rtlsEnv = [
            'DB_HOST=' + source.host,
            'DB_PORT=' + source.port,
            'DB_NAME=' + TARGET_DB,
            'DB_USER=' + (dbUser || RUNTIME_USER),
            'DB_PASSWORD=' + dbPassword,
            'SCHEMA_MANAGED=1',
            ''
        ].join('\n');
        fs.writeFileSync(path.join(TEST_APP, 'apps', 'rtls', '.env'), rtlsEnv, 'utf8');
        fs.writeFileSync(path.join(TEST_APP, 'apps', 'portal', '.env'), [
            'DB_HOST=' + source.host,
            'DB_PORT=' + source.port,
            'DB_NAME=' + TARGET_DB,
            'DB_USER=' + (dbUser || RUNTIME_USER),
            'DB_PASSWORD=' + dbPassword,
            'SCHEMA_MANAGED=1',
            ''
        ].join('\n'), 'utf8');
        fs.writeFileSync(path.join(TEST_APP, 'apps', 'wbgt', '.env'), [
            'PG_HOST=',
            'PG_USER=',
            'PG_PASSWORD=',
            'PG_DATABASE=',
            'PG_PORT=5432',
            ''
        ].join('\n'), 'utf8');
    }
    return { sessionSecret, authKey };
}

async function main() {
    if (process.argv.includes('--env-only')) {
        const existing = readEnv(path.join(TEST_ROOT, 'test-db.env'));
        if (!existing.DB_USER || !existing.DB_PASSWORD) {
            fail('--env-only 需要已存在的 .test-env/test-db.env');
        }
        const env = writeTestEnv(existing.DB_PASSWORD, existing.DB_USER);
        console.log(JSON.stringify({
            mode: 'ENV_ONLY',
            target_database: TARGET_DB,
            runtime_user: existing.DB_USER,
            env_written: ['.test-env/test-db.env', TEST_APP + '/.env'],
            session_secret_regenerated: !!env.sessionSecret
        }, null, 2));
        return;
    }
    if (!source.database) fail('源库未配置');
    if (source.database === TARGET_DB) fail('源库与测试库同名，拒绝执行');
    if (APPLY && CONFIRM_SOURCE !== source.database) {
        fail('必须提供 --confirm-source-db=' + source.database);
    }

    const sourceConn = await connect(source);
    const info = await sourceConn.query('SELECT VERSION() AS version, DATABASE() AS db');
    const [[v]] = info;
    const tables = await tableNames(sourceConn);
    const [triggers] = await sourceConn.query('SHOW TRIGGERS');

    if (!APPLY) {
        console.log(JSON.stringify({
            mode: 'DRY_RUN',
            source: { host: source.host, port: source.port, database: v.db, version: v.version },
            target: TARGET_DB,
            plan: {
                tables: tables.length,
                triggers: triggers.length,
                copy_data: ['schema_migrations', 'organizations', 'branches', 'sites', 'agencies'],
                seed: ['3 test devices', '1 test member', '1 superadmin testadmin']
            },
            note: '使用 --apply --confirm-source-db=' + v.db + ' 执行'
        }, null, 2));
        await sourceConn.end();
        return;
    }

    let dbPassword = String(process.env.AREON_TEST_DB_PASSWORD || '');
    let targetUser = String(
        process.env.AREON_TEST_DB_USER
        || process.env.AREON_TEST_RUNTIME_USER
        || RUNTIME_USER
    );
    const adminFile = readEnv(path.join(TEST_ROOT, 'admin.env'));
    const adminUser = String(process.env.AREON_TEST_ADMIN_DB_USER || adminFile.AREON_TEST_ADMIN_DB_USER || '');
    const adminPass = String(process.env.AREON_TEST_ADMIN_DB_PASSWORD || adminFile.AREON_TEST_ADMIN_DB_PASSWORD || '');

    if (adminUser && adminPass && targetUser === adminUser) {
        fail('运行账号不能与管理员账号相同；请使用独立的受限运行账号（默认 ' + RUNTIME_USER + '）');
    }

    if (adminUser && adminPass) {
        dbPassword = dbPassword || randomSecret();
        const admin = await connect({
            host: source.host, port: source.port, user: adminUser, password: adminPass
        });
        try {
            const [[t]] = await admin.query(
                'SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA=?', [TARGET_DB]
            );
            if (Number(t.c) > 0 && !RESET) {
                fail('目标库已有表；如需重建请加 --reset（只允许 areon_test）');
            }
            if (RESET) await admin.query('DROP DATABASE IF EXISTS `' + TARGET_DB + '`');
            await admin.query(
                'CREATE DATABASE IF NOT EXISTS `' + TARGET_DB + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci'
            );
            const pw = admin.escape(dbPassword);
            await admin.query(`CREATE USER IF NOT EXISTS '${targetUser}'@'%' IDENTIFIED BY ${pw}`);
            await admin.query(`ALTER USER '${targetUser}'@'%' IDENTIFIED BY ${pw}`);
            // 即使账号已存在，也收敛为最小权限，避免继承全局权限
            await admin.query(`REVOKE ALL PRIVILEGES, GRANT OPTION FROM '${targetUser}'@'%'`);
            await admin.query(
                `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, INDEX, REFERENCES,
                        CREATE TEMPORARY TABLES, LOCK TABLES, TRIGGER, EXECUTE
                 ON \`${TARGET_DB}\`.* TO '${targetUser}'@'%'`
            );
        } finally {
            await admin.end();
        }
    } else {
        if (RESET) {
            fail('--reset 需要管理员凭据（AREON_TEST_ADMIN_DB_USER/PASSWORD）来重建数据库');
        }
        if (!dbPassword) {
            fail('缺少管理员凭据（AREON_TEST_ADMIN_DB_USER/PASSWORD）或已建测试库凭据（AREON_TEST_DB_USER/PASSWORD）');
        }
    }

    const target = await connect({
        host: source.host, port: source.port, user: targetUser, password: dbPassword, database: TARGET_DB
    });
    try {
        const [[check]] = await target.query('SELECT DATABASE() AS db');
        if (check.db !== TARGET_DB) fail('目标连接不是 areon_test');
        const [existing] = await target.query(
            'SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA=?', [TARGET_DB]
        );
        if (Number(existing[0].c) > 0 && !RESET) fail('目标库已有表，拒绝覆盖（请加 --reset）');

        let triggerOpts = null;
        if (adminUser && adminPass) {
            triggerOpts = {
                definer: { user: targetUser, host: '%' },
                run: async (ddl) => {
                    const c = await connect({
                        host: source.host, port: source.port,
                        user: adminUser, password: adminPass, database: TARGET_DB
                    });
                    try { await c.query(ddl); } finally { await c.end(); }
                }
            };
        }
        let structure;
        try {
            structure = await copyStructure(sourceConn, target, triggerOpts);
        } catch (err) {
            if (err && err.code === 'ER_BINLOG_CREATE_ROUTINE_NEED_SUPER') {
                fail('创建触发器需要管理员账号（SUPER）或 DBA 开启 log_bin_trust_function_creators');
            }
            throw err;
        }
        let rows = 0;
        for (const table of ['schema_migrations', 'organizations', 'branches', 'sites', 'agencies']) {
            rows += await copyTable(sourceConn, target, table);
        }
        const seeded = await seedTestData(sourceConn, target);
        const env = writeTestEnv(dbPassword, targetUser);

        console.log(JSON.stringify({
            mode: 'APPLY',
            status: 'CREATED',
            source_database: v.db,
            target_database: TARGET_DB,
            structure,
            copied_rows: rows,
            seeded,
            env_written: ['.test-env/test-db.env', TEST_APP + '/.env'],
            secrets_written_to: ['.test-env/test-db.env', '.test-env/test-admin.txt'],
            session_secret_generated: !!env.sessionSecret
        }, null, 2));
    } finally {
        await target.end();
        await sourceConn.end();
    }
}

main().catch((err) => {
    console.error('SETUP_ERROR', err && err.code ? err.code : (err && err.message ? err.message : 'error'));
    process.exit(1);
});
