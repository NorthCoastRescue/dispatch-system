/**
 * 03_verify_backup.js —— 备份可恢复性验证
 *
 * 1) 文件级：DDL/数据文件存在、SHA-256 一致、NDJSON 行数与 manifest 一致；
 * 2) 内容级：抽查中文/时间字段，确认 UTF-8 与字面值未损坏；
 * 3) 数据库级：如果提供 MIGRATE_VERIFY_DB 且账号具备建库权限，则恢复到影子库并核对行数。
 *    权限不足时明确返回 BLOCKED（对应停止条件「备份恢复验证失败」）。
 *
 * 用法：node scripts/migrate/03_verify_backup.js [备份目录]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { BACKUP_ROOT, targetConfig, logger } = require('./lib');
const { structureFingerprint } = require('./inventory/fingerprint');
const metaTools = require('./inventory/metadata');

const log = logger('verify-backup');

function sha256File(file) {
    const h = crypto.createHash('sha256');
    h.update(fs.readFileSync(file));
    return h.digest('hex');
}

function countLines(file) {
    const buf = fs.readFileSync(file);
    if (!buf.length) return 0;
    let n = 0;
    for (const b of buf) if (b === 10) n += 1;
    return buf[buf.length - 1] === 10 ? n : n + 1;
}

function latestBackup() {
    if (!fs.existsSync(BACKUP_ROOT)) return null;
    const dirs = fs.readdirSync(BACKUP_ROOT)
        .filter((d) => /^\d{4}-\d{2}-\d{2}T/.test(d))
        .map((d) => path.join(BACKUP_ROOT, d))
        .sort();
    return dirs.length ? dirs[dirs.length - 1] : null;
}

function verifyManifest(dir, label) {
    const mfPath = path.join(dir, label, 'manifest.json');
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    const problems = [];
    for (const t of mf.tables) {
        const schemaFile = path.join(dir, label, 'schema', t.ddl_file);
        const dataFile = path.join(dir, label, 'data', t.file);
        if (!fs.existsSync(schemaFile)) { problems.push(label + '.' + t.table + ' 缺 DDL 文件'); continue; }
        if (!fs.existsSync(dataFile)) { problems.push(label + '.' + t.table + ' 缺数据文件'); continue; }
        if (t.ddl_sha256 && sha256File(schemaFile) !== t.ddl_sha256) problems.push(label + '.' + t.table + ' DDL 校验不一致');
        if (t.sha256 && sha256File(dataFile) !== t.sha256) problems.push(label + '.' + t.table + ' 数据校验不一致');
        const lines = countLines(dataFile);
        if (lines !== t.rows) problems.push(label + '.' + t.table + ' 行数不一致 file=' + lines + ' manifest=' + t.rows);
    }
    // 中文抽查
    const textTables = mf.tables.filter((t) => ['volunteers', 'events', 'settings', 'indoor_buildings', 'map_markers'].includes(t.table));
    let nonAscii = 0;
    for (const t of textTables) {
        const dataFile = path.join(dir, label, 'data', t.file);
        if (!fs.existsSync(dataFile)) continue;
        const first = fs.readFileSync(dataFile, 'utf8').split('\n').slice(0, 5).join('');
        if (/[\u4e00-\u9fa5]/.test(first)) nonAscii += 1;
    }
    return { label, db: mf.db, tables: mf.tables.length, rows: mf.tables.reduce((n, t) => n + t.rows, 0), chinese_samples: nonAscii, problems };
}

async function tryRestore(dir, labels, reports) {
    const verifyDb = process.env.MIGRATE_VERIFY_DB || ('verify_unify_' + Date.now().toString(36));
    if (!/^[A-Za-z0-9_]+$/.test(verifyDb)) {
        return { status: 'BLOCKED', verify_db: verifyDb, reason: '验证库名不合法' };
    }
    const tc = targetConfig();
    let conn;
    try {
        conn = await mysql.createConnection({
            host: tc.host, port: tc.port, user: tc.user, password: tc.password,
            multipleStatements: true, charset: 'utf8mb4', connectTimeout: 15000
        });
        await conn.query('CREATE DATABASE `' + verifyDb + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');
    } catch (err) {
        if (conn) await conn.end().catch(() => {});
        return { status: 'BLOCKED', verify_db: verifyDb, reason: '无法创建验证库（权限不足）：' + String(err.code || err.message) };
    }
    const levels = { l2_restore: 'PASS', l3_data_hash: 'NOT_VERIFIED', l4_structure_fk: 'NOT_VERIFIED', l5_business: 'NOT_VERIFIED' };
    let verifiedData = 0;
    let verifiedStructure = 0;
    let skipped = 0;
    try {
        await conn.query('SET FOREIGN_KEY_CHECKS=0');
        for (const label of labels) {
            const mf = JSON.parse(fs.readFileSync(path.join(dir, label, 'manifest.json'), 'utf8'));
            for (const t of mf.tables) {
                // 两库同名台账：恢复演练只保留 org 的 schema_migrations，避免重名冲突
                if (label === 'mqttgps' && t.table === 'schema_migrations') continue;
                const ddl = fs.readFileSync(path.join(dir, label, 'schema', t.ddl_file), 'utf8');
                await conn.query('USE `' + verifyDb + '`');
                await conn.query(ddl);
            }
            // 数据按 NDJSON 回放（分批）
            for (const t of mf.tables) {
                if (label === 'mqttgps' && t.table === 'schema_migrations') continue;
                const cols = t.columns;
                const sqlPrefix = 'INSERT INTO `' + t.table + '` (`' + cols.join('`,`') + '`) VALUES ?';
                const lines = fs.readFileSync(path.join(dir, label, 'data', t.file), 'utf8').split('\n').filter(Boolean);
                for (let i = 0; i < lines.length; i += 500) {
                    const chunk = lines.slice(i, i + 500).map((l) => {
                        const row = JSON.parse(l);
                        return cols.map((c) => (row[c] === undefined ? null : row[c]));
                    });
                    if (chunk.length) await conn.query(sqlPrefix, [chunk]);
                }
                const [cnt] = await conn.query('SELECT COUNT(*) n FROM `' + t.table + '`');
                if (Number(cnt[0].n) !== t.rows) throw new Error('恢复行数不一致：' + t.table + ' ' + cnt[0].n + ' vs ' + t.rows);

                await conn.query('USE `' + verifyDb + '`');
                const meta = await metaTools.collectTableMeta(conn, t.table);
                if (t.structure_fingerprint) {
                    const actual = meta ? structureFingerprint(meta) : null;
                    if (actual !== t.structure_fingerprint) {
                        throw new Error('恢复结构指纹不一致：' + t.table);
                    }
                    verifiedStructure += 1;
                } else {
                    skipped += 1;
                }
                if (t.data_hash_sha256) {
                    const actual = await metaTools.normalizedTableHash(conn, t.table, meta, { batch: 1000 });
                    if (actual !== t.data_hash_sha256) {
                        throw new Error('恢复数据哈希不一致：' + t.table);
                    }
                    verifiedData += 1;
                } else {
                    skipped += 1;
                }
            }
            // L5：Forms 业务审计（如果备份时记录了）
            if (mf.forms_audit && mf.forms_audit.status !== 'SKIPPED') {
                await conn.query('USE `' + verifyDb + '`');
                const current = await metaTools.collectFormsAudit(conn, {
                    uploadsDir: process.env.FORMS_UPLOADS_DIR
                });
                const before = mf.forms_audit.result && mf.forms_audit.result.metrics;
                const after = current && current.result && current.result.metrics;
                if (!before || !after || JSON.stringify(before) !== JSON.stringify(after)) {
                    throw new Error('Forms 业务审计不一致：' + label);
                }
                levels.l5_business = 'PASS';
            }
        }
        await conn.query('SET FOREIGN_KEY_CHECKS=1');
        // L4：外键孤儿检查（恢复后）
        const fkProblems = [];
        for (const label of labels) {
            const mf = JSON.parse(fs.readFileSync(path.join(dir, label, 'manifest.json'), 'utf8'));
            for (const t of mf.tables) {
                await conn.query('USE `' + verifyDb + '`');
                const meta = await metaTools.collectTableMeta(conn, t.table);
                if (!meta) continue;
                const orphans = await metaTools.foreignKeyOrphans(conn, meta);
                if (orphans.length) fkProblems.push({ table: t.table, orphans });
            }
        }
        if (fkProblems.length) throw new Error('恢复后外键孤儿：' + JSON.stringify(fkProblems.slice(0, 5)));
        levels.l4_structure_fk = verifiedStructure === 0 ? 'NOT_VERIFIED' : 'PASS';
        if (verifiedStructure > 0 && verifiedData === 0) levels.l3_data_hash = 'NOT_VERIFIED';
        else if (verifiedData > 0) levels.l3_data_hash = 'PASS';
        const status = (levels.l3_data_hash === 'PASS' && levels.l4_structure_fk === 'PASS' && levels.l5_business !== 'FAIL')
            ? (levels.l5_business === 'PASS' ? 'PASS' : 'PARTIAL')
            : 'PARTIAL';
        reports.restore = Object.assign({ status, verify_db: verifyDb, levels, verified_data_tables: verifiedData, verified_structure_tables: verifiedStructure, skipped_fields: skipped }, levels);
        return reports.restore;
    } catch (err) {
        try { await conn.query('SET FOREIGN_KEY_CHECKS=1'); } catch (_) { /* ignore */ }
        reports.restore = { status: 'FAIL', verify_db: verifyDb, reason: String(err.message).slice(0, 300), levels };
        return reports.restore;
    } finally {
        await conn.end().catch(() => {});
    }
}

function labelsFrom(dir) {
    if (process.env.MIGRATE_VERIFY_LABELS) {
        return String(process.env.MIGRATE_VERIFY_LABELS).split(',').map((s) => s.trim()).filter(Boolean);
    }
    const reportFile = path.join(dir, 'backup-report.json');
    if (fs.existsSync(reportFile)) {
        try {
            const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
            const keys = Object.keys(report.sources || {});
            if (keys.length) return keys;
        } catch (_) { /* fall through */ }
    }
    return fs.readdirSync(dir).filter((d) => {
        const mf = path.join(dir, d, 'manifest.json');
        return fs.existsSync(mf);
    });
}

function verifyFiles(dir, sub, reports, key) {
    const filesMf = path.join(dir, sub, 'manifest.json');
    if (!fs.existsSync(filesMf)) {
        reports[key] = { status: 'NOT_VERIFIED', count: 0, problems: [] };
        return;
    }
    const fm = JSON.parse(fs.readFileSync(filesMf, 'utf8'));
    const bad = [];
    for (const f of fm.files) {
        const p = path.join(dir, sub, f.path);
        if (!fs.existsSync(p)) { bad.push(f.path + ' 缺失'); continue; }
        if (sha256File(p) !== f.sha256) bad.push(f.path + ' 校验不一致');
    }
    reports[key] = { count: fm.files.length, problems: bad, status: bad.length ? 'FAIL' : 'PASS' };
}

async function main() {
    const dir = process.argv[2] || latestBackup();
    if (!dir || !fs.existsSync(dir)) {
        log.error('未找到备份目录，请先执行 02_backup.js');
        process.exit(1);
    }
    log.info('验证备份目录：' + dir);
    const labels = labelsFrom(dir);
    if (!labels.length) {
        log.error('备份目录中没有可验证的数据库 manifest');
        process.exit(2);
    }
    const reports = { dir, at: new Date().toISOString(), labels, l1_files: 'NOT_VERIFIED', sources: [], files: null, forms_files: null, restore: null };
    for (const label of labels) {
        try {
            reports.sources.push(verifyManifest(dir, label));
        } catch (err) {
            reports.sources.push({ label, tables: 0, rows: 0, problems: [String(err.message)] });
        }
    }

    verifyFiles(dir, 'rtls-files', reports, 'files');
    verifyFiles(dir, 'forms-files', reports, 'forms_files');

    const problems = reports.sources.flatMap((s) => s.problems)
        .concat((reports.files && reports.files.problems) || [])
        .concat((reports.forms_files && reports.forms_files.problems) || []);
    reports.l1_files = problems.length ? 'FAIL' : 'PASS';
    if (problems.length) {
        log.error('文件级校验失败 ' + problems.length + ' 项');
        problems.slice(0, 20).forEach((p) => log.error('  ' + p));
    } else {
        log.info('文件级校验通过：' + JSON.stringify(reports.sources.map((s) => ({ db: s.db, tables: s.tables, rows: s.rows }))));
    }

    if (String(process.env.SKIP_DB_RESTORE || '') === '1') {
        reports.restore = { status: 'SKIPPED', reason: 'SKIP_DB_RESTORE=1' };
    } else {
        reports.restore = await tryRestore(dir, labels, reports);
        if (reports.restore.status === 'BLOCKED') log.warn('数据库恢复验证 BLOCKED：' + reports.restore.reason);
        if (reports.restore.status === 'PASS') log.info('数据库恢复验证 PASS：' + reports.restore.verify_db);
        if (reports.restore.status === 'PARTIAL') log.warn('数据库恢复验证 PARTIAL：存在未验证字段');
        if (reports.restore.status === 'FAIL') log.error('数据库恢复验证 FAIL：' + reports.restore.reason);
    }

    const out = path.join(dir, 'verify-report.json');
    fs.writeFileSync(out, JSON.stringify(reports, null, 2), 'utf8');
    log.info('验证报告：' + out);

    const blocked = reports.restore && reports.restore.status !== 'PASS';
    process.exit(problems.length || blocked ? 2 : 0);
}

if (require.main === module) {
    main().catch((err) => {
        log.error('验证失败：' + (err && err.stack ? err.stack : err));
        process.exit(1);
    });
}

module.exports = { verifyManifest, tryRestore, labelsFrom, verifyFiles, main };
