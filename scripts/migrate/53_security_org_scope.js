/**
 * 迁移 53：认证审计日志与表单模板组织范围
 *
 * 默认 dry-run，只读检查。生产执行示例：
 *   node scripts/migrate/53_security_org_scope.js
 *   node scripts/migrate/53_security_org_scope.js --apply --confirm-db=beian
 *
 * 变更均为新增可空列或带默认值的新列，不修改主键/表名/数据库名。
 * 回填只使用当时的 users/members/events 关系；无法确定组织的旧记录保持 NULL。
 */
'use strict';

const { getOrgPool } = require('../../apps/_shared/orgDb');

const APPLY = process.argv.includes('--apply');
const confirmArg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = confirmArg ? confirmArg.slice('--confirm-db='.length) : '';

const COLUMNS = [
    ['auth_login_logs', 'branch_id', 'INT UNSIGNED NULL'],
    ['auth_login_logs', 'site_id', 'INT UNSIGNED NULL'],
    ['auth_login_logs', 'agency_id', 'INT UNSIGNED NULL'],
    ['org_settings_logs', 'branch_id', 'INT UNSIGNED NULL'],
    ['org_settings_logs', 'site_id', 'INT UNSIGNED NULL'],
    ['org_settings_logs', 'agency_id', 'INT UNSIGNED NULL'],
    ['org_profile_logs', 'branch_id', 'INT UNSIGNED NULL'],
    ['org_profile_logs', 'site_id', 'INT UNSIGNED NULL'],
    ['org_profile_logs', 'agency_id', 'INT UNSIGNED NULL'],
    ['rms_event_logs', 'branch_id', 'INT UNSIGNED NULL'],
    ['rms_event_logs', 'site_id', 'INT UNSIGNED NULL'],
    ['rms_event_logs', 'agency_id', 'INT UNSIGNED NULL'],
    ['rms_status_logs', 'branch_id', 'INT UNSIGNED NULL'],
    ['rms_status_logs', 'site_id', 'INT UNSIGNED NULL'],
    ['rms_status_logs', 'agency_id', 'INT UNSIGNED NULL'],
    ['dispatch_message_logs', 'branch_id', 'INT UNSIGNED NULL'],
    ['dispatch_message_logs', 'site_id', 'INT UNSIGNED NULL'],
    ['dispatch_message_logs', 'agency_id', 'INT UNSIGNED NULL'],
    ['forms_templates', 'branch_id', 'INT UNSIGNED NOT NULL DEFAULT 0'],
    ['forms_templates', 'site_id', 'INT UNSIGNED NOT NULL DEFAULT 0'],
    ['forms_templates', 'agency_id', 'INT UNSIGNED NOT NULL DEFAULT 0'],
    ['forms_submissions', 'site_id', 'INT UNSIGNED NOT NULL DEFAULT 0']
];

async function existingColumns(db) {
    const [rows] = await db.query(
        `SELECT TABLE_NAME, COLUMN_NAME
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE()`
    );
    return new Set(rows.map((r) => r.TABLE_NAME + '.' + r.COLUMN_NAME));
}

async function currentDatabase(db) {
    const [[row]] = await db.query('SELECT DATABASE() AS db');
    return row ? String(row.db || '') : '';
}

async function main() {
    const db = getOrgPool();
    const database = await currentDatabase(db);
    if (APPLY && confirmDb !== database) {
        throw new Error('执行迁移必须指定 --confirm-db=' + database + '，禁止误写其他数据库');
    }

    const existing = await existingColumns(db);
    const missing = COLUMNS.filter(([table, column]) => !existing.has(table + '.' + column));
    const [legacyTemplates] = existing.has('forms_templates.branch_id')
        ? await db.query('SELECT COUNT(*) AS n FROM forms_templates WHERE branch_id=0 OR branch_id IS NULL')
        : await db.query('SELECT COUNT(*) AS n FROM forms_templates');

    console.log('=== 迁移 53：认证审计与表单模板组织范围（' + (APPLY ? 'APPLY' : 'dry-run') + '）===');
    console.log('数据库: ' + database);
    console.log('待新增列: ' + missing.length);
    missing.forEach(([table, column, def]) => console.log('  ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + def));
    console.log('旧表单模板（branch_id=0）: ' + Number(legacyTemplates[0] && legacyTemplates[0].n || 0));

    if (!APPLY) {
        console.log('\n[dry-run] 未执行任何写入。');
        return;
    }

    for (const [table, column, def] of missing) {
        await db.query('ALTER TABLE `' + table + '` ADD COLUMN `' + column + '` ' + def);
    }

    // 历史日志回填：只补 NULL，不覆盖已有组织快照。
    const backfills = [
        `UPDATE rms_event_logs l JOIN events e ON e.id=l.event_id
            SET l.branch_id=COALESCE(l.branch_id,e.branch_id),
                l.site_id=COALESCE(l.site_id,e.site_id),
                l.agency_id=COALESCE(l.agency_id,e.agency_id)
          WHERE l.branch_id IS NULL`,
        `UPDATE rms_status_logs l LEFT JOIN events e ON e.id=l.event_id
          LEFT JOIN users u ON u.id=l.target_user_id
          LEFT JOIN members m ON m.id=u.member_id
          LEFT JOIN agencies a ON a.id=m.agency_id
          LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
            SET l.branch_id=COALESCE(l.branch_id,e.branch_id,m.branch_id,s.branch_id),
                l.site_id=COALESCE(l.site_id,e.site_id,m.site_id,a.site_id),
                l.agency_id=COALESCE(l.agency_id,e.agency_id,m.agency_id,0)
          WHERE l.branch_id IS NULL`,
        `UPDATE dispatch_message_logs l LEFT JOIN users u ON u.id=l.recipient_user_id
          LEFT JOIN members m ON m.id=u.member_id
          LEFT JOIN agencies a ON a.id=m.agency_id
          LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
            SET l.branch_id=COALESCE(l.branch_id,m.branch_id,s.branch_id),
                l.site_id=COALESCE(l.site_id,m.site_id,a.site_id),
                l.agency_id=COALESCE(l.agency_id,m.agency_id,0)
          WHERE l.branch_id IS NULL`,
        `UPDATE org_profile_logs l LEFT JOIN members m ON m.id=l.member_id
          LEFT JOIN agencies a ON a.id=m.agency_id
          LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
            SET l.branch_id=COALESCE(l.branch_id,m.branch_id,s.branch_id),
                l.site_id=COALESCE(l.site_id,m.site_id,a.site_id),
                l.agency_id=COALESCE(l.agency_id,m.agency_id,0)
          WHERE l.branch_id IS NULL`,
        `UPDATE org_settings_logs l LEFT JOIN users u ON u.id=l.actor_user_id
          LEFT JOIN members m ON m.id=u.member_id
          LEFT JOIN agencies a ON a.id=m.agency_id
          LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
            SET l.branch_id=COALESCE(l.branch_id,m.branch_id,s.branch_id),
                l.site_id=COALESCE(l.site_id,m.site_id,a.site_id),
                l.agency_id=COALESCE(l.agency_id,m.agency_id,0)
          WHERE l.branch_id IS NULL`,
        `UPDATE auth_login_logs l LEFT JOIN users u ON u.id=l.user_id
          LEFT JOIN members m ON m.id=u.member_id
          LEFT JOIN agencies a ON a.id=m.agency_id
          LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
            SET l.branch_id=COALESCE(l.branch_id,m.branch_id,s.branch_id),
                l.site_id=COALESCE(l.site_id,m.site_id,a.site_id),
                l.agency_id=COALESCE(l.agency_id,m.agency_id,0)
          WHERE l.branch_id IS NULL`,
        `UPDATE forms_templates t LEFT JOIN users u ON u.id=t.created_by
          LEFT JOIN members m ON m.id=u.member_id
          LEFT JOIN agencies a ON a.id=m.agency_id
          LEFT JOIN sites ls ON ls.id=COALESCE(m.site_id,a.site_id)
            SET t.branch_id=COALESCE(m.branch_id,ls.branch_id,0),
                t.site_id=COALESCE(m.site_id,a.site_id,0),
                t.agency_id=COALESCE(m.agency_id,0)
          WHERE t.branch_id=0 AND u.id IS NOT NULL`,
        `UPDATE forms_submissions s LEFT JOIN agencies a ON a.id=s.agency_id
            SET s.site_id=CASE
                WHEN s.holder_type='site' THEN s.holder_id
                ELSE COALESCE(a.site_id,0)
            END
          WHERE s.site_id=0`
    ];
    for (const sql of backfills) await db.query(sql);

    console.log('已新增列: ' + missing.length);
    console.log('历史日志与旧表单模板已按现有关系回填；无法确定组织的记录保持 NULL/0。');
    console.log('回滚需先确认无应用依赖，再逐一 DROP 本次新增列；本脚本不自动回滚。');
}

main()
    .then(async () => {
        const db = getOrgPool();
        await db.end().catch(() => {});
    })
    .catch((err) => {
        console.error(err && err.message ? err.message : err);
        process.exitCode = 1;
    });
