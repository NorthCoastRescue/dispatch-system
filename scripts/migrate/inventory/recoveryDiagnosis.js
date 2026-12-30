/**
 * 只读恢复诊断（纯函数）。
 * 只根据表状态、台账、批次、快照和当前哈希给出状态与人工动作提示，不执行恢复。
 */
'use strict';

const { CORE_TABLES, ARCHIVE_SUFFIX } = require('./constants');

function isV3(state) {
    return String(state || '').startsWith('V3_');
}

function diagnose(input) {
    const tableStates = input.tableStates || {};
    const ledger = input.ledger || [];
    const batches = input.batches || [];
    const snapshots = input.snapshots || [];
    const currentHashes = input.currentHashes || {};
    const renamePlan = input.renamePlan || null;

    const reasons = [];
    const actions = [];

    const liveV2 = CORE_TABLES.filter((t) => tableStates[t] === 'V2');
    const liveV3 = CORE_TABLES.filter((t) => isV3(tableStates[t]));
    const archives = Object.keys(tableStates).filter((t) => t.endsWith(ARCHIVE_SUFFIX));

    const both = CORE_TABLES.filter((t) => tableStates[t] && tableStates[t + ARCHIVE_SUFFIX]);
    if (both.length) {
        reasons.push('同一逻辑表同时存在原名与归档名：' + both.join(', '));
        actions.push('人工确认保留哪一份；禁止自动选择');
        return { state: 'RECOVERY_REQUIRED', reasons, actions };
    }

    if (renamePlan && liveV2.length && !archives.length) {
        return { state: 'ARCHIVE_PENDING', reasons: ['rename_plan 已记录但尚未观察到归档表'], actions: ['确认后可继续归档'] };
    }

    if (archives.length && liveV3.length < CORE_TABLES.length) {
        reasons.push('已存在归档表，但 v3 核心表不完整：' + CORE_TABLES.filter((t) => !tableStates[t]).join(', '));
        actions.push('人工确认 V3_SCHEMA_PARTIAL 差异，不允许自动 schema.ensure');
        return { state: 'V3_SCHEMA_PARTIAL', reasons, actions };
    }

    const conflicts = ledger.filter((r) => r.status === 'conflict');
    if (conflicts.length) {
        return { state: 'BLOCKED', blockCode: 'CONFLICT', reasons: ['存在未解决冲突 ' + conflicts.length + ' 条'], actions: ['人工审批冲突文件'] };
    }

    const activeBatches = batches.filter((b) => b.status === 'started' || b.status === 'failed');
    if (activeBatches.length) {
        return { state: 'MIGRATION_PARTIAL', reasons: ['存在未完成批次 ' + activeBatches.length + ' 个'], actions: ['按批次台账断点续跑；先核对目标哈希'] };
    }

    const pendingLedger = ledger.filter((r) => r.status === 'planned');
    if (pendingLedger.length) {
        return { state: 'MIGRATION_PARTIAL', reasons: ['台账仍有 planned 记录 ' + pendingLedger.length + ' 条'], actions: ['按台账续跑'] };
    }

    const drift = [];
    ledger.forEach((r) => {
        if (r.status !== 'migrated' && r.status !== 'reused') return;
        const key = r.target_table + ':' + r.target_id;
        if (currentHashes[key] && r.target_hash && currentHashes[key] !== r.target_hash) {
            drift.push(key);
        }
    });
    if (drift.length) {
        return { state: 'TARGET_DRIFT', reasons: ['目标数据与台账哈希不一致：' + drift.slice(0, 10).join(', ')], actions: ['人工确认漂移原因；禁止自动覆盖'] };
    }

    const terminal = ledger.length > 0 && ledger.every((r) => ['migrated', 'reused', 'skipped'].includes(r.status));
    if (terminal && !snapshots.length) {
        return { state: 'MIGRATION_COMPLETE_UNVERIFIED', reasons: ['台账已完成，但缺少 final snapshot'], actions: ['执行只读验证并生成 final snapshot'] };
    }

    if (terminal && snapshots.length) {
        return { state: 'DONE', reasons: [], actions: [] };
    }

    if (liveV3.length === CORE_TABLES.length && !liveV2.length) {
        return { state: 'NORMAL_V3', reasons: [], actions: [] };
    }

    return { state: 'RECOVERY_REQUIRED', reasons: ['无法从当前表/台账组合确定安全状态'], actions: ['人工检查表名、签名与台账'] };
}

module.exports = { diagnose };
