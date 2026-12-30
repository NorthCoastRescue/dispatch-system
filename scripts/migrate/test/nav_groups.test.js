/**
 * 导航页分组配置单测：默认分组、旧扁平数组迁移、分组增删顺序、锁定入口保留。
 * 不连接数据库。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const settings = require('../../../apps/_shared/systemSettings');

function labels(groups) {
    return groups.map((g) => g.label);
}

function titles(groups) {
    return groups.reduce((acc, g) => acc.concat(g.items.map((it) => it.id)), []);
}

test('导航分组：空配置回落到默认三分组', () => {
    const groups = settings.parseNavGroups('');
    assert.deepStrictEqual(labels(groups), ['现场工作', '物资与表单', '管理']);
    assert.ok(titles(groups).includes('dispatch'));
    assert.ok(titles(groups).includes('inventory'));
    assert.ok(titles(groups).includes('system_settings'));
});

test('导航分组：旧扁平数组按默认分组归位，未知卡片进入「其他」', () => {
    const legacy = [
        { id: 'dispatch', title: '事件调度台', href: '/rms/dispatch.html' },
        { id: 'inventory', title: '库存与装备', href: '/inventory/' },
        { id: 'permissions', title: '权限管理', href: '/permissions.php' },
        { id: 'custom_thing', title: '自定义入口', href: '/custom' }
    ];
    const groups = settings.parseNavGroups(JSON.stringify(legacy));
    assert.deepStrictEqual(labels(groups), ['现场工作', '物资与表单', '管理', '其他']);
    assert.deepStrictEqual(groups[0].items.map((it) => it.id), ['dispatch']);
    assert.deepStrictEqual(groups[1].items.map((it) => it.id), ['inventory']);
    assert.deepStrictEqual(groups[2].items.map((it) => it.id), ['permissions', 'system_settings']);
    assert.deepStrictEqual(groups[3].items.map((it) => it.id), ['custom_thing']);
});

test('导航分组：新结构保留分组顺序、名称与卡片顺序', () => {
    const grouped = [
        { id: 'g1', label: '现场处置', items: [
            { id: 'rms', title: '响应终端', href: '/rms/' },
            { id: 'display', title: '状态大屏', href: '/rms/display.html' }
        ] },
        { id: 'g2', label: '后勤', items: [
            { id: 'inventory', title: '库存与装备', href: '/inventory/' },
            { id: 'system_settings', title: '系统设置', href: '/system_settings.php' }
        ] }
    ];
    const groups = settings.parseNavGroups(JSON.stringify(grouped));
    assert.deepStrictEqual(labels(groups), ['现场处置', '后勤']);
    assert.deepStrictEqual(groups[0].items.map((it) => it.id), ['rms', 'display']);
    assert.deepStrictEqual(groups[1].items.map((it) => it.id), ['inventory', 'system_settings']);
});

test('导航分组：允许空分组，系统设置入口缺失时补到最后一个分组', () => {
    const grouped = [
        { id: 'g1', label: '现场工作', items: [{ id: 'rms', title: '响应终端', href: '/rms/' }] },
        { id: 'g2', label: '临时分组', items: [] }
    ];
    const groups = settings.parseNavGroups(JSON.stringify(grouped));
    assert.deepStrictEqual(labels(groups), ['现场工作', '临时分组']);
    assert.deepStrictEqual(groups[0].items.map((it) => it.id), ['rms']);
    assert.deepStrictEqual(groups[1].items.map((it) => it.id), ['system_settings']);
});

test('导航分组：分组标识重复时自动去重', () => {
    const grouped = [
        { id: 'same', label: 'A', items: [{ id: 'rms', title: '响应终端', href: '/rms/' }] },
        { id: 'same', label: 'B', items: [{ id: 'display', title: '大屏', href: '/rms/display.html' }] }
    ];
    const groups = settings.parseNavGroups(JSON.stringify(grouped));
    assert.notStrictEqual(groups[0].id, groups[1].id);
});

test('导航卡片：危险协议被过滤，扁平接口保持可用', () => {
    const groups = settings.parseNavGroups(JSON.stringify([
        { id: 'rms', title: '响应终端', href: 'javascript:alert(1)' },
        { id: 'display', title: '大屏', href: '/rms/display.html' }
    ]));
    const flat = settings.parseNavItems(groups);
    const rms = flat.find((it) => it.id === 'rms');
    assert.strictEqual(rms.href, '');
});

test('导航保存：stringify 输出分组结构并可再次解析', () => {
    const raw = JSON.stringify([
        { id: 'g1', label: '现场工作', items: [{ id: 'rms', title: '响应终端', href: '/rms/' }] }
    ]);
    const text = settings.stringifyNavItems(raw);
    const parsed = JSON.parse(text);
    assert.ok(Array.isArray(parsed));
    assert.ok(parsed[0].items && parsed[0].items.some((it) => it.id === 'rms'));
    assert.ok(titles(settings.parseNavGroups(text)).includes('system_settings'));
});
