'use strict';

/**
 * 权限引擎自动化测试（不连接数据库）
 *
 * 覆盖：
 *  - 目标权限码完整性
 *  - 历史权限码兼容展开
 *  - 每项新增权限的授权成功 / 未授权拒绝
 *  - 组织范围（分局 / 站点 / 单位）边界
 *  - 超级管理员全权限与未来新增权限继承
 *  - 权限撤销后范围即刻失效
 *  - 成员响应面板独立授权
 *  - 模块日志隔离
 *  - 令牌 token_version 撤销即时生效
 */

const test = require('node:test');
const assert = require('node:assert');

const permissions = require('../../../apps/_shared/permissions');
const catalog = require('../../../apps/_shared/permissionCatalog');
const roleStore = require('../../../apps/_shared/roleStore');
const authEvents = require('../../../apps/_shared/authEvents');

function userWith(grants, id) {
    const built = permissions.scopesFromGrants(grants);
    return { id: id || 1001, previewScopes: built.scopes };
}

function grant(code, branchId, siteId, agencyId) {
    return {
        branch_id: branchId == null ? 0 : branchId,
        site_id: siteId || 0,
        agency_id: agencyId || 0,
        permission_code: code
    };
}

const TARGET_CODES = [
    // 调度：用户确认的 13 项能力（10 项 dispatch.* + display.view + rtls 设备/地图）
    'dispatch.view', 'dispatch.event.create', 'dispatch.event.update',
    'dispatch.event.assign', 'dispatch.event.delete', 'dispatch.event.reopen',
    'dispatch.personnel.dispatch', 'dispatch.message.send', 'dispatch.record.view',
    'dispatch.record.export', 'dispatch.terminal.use',
    // 库存
    'inventory.view', 'inventory.stock.adjust', 'inventory.stock.manage', 'inventory.asset.manage',
    'inventory.kit.manage', 'inventory.move', 'inventory.log.view',
    // 表格
    'forms.view', 'forms.template.manage', 'forms.record.view', 'forms.record.view_all',
    'forms.record.edit', 'forms.record.void', 'forms.file.view', 'forms.log.view',
    // 人员档案
    'org.people.view', 'org.people.manage', 'org.accounts.manage', 'org.structure.manage', 'org.log.view',
    // 系统
    'system.settings.manage', 'system.logs.view',
    // 展示页与定位
    'display.view', 'rtls.map.manage',
    // 设备管理
    'device.view', 'device.manage', 'device.delete', 'device.credential.manage',
    'device.parser.manage', 'device.data.view'
];

test('目标权限码全部存在且类型正确', () => {
    TARGET_CODES.forEach((code) => {
        assert.ok(catalog.PERMISSIONS[code], '缺少权限码: ' + code);
        assert.ok(['view', 'action'].indexOf(catalog.PERMISSIONS[code].kind) !== -1);
    });
});

test('历史权限码展开覆盖新增权限', () => {
    assert.ok(catalog.expand('rms.control').indexOf('dispatch.event.assign') !== -1);
    assert.ok(catalog.expand('inventory.manage').indexOf('inventory.stock.adjust') !== -1);
    assert.deepStrictEqual(catalog.storedCodes('rms.dispatch'), ['dispatch.view']);
    assert.deepStrictEqual(catalog.storedCodes('dispatch.event.delete'), ['dispatch.event.delete']);
});

test('Dispatch 权限目录严格收口为确认清单', () => {
    const mod = catalog.MODULES.find((m) => m.code === 'dispatch');
    assert.ok(mod, '缺少 Dispatch 模块');
    assert.deepStrictEqual(mod.ops.map((op) => op.code), [
        'dispatch.view',
        'dispatch.event.create',
        'dispatch.event.update',
        'dispatch.event.assign',
        'dispatch.event.delete',
        'dispatch.event.reopen',
        'dispatch.personnel.dispatch',
        'dispatch.message.send',
        'dispatch.record.view',
        'dispatch.record.export',
        'dispatch.terminal.use'
    ]);
    assert.strictEqual(catalog.MODULE_VIEW.dispatch, 'dispatch.view');
    // 任务权限已废弃：不可授予、无等价权限
    ['dispatch.task.view', 'dispatch.task.create', 'dispatch.task.assign'].forEach((code) => {
        assert.strictEqual(catalog.isRemovedCode(code), true, code + ' 应标记为废弃');
        assert.deepStrictEqual(catalog.storedCodes(code), [], code + ' 不应展开为任何正式权限');
        assert.strictEqual(!!catalog.PERMISSIONS[code], false, code + ' 不应存在于权限目录');
    });
});

test('归并旧权限映射到正式权限码', () => {
    assert.deepStrictEqual(catalog.storedCodes('dispatch.event.view'), ['dispatch.view']);
    assert.deepStrictEqual(catalog.storedCodes('dispatch.personnel.view'), ['dispatch.view']);
    assert.deepStrictEqual(catalog.storedCodes('dispatch.event.close'), ['dispatch.event.update']);
    assert.deepStrictEqual(catalog.storedCodes('dispatch.event.emergency'), ['dispatch.event.update']);
    assert.deepStrictEqual(catalog.storedCodes('dispatch.personnel.unassign'), ['dispatch.personnel.dispatch']);
});

test('每项权限：单条授权可命中，默认拒绝', () => {
    TARGET_CODES.forEach((code) => {
        const allowed = userWith([grant(code)]);
        assert.strictEqual(permissions.hasPermission(allowed, code), true, '应授权: ' + code);
        assert.strictEqual(permissions.hasPermissionIn(allowed, code, 1, 0, 0), true, '应命中分局: ' + code);

        const denied = userWith([]);
        assert.strictEqual(permissions.hasPermission(denied, code), false, '应拒绝: ' + code);
        assert.strictEqual(permissions.hasPermissionIn(denied, code, 1, 0, 0), false, '应拒绝组织: ' + code);
    });
});

test('组织范围：分局 / 站点 / 单位边界', () => {
    const branchUser = userWith([grant('dispatch.view', 5)]);
    assert.strictEqual(permissions.hasPermissionIn(branchUser, 'dispatch.view', 5, 0, 0), true);
    assert.strictEqual(permissions.hasPermissionIn(branchUser, 'dispatch.view', 6, 0, 0), false);

    const siteUser = userWith([grant('dispatch.view', 5, 7)]);
    assert.strictEqual(permissions.hasPermissionIn(siteUser, 'dispatch.view', 5, 0, 7), true);
    assert.strictEqual(permissions.hasPermissionIn(siteUser, 'dispatch.view', 5, 0, 8), false);
    // 站点授权覆盖其下单位
    assert.strictEqual(permissions.hasPermissionIn(siteUser, 'dispatch.view', 5, 11, 7), true);

    const agencyUser = userWith([grant('dispatch.view', 5, 7, 9)]);
    assert.strictEqual(permissions.hasPermissionIn(agencyUser, 'dispatch.view', 5, 9, 7), true);
    assert.strictEqual(permissions.hasPermissionIn(agencyUser, 'dispatch.view', 5, 10, 7), false);
    assert.strictEqual(permissions.hasPermissionIn(agencyUser, 'dispatch.view', 6, 9, 7), false);

    const allUser = userWith([grant('dispatch.view', 0)]);
    assert.strictEqual(permissions.hasPermissionIn(allUser, 'dispatch.view', 99, 0, 0), true);
});

test('操作权限隐式包含同模块查看权限', () => {
    const creator = userWith([grant('dispatch.event.create', 3)]);
    assert.strictEqual(permissions.hasPermission(creator, 'dispatch.event.create'), true);
    assert.strictEqual(permissions.hasPermission(creator, 'dispatch.view'), true);
    // 不应越权到其他模块
    assert.strictEqual(permissions.hasPermission(creator, 'dispatch.record.export'), false);
    assert.strictEqual(permissions.hasPermission(creator, 'dispatch.terminal.use'), false);
});

test('超级管理员拥有全部权限且自动继承未来新增权限', () => {
    const cache = permissions.getCache();
    const id = 990001;
    cache.superAdmins.add(id);
    try {
        const superUser = { id, role: 'admin' };
        assert.strictEqual(permissions.isSuperAdmin(superUser), true);
        TARGET_CODES.forEach((code) => {
            assert.strictEqual(permissions.hasPermission(superUser, code), true, '超管应拥有 ' + code);
        });
        assert.strictEqual(permissions.hasPermission(superUser, 'future.module.new_permission'), true);
        assert.strictEqual(permissions.hasPermissionIn(superUser, 'dispatch.view', 123, 456, 789), true);
        assert.strictEqual(permissions.allowedScopes(superUser, 'dispatch.record.export').all, true);
    } finally {
        cache.superAdmins.delete(id);
    }
});

test('权限撤销后立即失效', () => {
    const user = userWith([grant('dispatch.event.delete', 2)]);
    assert.strictEqual(permissions.hasPermission(user, 'dispatch.event.delete'), true);
    // 模拟角色授权被撤销（重新计算范围为空）
    user.previewScopes = permissions.scopesFromGrants([]).scopes;
    assert.strictEqual(permissions.hasPermission(user, 'dispatch.event.delete'), false);
    assert.strictEqual(permissions.hasPermissionIn(user, 'dispatch.event.delete', 2, 0, 0), false);
});

test('临时授权到达 expire_at 时 fail-closed，不等待下一轮缓存刷新', () => {
    const cache = permissions.getCache();
    const id = 990002;
    const user = { id, role: 'member' };
    const scopes = permissions.scopesFromGrants([grant('dispatch.view', 1)]).scopes;
    cache.userScopes.set(id, scopes);
    cache.userRoleExpiry.set(id, Date.now() - 1);
    try {
        assert.strictEqual(permissions.hasPermission(user, 'dispatch.view'), false);
        assert.strictEqual(permissions.hasPermissionIn(user, 'dispatch.view', 1, 0, 0), false);
        assert.deepStrictEqual(permissions.permissionsForUser(user), []);
    } finally {
        cache.userScopes.delete(id);
        cache.userRoleExpiry.delete(id);
    }
});

test('成员响应面板独立授权：不连带调度台/事件/派遣权限', () => {
    const terminal = userWith([grant('dispatch.terminal.use', 1)]);
    assert.strictEqual(permissions.hasPermission(terminal, 'dispatch.terminal.use'), true);
    ['dispatch.view', 'dispatch.event.create', 'dispatch.event.update',
        'dispatch.event.delete', 'dispatch.event.reopen', 'dispatch.personnel.dispatch',
        'dispatch.message.send', 'dispatch.record.view', 'dispatch.record.export'].forEach((code) => {
        assert.strictEqual(permissions.hasPermission(terminal, code), false, '面板权限不应授予 ' + code);
    });
});

test('角色保存兼容：废弃码忽略、归并码展开、重复授权去重', () => {
    // 历史任务授权不再导致保存失败，直接丢弃
    assert.deepStrictEqual(roleStore.normalizeGrants([grant('dispatch.task.view', 1)]), []);
    // 归并码展开为正式权限码
    assert.deepStrictEqual(roleStore.normalizeGrants([grant('dispatch.event.view', 2)]), [
        { branch_id: 2, site_id: 0, agency_id: 0, permission_code: 'dispatch.view' }
    ]);
    // 同一范围下旧码与新码并存时只保留一条
    const merged = roleStore.normalizeGrants([
        grant('dispatch.event.view', 3),
        grant('dispatch.view', 3)
    ]);
    assert.deepStrictEqual(merged, [
        { branch_id: 3, site_id: 0, agency_id: 0, permission_code: 'dispatch.view' }
    ]);
    // 角色读取同样规范化，界面不会出现废弃权限
    const canonical = roleStore.canonicalGrants([
        { branch_id: 0, site_id: 0, agency_id: 0, permission_code: 'dispatch.task.assign' },
        { branch_id: 0, site_id: 0, agency_id: 0, permission_code: 'dispatch.personnel.unassign' }
    ]);
    assert.deepStrictEqual(canonical, [
        { branch_id: 0, site_id: 0, agency_id: 0, permission_code: 'dispatch.personnel.dispatch' }
    ]);
});

test('模块日志权限互相隔离', () => {
    const systemLog = userWith([grant('system.logs.view', 1)]);
    assert.strictEqual(permissions.hasPermission(systemLog, 'system.logs.view'), true);
    ['dispatch.record.view', 'inventory.log.view', 'forms.log.view', 'org.log.view'].forEach((code) => {
        assert.strictEqual(permissions.hasPermission(systemLog, code), false, '系统日志不应放行 ' + code);
    });
    const dispatchLog = userWith([grant('dispatch.record.view', 1)]);
    assert.strictEqual(permissions.hasPermission(dispatchLog, 'system.logs.view'), false);
    assert.strictEqual(permissions.hasPermission(dispatchLog, 'inventory.log.view'), false);
});

test('多权限范围并集用于展示页聚合', () => {
    const user = userWith([
        grant('dispatch.view', 1),
        grant('display.view', 2)
    ]);
    assert.strictEqual(permissions.hasPermissionIn(user, 'dispatch.view', 1, 0, 0), true);
    assert.strictEqual(permissions.hasPermissionIn(user, 'display.view', 2, 0, 0), true);
    assert.strictEqual(permissions.hasPermissionIn(user, 'dispatch.view', 3, 0, 0), false);
});

test('账号失效事件同步广播到 Socket / 令牌缓存订阅方', () => {
    const got = [];
    authEvents.onUserInvalidated((ids, reason) => got.push({ ids, reason }));
    authEvents.emitUserInvalidated([7, 7, '8', 0, -1], 'permission_revoked');
    assert.deepStrictEqual(got, [{ ids: [7, 8], reason: 'permission_revoked' }]);
    authEvents.emitUserInvalidated([], 'noop');
    assert.strictEqual(got.length, 1);
});
