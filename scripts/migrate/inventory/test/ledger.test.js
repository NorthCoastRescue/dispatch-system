'use strict';

const test = require('node:test');
const assert = require('node:assert');
const L = require('../ledger');

function row(over) {
    return Object.assign({
        migration_id: 'm1', source_table: 'inv_catalog', source_identity: 'catalog:1',
        target_table: 'inv_materials', target_id: 10, link_role: 'primary', is_primary: 1,
        source_hash: 'a', target_hash: 'b', status: 'migrated'
    }, over || {});
}

test('ledger 正常行通过', () => {
    assert.strictEqual(L.validateLedgerRows([row()]).ok, true);
});

test('同一源跨行重复被拒绝', () => {
    const r = L.validateLedgerRows([row(), row({ target_id: 11 })]);
    assert.ok(r.issues.some((i) => i.code === 'DUPLICATE_SOURCE'));
});

test('同一目标多个 primary 被拒绝', () => {
    const r = L.validateLedgerRows([row(), row({ source_identity: 'catalog:2' })]);
    assert.ok(r.issues.some((i) => i.code === 'DUPLICATE_PRIMARY_TARGET'));
});

test('REUSED 只能指向 inv_materials', () => {
    const r = L.validateLedgerRows([row({ link_role: 'reused', is_primary: null, target_table: 'inv_stock', status: 'reused' })]);
    assert.ok(r.issues.some((i) => i.code === 'REUSED_TARGET_NOT_MATERIALS'));
});

test('is_primary 只允许 1 或 NULL', () => {
    const r = L.validateLedgerRows([row({ is_primary: 0 })]);
    assert.ok(r.issues.some((i) => i.code === 'BAD_IS_PRIMARY'));
});

test('完成状态必须有 target_id', () => {
    const r = L.validateLedgerRows([row({ target_id: null })]);
    assert.ok(r.issues.some((i) => i.code === 'COMPLETED_WITHOUT_TARGET'));
});

test('attempts 唯一键与 attempt_no', () => {
    const ok = L.validateAttempts([{ run_id: 'r', source_table: 'inv_catalog', source_identity: 'catalog:1', attempt_no: 1 }]);
    assert.strictEqual(ok.ok, true);
    const bad = L.validateAttempts([
        { run_id: 'r', source_table: 'inv_catalog', source_identity: 'catalog:1', attempt_no: 1 },
        { run_id: 'r', source_table: 'inv_catalog', source_identity: 'catalog:1', attempt_no: 1 }
    ]);
    assert.ok(bad.issues.some((i) => i.code === 'DUPLICATE_ATTEMPT'));
});

test('batches 唯一键', () => {
    const bad = L.validateBatches([
        { run_id: 'r', target_table: 'inv_stock', batch_no: 1, status: 'committed', row_count: 10 },
        { run_id: 'r', target_table: 'inv_stock', batch_no: 1, status: 'failed', row_count: 0 }
    ]);
    assert.ok(bad.issues.some((i) => i.code === 'DUPLICATE_BATCH'));
});

test('stock lines 回算 actual_qty', () => {
    const lines = [
        { migration_id: 'm', source_table: 'inv_batches', source_line_id: '1', target_stock_id: 10, quantity: 10, included_in_actual: 1 },
        { migration_id: 'm', source_table: 'inv_batches', source_line_id: '2', target_stock_id: 10, quantity: 5, included_in_actual: 0 }
    ];
    const calc = L.computeActualFromStockLines(lines);
    assert.strictEqual(calc[0].actual, 10);
    assert.strictEqual(calc[0].excluded, 5);
    assert.strictEqual(L.validateStockLines(lines, { 10: 10 }).ok, true);
    assert.strictEqual(L.validateStockLines(lines, { 10: 15 }).ok, false);
});

test('target_hash：迁移中漂移，DONE 后不判定迁移失败', () => {
    assert.strictEqual(L.evaluateTargetHash('MIGRATION_PARTIAL', 'x', 'y', null).status, 'TARGET_DRIFT');
    assert.strictEqual(L.evaluateTargetHash('DONE', 'x', 'y', 'y').status, 'IGNORED_AFTER_DONE');
});

test('final snapshot 唯一', () => {
    const bad = L.validateFinalSnapshots([
        { migration_id: 'm', target_table: 'inv_stock', target_id: 1, target_hash: 'a' },
        { migration_id: 'm', target_table: 'inv_stock', target_id: 1, target_hash: 'b' }
    ]);
    assert.ok(bad.issues.some((i) => i.code === 'DUPLICATE_FINAL_SNAPSHOT'));
});

test('DDL 包含核心唯一约束', () => {
    assert.match(L.LEDGER_DDL, /uk_source/);
    assert.match(L.LEDGER_DDL, /uk_target_primary/);
    assert.match(L.LEDGER_DDL, /ck_primary/);
    assert.match(L.LEDGER_DDL, /ck_reused_material/);
    assert.match(L.LEDGER_DDL, /ck_completed_target/);
    assert.match(L.ATTEMPTS_DDL, /uk_attempt/);
    assert.match(L.BATCHES_DDL, /uk_batch/);
});
