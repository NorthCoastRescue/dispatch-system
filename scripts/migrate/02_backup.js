/**
 * 02_backup.js —— 备份两个源数据库 + RTLS 文件
 *
 * 产物：migration-backups/<时间戳>/
 *   org/{schema,data}/  mqttgps/{schema,data}/  rtls-files/
 *   manifest.json  backup-report.json
 *
 * 只读源库；不会写入/修改源库。
 * 用法：SOURCE_HOST=192.168.1.18 RTLS_UPLOADS_DIR="\\\\host\\...\\uploads" node scripts/migrate/02_backup.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
    BACKUP_ROOT, sourceConfigs, unifiedSourceConfig, createConnection, logger,
    listTables, columns, primaryKey, countRows, tableChecksum, showCreate
} = require('./lib');
const { structureFingerprint } = require('./inventory/fingerprint');
const metaTools = require('./inventory/metadata');

const log = logger('backup');
const BATCH = Number(process.env.MIGRATE_BATCH || 5000) || 5000;

function sha256File(file) {
    const h = crypto.createHash('sha256');
    h.update(fs.readFileSync(file));
    return h.digest('hex');
}

async function exportTable(conn, table, dir) {
    const cols = await columns(conn, table);
    if (!cols.length) return { table, rows: 0, skipped: true };
    const pk = await primaryKey(conn, table);
    const order = pk.length ? pk.map((c) => '`' + c + '`').join(',') : '`' + cols[0] + '`';
    const file = path.join(dir, table + '.ndjson');
    const ws = fs.createWriteStream(file, { flags: 'w' });
    let offset = 0;
    let rows = 0;
    for (;;) {
        const [batch] = await conn.query(
            'SELECT * FROM `' + table + '` ORDER BY ' + order + ' LIMIT ? OFFSET ?', [BATCH, offset]
        );
        if (!batch.length) break;
        for (const r of batch) {
            ws.write(JSON.stringify(r) + '\n');
            rows += 1;
        }
        offset += batch.length;
        if (batch.length < BATCH) break;
    }
    await new Promise((resolve, reject) => ws.end((err) => (err ? reject(err) : resolve())));
    return { table, rows, file: path.basename(file), sha256: sha256File(file), columns: cols, primary_key: pk };
}

function copyDir(src, dst, rel, manifest) {
    if (!fs.existsSync(src)) return;
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) {
        const sp = path.join(src, name);
        const st = fs.statSync(sp);
        const relPath = path.posix.join(rel, name);
        if (st.isDirectory()) { copyDir(sp, path.join(dst, name), relPath, manifest); continue; }
        if (name === '.gitkeep') continue;
        const dp = path.join(dst, name);
        fs.copyFileSync(sp, dp);
        manifest.push({ path: relPath, size: st.size, sha256: sha256File(dp) });
    }
}

async function backupOne(label, cfg, outRoot) {
    const conn = await createConnection(cfg, label);
    const dbDir = path.join(outRoot, label);
    const schemaDir = path.join(dbDir, 'schema');
    const dataDir = path.join(dbDir, 'data');
    fs.mkdirSync(schemaDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const startedAt = new Date().toISOString();
    let snapshotStarted = false;
    let snapshotCommitted = false;
    try {
        // 一致性快照：所有表、行数、哈希在同一个 REPEATABLE READ 快照内读取。
        if (String(process.env.BACKUP_NO_SNAPSHOT || '') !== '1') {
            await metaTools.startConsistentSnapshot(conn);
            snapshotStarted = true;
        }
        const [ver] = await conn.query('SELECT VERSION() v, DATABASE() d, @@character_set_database cs, @@collation_database co');
        const tables = await listTables(conn);
        const manifest = {
            db: cfg.database,
            label,
            server: cfg.host,
            mysql_version: ver[0].v,
            charset: ver[0].cs,
            collation: ver[0].co,
            created_at: new Date().toISOString(),
            started_at: startedAt,
            snapshot: snapshotStarted ? 'REPEATABLE READ / WITH CONSISTENT SNAPSHOT' : 'DISABLED',
            stop_writes_declared: String(process.env.BACKUP_STOP_WRITES || '') === '1',
            tables: []
        };
        for (const t of tables) {
            const ddl = await showCreate(conn, t);
            fs.writeFileSync(path.join(schemaDir, t + '.sql'), '-- ' + cfg.database + '.' + t + '\n' + ddl + ';\n', 'utf8');
            const entry = await exportTable(conn, t, dataDir);
            const rowCount = await countRows(conn, t);
            let checksum = null;
            if (String(process.env.BACKUP_SKIP_CHECKSUM || '') !== '1') {
                checksum = await tableChecksum(conn, t, { batch: BATCH });
            }
            if (entry.rows !== rowCount) {
                throw new Error('备份行数不一致：' + label + '.' + t + ' 导出=' + entry.rows + ' COUNT=' + rowCount);
            }
            const tableMeta = await metaTools.collectTableMeta(conn, t);
            entry.rows = rowCount;
            entry.checksum = checksum;
            entry.ddl_file = t + '.sql';
            entry.ddl_sha256 = sha256File(path.join(schemaDir, t + '.sql'));
            entry.structure_fingerprint = tableMeta ? structureFingerprint(tableMeta) : null;
            entry.pk_range = tableMeta ? await metaTools.pkRange(conn, t, tableMeta) : null;
            entry.data_hash_sha256 = null;
            try {
                if (tableMeta) entry.data_hash_sha256 = await metaTools.normalizedTableHash(conn, t, tableMeta, { batch: BATCH });
            } catch (err) {
                entry.hash_skipped = String(err && err.message ? err.message : err);
            }
            manifest.tables.push(entry);
            log.info('备份 ' + label + '.' + t + ' 行=' + rowCount
                + ' 结构=' + (entry.structure_fingerprint || 'null').slice(0, 12)
                + ' 数据哈希=' + (entry.data_hash_sha256 ? 'yes' : 'skipped'));
        }
        try {
            manifest.forms_audit = await metaTools.collectFormsAudit(conn, {
                uploadsDir: process.env.FORMS_UPLOADS_DIR || path.join(__dirname, '..', '..', 'apps', 'forms', 'uploads')
            });
        } catch (err) {
            manifest.forms_audit = { status: 'ERROR', reason: String(err && err.message ? err.message : err) };
        }
        manifest.finished_at = new Date().toISOString();
        fs.writeFileSync(path.join(dbDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
        if (snapshotStarted) { await metaTools.endConsistentSnapshot(conn, true); snapshotCommitted = true; }
        return manifest;
    } catch (err) {
        if (snapshotStarted && !snapshotCommitted) {
            await metaTools.endConsistentSnapshot(conn, false);
        }
        throw err;
    } finally {
        await conn.end().catch(() => {});
    }
}

async function main() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outRoot = path.join(BACKUP_ROOT, stamp);
    fs.mkdirSync(outRoot, { recursive: true });

    const profile = String(process.env.MIGRATE_SOURCE_PROFILE || 'split').toLowerCase();
    const sources = {};
    if (profile === 'unified') {
        const cfg = unifiedSourceConfig();
        const label = String(cfg.database || 'dispatch');
        const one = await backupOne(label, cfg, outRoot);
        sources[label] = { db: one.db, tables: one.tables.length, rows: one.tables.reduce((n, t) => n + t.rows, 0) };
    } else {
        const cfgs = sourceConfigs();
        const org = await backupOne('org', cfgs.core, outRoot);
        const rtls = await backupOne('mqttgps', cfgs.rtls, outRoot);
        sources.org = { db: org.db, tables: org.tables.length, rows: org.tables.reduce((n, t) => n + t.rows, 0) };
        sources.mqttgps = { db: rtls.db, tables: rtls.tables.length, rows: rtls.tables.reduce((n, t) => n + t.rows, 0) };
    }

    // RTLS 文件
    const uploadsDir = process.env.RTLS_UPLOADS_DIR || path.join(__dirname, '..', '..', 'apps', 'rtls', 'uploads');
    const files = [];
    copyDir(uploadsDir, path.join(outRoot, 'rtls-files'), '', files);
    fs.mkdirSync(path.join(outRoot, 'rtls-files'), { recursive: true });
    fs.writeFileSync(path.join(outRoot, 'rtls-files', 'manifest.json'), JSON.stringify({
        source: uploadsDir, created_at: new Date().toISOString(), files
    }, null, 2), 'utf8');
    log.info('RTLS 文件备份 ' + files.length + ' 个');

    // Forms 附件：DB 中 forms_files.stored_name 依赖此目录
    const formsDir = process.env.FORMS_UPLOADS_DIR || path.join(__dirname, '..', '..', 'apps', 'forms', 'uploads');
    const formsFiles = [];
    copyDir(formsDir, path.join(outRoot, 'forms-files'), '', formsFiles);
    fs.mkdirSync(path.join(outRoot, 'forms-files'), { recursive: true });
    fs.writeFileSync(path.join(outRoot, 'forms-files', 'manifest.json'), JSON.stringify({
        source: formsDir, created_at: new Date().toISOString(), files: formsFiles
    }, null, 2), 'utf8');
    log.info('Forms 附件备份 ' + formsFiles.length + ' 个');

    const report = {
        created_at: new Date().toISOString(),
        dir: outRoot,
        profile,
        sources,
        files: files.length,
        forms_files: formsFiles.length,
        checksum: String(process.env.BACKUP_SKIP_CHECKSUM || '') === '1' ? 'skipped' : 'md5-per-table',
        data_hash: String(process.env.BACKUP_NO_NORMALIZED_HASH || '') === '1' ? 'disabled' : 'sha256-normalized'
    };
    fs.writeFileSync(path.join(outRoot, 'backup-report.json'), JSON.stringify(report, null, 2), 'utf8');
    log.info('备份完成：' + outRoot);
    log.info(JSON.stringify(report.sources));
}

main().catch((err) => {
    log.error('备份失败：' + (err && err.stack ? err.stack : err));
    process.exit(1);
});
