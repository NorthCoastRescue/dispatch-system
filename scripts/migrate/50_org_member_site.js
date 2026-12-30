/**
 * 迁移 50：组织架构（Organization → Branch → Site → Unit → Member）与核心业务模型
 *
 * 用法：
 *   node scripts/migrate/50_org_member_site.js                # 只读检查（默认）
 *   node scripts/migrate/50_org_member_site.js --apply        # 执行升级
 *   node scripts/migrate/50_org_member_site.js --down --apply # 回滚可安全回滚的部分
 *
 * 安全约束：
 *   - 默认 dry-run，只读；任何写入必须显式 --apply。
 *   - 不删除历史业务数据；不做级联删除。
 *   - 无法满足的前置条件（例如仍有 User 没有 Member）会明确标注 BLOCKED，
 *     而不是猜测补数据。
 */
'use strict';

const { getOrgPool } = require('../../apps/_shared/orgDb');

const APPLY = process.argv.indexOf('--apply') !== -1;
const DOWN = process.argv.indexOf('--down') !== -1;

async function tableExists(db, table) {
    const [rows] = await db.query(
        `SELECT 1 FROM information_schema.TABLES
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1`, [table]);
    return rows.length > 0;
}

async function columnExists(db, table, column) {
    const [rows] = await db.query(
        `SELECT 1 FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=? LIMIT 1`, [table, column]);
    return rows.length > 0;
}

async function indexExists(db, table, name) {
    const [rows] = await db.query(
        `SELECT 1 FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? LIMIT 1`, [table, name]);
    return rows.length > 0;
}

async function constraintExists(db, table, name) {
    const [rows] = await db.query(
        `SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
          WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=? LIMIT 1`, [table, name]);
    return rows.length > 0;
}

async function count(db, sql, params) {
    const [rows] = await db.query(sql, params || []);
    return Number((rows[0] || {}).n) || 0;
}

/* ---------------- M0：只读检查 ---------------- */

async function inspect(db) {
    const report = [];
    const blockers = [];

    const hasVolunteers = await tableExists(db, 'volunteers');
    const hasMembers = await tableExists(db, 'members');
    report.push(`人员表：${hasMembers ? 'members 已存在' : (hasVolunteers ? '待重命名 volunteers → members' : '缺失（BLOCKED）')}`);
    if (!hasMembers && !hasVolunteers) blockers.push('缺少人员表 volunteers/members');

    if (hasVolunteers) {
        // 全库扫描旧的 volunteer_id / volunteer_name 列
        const [cols] = await db.query(
            `SELECT TABLE_NAME t, COLUMN_NAME c FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA=DATABASE() AND COLUMN_NAME IN ('volunteer_id','volunteer_name')`);
        report.push('待重命名列：' + (cols.length ? cols.map((r) => r.t + '.' + r.c).join(', ') : '无'));
    }

    const hasUsers = await tableExists(db, 'users');
    const hasMemberId = hasUsers && await columnExists(db, 'users', 'member_id');
    if (!hasUsers) blockers.push('缺少 users 表');
    if (hasUsers) {
        const total = await count(db, 'SELECT COUNT(*) n FROM users');
        const orphan = hasMemberId
            ? await count(db, `SELECT COUNT(*) n FROM users u
                 LEFT JOIN members m ON m.id = u.member_id
                WHERE u.member_id IS NULL OR m.id IS NULL`)
            : await count(db, 'SELECT COUNT(*) n FROM users u WHERE u.volunteer_id IS NULL');
        report.push(`账号总数 ${total}，无 Member 档案 ${orphan}`);
        if (orphan > 0) blockers.push(`${orphan} 个账号没有 Member 档案：请先在人员管理中补齐或停用后再加唯一约束`);
    }

    report.push('organizations 表：' + ((await tableExists(db, 'organizations')) ? '已存在' : '待创建'));
    report.push('sites 表：' + ((await tableExists(db, 'sites')) ? '已存在' : '待创建'));
    if (await tableExists(db, 'agencies')) {
        const hasSite = await columnExists(db, 'agencies', 'site_id');
        const hasBranch = await columnExists(db, 'agencies', 'branch_id');
        report.push(`agencies：site_id ${hasSite ? '已存在' : '待新增'}；branch_id ${hasBranch ? '存在（迁移后删除）' : '已删除'}`);
    }
    const siteTables = ['events', 'event_assignments', 'event_unit_dispatches', 'forms_submissions'];
    for (const t of siteTables) {
        if (!(await tableExists(db, t))) { report.push(`${t}：表不存在，跳过`); continue; }
        report.push(`${t}.site_id：${(await columnExists(db, t, 'site_id')) ? '已存在' : '待新增'}`);
    }
    report.push('perm_role_grants.site_id：' + ((await tableExists(db, 'perm_role_grants') && await columnExists(db, 'perm_role_grants', 'site_id')) ? '已存在' : '待新增'));
    report.push('org_admin_scopes：' + ((await tableExists(db, 'org_admin_scopes')) ? '已存在' : '待创建'));
    if (await tableExists(db, 'org_admin_scopes')) {
        report.push('org_admin_scopes 初始授权行数：' + (await count(db, 'SELECT COUNT(*) n FROM org_admin_scopes')));
    }
    if (await tableExists(db, 'members')) {
        const guards = [];
        for (const name of ['trg_members_guard_insert', 'trg_members_guard_delete', 'trg_users_guard_delete']) {
            const [rows] = await db.query(
                `SELECT 1 FROM information_schema.TRIGGERS
                  WHERE TRIGGER_SCHEMA=DATABASE() AND TRIGGER_NAME=? LIMIT 1`, [name]);
            guards.push(name + (rows.length ? '=已存在' : '=缺失'));
        }
        report.push('Member/User 一对一触发器：' + guards.join('，'));
    }

    if (await tableExists(db, 'members')) {
        const bad = await count(db, `SELECT COUNT(*) n FROM members
            WHERE (agency_id IS NOT NULL) + (site_id IS NOT NULL) + (branch_id IS NOT NULL) <> 1`);
        report.push(`成员归属异常（必须恰好一个）：${bad}`);
        if (bad > 0) blockers.push(`${bad} 条成员归属不满足「单位/站点/分局三选一」`);
    }

    return { report, blockers };
}

/* ---------------- M0.5：Volunteer → Member 命名 ---------------- */

async function renameLegacy(db) {
    if (await tableExists(db, 'volunteers') && !(await tableExists(db, 'members'))) {
        await db.query('RENAME TABLE volunteers TO members');
        console.log('RENAME TABLE volunteers → members');
    }
    if (await tableExists(db, 'volunteer_org_changes') && !(await tableExists(db, 'member_org_changes'))) {
        await db.query('RENAME TABLE volunteer_org_changes TO member_org_changes');
        console.log('RENAME TABLE volunteer_org_changes → member_org_changes');
    }

    // 全库列改名：volunteer_id → member_id，volunteer_name → member_name
    const [cols] = await db.query(
        `SELECT TABLE_NAME t, COLUMN_NAME c, COLUMN_TYPE ty, IS_NULLABLE nul, COLUMN_DEFAULT def
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND COLUMN_NAME IN ('volunteer_id','volunteer_name')`);
    for (const c of cols) {
        const target = c.c === 'volunteer_id' ? 'member_id' : 'member_name';
        if (await columnExists(db, c.t, target)) continue;
        let ddl = `ALTER TABLE \`${c.t}\` CHANGE COLUMN \`${c.c}\` \`${target}\` ${c.ty}`;
        ddl += c.nul === 'NO' ? ' NOT NULL' : ' NULL';
        if (c.def !== null && c.def !== undefined) ddl += ` DEFAULT '${String(c.def).replace(/'/g, "''")}'`;
        await db.query(ddl);
        console.log(`RENAME COLUMN ${c.t}.${c.c} → ${target}`);
    }

    // 索引改名：消除 volunteer / fk_vol_ 旧命名
    const [indexes] = await db.query(
        `SELECT TABLE_NAME t, INDEX_NAME i FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA=DATABASE() AND (INDEX_NAME LIKE '%volunteer%' OR INDEX_NAME LIKE 'fk\\_vol\\_%')
          GROUP BY TABLE_NAME, INDEX_NAME`);
    for (const ix of indexes) {
        const target = ix.i.replace(/volunteer/gi, 'member').replace(/^fk_vol_/, 'fk_member_');
        if (target === ix.i) continue;
        if (await indexExists(db, ix.t, target)) {
            await db.query(`ALTER TABLE \`${ix.t}\` DROP INDEX \`${ix.i}\``);
            console.log(`DROP INDEX ${ix.t}.${ix.i}（${target} 已存在）`);
            continue;
        }
        await db.query(`ALTER TABLE \`${ix.t}\` RENAME INDEX \`${ix.i}\` TO \`${target}\``);
        console.log(`RENAME INDEX ${ix.t}.${ix.i} → ${target}`);
    }

    // 外键改名：users 的旧外键直接删除，由 ensureUserMemberLink 重建为 RESTRICT
    const [fks] = await db.query(
        `SELECT rc.CONSTRAINT_NAME c, rc.TABLE_NAME t, rc.REFERENCED_TABLE_NAME rt,
                rc.DELETE_RULE dr, rc.UPDATE_RULE ur, k.COLUMN_NAME col, k.REFERENCED_COLUMN_NAME rc2
           FROM information_schema.REFERENTIAL_CONSTRAINTS rc
           JOIN information_schema.KEY_COLUMN_USAGE k
             ON k.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA
            AND k.CONSTRAINT_NAME = rc.CONSTRAINT_NAME
            AND k.TABLE_NAME = rc.TABLE_NAME
          WHERE rc.CONSTRAINT_SCHEMA=DATABASE()
            AND (rc.CONSTRAINT_NAME LIKE '%volunteer%' OR rc.CONSTRAINT_NAME LIKE 'fk\\_vol\\_%')`);
    for (const fk of fks) {
        if (fk.t === 'users') {
            await db.query(`ALTER TABLE users DROP FOREIGN KEY \`${fk.c}\``);
            console.log(`DROP FOREIGN KEY users.${fk.c}（重建为 fk_users_member RESTRICT）`);
            continue;
        }
        const target = fk.c.replace(/volunteer/gi, 'member').replace(/^fk_vol_/, 'fk_member_');
        if (target === fk.c) continue;
        await db.query(`ALTER TABLE \`${fk.t}\` DROP FOREIGN KEY \`${fk.c}\``);
        if (!(await constraintExists(db, fk.t, target))) {
            const rules = [`ON DELETE ${fk.dr}`];
            if (fk.ur && fk.ur !== 'NO ACTION') rules.push(`ON UPDATE ${fk.ur}`);
            await db.query(
                `ALTER TABLE \`${fk.t}\` ADD CONSTRAINT \`${target}\`
                 FOREIGN KEY (\`${fk.col}\`) REFERENCES \`${fk.rt}\` (\`${fk.rc2}\`) ${rules.join(' ')}`);
        }
        console.log(`RENAME FOREIGN KEY ${fk.t}.${fk.c} → ${target}`);
    }

    // 旧主体类型取值同步为新实体名
    for (const [table, column] of [['event_assignments', 'subject_type'], ['rtls_activity_members', 'subject_type']]) {
        if (!(await tableExists(db, table)) || !(await columnExists(db, table, column))) continue;
        const [r] = await db.query(`UPDATE \`${table}\` SET \`${column}\`='member' WHERE \`${column}\`='volunteer'`);
        if (r.affectedRows) console.log(`UPDATE ${table}.${column}：volunteer → member（${r.affectedRows} 行）`);
    }
}

/* ---------------- M1-M8：结构升级 ---------------- */

function ignoreDupKey(err) {
    if (!err || ['ER_DUP_KEYNAME', 'ER_FK_DUP_NAME', 'ER_DUP_CONSTRAINT'].indexOf(err.code) === -1) throw err;
}

/**
 * 旧库已存在 branches/agencies 表，CREATE TABLE IF NOT EXISTS 不会补约束。
 * 这里补齐 NOT NULL 与索引/外键，使新结构与代码定义一致。
 */
async function tightenOrgStructure(db) {
    if (await columnExists(db, 'branches', 'organization_id')) {
        const nullOrg = await count(db, 'SELECT COUNT(*) n FROM branches WHERE organization_id IS NULL');
        if (nullOrg) {
            console.log(`BLOCKED branches.organization_id NOT NULL：${nullOrg} 个分局未归属组织`);
        } else {
            await db.query('ALTER TABLE branches MODIFY COLUMN organization_id INT UNSIGNED NOT NULL');
            console.log('ALTER branches.organization_id → NOT NULL');
        }
        await db.query('ALTER TABLE branches ADD KEY idx_branch_org (organization_id)').catch(ignoreDupKey);
        await db.query(`ALTER TABLE branches ADD CONSTRAINT fk_branch_org
            FOREIGN KEY (organization_id) REFERENCES organizations (id) ON DELETE RESTRICT`).catch(ignoreDupKey);
    }
    if (await columnExists(db, 'agencies', 'site_id')) {
        const nullSite = await count(db, 'SELECT COUNT(*) n FROM agencies WHERE site_id IS NULL');
        if (nullSite) {
            console.log(`BLOCKED agencies.site_id NOT NULL：${nullSite} 个单位未映射站点`);
        } else {
            await db.query('ALTER TABLE agencies MODIFY COLUMN site_id INT UNSIGNED NOT NULL');
            console.log('ALTER agencies.site_id → NOT NULL');
        }
        await db.query('ALTER TABLE agencies ADD KEY idx_agency_site (site_id)').catch(ignoreDupKey);
        await db.query(`ALTER TABLE agencies ADD CONSTRAINT fk_agency_site
            FOREIGN KEY (site_id) REFERENCES sites (id) ON DELETE RESTRICT`).catch(ignoreDupKey);
    }
}

async function ensureOrgStructure(db) {
    const orgStructure = require('../../apps/_shared/orgStructure');
    await orgStructure.ensure(db);
    console.log('组织层级：organizations / branches / sites / agencies / members 已就绪');

    const permissions = require('../../apps/_shared/permissions');
    await permissions.ensureTables(db);
    console.log('权限：perm_role_grants.site_id 与 org_admin_scopes 已就绪');

    const orgModel = require('../../apps/_shared/orgModel');
    await orgModel.ensure(db);
    console.log('成员归属与转隶历史表已就绪');
}

async function addBusinessSiteColumns(db) {
    const spec = [
        ['events', 'site_id', 'INT UNSIGNED NULL', 'idx_events_site (site_id, created_at)'],
        ['event_assignments', 'site_id', 'INT UNSIGNED NULL', 'idx_assign_site (site_id)'],
        ['event_assignments', 'site_name', 'VARCHAR(64) NULL', null],
        ['event_unit_dispatches', 'site_id', 'INT UNSIGNED NULL', 'idx_eud_site (site_id)'],
        ['event_unit_dispatches', 'site_name', 'VARCHAR(64) NULL', null],
        ['forms_submissions', 'site_id', 'INT UNSIGNED NULL', 'idx_forms_site (site_id)']
    ];
    for (const [table, column, type, key] of spec) {
        if (!(await tableExists(db, table))) continue;
        if (!(await columnExists(db, table, column))) {
            await db.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${type}`);
            console.log(`ADD ${table}.${column}`);
        }
        if (key) {
            const keyName = key.split(' ')[0];
            if (!(await indexExists(db, table, keyName))) {
                await db.query(`ALTER TABLE \`${table}\` ADD KEY ${key}`);
                console.log(`ADD KEY ${table}.${keyName}`);
            }
        }
    }
}

async function ensureUserMemberLink(db) {
    if (!(await columnExists(db, 'users', 'member_id'))) {
        console.log('SKIP users.member_id：列不存在（人员表命名迁移失败）');
        return;
    }
    const orphan = await count(db, `SELECT COUNT(*) n FROM users u
        LEFT JOIN members m ON m.id = u.member_id
       WHERE u.member_id IS NULL OR m.id IS NULL`);
    if (orphan > 0) {
        console.log(`BLOCKED users.member_id 唯一/外键：仍有 ${orphan} 个账号没有 Member 档案`);
        return;
    }
    const dup = await count(db, `SELECT COUNT(*) n FROM (
        SELECT member_id FROM users GROUP BY member_id HAVING COUNT(*) > 1) t`);
    if (dup > 0) {
        console.log(`BLOCKED users.member_id 唯一约束：${dup} 个 Member 被多个账号引用`);
        return;
    }
    if (!(await indexExists(db, 'users', 'uk_users_member'))) {
        await db.query('ALTER TABLE users ADD UNIQUE KEY uk_users_member (member_id)');
        console.log('ADD UNIQUE users.member_id');
    }
    // 每个 User 必须关联一个 Member：列必须非空
    const [[nullable]] = await db.query(
        `SELECT IS_NULLABLE n FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='member_id'`);
    if (nullable && nullable.n === 'YES') {
        await db.query('ALTER TABLE users MODIFY COLUMN member_id INT NOT NULL');
        console.log('ALTER users.member_id → NOT NULL');
    }
    if (!(await constraintExists(db, 'users', 'fk_users_member'))) {
        await db.query('ALTER TABLE users ADD CONSTRAINT fk_users_member FOREIGN KEY (member_id) REFERENCES members (id) ON DELETE RESTRICT');
        console.log('ADD FK users.member_id → members.id (RESTRICT)');
    }
}

async function ensureMemberScopeCheck(db) {
    const bad = await count(db, `SELECT COUNT(*) n FROM members
        WHERE (agency_id IS NOT NULL) + (site_id IS NOT NULL) + (branch_id IS NOT NULL) <> 1`);
    if (bad > 0) {
        console.log(`BLOCKED 成员归属约束：${bad} 条记录不满足三选一`);
        return;
    }
    if (await constraintExists(db, 'members', 'chk_member_org_scope')) return;
    await db.query(`ALTER TABLE members ADD CONSTRAINT chk_member_org_scope CHECK (
        ((agency_id IS NOT NULL) AND (site_id IS NULL) AND (branch_id IS NULL)) OR
        ((agency_id IS NULL) AND (site_id IS NOT NULL) AND (branch_id IS NULL)) OR
        ((agency_id IS NULL) AND (site_id IS NULL) AND (branch_id IS NOT NULL))
    )`);
    console.log('ADD CHECK members 三选一归属');
}

async function ensureAgencyBranchDrop(db) {
    if (!(await columnExists(db, 'agencies', 'branch_id'))) return;
    const missing = await count(db, 'SELECT COUNT(*) n FROM agencies WHERE site_id IS NULL');
    if (missing > 0) {
        console.log(`BLOCKED 删除 agencies.branch_id：${missing} 个单位没有 site_id`);
        return;
    }
    const [fk] = await db.query(
        `SELECT CONSTRAINT_NAME name FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='agencies'
            AND COLUMN_NAME='branch_id' AND REFERENCED_TABLE_NAME IS NOT NULL`);
    for (const r of fk) await db.query(`ALTER TABLE agencies DROP FOREIGN KEY \`${r.name}\``);
    await db.query('ALTER TABLE agencies DROP COLUMN branch_id');
    console.log('DROP agencies.branch_id（已由 site_id 承载分局关系）');
}

async function ensureInventoryEnums(db) {
    const schema = require('../../apps/inventory/lib/schema');
    await schema.ensure(db);
    console.log('库存：holder_type 支持 site，流水支持 move');
}

async function ensureMemberIntegrity(db) {
    const memberIntegrity = require('../../apps/_shared/memberIntegrity');
    await memberIntegrity.ensure(db);
    console.log('Member/User 一对一触发器：独立创建 Member、单独删除 User 均被拒绝');
}

/**
 * Q10：按既有 org.structure.manage 授权生成初始组织管理范围，不扩大授权。
 * 只读取已生效角色 + 已分配用户；站点/分局由单位归属推导。
 */
async function seedOrgAdminScopes(db) {
    if (!(await tableExists(db, 'org_admin_scopes'))) {
        console.log('SKIP org_admin_scopes 初始授权：目标表不存在');
        return;
    }
    if (!(await tableExists(db, 'perm_role_grants')) || !(await tableExists(db, 'perm_user_roles'))) {
        console.log('SKIP org_admin_scopes 初始授权：权限表不完整');
        return;
    }
    const [rows] = await db.query(
        `SELECT DISTINCT ur.user_id, g.branch_id, g.site_id, g.agency_id,
                a.site_id AS agency_site_id, s.branch_id AS site_branch_id
           FROM perm_role_grants g
           JOIN perm_roles r ON r.id = g.role_id AND r.status = 'active'
           JOIN perm_user_roles ur ON ur.role_id = g.role_id
           LEFT JOIN agencies a ON a.id = g.agency_id
           LEFT JOIN sites s ON s.id = COALESCE(NULLIF(g.site_id, 0), a.site_id)
          WHERE g.permission_code = 'org.structure.manage'`);

    // 唯一键含 NULL 时 MySQL 不去重，先清理历史重复行（保留最早一条）
    const [dups] = await db.query(
        `SELECT user_id, scope_type, branch_id, site_id, agency_id, COUNT(*) n, MIN(id) keep_id
           FROM org_admin_scopes
          GROUP BY user_id, scope_type, branch_id, site_id, agency_id
         HAVING COUNT(*) > 1`);
    let removed = 0;
    for (const d of dups) {
        const [r] = await db.query(
            `DELETE FROM org_admin_scopes
              WHERE user_id=? AND scope_type=? AND branch_id <=> ? AND site_id <=> ? AND agency_id <=> ?
                AND id <> ?`,
            [d.user_id, d.scope_type, d.branch_id, d.site_id, d.agency_id, d.keep_id]);
        removed += r.affectedRows;
    }
    if (removed) console.log(`org_admin_scopes 去重：删除 ${removed} 行重复授权`);

    let inserted = 0;
    const skipped = [];
    for (const r of rows) {
        const branchId = Number(r.branch_id) || Number(r.site_branch_id) || 0;
        const siteId = Number(r.site_id) || Number(r.agency_site_id) || 0;
        const agencyId = Number(r.agency_id) || 0;
        if (!branchId) { skipped.push(`user ${r.user_id}：分局未知`); continue; }
        let scopeType = 'branch';
        if (agencyId && siteId) scopeType = 'agency';
        else if (siteId) scopeType = 'site';
        else if (agencyId) { skipped.push(`user ${r.user_id}：单位 ${agencyId} 缺少站点`); continue; }
        const finalSiteId = scopeType === 'branch' ? null : siteId;
        const finalAgencyId = scopeType === 'agency' ? agencyId : null;
        const [exists] = await db.query(
            `SELECT 1 FROM org_admin_scopes
              WHERE user_id=? AND scope_type=? AND branch_id <=> ? AND site_id <=> ? AND agency_id <=> ?
              LIMIT 1`,
            [r.user_id, scopeType, branchId, finalSiteId, finalAgencyId]);
        if (exists.length) continue;
        await db.query(
            `INSERT INTO org_admin_scopes
                (user_id, scope_type, branch_id, site_id, agency_id, created_by)
             VALUES (?, ?, ?, ?, ?, NULL)`,
            [r.user_id, scopeType, branchId, finalSiteId, finalAgencyId]);
        inserted += 1;
    }
    console.log(`org_admin_scopes 初始授权：新增 ${inserted} 行（来源 ${rows.length} 条 org.structure.manage 授权）`);
    if (skipped.length) console.log('未能映射（已跳过，需人工确认）：\n- ' + skipped.join('\n- '));
}

/**
 * 历史业务快照的 Site 回填（§25.10）：
 * 只按可验证来源推导，无法推导的保持 NULL，不猜测。
 */
async function backfillSiteSnapshots(db) {
    if (await columnExists(db, 'events', 'site_id')) {
        const [r] = await db.query(
            `UPDATE events e JOIN agencies a ON a.id = e.agency_id
                SET e.site_id = a.site_id
              WHERE e.site_id IS NULL AND e.agency_id IS NOT NULL AND a.site_id IS NOT NULL`);
        console.log(`events.site_id 按单位回填：${r.affectedRows} 行`);
    }
    if (await columnExists(db, 'event_unit_dispatches', 'site_id')) {
        const [r] = await db.query(
            `UPDATE event_unit_dispatches d JOIN agencies a ON a.id = d.agency_id
                SET d.site_id = a.site_id
              WHERE d.site_id IS NULL AND a.site_id IS NOT NULL`);
        console.log(`event_unit_dispatches.site_id 按单位回填：${r.affectedRows} 行`);
    }
    if (await columnExists(db, 'event_assignments', 'site_id')) {
        const [r] = await db.query(
            `UPDATE event_assignments ea
               JOIN members m ON m.id = ea.member_id
               LEFT JOIN agencies a ON a.id = m.agency_id
               LEFT JOIN sites s ON s.id = COALESCE(m.site_id, a.site_id)
                SET ea.site_id = COALESCE(m.site_id, a.site_id),
                    ea.site_name = s.name
              WHERE ea.site_id IS NULL AND COALESCE(m.site_id, a.site_id) IS NOT NULL`);
        console.log(`event_assignments.site_id 按成员归属回填：${r.affectedRows} 行`);
    }
    if (await columnExists(db, 'forms_submissions', 'site_id')) {
        const [r] = await db.query(
            `UPDATE forms_submissions f JOIN agencies a ON a.id = f.agency_id
                SET f.site_id = a.site_id
              WHERE f.site_id = 0 AND a.site_id IS NOT NULL`);
        console.log(`forms_submissions.site_id 按单位回填：${r.affectedRows} 行`);
    }
}

async function upgrade(db) {
    await renameLegacy(db);
    await ensureOrgStructure(db);
    await tightenOrgStructure(db);
    await addBusinessSiteColumns(db);
    await backfillSiteSnapshots(db);
    await ensureUserMemberLink(db);
    await ensureMemberScopeCheck(db);
    await ensureAgencyBranchDrop(db);
    await ensureInventoryEnums(db);
    await seedOrgAdminScopes(db);
    await ensureMemberIntegrity(db);
}

/* ---------------- 回滚 ---------------- */

async function downgrade(db) {
    const done = [];
    const refused = [];

    for (const name of ['trg_members_guard_insert', 'trg_members_guard_delete', 'trg_users_guard_delete']) {
        await db.query(`DROP TRIGGER IF EXISTS \`${name}\``);
        done.push(`DROP TRIGGER ${name}`);
    }

    if (await tableExists(db, 'inv_movements')) {
        const moves = await count(db, "SELECT COUNT(*) n FROM inv_movements WHERE kind='move'");
        if (moves > 0) refused.push(`inv_movements 仍有 ${moves} 条 move 流水，未回退枚举`);
        else {
            await db.query("ALTER TABLE inv_movements MODIFY COLUMN kind ENUM('consume','return','adjust') NOT NULL");
            done.push('inv_movements.kind 恢复 consume/return/adjust');
        }
    }

    for (const t of ['events', 'event_assignments', 'event_unit_dispatches', 'forms_submissions']) {
        if (!(await tableExists(db, t))) continue;
        for (const c of ['site_id', 'site_name']) {
            if (await columnExists(db, t, c)) {
                await db.query(`ALTER TABLE \`${t}\` DROP COLUMN \`${c}\``);
                done.push(`DROP ${t}.${c}`);
            }
        }
    }

    if (await tableExists(db, 'perm_role_grants') && await columnExists(db, 'perm_role_grants', 'site_id')) {
        const used = await count(db, 'SELECT COUNT(*) n FROM perm_role_grants WHERE site_id <> 0');
        if (used > 0) refused.push(`perm_role_grants 仍有 ${used} 条站点级授权，未删除 site_id`);
        else {
            await db.query('ALTER TABLE perm_role_grants DROP COLUMN site_id');
            done.push('DROP perm_role_grants.site_id');
        }
    }
    if (await tableExists(db, 'org_admin_scopes')) {
        await db.query('DROP TABLE org_admin_scopes');
        done.push('DROP TABLE org_admin_scopes');
    }

    if (await constraintExists(db, 'members', 'chk_member_org_scope')) {
        await db.query('ALTER TABLE members DROP CHECK chk_member_org_scope');
        done.push('DROP CHECK members 三选一归属');
    }
    if (await tableExists(db, 'agencies') && await columnExists(db, 'agencies', 'site_id')) {
        if (!(await columnExists(db, 'agencies', 'branch_id'))) {
            await db.query('ALTER TABLE agencies ADD COLUMN branch_id INT UNSIGNED NULL');
            done.push('ADD agencies.branch_id');
        }
        await db.query(`UPDATE agencies a JOIN sites s ON s.id = a.site_id SET a.branch_id = s.branch_id`);
        done.push('回填 agencies.branch_id ← sites.branch_id');
        const cnt = await count(db, 'SELECT COUNT(*) n FROM agencies');
        if (cnt > 0) refused.push('agencies.site_id 未删除：单位仍依赖站点，保留以确保数据可读');
        else {
            await db.query('ALTER TABLE agencies DROP FOREIGN KEY fk_agency_site').catch(() => {});
            await db.query('ALTER TABLE agencies DROP COLUMN site_id');
            done.push('DROP agencies.site_id');
        }
    }

    console.log('\n已回滚：\n- ' + (done.join('\n- ') || '无'));
    if (refused.length) console.log('\n未回滚（需要人工确认）：\n- ' + refused.join('\n- '));
}

/* ---------------- 入口 ---------------- */

async function main() {
    const db = getOrgPool();
    if (DOWN) {
        if (!APPLY) {
            console.log('[dry-run] 回滚只读检查。加 --down --apply 执行。');
            return;
        }
        await downgrade(db);
        return;
    }

    const { report, blockers } = await inspect(db);
    console.log('=== 迁移 50 检查 ===');
    console.log(report.join('\n'));
    if (blockers.length) {
        console.log('\nBLOCKED：\n- ' + blockers.join('\n- '));
        console.log('仍可执行结构升级，但相关约束会被跳过并再次提示。');
    }
    if (!APPLY) {
        console.log('\n[dry-run] 未写入。确认后加 --apply 执行。');
        return;
    }

    await upgrade(db);

    const after = await inspect(db);
    console.log('\n=== 迁移后复检 ===');
    console.log(after.report.join('\n'));
    if (after.blockers.length) {
        console.log('\n仍有未满足项：\n- ' + after.blockers.join('\n- '));
        process.exitCode = 2;
    } else {
        console.log('\nOK：结构与数据前置条件均已满足。');
    }
}

main().catch((err) => {
    console.error('迁移失败：', err && err.message ? err.message : err);
    process.exitCode = 1;
}).finally(() => {
    try {
        const db = getOrgPool();
        if (db && db.end) db.end().catch(() => {});
    } catch (_) { /* ignore */ }
});
