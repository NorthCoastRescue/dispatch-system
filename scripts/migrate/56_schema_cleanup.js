/**
 * 迁移 56：生产结构清理
 *
 * 1) 删除从 volunteers 重命名后遗留、会阻止“直属站点成员”的复写 CHECK；
 * 2) 移除 event_tasks 上重复的唯一索引；
 * 3) 将历史索引名 uk_id_cards_vol 改为 uk_id_cards_member；
 * 4) 统一 org_admin_scopes 排序规则。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const APPLY = process.argv.includes('--apply');
const confirmArg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = confirmArg ? confirmArg.slice('--confirm-db='.length) : '';
const VERSION = '20261204-schema-cleanup';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

function config() {
    const r = dotenv.parse(fs.readFileSync(path.join(__dirname, '..', '..', '.env')));
    return { host: r.DB_HOST, port: Number(r.DB_PORT || 3306), user: r.DB_USER, password: r.DB_PASSWORD, database: r.DB_NAME };
}
async function hasCheck(conn, table, name) {
    const [r] = await conn.query("SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=? AND CONSTRAINT_TYPE='CHECK'", [table, name]);
    return r.length > 0;
}
async function hasIndex(conn, table, name) {
    const [r] = await conn.query("SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? LIMIT 1", [table, name]);
    return r.length > 0;
}

async function main() {
    const c = config();
    const conn = await mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        if (APPLY && confirmDb !== db.db) throw new Error('执行迁移必须提供 --confirm-db=' + db.db);
        const plan = [];
        if (await hasCheck(conn, 'members', 'chk_vol_org_scope')) plan.push('DROP CHECK members.chk_vol_org_scope');
        if (await hasIndex(conn, 'event_tasks', 'uk_task_event_no') && await hasIndex(conn, 'event_tasks', 'uk_event_task_no')) {
            plan.push('DROP INDEX event_tasks.uk_task_event_no');
        }
        if (await hasIndex(conn, 'id_cards', 'uk_id_cards_vol') && !(await hasIndex(conn, 'id_cards', 'uk_id_cards_member'))) {
            plan.push('RENAME INDEX id_cards.uk_id_cards_vol -> uk_id_cards_member');
        }
        plan.push('CONVERT org_admin_scopes to utf8mb4_0900_ai_ci');
        console.log(JSON.stringify({ mode: APPLY ? 'APPLY' : 'DRY_RUN', database: db.db, plan }, null, 2));
        if (!APPLY) return;

        for (const action of plan) {
            if (action.startsWith('DROP CHECK')) {
                await conn.query('ALTER TABLE `members` DROP CHECK `chk_vol_org_scope`');
            } else if (action.startsWith('DROP INDEX')) {
                await conn.query('ALTER TABLE `event_tasks` DROP INDEX `uk_task_event_no`');
            } else if (action.startsWith('RENAME INDEX')) {
                await conn.query('ALTER TABLE `id_cards` RENAME INDEX `uk_id_cards_vol` TO `uk_id_cards_member`');
            } else if (action.startsWith('CONVERT')) {
                await conn.query('ALTER TABLE `org_admin_scopes` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');
            }
        }
        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
             ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
            [VERSION, 'Normalize checks, duplicate indexes and collation', db.db, SHA, JSON.stringify({ plan })]
        );
        console.log(JSON.stringify({ status: 'APPLIED', actions: plan }, null, 2));
    } finally {
        await conn.end();
    }
}
main().catch((e) => { console.error('MIGRATION_FAILED', e.code || '', e.message); process.exitCode = 1; });
