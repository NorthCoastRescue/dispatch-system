/**
 * 只读元数据采集、规范化表哈希、Forms 业务审计、一致性快照工具。
 * 所有函数只执行 SELECT / SHOW / 读文件，不写数据库。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { hashRows } = require('./normalize');
const formsAudit = require('./formsAudit');

function ident(name) {
    const s = String(name || '');
    if (!/^[A-Za-z0-9_]+$/.test(s)) throw new Error('非法标识符：' + s);
    return '`' + s + '`';
}

async function collectDbIdentity(conn) {
    const [rows] = await conn.query(
        'SELECT DATABASE() AS db, VERSION() AS version, @@character_set_database AS charset, @@collation_database AS collation'
    );
    return rows[0] || {};
}

async function collectTableMeta(conn, table) {
    const [info] = await conn.query(
        'SELECT ENGINE, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
        [table]
    );
    if (!info.length) return null;

    const [cols] = await conn.query(
        `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
                COLUMN_DEFAULT AS \`default\`, EXTRA AS extra
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?
          ORDER BY ORDINAL_POSITION`,
        [table]
    );
    const [idx] = await conn.query(
        `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col
           FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?
          ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
        [table]
    );
    const indexMap = new Map();
    idx.forEach((r) => {
        if (!indexMap.has(r.name)) indexMap.set(r.name, { name: r.name, unique: Number(r.non_unique) === 0, columns: [] });
        indexMap.get(r.name).columns.push(r.col);
    });

    const [fks] = await conn.query(
        `SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col,
                k.REFERENCED_TABLE_NAME AS refTable, k.REFERENCED_COLUMN_NAME AS refCol,
                k.ORDINAL_POSITION AS pos
           FROM information_schema.KEY_COLUMN_USAGE k
          WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME=? AND k.REFERENCED_TABLE_NAME IS NOT NULL
          ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
        [table]
    );
    const fkMap = new Map();
    fks.forEach((r) => {
        if (!fkMap.has(r.name)) fkMap.set(r.name, { name: r.name, columns: [], refTable: r.refTable, refColumns: [] });
        fkMap.get(r.name).columns.push(r.col);
        fkMap.get(r.name).refColumns.push(r.refCol);
    });

    const [triggers] = await conn.query(
        'SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE=?',
        [table]
    );
    const [views] = await conn.query(
        'SELECT TABLE_NAME AS name FROM information_schema.VIEWS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
        [table]
    );

    return {
        name: table,
        engine: info[0].ENGINE,
        tableType: info[0].TABLE_TYPE || 'BASE TABLE',
        columns: cols.map((c) => ({
            name: c.name,
            type: c.type,
            nullable: String(c.nullable).toUpperCase() === 'YES',
            default: c.default,
            extra: c.extra || ''
        })),
        indexes: Array.from(indexMap.values()),
        foreignKeys: Array.from(fkMap.values()),
        triggers: triggers.map((t) => t.name),
        views: views.map((v) => v.name)
    };
}

async function listTables(conn) {
    const [rows] = await conn.query(
        "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME"
    );
    return rows.map((r) => r.t);
}

async function collectDatabaseMeta(conn, filter) {
    const identity = await collectDbIdentity(conn);
    const names = await listTables(conn);
    const selected = names.filter((t) => (filter ? filter(t) : true));
    const tables = {};
    for (const table of selected) tables[table] = await collectTableMeta(conn, table);
    return Object.assign({}, identity, { tables });
}

async function startConsistentSnapshot(conn) {
    await conn.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
}

async function endConsistentSnapshot(conn, commit) {
    try { await conn.query(commit ? 'COMMIT' : 'ROLLBACK'); } catch (_) { /* ignore */ }
}

function primaryColumns(meta) {
    const pk = (meta.indexes || []).find((i) => i.name === 'PRIMARY');
    return pk ? pk.columns.slice() : [];
}

async function pkRange(conn, table, meta) {
    const pk = primaryColumns(meta);
    if (!pk.length) return null;
    const order = pk.map(ident).join(',');
    const cols = pk.map(ident).join(', ');
    const [rows] = await conn.query(
        `SELECT ${cols} FROM ${ident(table)} ORDER BY ${order} LIMIT 1`
    );
    const [last] = await conn.query(
        `SELECT ${cols} FROM ${ident(table)} ORDER BY ${order} DESC LIMIT 1`
    );
    const pack = (r) => pk.map((c) => r[c]);
    return { min: rows[0] ? pack(rows[0]) : null, max: last[0] ? pack(last[0]) : null };
}

async function normalizedTableHash(conn, table, meta, opts) {
    const pk = primaryColumns(meta);
    if (!pk.length) throw new Error('表缺少主键，无法稳定分页：' + table);
    const order = pk.map(ident).join(',');
    const batch = Math.max(1, Math.min(5000, Number(opts && opts.batch) || 1000));
    const rows = [];
    let offset = 0;
    for (;;) {
        const [page] = await conn.query(
            `SELECT * FROM ${ident(table)} ORDER BY ${order} LIMIT ? OFFSET ?`,
            [batch, offset]
        );
        if (!page.length) break;
        rows.push(...page);
        offset += page.length;
        if (page.length < batch) break;
    }
    return hashRows(rows, meta.columns);
}

async function foreignKeyOrphans(conn, meta) {
    const out = [];
    for (const fk of meta.foreignKeys || []) {
        const childTable = meta.name;
        const cols = fk.columns.map((c) => 'c.' + ident(c)).join(' AND ');
        const notNull = fk.columns.map((c) => 'c.' + ident(c) + ' IS NOT NULL').join(' AND ');
        const refs = fk.refColumns.map((c, i) => 'p.' + ident(c) + ' = c.' + ident(fk.columns[i])).join(' AND ');
        const sql = `SELECT COUNT(*) AS n FROM ${ident(childTable)} c
                     LEFT JOIN ${ident(fk.refTable)} p ON ${refs}
                     WHERE ${notNull} AND p.${ident(fk.refColumns[0])} IS NULL`;
        const [rows] = await conn.query(sql);
        const n = Number(rows[0] && rows[0].n) || 0;
        if (n) out.push({ table: childTable, fk: fk.name, orphans: n, refTable: fk.refTable });
    }
    return out;
}

function fileSha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function tableExists(conn, table) {
    const [rows] = await conn.query(
        'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',
        [table]
    );
    return Number(rows[0] && rows[0].n) > 0;
}

async function collectFormsAudit(conn, opts) {
    const required = ['forms_stock_items', 'forms_submissions', 'forms_submission_versions', 'forms_files'];
    for (const t of required) {
        if (!(await tableExists(conn, t))) return { status: 'SKIPPED', reason: '缺少表 ' + t };
    }
    const [stockItems] = await conn.query(
        `SELECT id, submission_id, version, stock_id, material_id, name, unit, holder_type, holder_id, qty
           FROM forms_stock_items ORDER BY id`
    );
    const hasStock = await tableExists(conn, 'inv_stock');
    const stockRows = hasStock
        ? (await conn.query('SELECT id, material_id, name, unit, holder_type, holder_id FROM inv_stock ORDER BY id'))[0]
        : [];
    const [submissions] = await conn.query(
        'SELECT id, current_version, status FROM forms_submissions ORDER BY id'
    );
    const [versions] = await conn.query(
        'SELECT submission_id, version FROM forms_submission_versions ORDER BY submission_id, version'
    );
    const [files] = await conn.query(
        'SELECT id, submission_id, version, stored_name, sha256 FROM forms_files ORDER BY id'
    );
    const hasMovements = await tableExists(conn, 'inv_movements');
    const movements = hasMovements
        ? (await conn.query("SELECT id, source_type, source_id, stock_id FROM inv_movements WHERE source_type='form' ORDER BY id"))[0]
        : [];

    const uploads = (opts && opts.uploadsDir) || path.join(__dirname, '..', '..', '..', 'apps', 'forms', 'uploads');
    const fileStatus = {};
    for (const f of files) {
        const stored = path.basename(String(f.stored_name || ''));
        const abs = path.join(uploads, stored);
        fileStatus[stored] = {
            exists: !!stored && fs.existsSync(abs) && fs.statSync(abs).isFile(),
            sha256: stored && fs.existsSync(abs) ? fileSha256(abs) : null
        };
    }
    const result = formsAudit.auditForms({
        stockItems, stockRows, submissions, versions, files, movements, fileStatus
    });
    return { status: result.status, result };
}

module.exports = {
    collectDbIdentity,
    collectTableMeta,
    collectDatabaseMeta,
    listTables,
    startConsistentSnapshot,
    endConsistentSnapshot,
    primaryColumns,
    pkRange,
    normalizedTableHash,
    foreignKeyOrphans,
    fileSha256,
    collectFormsAudit,
    tableExists,
    ident
};
