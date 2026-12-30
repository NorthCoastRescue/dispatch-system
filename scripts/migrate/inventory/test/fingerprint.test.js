'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fp = require('../fingerprint');
const F = require('./fixtures');

test('V2_ONLY：四张 v2 核心表 + v2-only 表', () => {
    const c = fp.classifyDatabase(F.v2Database(true));
    assert.strictEqual(c.state, 'V2_ONLY');
});

test('V3_BASELINE_PARTIAL：三表基线 + 允许新增', () => {
    const c = fp.classifyDatabase(F.v3Baseline());
    assert.strictEqual(c.state, 'V3_BASELINE_PARTIAL');
    const d = fp.diffExpected(F.v3Baseline(), c);
    assert.strictEqual(d.status, 'ALLOWED_ADDITIVE');
    assert.ok(d.allowed.some((x) => x.action === 'create_table' && x.table === 'inv_materials'));
});

test('V3_RUNTIME_COMPLETE：六表运行期结构', () => {
    const c = fp.classifyDatabase(F.v3Runtime());
    assert.strictEqual(c.state, 'V3_RUNTIME_COMPLETE');
    const d = fp.diffExpected(F.v3Runtime(), c);
    assert.strictEqual(d.status, 'OK');
});

test('V3_EXTENDED：额外列阻断', () => {
    const meta = F.v3Runtime();
    meta.tables.inv_stock.columns.push(F.col('custom_ext', 'varchar(32)'));
    const c = fp.classifyDatabase(meta);
    assert.strictEqual(c.state, 'V3_EXTENDED_ANY');
    assert.strictEqual(fp.diffExpected(meta, c).status, 'RECOVERY_REQUIRED');
});

test('UNKNOWN：缺少必要列', () => {
    const meta = F.v3Runtime();
    meta.tables.inv_stock.columns = meta.tables.inv_stock.columns.filter((c) => c.name !== 'actual_qty');
    const c = fp.classifyDatabase(meta);
    assert.strictEqual(c.state, 'BLOCKED');
    assert.ok(c.issues.some((i) => i.code === 'UNKNOWN_STRUCTURE'));
});

test('CONFLICT：v2 资产表同时带 v3 name 列', () => {
    const meta = F.v2Database(false);
    meta.tables.inv_assets.columns.push(F.col('name', 'varchar(128)'));
    const c = fp.classifyDatabase(meta);
    assert.strictEqual(c.state, 'BLOCKED');
    assert.ok(c.issues.some((i) => i.code === 'CONFLICT'));
});

test('MIXED：v2 核心表与 v3 运行表并存', () => {
    const meta = F.v2Database(false);
    meta.tables.inv_stock = F.v3Table('inv_stock', true);
    const c = fp.classifyDatabase(meta);
    assert.strictEqual(c.state, 'MIXED');
});

test('ARCHIVED_V2：归档表 + v3 运行表', () => {
    const meta = F.v3Runtime();
    meta.tables.inv_assets_v2_archive = F.v2Assets();
    const c = fp.classifyDatabase(meta);
    assert.strictEqual(c.state, 'ARCHIVED_V2');
});

test('非白名单额外索引进入 RECOVERY_REQUIRED', () => {
    const meta = F.v3Runtime();
    meta.tables.inv_stock.indexes.push({ name: 'uk_custom', unique: true, columns: ['name'] });
    const c = fp.classifyDatabase(meta);
    const d = fp.diffExpected(meta, c);
    assert.strictEqual(d.status, 'RECOVERY_REQUIRED');
    assert.ok(d.blocked.some((x) => x.code === 'EXTRA_INDEX'));
});

test('触发器存在进入阻断', () => {
    const meta = F.v3Runtime();
    meta.tables.inv_stock.triggers.push('trg_inv_stock');
    const d = fp.diffExpected(meta, fp.classifyDatabase(meta));
    assert.strictEqual(d.status, 'RECOVERY_REQUIRED');
    assert.ok(d.blocked.some((x) => x.code === 'TRIGGER_PRESENT'));
});

test('结构指纹对列顺序不敏感', () => {
    const a = F.v3Runtime().tables.inv_stock;
    const b = JSON.parse(JSON.stringify(a));
    b.columns.reverse();
    assert.strictEqual(fp.structureFingerprint(a), fp.structureFingerprint(b));
});
