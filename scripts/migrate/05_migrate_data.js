/**
 * 05_migrate_data.js —— 真实数据迁移（org/mqttgps → beian）
 *
 * - 迁移顺序从 apps/_shared/sql/schema.sql 的 `-- source:` 注释解析（已按外键依赖排序）
 * - 按主键分批（默认 5000），支持断点续传（migration-backups/.migrate-state.json）
 * - 只使用普通 INSERT；不使用 INSERT IGNORE / REPLACE INTO
 * - 目标表已有数据时：无状态记录则拒绝继续
 * - 每表完成后核对 COUNT(*) 与整表校验和
 *
 * 用法：node scripts/migrate/05_migrate_data.js [--resume]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const {
    ROOT, sourceConfigs, targetConfig, createConnection, connectTarget, logger,
    columns, primaryKey, countRows, tableChecksum, readState, writeState
} = require('./lib');

const log = logger('migrate-data');
const BATCH = Number(process.env.MIGRATE_BATCH || 5000) || 5000;
const CHECKSUM_MAX = Number(process.env.MIGRATE_CHECKSUM_MAX || 200000) || 200000;
const RESUME = process.argv.includes('--resume');

function plan() {
    const text = fs.readFileSync(path.join(ROOT, 'apps', '_shared', 'sql', 'schema.sql'), 'utf8');
    const out = [];
    const re = /-- source: (org|mqttgps)\r?\nCREATE TABLE IF NOT EXISTS `([^`]+)`/g;
    let m;
    while ((m = re.exec(text))) out.push({ source: m[1], table: m[2] });
    return out;
}

async function copyTable(src, dst, table, st, state) {
    const cols = await columns(src, table);
    if (!cols.length) throw new Error('源表不存在或没有列：' + table);
    const pk = await primaryKey(src, table);
    const singleIntPk = pk.length === 1;
    const pkName = singleIntPk ? pk[0] : null;
    const order = pk.length ? pk.map((c) => '`' + c + '`').join(',') : '`' + cols[0] + '`';
    const insertSql = 'INSERT INTO `' + table + '` (`' + cols.join('`,`') + '`) VALUES ?';

    let lastPk = (st && st.lastPk) || null;
    let offset = (st && st.offset) || 0;
    let copied = 0;
    for (;;) {
        let rows;
        if (singleIntPk && lastPk !== null) {
            [rows] = await src.query(
                'SELECT * FROM `' + table + '` WHERE `' + pkName + '` > ? ORDER BY `' + pkName + '` LIMIT ?',
                [lastPk, BATCH]
            );
        } else if (singleIntPk) {
            [rows] = await src.query(
                'SELECT * FROM `' + table + '` ORDER BY `' + pkName + '` LIMIT ?', [BATCH]
            );
        } else {
            [rows] = await src.query(
                'SELECT * FROM `' + table + '` ORDER BY ' + order + ' LIMIT ? OFFSET ?', [BATCH, offset]
            );
        }
        if (!rows.length) break;
        const values = rows.map((r) => cols.map((c) => (r[c] === undefined ? null : r[c])));
        await dst.query(insertSql, [values]);
        copied += rows.length;
        if (singleIntPk) lastPk = rows[rows.length - 1][pkName];
        else offset += rows.length;
        st = Object.assign(st || {}, { lastPk: singleIntPk ? lastPk : null, offset: singleIntPk ? 0 : offset });
        state.tables[table] = Object.assign({}, state.tables[table], st, { done: false });
        writeState(state);
        log.info('  ' + table + ' +' + rows.length + '（累计 ' + copied + '）');
        if (rows.length < BATCH) break;
    }
    return { copied, cols };
}

async function main() {
    const cfgs = sourceConfigs();
    const srcCore = await createConnection(cfgs.core, 'source-core');
    const srcRtls = await createConnection(cfgs.rtls, 'source-rtls');
    const dst = await connectTarget(targetConfig());
    const state = readState();
    state.tables = state.tables || {};
    const items = plan();
    log.info('计划迁移表数=' + items.length + '（不含 schema_migrations）');

    let total = 0;
    for (const item of items) {
        const t = item.table;
        if (t === 'schema_migrations') continue;
        const src = item.source === 'org' ? srcCore : srcRtls;
        const srcCount = await countRows(src, t);
        const dstCount = await countRows(dst, t);
        const st = state.tables[t] || { rows: 0, done: false };
        if (dstCount > 0) {
            if (st.done && dstCount === srcCount) {
                log.info('跳过已完成表 ' + t + '（目标行数=' + dstCount + '）');
                continue;
            }
            if (!RESUME) {
                throw new Error('目标表 ' + t + ' 已有 ' + dstCount + ' 行且无已完成记录；拒绝继续（可加 --resume 续传）');
            }
            log.warn('续传 ' + t + '：目标已有 ' + dstCount + ' 行，源 ' + srcCount + ' 行');
        }
        log.info('迁移 ' + t + '（source=' + item.source + '，源 ' + srcCount + ' 行）');
        const r = await copyTable(src, dst, t, st, state);
        const after = await countRows(dst, t);
        if (after !== srcCount) {
            throw new Error('行数不一致：' + t + ' 目标=' + after + ' 源=' + srcCount);
        }
        let checksum = null;
        if (srcCount <= CHECKSUM_MAX) {
            const a = await tableChecksum(src, t, { batch: BATCH });
            const b = await tableChecksum(dst, t, { batch: BATCH });
            if (a !== b) throw new Error('校验和不一致：' + t + ' ' + a + ' vs ' + b);
            checksum = a;
        } else {
            log.warn('表 ' + t + ' 行数 ' + srcCount + ' 超过校验上限，已核对行数，校验和留待 08_validate 处理');
        }
        state.tables[t] = { rows: srcCount, done: true, checksum, at: new Date().toISOString() };
        writeState(state);
        total += srcCount;
    }
    log.info('迁移完成，累计行数=' + total);
    await srcCore.end(); await srcRtls.end(); await dst.end();
}

main().catch((err) => {
    log.error('迁移失败：' + (err && err.stack ? err.stack : err));
    process.exit(1);
});
