/**
 * 07_merge_migrations.js —— 合并两库迁移台账
 *
 * - org 记录原样保留（scope: inventory → inventory，其余 core）
 * - mqttgps 记录版本号加前缀 `rtls:`（已加则跳过），scope=rtls
 * - 冲突（同版本号且内容不同）直接失败，不做覆盖
 *
 * 用法：node scripts/migrate/07_merge_migrations.js
 */
'use strict';

const { sourceConfigs, targetConfig, createConnection, connectTarget, logger } = require('./lib');

const log = logger('merge-migrations');

const COLS = ['version', 'name', 'db_name', 'checksum', 'applied_at', 'applied_by', 'status', 'detail', 'scope'];

async function insertOne(dst, row) {
    const [exist] = await dst.query('SELECT * FROM schema_migrations WHERE version=? LIMIT 1', [row.version]);
    if (exist.length) {
        const same = COLS.every((c) => String(exist[0][c] == null ? '' : exist[0][c]) === String(row[c] == null ? '' : row[c]));
        if (!same) throw new Error('迁移台账版本冲突且内容不同：' + row.version);
        log.info('台账已存在，跳过：' + row.version);
        return false;
    }
    await dst.query(
        'INSERT INTO schema_migrations (`' + COLS.join('`,`') + '`) VALUES (' + COLS.map(() => '?').join(',') + ')',
        COLS.map((c) => row[c])
    );
    log.info('台账写入：' + row.version + '（' + row.scope + '）');
    return true;
}

async function main() {
    const cfgs = sourceConfigs();
    const core = await createConnection(cfgs.core, 'source-core');
    const rtls = await createConnection(cfgs.rtls, 'source-rtls');
    const dst = await connectTarget(targetConfig());
    const [orgRows] = await core.query('SELECT * FROM schema_migrations ORDER BY version');
    const [rtlsRows] = await rtls.query('SELECT * FROM schema_migrations ORDER BY version');

    for (const r of orgRows) {
        const scope = String(r.version).includes('inventory') ? 'inventory' : (r.db_name === cfgs.core.database ? 'core' : 'core');
        await insertOne(dst, {
            version: r.version, name: r.name, db_name: targetConfig().database,
            checksum: r.checksum, applied_at: r.applied_at, applied_by: r.applied_by || 'migration-runner',
            status: r.status || 'applied', detail: r.detail || null, scope
        });
    }
    for (const r of rtlsRows) {
        const version = String(r.version).startsWith('rtls:') ? r.version : 'rtls:' + r.version;
        await insertOne(dst, {
            version, name: r.name, db_name: targetConfig().database,
            checksum: r.checksum, applied_at: r.applied_at, applied_by: r.applied_by || 'migration-runner',
            status: r.status || 'applied', detail: r.detail || null, scope: 'rtls'
        });
    }
    const [n] = await dst.query('SELECT COUNT(*) n FROM schema_migrations');
    log.info('合并完成，台账行数=' + n[0].n);
    await core.end(); await rtls.end(); await dst.end();
}

main().catch((err) => {
    log.error('合并台账失败：' + (err && err.stack ? err.stack : err));
    process.exit(1);
});
