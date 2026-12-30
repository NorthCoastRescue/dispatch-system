'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { diagnose } = require('../recoveryDiagnosis');
const { CORE_TABLES } = require('../constants');

function v3States() {
    const s = {};
    CORE_TABLES.forEach((t) => { s[t] = 'V3_RUNTIME'; });
    return s;
}

test('正常 v3 状态', () => {
    assert.strictEqual(diagnose({ tableStates: v3States() }).state, 'NORMAL_V3');
});

test('归档计划但尚未归档', () => {
    const s = { inv_assets: 'V2', inv_kits: 'V2', inv_categories: 'V2', inv_movements: 'V2' };
    assert.strictEqual(diagnose({ tableStates: s, renamePlan: {} }).state, 'ARCHIVE_PENDING');
});

test('归档表存在但 v3 核心表缺失', () => {
    const s = { inv_assets_v2_archive: 'ARCHIVED', inv_stock: 'V3_RUNTIME' };
    assert.strictEqual(diagnose({ tableStates: s }).state, 'V3_SCHEMA_PARTIAL');
});

test('未完成批次', () => {
    const s = v3States();
    const r = diagnose({ tableStates: s, batches: [{ status: 'started' }] });
    assert.strictEqual(r.state, 'MIGRATION_PARTIAL');
});

test('台账 planned', () => {
    const s = v3States();
    const r = diagnose({ tableStates: s, ledger: [{ status: 'planned' }] });
    assert.strictEqual(r.state, 'MIGRATION_PARTIAL');
});

test('未解决冲突', () => {
    const s = v3States();
    const r = diagnose({ tableStates: s, ledger: [{ status: 'conflict' }] });
    assert.strictEqual(r.state, 'BLOCKED');
    assert.strictEqual(r.blockCode, 'CONFLICT');
});

test('完成但未验证', () => {
    const s = v3States();
    const r = diagnose({ tableStates: s, ledger: [{ status: 'migrated' }] });
    assert.strictEqual(r.state, 'MIGRATION_COMPLETE_UNVERIFIED');
});

test('完成且有 final snapshot', () => {
    const s = v3States();
    const r = diagnose({ tableStates: s, ledger: [{ status: 'migrated' }], snapshots: [{}] });
    assert.strictEqual(r.state, 'DONE');
});

test('原名与归档名同时存在', () => {
    const s = v3States();
    s.inv_assets = 'V2';
    s.inv_assets_v2_archive = 'ARCHIVED';
    const r = diagnose({ tableStates: s });
    assert.strictEqual(r.state, 'RECOVERY_REQUIRED');
});

test('目标哈希漂移', () => {
    const s = v3States();
    const r = diagnose({
        tableStates: s,
        ledger: [{ status: 'migrated', target_table: 'inv_stock', target_id: 1, target_hash: 'a' }],
        currentHashes: { 'inv_stock:1': 'b' }
    });
    assert.strictEqual(r.state, 'TARGET_DRIFT');
});
