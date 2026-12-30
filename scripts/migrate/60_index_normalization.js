/** 迁移 60：清理重复/历史索引，补齐表单组织索引。 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const APPLY = process.argv.includes('--apply');
const arg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = arg ? arg.slice('--confirm-db='.length) : '';
const VERSION = '20261204-index-normalization';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

function cfg() {
    const e = dotenv.parse(fs.readFileSync(path.join(__dirname, '..', '..', '.env')));
    return { host: e.DB_HOST, port: Number(e.DB_PORT || 3306), user: e.MIGRATE_DB_USER || e.DB_USER, password: e.MIGRATE_DB_PASSWORD || e.DB_PASSWORD, database: e.DB_NAME };
}
async function idx(conn, table, name) {
    const [r] = await conn.query("SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) cols FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? GROUP BY INDEX_NAME", [table, name]);
    return r[0] || null;
}
async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        if (APPLY && confirmDb !== db.db) throw new Error('必须提供 --confirm-db=' + db.db);
        const plan = [
            ['DROP INDEX', 'members', 'idx_vol_agency'],
            ['DROP INDEX', 'members', 'idx_vol_branch'],
            ['RENAME INDEX', 'members', 'idx_vol_id_card', 'idx_member_id_card'],
            ['RENAME INDEX', 'members', 'idx_vol_personnel_type', 'idx_member_personnel_type'],
            ['REBUILD INDEX', 'member_org_changes', 'idx_voc_to_org', 'idx_moc_to_org', 'to_branch_id,to_site_id,to_agency_id'],
            ['RENAME INDEX', 'member_org_changes', 'idx_voc_vol_time', 'idx_moc_member_time'],
            ['RENAME INDEX', 'org_profile_logs', 'idx_opl_vol_time', 'idx_opl_member_time']
        ];
        const planned = [];
        for (const [action, table, from, to, columns] of plan) {
            const source = await idx(conn, table, from);
            if (!source) continue;
            const target = to ? await idx(conn, table, to) : null;
            planned.push({ action, table, from, to: to || null, columns: columns || null, sourceColumns: source.cols, targetExists: !!target });
        }
        if (!(await idx(conn, 'forms_templates', 'idx_forms_template_org'))) {
            planned.push({ action: 'ADD INDEX', table: 'forms_templates', from: null, to: 'idx_forms_template_org', columns: 'branch_id,site_id,agency_id' });
        }
        const formulaOrg = await idx(conn, 'forms_submissions', 'idx_forms_sub_org');
        if (formulaOrg && formulaOrg.cols !== 'branch_id,site_id,agency_id,submitted_at') {
            planned.push({ action: 'REBUILD INDEX', table: 'forms_submissions', from: 'idx_forms_sub_org', to: 'idx_forms_sub_org', columns: 'branch_id,site_id,agency_id,submitted_at' });
        }
        console.log(JSON.stringify({ mode: APPLY ? 'APPLY' : 'DRY_RUN', database: db.db, plan: planned }, null, 2));
        if (!APPLY) return;

        for (const item of planned) {
            if (item.action === 'DROP INDEX') {
                await conn.query(`ALTER TABLE \`${item.table}\` DROP INDEX \`${item.from}\``);
            } else if (item.action === 'RENAME INDEX') {
                if (item.targetExists) await conn.query(`ALTER TABLE \`${item.table}\` DROP INDEX \`${item.from}\``);
                else await conn.query(`ALTER TABLE \`${item.table}\` RENAME INDEX \`${item.from}\` TO \`${item.to}\``);
            } else if (item.action === 'ADD INDEX') {
                await conn.query(`ALTER TABLE \`${item.table}\` ADD INDEX \`${item.to}\` (${item.columns})`);
            } else if (item.action === 'REBUILD INDEX') {
                await conn.query(`ALTER TABLE \`${item.table}\` DROP INDEX \`${item.from}\``);
                if (!item.targetExists) await conn.query(`ALTER TABLE \`${item.table}\` ADD INDEX \`${item.to}\` (${item.columns})`);
            }
        }
        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
             ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
            [VERSION, 'Normalize legacy and organization indexes', db.db, SHA, JSON.stringify({ plan: planned })]
        );
        console.log(JSON.stringify({ status: 'APPLIED', actions: planned.length }, null, 2));
    } finally {
        await conn.end();
    }
}
main().catch((e) => { console.error('MIGRATION_FAILED', e.code || '', e.message); process.exitCode = 1; });
