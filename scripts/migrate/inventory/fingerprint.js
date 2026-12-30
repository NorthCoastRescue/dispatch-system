/**
 * 结构指纹、单表状态、整库状态、V3_SCHEMA_PARTIAL 差异报告。
 * 只读取 metadata，不执行任何 DDL/DML。
 */
'use strict';

const crypto = require('crypto');
const C = require('./constants');

function columnsOf(meta) {
    return (meta && meta.columns) || [];
}

function columnNames(meta) {
    return columnsOf(meta).map((c) => c.name);
}

function columnMap(meta) {
    const out = {};
    columnsOf(meta).forEach((c) => { out[c.name] = c; });
    return out;
}

function hasAll(meta, names) {
    const set = new Set(columnNames(meta));
    return names.every((n) => set.has(n));
}

function hasAny(meta, names) {
    const set = new Set(columnNames(meta));
    return names.some((n) => set.has(n));
}

function enumValues(type) {
    const m = String(type || '').match(/^enum\((.*)\)$/i);
    if (!m) return [];
    return m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).sort();
}

function enumHas(meta, column, value) {
    const c = columnMap(meta)[column];
    return !!c && enumValues(c.type).includes(value);
}

function normType(type) {
    const t = String(type || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (/^enum\(/i.test(t)) return 'enum(' + enumValues(t).join(',') + ')';
    return t;
}

function indexMap(meta) {
    const out = {};
    (meta && meta.indexes || []).forEach((idx) => {
        out[idx.name] = idx;
    });
    return out;
}

function knownV3Columns(table) {
    return (C.V3_EXPECTED[table] && C.V3_EXPECTED[table].columns || []).map((c) => c.name);
}

function knownV3Indexes(table) {
    return (C.V3_EXPECTED[table] && C.V3_EXPECTED[table].indexes || []).map((i) => i.name);
}

function extraMetadata(meta, table) {
    const knownCols = new Set(knownV3Columns(table));
    const knownIdx = new Set(knownV3Indexes(table));
    const extraColumns = columnsOf(meta).map((c) => c.name).filter((n) => !knownCols.has(n));
    const extraIndexes = (meta && meta.indexes || []).map((i) => i.name).filter((n) => !knownIdx.has(n));
    const fks = (meta && meta.foreignKeys) || [];
    const triggers = (meta && meta.triggers) || [];
    const views = (meta && meta.views) || [];
    return { extraColumns, extraIndexes, foreignKeys: fks, triggers, views };
}

function isV3Extended(meta, table) {
    const x = extraMetadata(meta, table);
    return x.extraColumns.length > 0 || x.extraIndexes.length > 0
        || x.foreignKeys.length > 0 || x.triggers.length > 0 || x.views.length > 0;
}

function v3Granularity(meta, table) {
    const map = columnMap(meta);
    if (table === 'inv_stock') {
        return (map.material_id || map.category_id) ? C.STATES.V3_RUNTIME : C.STATES.V3_BASELINE;
    }
    if (table === 'inv_assets' || table === 'inv_kits') {
        return map.category_id ? C.STATES.V3_RUNTIME : C.STATES.V3_BASELINE;
    }
    return C.STATES.V3_RUNTIME;
}

function v2Matches(meta, table) {
    const sig = C.V2_SIGNATURES[table];
    if (!sig) return false;
    if (!hasAll(meta, sig.required)) return false;
    if (sig.enumValues) {
        for (const [col, values] of Object.entries(sig.enumValues)) {
            for (const v of values) {
                if (!enumHas(meta, col, v)) return false;
            }
        }
    }
    return true;
}

function classifyTable(table, meta) {
    if (!meta) return { table, state: C.STATES.MISSING, reasons: ['table_missing'] };

    if (table.endsWith(C.ARCHIVE_SUFFIX)) {
        if (v2Matches(meta, table.slice(0, -C.ARCHIVE_SUFFIX.length))) {
            return { table, state: C.STATES.ARCHIVED, reasons: [] };
        }
        return { table, state: C.STATES.UNKNOWN, reasons: ['archive_signature_mismatch'] };
    }

    if (C.V2_ONLY_TABLES.includes(table)) {
        return v2Matches(meta, table)
            ? { table, state: C.STATES.V2, reasons: [] }
            : { table, state: C.STATES.UNKNOWN, reasons: ['v2_signature_mismatch'] };
    }

    if (table === 'inv_assets') {
        const v2 = v2Matches(meta, table);
        const v3 = hasAll(meta, C.V3_EXPECTED.inv_assets.columns.filter((c) => !c.optional).map((c) => c.name));
        if (v2 && v3) return { table, state: C.STATES.CONFLICT, reasons: ['v2_v3_columns_both_present'] };
        if (v2) return { table, state: C.STATES.V2, reasons: [] };
        if (v3) return classifyV3(table, meta);
        return { table, state: C.STATES.UNKNOWN, reasons: ['no_known_signature'] };
    }

    if (table === 'inv_kits') {
        const v2 = v2Matches(meta, table);
        const v3 = hasAll(meta, C.V3_EXPECTED.inv_kits.columns.filter((c) => !c.optional).map((c) => c.name))
            && !hasAny(meta, ['owner_type', 'kit_type']);
        if (v2 && hasAll(meta, C.V3_EXPECTED.inv_kits.columns.filter((c) => !c.optional).map((c) => c.name))) {
            return { table, state: C.STATES.CONFLICT, reasons: ['v2_v3_columns_both_present'] };
        }
        if (v2) return { table, state: C.STATES.V2, reasons: [] };
        if (v3) return classifyV3(table, meta);
        return { table, state: C.STATES.UNKNOWN, reasons: ['no_known_signature'] };
    }

    if (table === 'inv_categories') {
        const v2 = v2Matches(meta, table);
        const v3 = hasAll(meta, C.V3_EXPECTED.inv_categories.columns.filter((c) => !c.optional).map((c) => c.name));
        if (v2 && v3) return { table, state: C.STATES.CONFLICT, reasons: ['v2_v3_columns_both_present'] };
        if (v2) return { table, state: C.STATES.V2, reasons: [] };
        if (v3) return classifyV3(table, meta);
        return { table, state: C.STATES.UNKNOWN, reasons: ['no_known_signature'] };
    }

    if (table === 'inv_movements') {
        const v2 = v2Matches(meta, table);
        const v3 = hasAll(meta, C.V3_EXPECTED.inv_movements.columns.filter((c) => !c.optional).map((c) => c.name));
        if (v2 && v3) return { table, state: C.STATES.CONFLICT, reasons: ['v2_v3_columns_both_present'] };
        if (v2) return { table, state: C.STATES.V2, reasons: [] };
        if (v3) return classifyV3(table, meta);
        return { table, state: C.STATES.UNKNOWN, reasons: ['no_known_signature'] };
    }

    if (table === 'inv_stock') {
        const v3 = hasAll(meta, C.V3_EXPECTED.inv_stock.columns.filter((c) => !c.optional).map((c) => c.name));
        const v2ish = hasAny(meta, ['catalog_id', 'batch_no', 'movement_type']);
        if (v3 && v2ish) return { table, state: C.STATES.CONFLICT, reasons: ['v2_columns_on_v3_stock'] };
        if (v3) return classifyV3(table, meta);
        return { table, state: C.STATES.UNKNOWN, reasons: ['no_known_signature'] };
    }

    if (table === 'inv_materials') {
        const v3 = hasAll(meta, C.V3_EXPECTED.inv_materials.columns.filter((c) => !c.optional).map((c) => c.name));
        return v3 ? classifyV3(table, meta) : { table, state: C.STATES.UNKNOWN, reasons: ['no_known_signature'] };
    }

    return { table, state: C.STATES.UNKNOWN, reasons: ['not_in_signature_catalog'] };
}

function classifyV3(table, meta) {
    const state = isV3Extended(meta, table) ? C.STATES.V3_EXTENDED : v3Granularity(meta, table);
    return { table, state, reasons: state === C.STATES.V3_EXTENDED ? ['extra_metadata'] : [] };
}

function structureFingerprint(meta) {
    const payload = {
        engine: String((meta && meta.engine) || '').toLowerCase(),
        tableType: String((meta && meta.tableType) || 'BASE TABLE').toUpperCase(),
        columns: columnsOf(meta).map((c) => ({
            name: c.name,
            type: normType(c.type),
            nullable: !!c.nullable,
            default: c.default == null ? null : String(c.default),
            extra: String(c.extra || '').toLowerCase()
        })).sort((a, b) => a.name.localeCompare(b.name)),
        indexes: ((meta && meta.indexes) || []).map((i) => ({
            name: i.name,
            unique: !!i.unique,
            columns: (i.columns || []).slice()
        })).sort((a, b) => a.name.localeCompare(b.name)),
        foreignKeys: ((meta && meta.foreignKeys) || []).map((f) => ({
            name: f.name || '',
            columns: f.columns || [],
            refTable: f.refTable || '',
            refColumns: f.refColumns || []
        })).sort((a, b) => String(a.name).localeCompare(String(b.name))),
        triggers: ((meta && meta.triggers) || []).slice().sort(),
        views: ((meta && meta.views) || []).slice().sort()
    };
    return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function classifyDatabase(meta) {
    const tables = (meta && meta.tables) || {};
    const perTable = {};
    const issues = [];
    const archived = [];

    C.CORE_TABLES.forEach((table) => {
        perTable[table] = classifyTable(table, tables[table]);
    });
    C.V2_ONLY_TABLES.forEach((table) => {
        if (tables[table]) perTable[table] = classifyTable(table, tables[table]);
    });
    Object.keys(tables).forEach((table) => {
        if (table.endsWith(C.ARCHIVE_SUFFIX)) {
            perTable[table] = classifyTable(table, tables[table]);
            archived.push(table);
        }
    });

    Object.values(perTable).forEach((t) => {
        if (t.state === C.STATES.UNKNOWN) issues.push({ table: t.table, code: C.BLOCK_CODES.UNKNOWN_STRUCTURE, reasons: t.reasons });
        if (t.state === C.STATES.CONFLICT) issues.push({ table: t.table, code: C.BLOCK_CODES.CONFLICT, reasons: t.reasons });
    });

    const liveV2Core = C.CORE_TABLES.filter((t) => perTable[t] && perTable[t].state === C.STATES.V2);
    const liveV3Core = C.CORE_TABLES.filter((t) => perTable[t] && String(perTable[t].state).startsWith('V3_'));
    const liveV2Only = C.V2_ONLY_TABLES.filter((t) => perTable[t] && perTable[t].state === C.STATES.V2);
    const v3States = liveV3Core.map((t) => perTable[t].state);

    let state = C.DB_STATES.BLOCKED;
    let blockCode = null;

    if (issues.length) {
        blockCode = issues[0].code;
    } else if (liveV2Core.length && liveV3Core.length) {
        state = C.DB_STATES.MIXED;
        blockCode = C.BLOCK_CODES.MIXED;
    } else if (liveV2Only.length && liveV3Core.length) {
        state = C.DB_STATES.MIXED;
        blockCode = C.BLOCK_CODES.MIXED;
    } else if (liveV2Core.length === 4 && !liveV3Core.length) {
        state = C.DB_STATES.V2_ONLY;
    } else if (liveV3Core.length) {
        if (v3States.includes(C.STATES.V3_EXTENDED)) state = C.DB_STATES.V3_EXTENDED_ANY;
        else if (liveV3Core.length === C.CORE_TABLES.length && v3States.every((s) => s === C.STATES.V3_RUNTIME)) {
            state = C.DB_STATES.V3_RUNTIME_COMPLETE;
        } else {
            state = C.DB_STATES.V3_BASELINE_PARTIAL;
        }
        if (archived.length && liveV3Core.length === C.CORE_TABLES.length && state !== C.DB_STATES.V3_EXTENDED_ANY) {
            state = C.DB_STATES.ARCHIVED_V2;
        }
    } else if (archived.length) {
        state = C.DB_STATES.ARCHIVED_V2;
    } else {
        state = C.DB_STATES.BLOCKED;
        blockCode = C.BLOCK_CODES.UNKNOWN_STRUCTURE;
    }

    if (state === C.DB_STATES.BLOCKED && !blockCode) blockCode = C.BLOCK_CODES.UNKNOWN_STRUCTURE;

    return {
        state,
        blockCode,
        issues,
        perTable,
        counts: {
            liveV2Core: liveV2Core.length,
            liveV3Core: liveV3Core.length,
            liveV2Only: liveV2Only.length,
            archived: archived.length
        }
    };
}

function diffExpected(meta, classification) {
    const tables = (meta && meta.tables) || {};
    const allowed = [];
    const blocked = [];
    const info = [];

    if (!classification) classification = classifyDatabase(meta);
    if (classification.state === C.DB_STATES.BLOCKED || classification.state === C.DB_STATES.MIXED) {
        return { status: 'BLOCKED', blockCode: classification.blockCode, allowed, blocked, info };
    }
    if (classification.state === C.DB_STATES.V2_ONLY) {
        return { status: 'NOT_APPLICABLE', allowed, blocked, info };
    }

    C.CORE_TABLES.forEach((table) => {
        const expected = C.V3_EXPECTED[table];
        const actual = tables[table];
        if (!actual) {
            if (C.isAllowedMissingTable(table)) allowed.push({ table, action: 'create_table' });
            else blocked.push({ table, code: 'MISSING_TABLE' });
            return;
        }
        if (String(actual.tableType || 'BASE TABLE').toUpperCase() !== 'BASE TABLE') {
            blocked.push({ table, code: 'NOT_BASE_TABLE', value: actual.tableType });
        }
        if (String(actual.engine || '').toLowerCase() !== 'innodb') {
            blocked.push({ table, code: 'NON_INNODB', value: actual.engine });
        }

        const actualCols = columnMap(actual);
        expected.columns.forEach((col) => {
            const a = actualCols[col.name];
            if (!a) {
                if (col.optional || C.isAllowedColumn(table, col.name)) allowed.push({ table, action: 'add_column', column: col.name });
                else blocked.push({ table, code: 'MISSING_COLUMN', column: col.name });
                return;
            }
            if (normType(a.type) !== normType(col.type)) {
                blocked.push({ table, code: 'TYPE_MISMATCH', column: col.name, expected: col.type, actual: a.type });
            }
            if (!!a.nullable !== !!col.nullable && col.optional !== true) {
                blocked.push({ table, code: 'NULL_MISMATCH', column: col.name, expected: col.nullable, actual: a.nullable });
            }
        });

        const known = new Set(expected.columns.map((c) => c.name));
        columnsOf(actual).forEach((c) => {
            if (!known.has(c.name)) {
                blocked.push({ table, code: 'EXTRA_COLUMN', column: c.name });
            }
        });

        const actualIdx = indexMap(actual);
        expected.indexes.forEach((idx) => {
            const a = actualIdx[idx.name];
            if (!a) {
                if (idx.optional || C.isAllowedIndex(table, idx.name)) allowed.push({ table, action: 'add_index', index: idx.name });
                else blocked.push({ table, code: 'MISSING_INDEX', index: idx.name });
                return;
            }
            const sameCols = JSON.stringify((a.columns || [])) === JSON.stringify(idx.columns);
            if (!sameCols || !!a.unique !== !!idx.unique) {
                blocked.push({ table, code: 'INDEX_MISMATCH', index: idx.name, expected: idx.columns, actual: a.columns });
            }
        });
        const knownIdx = new Set(expected.indexes.map((i) => i.name));
        (actual.indexes || []).forEach((i) => {
            if (!knownIdx.has(i.name)) blocked.push({ table, code: 'EXTRA_INDEX', index: i.name, unique: !!i.unique });
        });

        (actual.foreignKeys || []).forEach((fk) => blocked.push({ table, code: 'EXTRA_FK', fk: fk.name || '' }));
        (actual.triggers || []).forEach((tr) => blocked.push({ table, code: 'TRIGGER_PRESENT', trigger: tr }));
        (actual.views || []).forEach((v) => blocked.push({ table, code: 'VIEW_PRESENT', view: v }));

        const dependencyCols = ['material_id', 'category_id'].filter((c) => table === 'inv_stock' || c === 'category_id');
        if (dependencyCols.some((c) => !actualCols[c])) {
            info.push({ table, code: 'CODE_DEPENDENCY', columns: dependencyCols.filter((c) => !actualCols[c]) });
        }
    });

    let status = 'OK';
    if (blocked.length) status = 'RECOVERY_REQUIRED';
    else if (allowed.length) status = 'ALLOWED_ADDITIVE';

    return { status, allowed, blocked, info };
}

module.exports = {
    classifyTable,
    classifyDatabase,
    diffExpected,
    structureFingerprint,
    normType
};
