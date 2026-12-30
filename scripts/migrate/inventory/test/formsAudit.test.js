'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { auditForms } = require('../formsAudit');

function base() {
    return {
        stockItems: [{
            id: 1, submission_id: 1, version: 1, stock_id: 10, material_id: 5,
            name: '绷带', unit: '卷', holder_type: 'agency', holder_id: 3, qty: 2
        }],
        stockRows: [{
            id: 10, material_id: 5, name: '绷带', unit: '卷', holder_type: 'agency', holder_id: 3
        }],
        submissions: [{ id: 1, current_version: 1, status: 'submitted' }],
        versions: [{ submission_id: 1, version: 1 }],
        files: [{ id: 1, submission_id: 1, version: 1, stored_name: 'a.jpg', sha256: 'abc' }],
        movements: [{ id: 1, source_type: 'form', source_id: 1, stock_id: 10 }],
        fileStatus: { 'a.jpg': { exists: true, sha256: 'abc' } }
    };
}

test('Forms 正常引用 PASS', () => {
    const r = auditForms(base());
    assert.strictEqual(r.status, 'PASS');
    assert.strictEqual(r.metrics.stock_items_orphan, 0);
});

test('stock_id 孤儿进入 FORMS_UNSAFE', () => {
    const x = base(); x.stockRows = [];
    const r = auditForms(x);
    assert.strictEqual(r.status, 'FORMS_UNSAFE');
    assert.strictEqual(r.metrics.stock_items_orphan, 1);
});

test('物资语义错位进入 FORMS_UNSAFE', () => {
    const x = base(); x.stockRows[0].name = '纱布';
    const r = auditForms(x);
    assert.strictEqual(r.status, 'FORMS_UNSAFE');
    assert.strictEqual(r.metrics.semantic_mismatch, 1);
    assert.deepStrictEqual(r.issues.semantic[0].fields, ['name']);
});

test('历史版本缺失进入 FORMS_UNSAFE', () => {
    const x = base(); x.versions = [];
    const r = auditForms(x);
    assert.strictEqual(r.status, 'FORMS_UNSAFE');
    assert.ok(r.metrics.version_issues >= 2);
});

test('作废记录缺少当前库存项进入 FORMS_UNSAFE', () => {
    const x = base();
    x.submissions = [{ id: 1, current_version: 2, status: 'void' }];
    x.versions.push({ submission_id: 1, version: 2 });
    const r = auditForms(x);
    assert.strictEqual(r.status, 'FORMS_UNSAFE');
    assert.ok(r.issues.voidIssues.some((i) => i.type === 'void_missing_current_stock_items'));
});

test('附件缺失进入 FORMS_UNSAFE', () => {
    const x = base(); x.fileStatus = {};
    const r = auditForms(x);
    assert.strictEqual(r.status, 'FORMS_UNSAFE');
    assert.strictEqual(r.metrics.attachment_missing, 1);
});

test('附件哈希不一致进入 FORMS_UNSAFE', () => {
    const x = base(); x.fileStatus['a.jpg'].sha256 = 'bad';
    const r = auditForms(x);
    assert.strictEqual(r.status, 'FORMS_UNSAFE');
    assert.strictEqual(r.metrics.attachment_hash_mismatch, 1);
});

test('流水指向不存在提交进入 FORMS_UNSAFE', () => {
    const x = base(); x.movements[0].source_id = 99;
    const r = auditForms(x);
    assert.strictEqual(r.status, 'FORMS_UNSAFE');
    assert.strictEqual(r.metrics.movement_issues, 1);
});
