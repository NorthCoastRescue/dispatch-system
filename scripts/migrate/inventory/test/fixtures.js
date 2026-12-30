'use strict';

const { V3_EXPECTED } = require('../constants');

function col(name, type, nullable, extra) {
    return { name, type, nullable: nullable !== false, default: null, extra: extra || '' };
}

function table(columns, indexes, extra) {
    return Object.assign({
        engine: 'InnoDB',
        tableType: 'BASE TABLE',
        columns,
        indexes: indexes || [{ name: 'PRIMARY', unique: true, columns: ['id'] }],
        foreignKeys: [],
        triggers: [],
        views: []
    }, extra || {});
}

function v3Table(name, includeOptional) {
    const spec = V3_EXPECTED[name];
    return table(
        spec.columns.filter((c) => includeOptional || !c.optional).map((c) => col(c.name, c.type, c.nullable, c.extra)),
        spec.indexes.filter((i) => includeOptional || !i.optional).map((i) => ({ name: i.name, unique: i.unique, columns: i.columns.slice() }))
    );
}

function v2Assets() {
    return table([
        col('id', 'bigint unsigned', false, 'auto_increment'),
        col('catalog_id', 'bigint unsigned', false),
        col('asset_no', 'varchar(64)', false),
        col('serial_no', 'varchar(128)', true),
        col('brand', 'varchar(64)'),
        col('model', 'varchar(64)'),
        col('asset_label', 'varchar(64)'),
        col('holder_type', "enum('branch','agency','member','kit')", false),
        col('holder_id', 'bigint unsigned', false),
        col('status', "enum('normal','missing','repair','disposed')", false),
        col('acquired_at', 'date'),
        col('warranty_until', 'date'),
        col('note', 'varchar(500)'),
        col('created_by', 'int'),
        col('created_at', 'datetime', false),
        col('updated_at', 'datetime', false)
    ], [{ name: 'PRIMARY', unique: true, columns: ['id'] }]);
}

function v2Kits() {
    return table([
        col('id', 'bigint unsigned', false, 'auto_increment'),
        col('code', 'varchar(32)', false),
        col('name', 'varchar(128)', false),
        col('kit_type', 'varchar(32)', false),
        col('owner_type', "enum('branch','agency','member')", false),
        col('owner_id', 'bigint unsigned', false),
        col('status', "enum('active','archived')", false),
        col('check_interval_days', 'int', false),
        col('note', 'varchar(500)'),
        col('created_at', 'datetime', false),
        col('updated_at', 'datetime', false)
    ]);
}

function v2Categories() {
    return table([
        col('id', 'int unsigned', false, 'auto_increment'),
        col('code', 'varchar(32)', false),
        col('name', 'varchar(64)', false),
        col('parent_id', 'int unsigned'),
        col('sort_order', 'int', false),
        col('enabled', 'tinyint', false)
    ]);
}

function v2Movements() {
    return table([
        col('id', 'bigint unsigned', false, 'auto_increment'),
        col('movement_type', "enum('register','in','out')", false),
        col('object_type', "enum('asset','batch')", false),
        col('object_id', 'bigint unsigned', false),
        col('catalog_id', 'bigint unsigned', false),
        col('quantity', 'int', false),
        col('created_at', 'datetime', false)
    ]);
}

function v2OnlyTable(name) {
    if (name === 'inv_catalog') {
        return table([
            col('id', 'bigint unsigned', false), col('code', 'varchar(64)', false),
            col('name', 'varchar(128)', false), col('item_type', "enum('consumable','asset')", false),
            col('spec', 'varchar(255)'), col('unit', 'varchar(16)', false), col('enabled', 'tinyint', false)
        ]);
    }
    if (name === 'inv_batches') {
        return table([
            col('id', 'bigint unsigned', false), col('catalog_id', 'bigint unsigned', false),
            col('holder_type', "enum('branch','agency','member','kit')", false),
            col('holder_id', 'bigint unsigned', false), col('batch_no', 'varchar(64)', false),
            col('quantity', 'int', false), col('expiry_date', 'date')
        ]);
    }
    if (name === 'inv_requirements') {
        return table([
            col('id', 'bigint unsigned', false), col('holder_type', "enum('branch','agency','member','kit')", false),
            col('holder_id', 'bigint unsigned', false), col('catalog_id', 'bigint unsigned', false),
            col('required_qty', 'int', false)
        ]);
    }
    const req = {
        inv_audit_logs: ['id', 'entity_type', 'entity_id', 'action', 'created_at'],
        inv_loans: ['id', 'loan_no', 'object_type', 'object_id', 'status'],
        inv_checks: ['id', 'check_no', 'scope_holder_type', 'scope_holder_id', 'result'],
        inv_check_lines: ['id', 'check_id', 'catalog_id', 'expected_qty', 'actual_qty'],
        inv_counts: ['id', 'count_no', 'status', 'created_at'],
        inv_count_lines: ['id', 'count_id', 'holder_type', 'holder_id', 'catalog_id'],
        inv_disposals: ['id', 'object_type', 'object_id', 'catalog_id', 'quantity'],
        inv_repairs: ['id', 'asset_id', 'fault', 'status'],
        inv_transfers: ['id', 'transfer_no', 'from_holder_type', 'to_holder_type', 'status'],
        inv_transfer_lines: ['id', 'transfer_id', 'object_type', 'object_id']
    }[name] || ['id'];
    return table(req.map((c) => col(c, c === 'id' ? 'bigint unsigned' : 'varchar(64)')));
}

function v2Database(withOnly) {
    const tables = {
        inv_assets: v2Assets(),
        inv_kits: v2Kits(),
        inv_categories: v2Categories(),
        inv_movements: v2Movements()
    };
    if (withOnly) {
        ['inv_catalog', 'inv_batches', 'inv_requirements'].forEach((t) => { tables[t] = v2OnlyTable(t); });
    }
    return { db: 'dispatch', version: '8.0.36', charset: 'utf8mb4', collation: 'utf8mb4_0900_ai_ci', tables };
}

function v3Runtime() {
    const tables = {};
    ['inv_stock', 'inv_assets', 'inv_kits', 'inv_materials', 'inv_movements', 'inv_categories']
        .forEach((t) => { tables[t] = v3Table(t, true); });
    return { db: 'dispatch', version: '8.0.36', charset: 'utf8mb4', collation: 'utf8mb4_0900_ai_ci', tables };
}

function v3Baseline() {
    const tables = {};
    ['inv_stock', 'inv_assets', 'inv_kits'].forEach((t) => { tables[t] = v3Table(t, false); });
    return { db: 'dispatch', version: '8.0.36', charset: 'utf8mb4', collation: 'utf8mb4_0900_ai_ci', tables };
}

module.exports = {
    col, table, v3Table,
    v2Assets, v2Kits, v2Categories, v2Movements, v2OnlyTable,
    v2Database, v3Runtime, v3Baseline
};
