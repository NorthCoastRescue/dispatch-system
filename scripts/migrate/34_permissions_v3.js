/**
 * 迁移 34：权限角色体系与事件组织归属
 *
 * 1) 新建 perm_roles / perm_role_grants / perm_user_roles / perm_audit_logs
 * 2) events 增加 branch_id / agency_id 并按响应人、指派记录回填
 *
 * 用法：
 *   node scripts/migrate/34_permissions_v3.js           # dry-run
 *   node scripts/migrate/34_permissions_v3.js --apply   # 执行
 */
'use strict';

const path = require('path');
const { getOrgPool } = require('../../apps/_shared/orgDb');
const permissions = require('../../apps/_shared/permissions');

const APPLY = process.argv.indexOf('--apply') !== -1;

async function columnExists(db, table, column) {
    const [rows] = await db.query(
        `SELECT 1 FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=? LIMIT 1`, [table, column]);
    return rows.length > 0;
}

async function main() {
    const db = getOrgPool();
    const report = [];

    const [tables] = await db.query(
        `SELECT TABLE_NAME t FROM information_schema.TABLES
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN
          ('perm_roles','perm_role_grants','perm_user_roles','perm_audit_logs')`);
    report.push('已存在权限表: ' + (tables.map((r) => r.t).join(', ') || '无'));

    const hasBranch = await columnExists(db, 'events', 'branch_id');
    const hasAgency = await columnExists(db, 'events', 'agency_id');
    report.push('events.branch_id: ' + (hasBranch ? '已存在' : '待新增') + '；events.agency_id: ' + (hasAgency ? '已存在' : '待新增'));

    const [[evtCount]] = await db.query('SELECT COUNT(*) n FROM events');
    report.push('events 行数: ' + evtCount.n);

    console.log(report.join('\n'));
    if (!APPLY) {
        console.log('\n[dry-run] 未写入。加 --apply 执行。');
        return;
    }

    await permissions.ensureTables(db);
    console.log('已确保权限表存在');

    if (!hasBranch) {
        await db.query("ALTER TABLE events ADD COLUMN branch_id INT UNSIGNED NULL COMMENT '所属分局 branches.id'");
        await db.query('ALTER TABLE events ADD KEY idx_events_branch (branch_id, created_at)');
        console.log('已新增 events.branch_id');
    }
    if (!hasAgency) {
        await db.query("ALTER TABLE events ADD COLUMN agency_id INT UNSIGNED NULL COMMENT '所属单位 agencies.id'");
        await db.query('ALTER TABLE events ADD KEY idx_events_agency (agency_id)');
        console.log('已新增 events.agency_id');
    }

    const [r1] = await db.query(
        `UPDATE events e
           JOIN users u ON u.id = e.responder_id
           JOIN volunteers v ON v.id = u.volunteer_id
           JOIN agencies a ON a.name = v.agency
            SET e.agency_id = a.id, e.branch_id = a.branch_id
          WHERE e.agency_id IS NULL AND a.branch_id IS NOT NULL`);
    console.log('按响应人回填: ' + (r1.affectedRows || 0));

    const [r2] = await db.query(
        `UPDATE events e
           JOIN (
                SELECT ea.event_id, MIN(ea.user_id) AS user_id
                  FROM event_assignments ea
                 GROUP BY ea.event_id
           ) t ON t.event_id = e.id
           JOIN users u ON u.id = t.user_id
           JOIN volunteers v ON v.id = u.volunteer_id
           JOIN agencies a ON a.name = v.agency
            SET e.agency_id = a.id, e.branch_id = a.branch_id
          WHERE e.agency_id IS NULL AND a.branch_id IS NOT NULL`);
    console.log('按指派记录回填: ' + (r2.affectedRows || 0));

    const [[first]] = await db.query('SELECT id FROM branches WHERE enabled=1 ORDER BY sort_order, id LIMIT 1');
    if (first) {
        const [r3] = await db.query('UPDATE events SET branch_id=? WHERE branch_id IS NULL', [first.id]);
        console.log('未归属事件回填到默认分局: ' + (r3.affectedRows || 0));
    }

    const [[left]] = await db.query('SELECT COUNT(*) n FROM events WHERE branch_id IS NULL');
    console.log('仍未归属的事件: ' + left.n);
}

main()
    .then(() => process.exit(0))
    .catch((err) => { console.error(err); process.exit(1); });
