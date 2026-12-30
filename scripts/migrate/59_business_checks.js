/** 迁移 59：业务枚举与状态一致性 CHECK。 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const APPLY = process.argv.includes('--apply');
const arg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = arg ? arg.slice('--confirm-db='.length) : '';
const VERSION = '20261204-business-checks';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');
const CHECKS = [
    ['device_bindings', 'chk_binding_subject_type', "subject_type IN ('member','unit')"],
    ['rtls_activity_members', 'chk_activity_subject_type', "subject_type IN ('member','device')"],
    ['event_assignments', 'chk_assignment_subject_type', "subject_type IN ('user','member')"],
    ['events', 'chk_event_location_type', "location_type IS NULL OR location_type IN ('outdoor','indoor')"],
    ['auth_refresh_tokens', 'chk_refresh_revoked', 'revoked IN (0,1)'],
    ['users', 'chk_user_disabled_reason',
        "disabled IN (0,1) AND disabled_admin IN (0,1) AND disabled_member IN (0,1) AND disabled = IF(disabled_admin=1 OR disabled_member=1,1,0)"]
];

function cfg() {
    const e = dotenv.parse(fs.readFileSync(path.join(__dirname, '..', '..', '.env')));
    return { host: e.DB_HOST, port: Number(e.DB_PORT || 3306), user: e.MIGRATE_DB_USER || e.DB_USER, password: e.MIGRATE_DB_PASSWORD || e.DB_PASSWORD, database: e.DB_NAME };
}
async function exists(conn, table, name) {
    const [r] = await conn.query("SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=?", [table, name]);
    return r.length > 0;
}

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        if (APPLY && confirmDb !== db.db) throw new Error('必须提供 --confirm-db=' + db.db);
        const plan = [];
        for (const [table, name, expr] of CHECKS) if (!(await exists(conn, table, name))) plan.push({ table, name, expr });
        console.log(JSON.stringify({ mode: APPLY ? 'APPLY' : 'DRY_RUN', database: db.db, plan }, null, 2));
        if (!APPLY) return;
        for (const item of plan) {
            await conn.query(`ALTER TABLE \`${item.table}\` ADD CONSTRAINT \`${item.name}\` CHECK (${item.expr})`);
        }
        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
             ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
            [VERSION, 'Business enum and state consistency checks', db.db, SHA, JSON.stringify({ checks: plan })]
        );
        console.log(JSON.stringify({ status: 'APPLIED', checks_added: plan.length }, null, 2));
    } finally {
        await conn.end();
    }
}
main().catch((e) => { console.error('MIGRATION_FAILED', e.code || '', e.message); process.exitCode = 1; });
