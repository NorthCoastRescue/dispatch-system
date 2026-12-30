/**
 * Forms 库存引用只读审计（纯函数）。
 *
 * 输入均为已从数据库/文件系统读取的数据；本模块不访问数据库、不修改任何记录。
 */
'use strict';

const { hashRows } = require('./normalize');

const STOCK_ITEM_COLUMNS = [
    { name: 'id', type: 'bigint unsigned' },
    { name: 'submission_id', type: 'bigint unsigned' },
    { name: 'version', type: 'int' },
    { name: 'stock_id', type: 'int unsigned' },
    { name: 'material_id', type: 'int unsigned' },
    { name: 'name', type: 'varchar(128)' },
    { name: 'unit', type: 'varchar(32)' },
    { name: 'holder_type', type: 'varchar(16)' },
    { name: 'holder_id', type: 'int unsigned' },
    { name: 'qty', type: 'int' }
];

function sameNullable(a, b) {
    const na = a == null ? null : String(a);
    const nb = b == null ? null : String(b);
    return na === nb;
}

function auditForms(input) {
    const stockItems = input.stockItems || [];
    const stockRows = input.stockRows || [];
    const submissions = input.submissions || [];
    const versions = input.versions || [];
    const files = input.files || [];
    const movements = input.movements || [];
    const fileStatus = input.fileStatus || {};

    const stockById = new Map(stockRows.map((s) => [Number(s.id), s]));
    const submissionById = new Map(submissions.map((s) => [Number(s.id), s]));
    const versionSet = new Set(versions.map((v) => Number(v.submission_id) + ':' + Number(v.version)));

    const orphans = [];
    const semantic = [];
    stockItems.forEach((it) => {
        const s = stockById.get(Number(it.stock_id));
        if (!s) {
            orphans.push({ id: Number(it.id), stock_id: Number(it.stock_id) });
            return;
        }
        const mismatch = [];
        if (!sameNullable(it.name, s.name)) mismatch.push('name');
        if (!sameNullable(it.unit, s.unit)) mismatch.push('unit');
        if (!sameNullable(it.holder_type, s.holder_type)) mismatch.push('holder_type');
        if (!sameNullable(it.holder_id, s.holder_id)) mismatch.push('holder_id');
        if (!sameNullable(it.material_id, s.material_id)) mismatch.push('material_id');
        if (mismatch.length) semantic.push({ id: Number(it.id), stock_id: Number(it.stock_id), fields: mismatch });
    });

    const versionIssues = [];
    stockItems.forEach((it) => {
        if (!versionSet.has(Number(it.submission_id) + ':' + Number(it.version))) {
            versionIssues.push({ type: 'stock_item_version_missing', id: Number(it.id), submission_id: Number(it.submission_id), version: Number(it.version) });
        }
        if (!submissionById.has(Number(it.submission_id))) {
            versionIssues.push({ type: 'stock_item_submission_missing', id: Number(it.id), submission_id: Number(it.submission_id) });
        }
    });
    submissions.forEach((s) => {
        if (!versionSet.has(Number(s.id) + ':' + Number(s.current_version))) {
            versionIssues.push({ type: 'current_version_missing', submission_id: Number(s.id), version: Number(s.current_version) });
        }
    });

    const voidIssues = [];
    submissions.filter((s) => s.status === 'void').forEach((s) => {
        const items = stockItems.filter((it) => Number(it.submission_id) === Number(s.id));
        const current = items.filter((it) => Number(it.version) === Number(s.current_version));
        if (items.length && !current.length) {
            voidIssues.push({ type: 'void_missing_current_stock_items', submission_id: Number(s.id), version: Number(s.current_version) });
        }
        if (current.length && Number(s.current_version) < 1) {
            voidIssues.push({ type: 'void_bad_current_version', submission_id: Number(s.id) });
        }
    });

    const movementIssues = [];
    movements.forEach((m) => {
        if (m.source_id != null && !submissionById.has(Number(m.source_id))) {
            movementIssues.push({ type: 'movement_submission_missing', id: Number(m.id), source_id: Number(m.source_id) });
        }
        if (m.stock_id != null && !stockById.has(Number(m.stock_id))) {
            movementIssues.push({ type: 'movement_stock_missing', id: Number(m.id), stock_id: Number(m.stock_id) });
        }
    });

    const attachmentMissing = [];
    const attachmentHashMismatch = [];
    const attachmentVersionIssues = [];
    files.forEach((f) => {
        const stored = String(f.stored_name || '');
        const status = fileStatus[stored];
        if (!status || !status.exists) {
            attachmentMissing.push({ id: Number(f.id), stored_name: stored });
        } else if (f.sha256 && status.sha256 && String(f.sha256).toLowerCase() !== String(status.sha256).toLowerCase()) {
            attachmentHashMismatch.push({ id: Number(f.id), stored_name: stored });
        }
        if (f.submission_id != null) {
            if (!submissionById.has(Number(f.submission_id))) {
                attachmentVersionIssues.push({ type: 'file_submission_missing', id: Number(f.id), submission_id: Number(f.submission_id) });
            } else if (!versionSet.has(Number(f.submission_id) + ':' + Number(f.version))) {
                attachmentVersionIssues.push({ type: 'file_version_missing', id: Number(f.id), submission_id: Number(f.submission_id), version: Number(f.version) });
            }
        }
    });

    const metrics = {
        stock_items_total: stockItems.length,
        stock_items_matched: stockItems.length - orphans.length,
        stock_items_orphan: orphans.length,
        semantic_mismatch: semantic.length,
        version_issues: versionIssues.length,
        void_issues: voidIssues.length,
        movement_issues: movementIssues.length,
        attachment_missing: attachmentMissing.length,
        attachment_hash_mismatch: attachmentHashMismatch.length,
        attachment_version_issues: attachmentVersionIssues.length,
        stock_items_hash: hashRows(stockItems, STOCK_ITEM_COLUMNS)
    };

    const unsafe = orphans.length || semantic.length || versionIssues.length || voidIssues.length
        || movementIssues.length || attachmentMissing.length || attachmentHashMismatch.length || attachmentVersionIssues.length;

    return {
        status: unsafe ? 'FORMS_UNSAFE' : 'PASS',
        metrics,
        issues: {
            orphans,
            semantic,
            versionIssues,
            voidIssues,
            movementIssues,
            attachmentMissing,
            attachmentHashMismatch,
            attachmentVersionIssues
        }
    };
}

module.exports = { auditForms, STOCK_ITEM_COLUMNS };
