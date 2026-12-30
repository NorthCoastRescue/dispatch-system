/**
 * 迁移 51：成员响应面板独立权限兼容
 *
 * 背景：
 *   /rms/index.html 已改为由 dispatch.terminal.use 控制。升级前所有登录账号都能
 *   打开成员响应面板；升级后若不做数据迁移，现有成员账号会被挡在面板之外。
 *
 * 本脚本为现有账号补齐一个独立角色「成员响应面板」：
 *   1) 创建（或复用）角色「成员响应面板」；
 *   2) 为该角色写入 dispatch.terminal.use（全部分局范围）；
 *   3) 把该角色分配给所有已绑定人员档案的现有账号。
 *
 * 特点：
 *   - 只新增数据，不修改/删除任何既有授权；
 *   - 幂等：角色、授权、分配已存在时跳过；
 *   - 可回滚：脚本末尾打印回滚 SQL。
 *
 * 用法：
 *   node scripts/migrate/51_dispatch_terminal_permission.js           # dry-run
 *   node scripts/migrate/51_dispatch_terminal_permission.js --apply   # 执行
 */
'use strict';

const { getOrgPool } = require('../../apps/_shared/orgDb');
const permissions = require('../../apps/_shared/permissions');

const APPLY = process.argv.indexOf('--apply') !== -1;
const ROLE_NAME = '成员响应面板';
const PERMISSION_CODE = 'dispatch.terminal.use';

async function main() {
    const db = getOrgPool();
    await permissions.ensureTables(db);

    const [roles] = await db.query('SELECT id, status FROM perm_roles WHERE name = ? LIMIT 1', [ROLE_NAME]);
    const roleId = roles.length ? Number(roles[0].id) : 0;
    console.log(roleId
        ? `已存在角色「${ROLE_NAME}」id=${roleId}`
        : `待创建角色「${ROLE_NAME}」`);

    let grantExists = false;
    if (roleId) {
        const [grants] = await db.query(
            `SELECT id FROM perm_role_grants
              WHERE role_id = ? AND permission_code = ? AND branch_id = 0 LIMIT 1`,
            [roleId, PERMISSION_CODE]
        );
        grantExists = grants.length > 0;
    }
    console.log(grantExists ? '已存在 dispatch.terminal.use 全范围授权' : '待写入 dispatch.terminal.use 全范围授权');

    const [users] = await db.query(
        `SELECT u.id
           FROM users u
          WHERE u.member_id IS NOT NULL AND u.member_id > 0`);
    const userIds = users.map((r) => Number(r.id));
    let needAssign = userIds;
    if (roleId && userIds.length) {
        const [links] = await db.query(
            `SELECT user_id FROM perm_user_roles WHERE role_id = ? AND user_id IN (?)`,
            [roleId, userIds]
        );
        const assigned = new Set(links.map((r) => Number(r.user_id)));
        needAssign = userIds.filter((id) => !assigned.has(id));
    }
    console.log(`现有人员账号: ${userIds.length}，待分配角色: ${needAssign.length}`);

    if (!APPLY) {
        console.log('\n[dry-run] 未写入。加 --apply 执行。');
        console.log('\n回滚 SQL：');
        console.log(`DELETE pur FROM perm_user_roles pur JOIN perm_roles r ON r.id = pur.role_id WHERE r.name = '${ROLE_NAME}';`);
        console.log(`DELETE g FROM perm_role_grants g JOIN perm_roles r ON r.id = g.role_id WHERE r.name = '${ROLE_NAME}';`);
        console.log(`DELETE FROM perm_roles WHERE name = '${ROLE_NAME}';`);
        return;
    }

    let finalRoleId = roleId;
    if (!finalRoleId) {
        const [res] = await db.query(
            `INSERT INTO perm_roles (name, description, status, is_system, created_by, updated_by)
             VALUES (?, ?, 'active', 0, NULL, NULL)`,
            [ROLE_NAME, '成员响应面板的独立访问授权（由迁移 51 创建）']
        );
        finalRoleId = Number(res.insertId);
        console.log('已创建角色 id=' + finalRoleId);
    }
    if (!grantExists) {
        await db.query(
            `INSERT INTO perm_role_grants (role_id, branch_id, site_id, agency_id, permission_code, created_by)
             VALUES (?, 0, 0, 0, ?, NULL)`,
            [finalRoleId, PERMISSION_CODE]
        );
        console.log('已写入 dispatch.terminal.use 授权');
    }
    let assignedCount = 0;
    for (const uid of needAssign) {
        try {
            await db.query(
                'INSERT INTO perm_user_roles (user_id, role_id, assigned_by, expires_at) VALUES (?, ?, NULL, NULL)',
                [uid, finalRoleId]
            );
            assignedCount += 1;
        } catch (err) {
            if (!err || err.code !== 'ER_DUP_ENTRY') throw err;
        }
    }
    console.log('已分配用户数: ' + assignedCount);

    await permissions.refresh();
    console.log('权限缓存已刷新');

    console.log('\n回滚 SQL：');
    console.log(`DELETE pur FROM perm_user_roles pur JOIN perm_roles r ON r.id = pur.role_id WHERE r.name = '${ROLE_NAME}';`);
    console.log(`DELETE g FROM perm_role_grants g JOIN perm_roles r ON r.id = g.role_id WHERE r.name = '${ROLE_NAME}';`);
    console.log(`DELETE FROM perm_roles WHERE name = '${ROLE_NAME}';`);
}

main()
    .then(() => process.exit(0))
    .catch((err) => { console.error(err); process.exit(1); });
