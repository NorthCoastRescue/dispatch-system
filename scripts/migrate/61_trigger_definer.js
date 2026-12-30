/** 迁移 61：将数据库触发器的 DEFINER 从旧超级账号切换到专用迁移账号。 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const APPLY = process.argv.includes('--apply');
const arg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = arg ? arg.slice('--confirm-db='.length) : '';
const VERSION = '20261205-trigger-definer';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const TRIGGERS = [
    ['auth_login_logs_no_delete', `CREATE DEFINER=__DEFINER__ TRIGGER auth_login_logs_no_delete
        BEFORE DELETE ON auth_login_logs FOR EACH ROW
        BEGIN
          IF IFNULL(@auth_login_log_purge, 0) <> 1 THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'auth_login_logs immutable';
          END IF;
        END`],
    ['auth_login_logs_no_update', `CREATE DEFINER=__DEFINER__ TRIGGER auth_login_logs_no_update
        BEFORE UPDATE ON auth_login_logs FOR EACH ROW
        BEGIN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'auth_login_logs immutable';
        END`],
    ['trg_members_guard_delete', `CREATE DEFINER=__DEFINER__ TRIGGER trg_members_guard_delete
        BEFORE DELETE ON members FOR EACH ROW
        BEGIN
          IF EXISTS(SELECT 1 FROM users WHERE member_id=OLD.id) THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Member 仍有关联账号，禁止单独删除';
          END IF;
        END`],
    ['trg_members_guard_insert', `CREATE DEFINER=__DEFINER__ TRIGGER trg_members_guard_insert
        BEFORE INSERT ON members FOR EACH ROW
        BEGIN
          IF COALESCE(@dispatch_member_insert_ok,@beian_member_insert_ok,0)<>1 THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='禁止独立创建 Member：必须通过 Member+User 事务创建';
          END IF;
        END`],
    ['trg_users_guard_delete', `CREATE DEFINER=__DEFINER__ TRIGGER trg_users_guard_delete
        BEFORE DELETE ON users FOR EACH ROW
        BEGIN
          IF COALESCE(@dispatch_member_pair_delete,@beian_member_pair_delete,0)<>1 THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='禁止单独删除 User：必须走 Member+User 成对删除流程';
          END IF;
        END`],
    ['trg_users_guard_member_move', `CREATE DEFINER=__DEFINER__ TRIGGER trg_users_guard_member_move
        BEFORE UPDATE ON users FOR EACH ROW
        BEGIN
          IF OLD.member_id IS NOT NULL AND NEW.member_id IS NOT NULL AND NEW.member_id<>OLD.member_id THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='禁止把既有账号改绑到其他 Member';
          END IF;
        END`]
];

function cfg() {
    const e = dotenv.parse(fs.readFileSync(path.join(__dirname, '..', '..', '.env')));
    return {
        host: e.DB_HOST,
        port: Number(e.DB_PORT || 3306),
        user: e.MIGRATE_DB_USER || e.DB_USER,
        password: e.MIGRATE_DB_PASSWORD || e.DB_PASSWORD,
        database: e.DB_NAME
    };
}

function adminCfg() {
    if (!process.env.TRIGGER_ADMIN_ENV) {
        throw new Error('APPLY 时必须通过 TRIGGER_ADMIN_ENV 指向旧管理员环境文件');
    }
    const e = dotenv.parse(fs.readFileSync(process.env.TRIGGER_ADMIN_ENV));
    return {
        host: e.DB_HOST,
        port: Number(e.DB_PORT || 3306),
        user: e.DB_USER,
        password: e.DB_PASSWORD,
        database: e.DB_NAME
    };
}

function sqlDefiner(account) {
    const at = account.lastIndexOf('@');
    if (at <= 0 || !/^[A-Za-z0-9_.@%-]+$/.test(account)) {
        throw new Error('无效的 DEFINER：' + account);
    }
    const user = account.slice(0, at).replace(/'/g, "''");
    const host = account.slice(at + 1).replace(/'/g, "''");
    return `'${user}'@'${host}'`;
}

function triggerSql(template, account) {
    return template.replace('__DEFINER__', sqlDefiner(account));
}

async function triggerState(conn) {
    const [rows] = await conn.query(
        `SELECT TRIGGER_NAME triggerName, DEFINER definer
           FROM information_schema.TRIGGERS
          WHERE TRIGGER_SCHEMA=DATABASE()
          ORDER BY TRIGGER_NAME`
    );
    return rows;
}

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({
        host: c.host,
        port: c.port,
        user: c.user,
        password: c.password,
        database: c.database,
        multipleStatements: false
    });
    let admin = null;
    try {
        const [[identity]] = await conn.query('SELECT DATABASE() db, CURRENT_USER() account');
        if (APPLY && confirmDb !== identity.db) {
            throw new Error('必须提供 --confirm-db=' + identity.db);
        }

        const [[ledger]] = await conn.query(
            'SELECT status FROM schema_migrations WHERE version=? LIMIT 1',
            [VERSION]
        );
        if (ledger && ledger.status === 'applied') {
            console.log(JSON.stringify({
                mode: 'ALREADY_APPLIED',
                version: VERSION,
                triggers: await triggerState(conn)
            }, null, 2));
            return;
        }

        const current = await triggerState(conn);
        const byName = new Map(current.map((row) => [row.triggerName, row]));
        const plan = TRIGGERS
            .filter(([name]) => byName.get(name)?.definer !== identity.account)
            .map(([name]) => ({
                trigger: name,
                from: byName.get(name)?.definer || null,
                to: identity.account
            }));

        console.log(JSON.stringify({
            mode: APPLY ? 'APPLY' : 'DRY_RUN',
            database: identity.db,
            account: identity.account,
            plan
        }, null, 2));
        if (!APPLY || plan.length === 0) return;

        const a = adminCfg();
        if (a.database !== identity.db) throw new Error('管理员连接数据库与迁移目标不一致');
        admin = await mysql.createConnection({
            host: a.host,
            port: a.port,
            user: a.user,
            password: a.password,
            database: a.database,
            multipleStatements: false
        });

        for (const [name, sql] of TRIGGERS) {
            const oldDefiner = byName.get(name)?.definer || null;
            await admin.query('DROP TRIGGER IF EXISTS `' + name + '`');
            try {
                await admin.query(triggerSql(sql, identity.account));
            } catch (error) {
                if (oldDefiner) {
                    await admin.query(triggerSql(sql, oldDefiner)).catch(() => {});
                }
                throw error;
            }
        }

        const verified = await triggerState(conn);
        const wrong = verified.filter((row) =>
            TRIGGERS.some(([name]) => name === row.triggerName) && row.definer !== identity.account
        );
        if (verified.length !== TRIGGERS.length || wrong.length) {
            throw new Error('触发器 DEFINER 校验失败：' + JSON.stringify(wrong));
        }

        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')`,
            [
                VERSION,
                'Bind trigger definers to migration account',
                identity.db,
                SHA,
                JSON.stringify({ plan, trigger_count: verified.length })
            ]
        );
        console.log(JSON.stringify({ status: 'APPLIED', actions: plan.length, triggers: verified }, null, 2));
    } finally {
        if (admin) await admin.end().catch(() => {});
        await conn.end();
    }
}

main().catch((e) => {
    console.error('MIGRATION_FAILED', e.code || '', e.message);
    process.exitCode = 1;
});
