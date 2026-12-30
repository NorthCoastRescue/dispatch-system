/**
 * 冲突审批文件校验（纯函数）。
 * 只验证文件与当前数据/迁移方案是否匹配；不执行任何写操作。
 */
'use strict';

const { hashObject } = require('./normalize');

const ACTIONS = new Set(['skip', 'rename', 'link', 'archive_only']);

function approvalPayload(a, planHash) {
    return {
        plan_hash: planHash,
        source_table: a.source_table,
        source_identity: a.source_identity,
        source_hash: a.source_hash,
        conflict_id: a.conflict_id,
        target_table: a.target_table || null,
        target_id: a.target_id == null ? null : String(a.target_id),
        target_hash: a.target_hash || null,
        action: a.action,
        approver: a.approver,
        approved_at: a.approved_at,
        expires_at: a.expires_at
    };
}

function buildApprovalHash(approval, planHash) {
    return hashObject(approvalPayload(approval, planHash));
}

function sourceKey(sourceTable, sourceIdentity) {
    return sourceTable + '\u0001' + sourceIdentity;
}

/**
 * @param {object} doc 审批文件
 * @param {object} current { migrationId, planVersion, planHash, now, sources: Map|object }
 */
function validateResolutionFile(doc, current) {
    const issues = [];
    if (!doc || typeof doc !== 'object') return { ok: false, issues: [{ code: 'BAD_DOCUMENT' }], actions: [] };
    if (!doc.migration_id) issues.push({ code: 'MISSING_MIGRATION_ID' });
    if (current && current.migrationId && doc.migration_id !== current.migrationId) {
        issues.push({ code: 'MIGRATION_ID_MISMATCH', expected: current.migrationId, actual: doc.migration_id });
    }
    if (!doc.plan_hash) issues.push({ code: 'MISSING_PLAN_HASH' });
    if (current && current.planHash && doc.plan_hash !== current.planHash) {
        issues.push({ code: 'PLAN_CHANGED' });
    }
    if (doc.plan_version != null && current && current.planVersion != null
        && Number(doc.plan_version) !== Number(current.planVersion)) {
        issues.push({ code: 'PLAN_VERSION_CHANGED' });
    }
    if (!Array.isArray(doc.approvals) || !doc.approvals.length) issues.push({ code: 'EMPTY_APPROVALS' });

    const now = current && current.now ? new Date(current.now).getTime() : Date.now();
    const sources = (current && current.sources) || {};
    const actions = [];

    (doc.approvals || []).forEach((a, i) => {
        const prefix = 'approval[' + i + ']';
        ['source_table', 'source_identity', 'source_hash', 'conflict_id', 'action', 'approver', 'approved_at', 'expires_at']
            .forEach((k) => { if (!a || !a[k]) issues.push({ code: prefix + ':MISSING_' + k.toUpperCase() }); });
        if (!a) return;
        if (!ACTIONS.has(a.action)) issues.push({ code: prefix + ':BAD_ACTION', value: a.action });
        if (!a.resolution_hash) issues.push({ code: prefix + ':MISSING_RESOLUTION_HASH' });
        else {
            const expect = buildApprovalHash(a, doc.plan_hash);
            if (String(a.resolution_hash).toLowerCase() !== expect) issues.push({ code: prefix + ':RESOLUTION_HASH_MISMATCH' });
        }
        const exp = new Date(a.expires_at).getTime();
        if (!Number.isFinite(exp) || exp <= now) issues.push({ code: prefix + ':APPROVAL_EXPIRED' });

        const cur = sources[sourceKey(a.source_table, a.source_identity)];
        if (!cur) issues.push({ code: prefix + ':SOURCE_NOT_FOUND' });
        else {
            if (cur.source_hash && a.source_hash !== cur.source_hash) issues.push({ code: prefix + ':SOURCE_CHANGED' });
            if (a.action === 'link') {
                if (a.target_table !== cur.target_table || String(a.target_id) !== String(cur.target_id)) {
                    issues.push({ code: prefix + ':TARGET_CHANGED' });
                }
                if (cur.target_hash && a.target_hash !== cur.target_hash) issues.push({ code: prefix + ':TARGET_HASH_CHANGED' });
            }
        }
        if (a.action === 'link' && (a.target_table == null || a.target_id == null)) {
            issues.push({ code: prefix + ':LINK_TARGET_REQUIRED' });
        }
        if (a.action === 'rename' && !a.rename_to) issues.push({ code: prefix + ':RENAME_TARGET_REQUIRED' });

        actions.push({
            source_table: a.source_table,
            source_identity: a.source_identity,
            action: a.action,
            target_table: a.target_table || null,
            target_id: a.target_id == null ? null : Number(a.target_id),
            approver: a.approver,
            approved_at: a.approved_at,
            expires_at: a.expires_at
        });
    });

    return { ok: issues.length === 0, issues, actions };
}

module.exports = { ACTIONS, buildApprovalHash, validateResolutionFile };
