/**
 * P0-06 库存迁移：结构签名、状态与白名单
 *
 * 本文件只描述“如何识别结构”，不包含任何 DDL/DML 执行逻辑。
 */
'use strict';

const CORE_TABLES = ['inv_stock', 'inv_assets', 'inv_kits', 'inv_materials', 'inv_movements', 'inv_categories'];

const V2_ONLY_TABLES = [
    'inv_catalog', 'inv_batches', 'inv_requirements',
    'inv_audit_logs', 'inv_loans', 'inv_checks', 'inv_check_lines',
    'inv_counts', 'inv_count_lines', 'inv_disposals', 'inv_repairs',
    'inv_transfers', 'inv_transfer_lines'
];

const ARCHIVE_SUFFIX = '_v2_archive';

const STATES = Object.freeze({
    V2: 'V2',
    V3_BASELINE: 'V3_BASELINE',
    V3_RUNTIME: 'V3_RUNTIME',
    V3_EXTENDED: 'V3_EXTENDED',
    ARCHIVED: 'ARCHIVED',
    UNKNOWN: 'UNKNOWN',
    CONFLICT: 'CONFLICT',
    MISSING: 'MISSING'
});

const DB_STATES = Object.freeze({
    V2_ONLY: 'V2_ONLY',
    V3_BASELINE_PARTIAL: 'V3_BASELINE_PARTIAL',
    V3_RUNTIME_COMPLETE: 'V3_RUNTIME_COMPLETE',
    V3_EXTENDED_ANY: 'V3_EXTENDED_ANY',
    ARCHIVED_V2: 'ARCHIVED_V2',
    MIXED: 'MIXED',
    BLOCKED: 'BLOCKED'
});

const BLOCK_CODES = Object.freeze({
    UNKNOWN_STRUCTURE: 'UNKNOWN_STRUCTURE',
    CONFLICT: 'CONFLICT',
    MIXED: 'MIXED',
    SCHEMA_DIFF: 'SCHEMA_DIFF',
    FORMS_UNSAFE: 'FORMS_UNSAFE',
    BACKUP_FAILED: 'BACKUP_FAILED',
    EXTENDED_NOT_APPROVED: 'EXTENDED_NOT_APPROVED',
    POLICY: 'POLICY',
    MANUAL: 'MANUAL'
});

/**
 * V2 签名：required 为必需列，exclusive 为 v2 特有列。
 * enumValues 用于区分 status 枚举。
 */
const V2_SIGNATURES = {
    inv_assets: {
        required: ['id', 'catalog_id', 'asset_no', 'serial_no', 'holder_type', 'holder_id', 'status', 'note'],
        exclusive: ['catalog_id', 'asset_no', 'brand', 'model', 'asset_label', 'acquired_at', 'warranty_until', 'created_by'],
        enumValues: { status: ['normal', 'missing', 'repair', 'disposed'] }
    },
    inv_kits: {
        required: ['id', 'code', 'name', 'kit_type', 'owner_type', 'owner_id', 'status', 'check_interval_days', 'note'],
        exclusive: ['kit_type', 'owner_type', 'check_interval_days'],
        enumValues: { status: ['active', 'archived'] }
    },
    inv_categories: {
        required: ['id', 'code', 'name', 'parent_id', 'sort_order', 'enabled'],
        exclusive: ['code', 'parent_id', 'expiry_warn_days', 'expiry_critical_days', 'enabled']
    },
    inv_movements: {
        required: ['id', 'movement_type', 'object_type', 'object_id', 'catalog_id', 'quantity', 'created_at'],
        exclusive: ['movement_type', 'object_type', 'object_id', 'catalog_id', 'from_holder_type', 'to_holder_type']
    },
    inv_catalog: {
        required: ['id', 'code', 'name', 'item_type', 'spec', 'unit', 'enabled'],
        exclusive: ['code', 'item_type', 'tracks_serial', 'tracks_batch', 'shelf_life_days']
    },
    inv_batches: {
        required: ['id', 'catalog_id', 'holder_type', 'holder_id', 'batch_no', 'quantity', 'expiry_date'],
        exclusive: ['catalog_id', 'batch_no', 'quantity', 'production_date', 'received_at']
    },
    inv_requirements: {
        required: ['id', 'holder_type', 'holder_id', 'catalog_id', 'required_qty'],
        exclusive: ['catalog_id', 'required_qty']
    },
    inv_audit_logs: { required: ['id', 'entity_type', 'entity_id', 'action', 'created_at'], exclusive: ['entity_type', 'entity_id'] },
    inv_loans: { required: ['id', 'loan_no', 'object_type', 'object_id', 'status'], exclusive: ['loan_no', 'borrower_type', 'borrower_id'] },
    inv_checks: { required: ['id', 'check_no', 'scope_holder_type', 'scope_holder_id', 'result'], exclusive: ['check_no', 'scope_holder_type'] },
    inv_check_lines: { required: ['id', 'check_id', 'catalog_id', 'expected_qty', 'actual_qty'], exclusive: ['check_id', 'expected_qty'] },
    inv_counts: { required: ['id', 'count_no', 'status', 'created_at'], exclusive: ['count_no', 'scope_holder_type'] },
    inv_count_lines: { required: ['id', 'count_id', 'holder_type', 'holder_id', 'catalog_id'], exclusive: ['count_id', 'book_qty'] },
    inv_disposals: { required: ['id', 'object_type', 'object_id', 'catalog_id', 'quantity'], exclusive: ['disposal_type', 'reason_type'] },
    inv_repairs: { required: ['id', 'asset_id', 'fault', 'status'], exclusive: ['asset_id', 'fault', 'vendor'] },
    inv_transfers: { required: ['id', 'transfer_no', 'from_holder_type', 'to_holder_type', 'status'], exclusive: ['transfer_no', 'from_holder_type'] },
    inv_transfer_lines: { required: ['id', 'transfer_id', 'object_type', 'object_id'], exclusive: ['transfer_id', 'object_id'] }
};

/**
 * V3 预期结构（运行期版本）。optional 列允许缺失（baseline）。
 */
const V3_EXPECTED = {
    inv_stock: {
        columns: [
            { name: 'id', type: 'int unsigned', nullable: false, default: null, extra: 'auto_increment' },
            { name: 'holder_type', type: "enum('branch','agency','member','kit')", nullable: false },
            { name: 'holder_id', type: 'int unsigned', nullable: false },
            { name: 'material_id', type: 'int unsigned', nullable: true, optional: true },
            { name: 'category_id', type: 'int unsigned', nullable: true, optional: true },
            { name: 'name', type: 'varchar(128)', nullable: false },
            { name: 'unit', type: 'varchar(32)', nullable: false },
            { name: 'required_qty', type: 'int', nullable: false },
            { name: 'actual_qty', type: 'int', nullable: false },
            { name: 'expiry_date', type: 'date', nullable: true },
            { name: 'note', type: 'varchar(255)', nullable: true },
            { name: 'created_at', type: 'datetime', nullable: false },
            { name: 'updated_at', type: 'datetime', nullable: false }
        ],
        indexes: [
            { name: 'PRIMARY', unique: true, columns: ['id'] },
            { name: 'idx_stock_holder', unique: false, columns: ['holder_type', 'holder_id'] },
            { name: 'idx_stock_expiry', unique: false, columns: ['expiry_date'] },
            { name: 'idx_stock_material', unique: false, columns: ['material_id'], optional: true }
        ]
    },
    inv_assets: {
        columns: [
            { name: 'id', type: 'int unsigned', nullable: false, default: null, extra: 'auto_increment' },
            { name: 'holder_type', type: "enum('branch','agency','member','kit')", nullable: false },
            { name: 'holder_id', type: 'int unsigned', nullable: false },
            { name: 'category_id', type: 'int unsigned', nullable: true, optional: true },
            { name: 'name', type: 'varchar(128)', nullable: false },
            { name: 'serial_no', type: 'varchar(128)', nullable: true },
            { name: 'status', type: "enum('normal','damaged','repair')", nullable: false },
            { name: 'note', type: 'varchar(255)', nullable: true },
            { name: 'created_at', type: 'datetime', nullable: false },
            { name: 'updated_at', type: 'datetime', nullable: false }
        ],
        indexes: [
            { name: 'PRIMARY', unique: true, columns: ['id'] },
            { name: 'uk_asset_serial', unique: true, columns: ['serial_no'] },
            { name: 'idx_asset_holder', unique: false, columns: ['holder_type', 'holder_id'] }
        ]
    },
    inv_kits: {
        columns: [
            { name: 'id', type: 'int unsigned', nullable: false, default: null, extra: 'auto_increment' },
            { name: 'name', type: 'varchar(128)', nullable: false },
            { name: 'code', type: 'varchar(64)', nullable: true },
            { name: 'holder_type', type: "enum('branch','agency','member')", nullable: false },
            { name: 'holder_id', type: 'int unsigned', nullable: false },
            { name: 'category_id', type: 'int unsigned', nullable: true, optional: true },
            { name: 'note', type: 'varchar(255)', nullable: true },
            { name: 'created_at', type: 'datetime', nullable: false },
            { name: 'updated_at', type: 'datetime', nullable: false }
        ],
        indexes: [
            { name: 'PRIMARY', unique: true, columns: ['id'] },
            { name: 'uk_kit_code', unique: true, columns: ['code'] },
            { name: 'idx_kit_holder', unique: false, columns: ['holder_type', 'holder_id'] }
        ]
    },
    inv_materials: {
        columns: [
            { name: 'id', type: 'int unsigned', nullable: false, default: null, extra: 'auto_increment' },
            { name: 'name', type: 'varchar(128)', nullable: false },
            { name: 'spec', type: 'varchar(128)', nullable: true },
            { name: 'unit', type: 'varchar(32)', nullable: false },
            { name: 'category', type: 'varchar(64)', nullable: true },
            { name: 'enabled', type: 'tinyint', nullable: false },
            { name: 'created_at', type: 'datetime', nullable: false },
            { name: 'updated_at', type: 'datetime', nullable: false }
        ],
        indexes: [
            { name: 'PRIMARY', unique: true, columns: ['id'] },
            { name: 'uk_material_name_spec', unique: true, columns: ['name', 'spec'] },
            { name: 'idx_material_enabled', unique: false, columns: ['enabled'] }
        ]
    },
    inv_movements: {
        columns: [
            { name: 'id', type: 'bigint unsigned', nullable: false, default: null, extra: 'auto_increment' },
            { name: 'kind', type: "enum('consume','return','adjust')", nullable: false },
            { name: 'material_id', type: 'int unsigned', nullable: true },
            { name: 'stock_id', type: 'int unsigned', nullable: true },
            { name: 'holder_type', type: "enum('branch','agency','member','kit')", nullable: false },
            { name: 'holder_id', type: 'int unsigned', nullable: false },
            { name: 'name', type: 'varchar(128)', nullable: false },
            { name: 'unit', type: 'varchar(32)', nullable: false },
            { name: 'qty', type: 'int', nullable: false },
            { name: 'before_qty', type: 'int', nullable: false },
            { name: 'after_qty', type: 'int', nullable: false },
            { name: 'source_type', type: 'varchar(32)', nullable: true },
            { name: 'source_id', type: 'bigint', nullable: true },
            { name: 'reason', type: 'varchar(255)', nullable: true },
            { name: 'actor_user_id', type: 'int', nullable: true },
            { name: 'created_at', type: 'datetime', nullable: false }
        ],
        indexes: [
            { name: 'PRIMARY', unique: true, columns: ['id'] },
            { name: 'idx_move_holder', unique: false, columns: ['holder_type', 'holder_id', 'id'] },
            { name: 'idx_move_source', unique: false, columns: ['source_type', 'source_id'] },
            { name: 'idx_move_material', unique: false, columns: ['material_id'] }
        ]
    },
    inv_categories: {
        columns: [
            { name: 'id', type: 'int unsigned', nullable: false, default: null, extra: 'auto_increment' },
            { name: 'holder_type', type: "enum('branch','agency','member','kit')", nullable: false },
            { name: 'holder_id', type: 'int unsigned', nullable: false },
            { name: 'kind', type: "enum('stock','asset','kit')", nullable: false },
            { name: 'name', type: 'varchar(64)', nullable: false },
            { name: 'sort_order', type: 'int', nullable: false },
            { name: 'created_at', type: 'datetime', nullable: false }
        ],
        indexes: [
            { name: 'PRIMARY', unique: true, columns: ['id'] },
            { name: 'uk_category', unique: true, columns: ['holder_type', 'holder_id', 'kind', 'name'] },
            { name: 'idx_category_holder', unique: false, columns: ['holder_type', 'holder_id', 'kind'] }
        ]
    }
};

/** 只允许自动新增的结构项（B 阶段只报告，不执行）。 */
const ALLOWED_ADDITIONS = {
    columns: [
        { table: 'inv_stock', column: 'material_id', type: 'int unsigned', nullable: true },
        { table: 'inv_stock', column: 'category_id', type: 'int unsigned', nullable: true },
        { table: 'inv_assets', column: 'category_id', type: 'int unsigned', nullable: true },
        { table: 'inv_kits', column: 'category_id', type: 'int unsigned', nullable: true }
    ],
    indexes: [
        { table: 'inv_stock', index: 'idx_stock_material', columns: ['material_id'], unique: false }
    ],
    missingTables: ['inv_materials', 'inv_movements', 'inv_categories']
};

function isAllowedColumn(table, column) {
    return ALLOWED_ADDITIONS.columns.some((x) => x.table === table && x.column === column);
}

function isAllowedIndex(table, index) {
    return ALLOWED_ADDITIONS.indexes.some((x) => x.table === table && x.index === index);
}

function isAllowedMissingTable(table) {
    return ALLOWED_ADDITIONS.missingTables.includes(table);
}

module.exports = {
    CORE_TABLES,
    V2_ONLY_TABLES,
    ARCHIVE_SUFFIX,
    STATES,
    DB_STATES,
    BLOCK_CODES,
    V2_SIGNATURES,
    V3_EXPECTED,
    ALLOWED_ADDITIONS,
    isAllowedColumn,
    isAllowedIndex,
    isAllowedMissingTable
};
