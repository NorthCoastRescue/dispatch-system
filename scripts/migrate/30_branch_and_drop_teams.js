/**
 * 组织层级调整：分局（branches）→ 单位（agencies）→ 成员（volunteers）
 *
 * 1) 建 branches 表、agencies.branch_id，并回填默认分局；
 * 2) 库存归属枚举 agency/team → branch/agency（去掉车组）；
 * 3) 删除 teams 表（全系统不再使用车组）。
 *
 * 用法：
 *   node scripts/migrate/30_branch_and_drop_teams.js           # 只检查
 *   node scripts/migrate/30_branch_and_drop_teams.js --apply   # 执行
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { getOrgPool } = require('../../apps/_shared/orgDb');
const orgStructure = require('../../apps/_shared/orgStructure');

const db = getOrgPool();
const APPLY = process.argv.includes('--apply');
const BACKUP_DIR = path.join(__dirname, '../../_dev/migration-backups/20261116-branch-v1');

const ENUM_PATCHES = [
    ['inv_kits', 'owner_type', "ENUM('branch','agency','member') NOT NULL"],
    ['inv_assets', 'holder_type', "ENUM('branch','agency','member','kit') NOT NULL"],
    ['inv_batches', 'holder_type', "ENUM('branch','agency','member','kit') NOT NULL"],
    ['inv_requirements', 'holder_type', "ENUM('branch','agency','member','kit') NOT NULL"],
    ['inv_movements', 'from_holder_type', "ENUM('branch','agency','member','kit') NULL"],
    ['inv_movements', 'to_holder_type', "ENUM('branch','agency','member','kit') NULL"],
    ['inv_transfers', 'from_holder_type', "ENUM('branch','agency','member','kit') NOT NULL"],
    ['inv_transfers', 'to_holder_type', "ENUM('branch','agency','member','kit') NOT NULL"],
    ['inv_loans', 'origin_holder_type', "ENUM('branch','agency','member','kit') NOT NULL"],
    ['inv_loans', 'borrower_type', "ENUM('member','agency') NOT NULL"],
    ['inv_counts', 'scope_holder_type', "ENUM('branch','agency','member','kit') NULL"],
    ['inv_count_lines', 'holder_type', "ENUM('branch','agency','member','kit') NOT NULL"],
    ['inv_checks', 'scope_holder_type', "ENUM('branch','agency','member','kit') NOT NULL"]
];

async function tableExists(name) {
    const [rows] = await db.query(
        'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1', [name]);
    return rows.length > 0;
}

async function countTeamsRefs() {
    const out = {};
    for (const [table, col] of ENUM_PATCHES) {
        if (!(await tableExists(table))) continue;
        const [r] = await db.query('SELECT COUNT(*) n FROM `' + table + '` WHERE `' + col + "`='team'");
        const n = Number(r[0].n);
        if (n > 0) out[table + '.' + col] = n;
    }
    return out;
}

(async () => {
    console.log('== 分局 / 单位 / 成员 结构迁移 ==');
    console.log('数据库：', process.env.DB_HOST + '/' + (process.env.DB_NAME || process.env.DB_DATABASE || 'beian'));
    console.log('模式：', APPLY ? 'APPLY（会修改数据库）' : 'dry-run（只检查）');

    // 1) teams 依赖检查
    const teamsExists = await tableExists('teams');
    let teamsRows = 0;
    if (teamsExists) {
        const [r] = await db.query('SELECT COUNT(*) n FROM teams');
        teamsRows = Number(r[0].n);
    }
    console.log('teams 表存在：', teamsExists, '行数：', teamsRows);

    const refs = await countTeamsRefs();
    console.log('库存中 team 归属记录：', Object.keys(refs).length ? JSON.stringify(refs) : '无');

    const [bind] = await db.query("SELECT COUNT(*) n FROM device_bindings WHERE subject_type IN ('team','vehicle')");
    console.log('设备绑定 team/vehicle：', Number(bind[0].n));

    if (Object.keys(refs).length) {
        console.error('存在 team 归属数据，已中止。请先人工处理这些记录。');
        process.exit(1);
    }
    if (teamsRows > 0) {
        console.error('teams 表仍有 ' + teamsRows + ' 行数据，已中止。请先确认这些车组的归属。');
        process.exit(1);
    }

    if (!APPLY) {
        console.log('\n将执行：');
        console.log(' 1. 创建 branches 表 + agencies.branch_id（含默认分局与回填）');
        console.log(' 2. 修改 ' + ENUM_PATCHES.length + ' 个库存枚举列（agency/team → branch/agency）');
        console.log(' 3. DROP TABLE teams');
        process.exit(0);
    }

    // 2) 备份 teams DDL
    if (teamsExists) {
        const [ddl] = await db.query('SHOW CREATE TABLE teams');
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
        const sql = '-- teams 表备份（迁移前，行数 ' + teamsRows + '）\n' +
            '-- ' + new Date().toISOString() + '\n\n' + ddl[0]['Create Table'] + ';\n';
        fs.writeFileSync(path.join(BACKUP_DIR, 'teams.sql'), sql, 'utf8');
        console.log('已备份 teams DDL →', path.join(BACKUP_DIR, 'teams.sql'));
    }

    // 3) 分局结构
    await orgStructure.ensure(db);
    console.log('branches / agencies.branch_id 已就绪');
    const [branches] = await db.query('SELECT id, name FROM branches ORDER BY sort_order, id');
    console.log('分局：', JSON.stringify(branches));

    // 4) 枚举调整
    for (const [table, col, def] of ENUM_PATCHES) {
        if (!(await tableExists(table))) { console.log('跳过（表不存在）：', table); continue; }
        await db.query('ALTER TABLE `' + table + '` MODIFY COLUMN `' + col + '` ' + def);
        console.log('已修改', table + '.' + col);
    }

    // 5) 删除 teams
    if (teamsExists) {
        await db.query('DROP TABLE teams');
        console.log('已删除 teams 表');
    }

    console.log('\n迁移完成。');
    process.exit(0);
})().catch((err) => {
    console.error('迁移失败：', err.message);
    process.exit(2);
});
