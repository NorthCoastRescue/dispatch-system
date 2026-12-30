/**
 * 08_validate.js —— 迁移后完整性校验
 *
 * 校验项：
 * 1) 每表源/目标 COUNT(*) 完全一致
 * 2) 关键表整表校验和一致（大表只核对行数与主键范围）
 * 3) 主键范围 / AUTO_INCREMENT 不丢失
 * 4) 业务关联孤儿检查（不新增外键，只报告）
 * 5) 事件状态与生命周期一致性
 * 6) 字符集检查（不得残留 utf8mb3）
 * 7) 位置表索引存在性
 *
 * 用法：node scripts/migrate/08_validate.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const {
    ROOT, BACKUP_ROOT, sourceConfigs, targetConfig, createConnection, connectTarget, logger,
    listTables, countRows, tableChecksum, primaryKey
} = require('./lib');

const log = logger('validate');
const CHECKSUM_MAX = Number(process.env.MIGRATE_CHECKSUM_MAX || 200000) || 200000;

function plan() {
    const text = fs.readFileSync(path.join(ROOT, 'apps', '_shared', 'sql', 'schema.sql'), 'utf8');
    const out = [];
    const re = /-- source: (org|mqttgps)\r?\nCREATE TABLE IF NOT EXISTS `([^`]+)`/g;
    let m;
    while ((m = re.exec(text))) out.push({ source: m[1], table: m[2] });
    return out;
}

async function orphans(conn, name, sql) {
    const [rows] = await conn.query(sql);
    return { check: name, count: Number(rows[0].n) };
}

async function main() {
    const cfgs = sourceConfigs();
    const srcCore = await createConnection(cfgs.core, 'source-core');
    const srcRtls = await createConnection(cfgs.rtls, 'source-rtls');
    const dst = await connectTarget(targetConfig());
    const report = { at: new Date().toISOString(), tables: [], errors: [], warnings: [], orphans: [], consistency: [], charset: null, indexes: [] };
    const items = plan();

    for (const it of items) {
        const src = it.source === 'org' ? srcCore : srcRtls;
        const s = await countRows(src, it.table);
        const d = await countRows(dst, it.table);
        const entry = { table: it.table, source: s, target: d, ok: s === d };
        if (s !== d) report.errors.push('行数不一致：' + it.table + ' 源=' + s + ' 目标=' + d);
        if (s > 0 && s <= CHECKSUM_MAX) {
            const a = await tableChecksum(src, it.table);
            const b = await tableChecksum(dst, it.table);
            entry.checksum_ok = a === b;
            if (a !== b) report.errors.push('校验和不一致：' + it.table);
        }
        const pk = await primaryKey(src, it.table);
        if (pk.length === 1) {
            const [ra] = await src.query('SELECT MIN(`' + pk[0] + '`) mn, MAX(`' + pk[0] + '`) mx FROM `' + it.table + '`');
            const [rb] = await dst.query('SELECT MIN(`' + pk[0] + '`) mn, MAX(`' + pk[0] + '`) mx FROM `' + it.table + '`');
            entry.pk_range = { source: ra[0], target: rb[0] };
            if (String(ra[0].mn) !== String(rb[0].mn) || String(ra[0].mx) !== String(rb[0].mx)) {
                report.errors.push('主键范围不一致：' + it.table);
            }
        }
        report.tables.push(entry);
    }

    // 孤儿检查（只报告，不新增外键）
    const orphanSpecs = [
        ['users.volunteer_id → volunteers', 'SELECT COUNT(*) n FROM users u LEFT JOIN volunteers v ON v.id=u.volunteer_id WHERE u.volunteer_id IS NOT NULL AND v.id IS NULL'],
        ['events.qr_id → qr_codes', 'SELECT COUNT(*) n FROM events e LEFT JOIN qr_codes q ON q.id=e.qr_id WHERE e.qr_id IS NOT NULL AND q.id IS NULL'],
        ['event_assignments.event_id → events', 'SELECT COUNT(*) n FROM event_assignments a LEFT JOIN events e ON e.id=a.event_id WHERE e.id IS NULL'],
        ['event_assignments.task_id → event_tasks', 'SELECT COUNT(*) n FROM event_assignments a LEFT JOIN event_tasks t ON t.id=a.task_id WHERE a.task_id IS NOT NULL AND t.id IS NULL'],
        ['event_assignments.user_id → users', 'SELECT COUNT(*) n FROM event_assignments a LEFT JOIN users u ON u.id=a.user_id WHERE a.user_id IS NOT NULL AND u.id IS NULL'],
        ['device_bindings.device_id → device_config', 'SELECT COUNT(*) n FROM device_bindings b LEFT JOIN device_config d ON d.device_id=b.device_id WHERE d.device_id IS NULL'],
        ['indoor_floors.building_id → indoor_buildings', 'SELECT COUNT(*) n FROM indoor_floors f LEFT JOIN indoor_buildings b ON b.id=f.building_id WHERE b.id IS NULL'],
        ['indoor_floor_plans.floor_id → indoor_floors', 'SELECT COUNT(*) n FROM indoor_floor_plans p LEFT JOIN indoor_floors f ON f.id=p.floor_id WHERE f.id IS NULL'],
        ['indoor_zones.floor_id → indoor_floors', 'SELECT COUNT(*) n FROM indoor_zones z LEFT JOIN indoor_floors f ON f.id=z.floor_id WHERE f.id IS NULL'],
        ['positions_latest.device_id → device_config', 'SELECT COUNT(*) n FROM positions_latest p LEFT JOIN device_config d ON d.device_id=p.device_id WHERE d.device_id IS NULL'],
        ['positions_samples.device_id → device_config', 'SELECT COUNT(*) n FROM positions_samples p LEFT JOIN device_config d ON d.device_id=p.device_id WHERE d.device_id IS NULL']
    ];
    for (const [name, sql] of orphanSpecs) {
        const r = await orphans(dst, name, sql);
        report.orphans.push(r);
        if (r.count > 0) report.warnings.push('孤儿数据 ' + name + ' = ' + r.count);
    }

    // 状态一致性
    const [c1] = await dst.query("SELECT COUNT(*) n FROM events WHERE status='已完成' AND lifecycle NOT IN ('completed','closed')");
    const [c2] = await dst.query("SELECT COUNT(*) n FROM events WHERE closed_at IS NOT NULL AND lifecycle<>'closed'");
    report.consistency.push({ check: 'status=已完成 ⇒ lifecycle completed/closed', count: Number(c1[0].n) });
    report.consistency.push({ check: 'closed_at 非空 ⇒ lifecycle=closed', count: Number(c2[0].n) });
    if (Number(c1[0].n) || Number(c2[0].n)) {
        report.warnings.push('事件状态/生命周期存在不一致：' + JSON.stringify(report.consistency));
    }

    // 字符集
    const [cs] = await dst.query(
        "SELECT TABLE_NAME t, COLUMN_NAME c, CHARACTER_SET_NAME s FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND CHARACTER_SET_NAME='utf8mb3' LIMIT 50");
    report.charset = { utf8mb3_columns: cs };
    if (cs.length) report.errors.push('仍存在 utf8mb3 列：' + cs.length);

    // 位置表索引
    for (const [t, idx] of [['positions_latest', 'PRIMARY'], ['positions_samples', 'idx_pos_device_time']]) {
        const [rows] = await dst.query(
            'SELECT INDEX_NAME i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? LIMIT 1', [t, idx]);
        report.indexes.push({ table: t, index: idx, exists: rows.length > 0 });
        if (!rows.length) report.errors.push('缺少索引：' + t + '.' + idx);
    }

    // 台账
    const [ledger] = await dst.query('SELECT COUNT(*) n FROM schema_migrations');
    report.ledger_rows = Number(ledger[0].n);

    fs.mkdirSync(BACKUP_ROOT, { recursive: true });
    const out = path.join(BACKUP_ROOT, 'validate-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
    fs.writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
    log.info('校验报告：' + out);
    log.info('错误=' + report.errors.length + ' 警告=' + report.warnings.length);
    report.errors.forEach((e) => log.error('  ERR ' + e));
    report.warnings.forEach((w) => log.warn('  WARN ' + w));
    await srcCore.end(); await srcRtls.end(); await dst.end();
    process.exit(report.errors.length ? 1 : 0);
}

main().catch((err) => {
    log.error('校验失败：' + (err && err.stack ? err.stack : err));
    process.exit(1);
});
