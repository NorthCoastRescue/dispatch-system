'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ui = require('../public/inventory.js');

const tree = [{
    id: 1,
    name: '第一分局',
    sites: [{
        id: 2,
        name: '东区驻地',
        units: [{
            id: 3,
            name: '医疗组',
            members: [{ id: 4, name: '张三', kits: [{ id: 5, name: '急救包 A' }] }]
        }]
    }]
}];

test('flattenTree walks branches, sites, units, members and kits', () => {
    const rows = ui.flattenTree(tree);
    assert.deepEqual(rows.map((row) => row.type + ':' + row.name), [
        'branch:第一分局',
        'site:东区驻地',
        'agency:医疗组',
        'member:张三',
        'kit:急救包 A'
    ]);
});

test('filterTreeItems matches names and localized holder types', () => {
    assert.deepEqual(ui.filterTreeItems(tree, '医疗').map((row) => row.name), ['医疗组']);
    assert.deepEqual(ui.filterTreeItems(tree, '装备包').map((row) => row.name), ['急救包 A']);
    assert.equal(ui.filterTreeItems(tree, '  第一分局  ')[0].name, '第一分局');
});

test('movement labels and deltas remain stable for existing movement kinds', () => {
    assert.equal(ui.movementKindLabel('consume'), '消耗');
    assert.equal(ui.movementKindLabel('return'), '返还');
    assert.equal(ui.movementKindLabel('adjust'), '调整');
    assert.equal(ui.movementKindLabel('move'), '移动');
    assert.equal(ui.movementQtyText({ kind: 'consume', before_qty: 8, after_qty: 5 }), '-3');
    assert.equal(ui.movementQtyText({ kind: 'return', before_qty: 5, after_qty: 7 }), '+2');
    assert.equal(ui.movementQtyText({ kind: 'move', before_qty: 5, after_qty: 5 }), '—');
});
