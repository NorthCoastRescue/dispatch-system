'use strict';

const test = require('node:test');
const assert = require('node:assert');
const C = require('../conflictApproval');

function setup() {
    const planHash = 'plan-hash';
    const approval = {
        source_table: 'inv_assets', source_identity: 'asset:1', source_hash: 's1',
        conflict_id: 'conflict-1', target_table: 'inv_assets', target_id: 2, target_hash: 't1',
        action: 'link', approver: 'admin', approved_at: '2026-01-01T00:00:00.000Z',
        expires_at: '2030-01-01T00:00:00.000Z'
    };
    approval.resolution_hash = C.buildApprovalHash(approval, planHash);
    const doc = { migration_id: 'm1', plan_version: 1, plan_hash: planHash, approvals: [approval] };
    const current = {
        migrationId: 'm1', planVersion: 1, planHash,
        now: '2026-06-01T00:00:00.000Z',
        sources: {
            ['inv_assets\u0001asset:1']: { source_hash: 's1', target_table: 'inv_assets', target_id: 2, target_hash: 't1' }
        }
    };
    return { doc, current, approval };
}

test('冲突审批文件正常通过', () => {
    const { doc, current } = setup();
    const r = C.validateResolutionFile(doc, current);
    assert.strictEqual(r.ok, true, JSON.stringify(r.issues));
});

test('源数据变化使审批失效', () => {
    const { doc, current } = setup();
    current.sources['inv_assets\u0001asset:1'].source_hash = 's2';
    assert.ok(C.validateResolutionFile(doc, current).issues.some((i) => i.code.includes('SOURCE_CHANGED')));
});

test('目标数据变化使审批失效', () => {
    const { doc, current } = setup();
    current.sources['inv_assets\u0001asset:1'].target_hash = 't2';
    assert.ok(C.validateResolutionFile(doc, current).issues.some((i) => i.code.includes('TARGET_HASH_CHANGED')));
});

test('迁移方案变化使审批失效', () => {
    const { doc, current } = setup();
    current.planHash = 'other';
    assert.ok(C.validateResolutionFile(doc, current).issues.some((i) => i.code === 'PLAN_CHANGED'));
});

test('审批过期被拒绝', () => {
    const { doc, current } = setup();
    current.now = '2031-01-01T00:00:00.000Z';
    assert.ok(C.validateResolutionFile(doc, current).issues.some((i) => i.code.includes('APPROVAL_EXPIRED')));
});

test('非法动作被拒绝', () => {
    const { doc, current } = setup();
    doc.approvals[0].action = 'drop';
    assert.ok(C.validateResolutionFile(doc, current).issues.some((i) => i.code.includes('BAD_ACTION')));
});

test('审批哈希被篡改会失效', () => {
    const { doc, current } = setup();
    doc.approvals[0].approver = 'other';
    assert.ok(C.validateResolutionFile(doc, current).issues.some((i) => i.code.includes('RESOLUTION_HASH_MISMATCH')));
});

test('link 缺少目标被拒绝', () => {
    const { doc, current } = setup();
    const a = doc.approvals[0];
    a.target_id = null;
    a.target_table = null;
    a.resolution_hash = C.buildApprovalHash(a, doc.plan_hash);
    assert.ok(C.validateResolutionFile(doc, current).issues.some((i) => i.code.includes('LINK_TARGET_REQUIRED')));
});
