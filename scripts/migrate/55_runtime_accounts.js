/**
 * 迁移 55：数据库账号分权
 *
 * 建立四类账号：
 *   areon_app      运行时 DML
 *   areon_migrate  本库迁移 DDL/DML
 *   areon_backup   只读备份
 *   areon_readonly 只读审计
 *
 * 密码只生成并写入独立保密文件，不打印到日志，不提交到代码仓库。
 * 旧账号不会自动撤销；必须在服务切换并验证后单独退役。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const ROOT = path.join(__dirname, '..', '..');
const APPLY = process.argv.includes('--apply');
const confirmArg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = confirmArg ? confirmArg.slice('--confirm-db='.length) : '';
const remoteRoot = process.env.AREON_REMOTE_ROOT || '\\\\192.168.1.18\\统一平台';
const secretFile = process.env.AREON_ACCOUNT_SECRET_FILE ||
    path.join('H:\\areon-db-backups', 'areon-accounts-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
const VERSION = '20261204-runtime-accounts';
const SCRIPT_SHA256 = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const ACCOUNTS = {
    areon_app: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    areon_migrate: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'INDEX', 'REFERENCES', 'CREATE VIEW', 'SHOW VIEW', 'TRIGGER', 'CREATE ROUTINE', 'ALTER ROUTINE', 'EXECUTE'],
    areon_backup: ['SELECT', 'LOCK TABLES', 'SHOW VIEW', 'TRIGGER', 'EVENT'],
    areon_readonly: ['SELECT', 'SHOW VIEW']
};

function readConfig() {
    const root = dotenv.parse(fs.readFileSync(path.join(ROOT, '.env')));
    const portalPath = path.join(ROOT, 'apps', 'portal', '.env');
    const portal = fs.existsSync(portalPath) ? dotenv.parse(fs.readFileSync(portalPath)) : {};
    const pick = (key, fallback) => root[key] || portal[key] || process.env[key] || fallback;
    return {
        host: pick('DB_HOST', '127.0.0.1'),
        port: Number(pick('DB_PORT', '3306')) || 3306,
        user: pick('DB_USER', ''),
        password: pick('DB_PASSWORD', ''),
        database: pick('DB_NAME', '')
    };
}

function qident(v) {
    return '`' + String(v).replace(/`/g, '``') + '`';
}

function qaccount(user) {
    return mysql.escape(user) + '@' + mysql.escape('%');
}

function updateEnvFile(file, values) {
    if (!fs.existsSync(file)) return false;
    const original = fs.readFileSync(file, 'utf8');
    const newline = original.includes('\r\n') ? '\r\n' : '\n';
    const lines = original.split(/\r?\n/);
    const seen = new Set();
    const out = lines.map((line) => {
        const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
        if (!m || values[m[1]] === undefined) return line;
        seen.add(m[1]);
        return m[1] + '=' + values[m[1]];
    });
    for (const [key, value] of Object.entries(values)) {
        if (!seen.has(key)) out.push(key + '=' + value);
    }
    const text = out.join(newline).replace(/(?:\r?\n)*$/, newline);
    if (text !== original) fs.writeFileSync(file, text, 'utf8');
    return true;
}

async function accountCanConnect(config, user, password, ddlMustFail) {
    const conn = await mysql.createConnection({
        host: config.host, port: config.port, user, password,
        database: config.database, multipleStatements: false, connectTimeout: 10000
    });
    try {
        await conn.query('SELECT 1');
        if (ddlMustFail) {
            try {
                await conn.query('CREATE TABLE `__areon_permission_probe` (`id` INT)');
                throw new Error('运行时账号意外拥有建表权限');
            } catch (err) {
                if (err && (err.code === 'ER_TABLEACCESS_DENIED_ERROR' || err.code === 'ER_DBACCESS_DENIED_ERROR')) return true;
                throw err;
            }
        }
        return true;
    } finally {
        await conn.end();
    }
}

async function main() {
    const config = readConfig();
    if (!config.user) throw new Error('缺少管理连接 DB_USER');
    const conn = await mysql.createConnection({
        host: config.host, port: config.port, user: config.user,
        password: config.password, database: config.database,
        multipleStatements: false
    });
    try {
        const [[identity]] = await conn.query('SELECT DATABASE() db, VERSION() version');
        if (APPLY && confirmDb !== identity.db) {
            throw new Error(`执行账号迁移必须提供 --confirm-db=${identity.db}`);
        }
        console.log(JSON.stringify({
            mode: APPLY ? 'APPLY' : 'DRY_RUN',
            target: `${config.host}:${config.port}/${identity.db}`,
            accounts: Object.keys(ACCOUNTS),
            remote_env_root: remoteRoot,
            old_accounts_revoked: false
        }, null, 2));
        if (!APPLY) return;

        const credentials = {};
        for (const [user, privileges] of Object.entries(ACCOUNTS)) {
            const password = crypto.randomBytes(32).toString('base64url');
            credentials[user] = { user, password, privileges };
            await conn.query(`CREATE USER IF NOT EXISTS ${qaccount(user)} IDENTIFIED BY ${mysql.escape(password)}`);
            await conn.query(`ALTER USER ${qaccount(user)} IDENTIFIED BY ${mysql.escape(password)}`);
            await conn.query(`REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${qaccount(user)}`).catch((err) => {
                if (!err || err.code !== 'ER_NONEXISTING_GRANT') throw err;
            });
            await conn.query(
                `GRANT ${privileges.join(', ')} ON ${qident(identity.db)}.* TO ${qaccount(user)}`
            );
        }

        fs.mkdirSync(path.dirname(secretFile), { recursive: true });
        fs.writeFileSync(secretFile, JSON.stringify(credentials, null, 2), { encoding: 'utf8', mode: 0o600 });

        await accountCanConnect(config, 'areon_app', credentials.areon_app.password, true);
        await accountCanConnect(config, 'areon_migrate', credentials.areon_migrate.password, false);
        await accountCanConnect(config, 'areon_backup', credentials.areon_backup.password, true);
        await accountCanConnect(config, 'areon_readonly', credentials.areon_readonly.password, true);

        const runtimeValues = {
            DB_USER: 'areon_app',
            DB_PASSWORD: credentials.areon_app.password,
            DB_NAME: identity.db,
            SCHEMA_MANAGED: '1'
        };
        const updated = [];
        for (const rel of ['.env', 'apps/portal/.env', 'apps/rms/.env', 'apps/rtls/.env']) {
            const file = path.join(remoteRoot, rel);
            if (updateEnvFile(file, runtimeValues)) updated.push(file);
        }

        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
             ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
            [VERSION, 'Least-privilege database accounts', identity.db, SCRIPT_SHA256,
                JSON.stringify({ accounts: Object.keys(ACCOUNTS), remote_env_files: updated, old_accounts_revoked: false })]
        );
        console.log(JSON.stringify({
            status: 'APPLIED',
            accounts: Object.keys(ACCOUNTS),
            secret_file: secretFile,
            remote_env_files_updated: updated.length,
            old_accounts_revoked: false,
            note: '旧账号将在新服务重启并通过验证后退役'
        }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => {
    console.error('ACCOUNT_MIGRATION_FAILED', err && err.code || '', err && err.message || err);
    process.exitCode = 1;
});
