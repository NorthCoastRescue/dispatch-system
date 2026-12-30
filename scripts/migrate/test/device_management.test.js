/**
 * 设备管理阶段一/二：权限兼容、准入判定、组织范围 SQL。
 * 不连接数据库。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const catalog = require('../../../apps/_shared/permissionCatalog');
const admission = require('../../../apps/device/lib/admission');
const scope = require('../../../apps/device/lib/scope');
const store = require('../../../apps/device/lib/store');

test('权限：旧 rtls.device.manage 已移出目录，历史授权展开到设备维护/删除', () => {
    assert.strictEqual(catalog.PERMISSIONS['rtls.device.manage'], undefined);
    assert.strictEqual(catalog.MODULES.find((m) => m.code === 'rtls').ops
        .some((op) => op.code === 'rtls.device.manage'), false);
    const targets = catalog.aliasTargets('rtls.device.manage');
    assert.deepStrictEqual(targets.slice().sort(), ['device.delete', 'device.manage'].sort());
    assert.deepStrictEqual(catalog.storedCodes('rtls.manage').slice().sort(),
        ['device.delete', 'device.manage', 'rtls.map.manage'].sort());
});

test('权限：设备模块存在查看与凭据权限，查看权限可被操作权限隐式包含', () => {
    assert.strictEqual(catalog.MODULE_VIEW.device, 'device.view');
    assert.ok(catalog.PERMISSIONS['device.view']);
    assert.ok(catalog.PERMISSIONS['device.manage']);
    assert.ok(catalog.PERMISSIONS['device.delete']);
    assert.strictEqual(catalog.PERMISSIONS['device.scan'], undefined);
    assert.ok(catalog.PERMISSIONS['device.credential.manage']);
    assert.ok(catalog.impliedCodes('device.view').indexOf('device.manage') !== -1);
});

test('准入：只有已登记、启用、服务启用且有生效凭据才允许', () => {
    assert.strictEqual(admission.evaluateAdmission(null).reason, 'unknown_device');
    assert.strictEqual(admission.evaluateAdmission({ status: 'disabled', service_enabled: 1, has_credential: 1 }).reason, 'device_not_enabled');
    assert.strictEqual(admission.evaluateAdmission({ status: 'enabled', service_enabled: 0, has_credential: 1 }).reason, 'service_disabled');
    assert.strictEqual(admission.evaluateAdmission({ status: 'enabled', service_enabled: 1, has_credential: 0 }).reason, 'credential_missing');
    assert.strictEqual(admission.evaluateAdmission({ status: 'enabled', service_enabled: 1, has_credential: 1 }).allowed, true);
});

test('组织范围 SQL：分局级授权同时包含共享设备，系统范围不过滤', () => {
    const scoped = {
        all: false,
        branches: new Map([[1, { all: true, sites: new Map(), agencies: new Set() }]])
    };
    const clause = scope.scopeClause(scoped, 'd');
    assert.match(clause.sql, /d\.branch_id = \?/);
    assert.match(clause.sql, /d\.is_shared = 1/);
    assert.deepStrictEqual(clause.params, [1]);
    assert.strictEqual(scope.scopeClause({ all: true }, 'd').sql, '1=1');
});

test('组织范围 SQL：站点与单位条件参数化生成', () => {
    const scoped = {
        all: false,
        branches: new Map([[
            2,
            {
                all: false,
                sites: new Map([[3, { all: false, agencies: new Set([4]) }]]),
                agencies: new Set([5])
            }
        ]])
    };
    const clause = scope.scopeClause(scoped, 'd');
    assert.match(clause.sql, /d\.site_id = \? AND d\.agency_id = \?/);
    assert.match(clause.sql, /d\.agency_id = \?/);
    assert.deepStrictEqual(clause.params, [2, 3, 4, 2, 5]);
});

test('设备类型：支持执法记录仪枚举，未知类型回落 other，空值默认 gps', () => {
    assert.strictEqual(store.typeOf('bodycam'), 'bodycam');
    assert.strictEqual(store.typeOf('camera'), 'camera');
    assert.strictEqual(store.typeOf('sensor'), 'sensor');
    assert.strictEqual(store.typeOf('unknown-type'), 'other');
    assert.strictEqual(store.typeOf(''), 'gps');
});
