/**
 * 10_rollback.js —— 配置回滚（仅切换前/未产生新写入时安全）
 *
 * 默认 dry-run；实际恢复需 --apply --confirm。
 * 重要：如果统一库已经产生新的业务写入，直接改回旧库会丢失这些数据。
 *       此时必须先评估/反向迁移，不能只改配置。
 *
 * 用法：node scripts/migrate/10_rollback.js --root "..." [--apply --confirm]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT, logger } = require('./lib');

const log = logger('rollback');

function args() {
    const a = process.argv.slice(2);
    const get = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
    return { root: get('--root') || ROOT, apply: a.includes('--apply'), confirm: a.includes('--confirm') };
}

function latestBackup(file) {
    const dir = path.dirname(file);
    const base = path.basename(file) + '.bak-unify-';
    if (!fs.existsSync(dir)) return null;
    const list = fs.readdirSync(dir).filter((n) => n.startsWith(base)).sort();
    return list.length ? path.join(dir, list[list.length - 1]) : null;
}

function main() {
    const opt = args();
    const files = [
        path.join(opt.root, '.env'),
        path.join(opt.root, 'apps', 'portal', '.env'),
        path.join(opt.root, 'apps', 'rms', '.env'),
        path.join(opt.root, 'apps', 'rtls', '.env')
    ];
    let missing = 0;
    log.info('模式=' + (opt.apply ? 'APPLY' : 'DRY-RUN') + ' 根目录=' + opt.root);
    for (const f of files) {
        const bak = latestBackup(f);
        if (!bak) { log.warn('没有可用备份：' + f); missing += 1; continue; }
        if (opt.apply) {
            if (!opt.confirm) {
                log.error('拒绝恢复：请先确认统一库没有新增业务数据，并加 --confirm');
                process.exit(1);
            }
            fs.copyFileSync(bak, f);
            log.info('已恢复 ' + f + ' ← ' + path.basename(bak));
        } else {
            log.info('[计划] ' + f + ' ← ' + path.basename(bak));
        }
    }
    log.warn('注意：若统一库已产生新写入，单纯恢复配置会造成数据丢失；必须先做反向增量迁移与冲突处理。');
    log.warn('禁止删除 beian / org / mqttgps；旧库退役需满足报告中的退役条件。');
    if (missing) log.warn('有 ' + missing + ' 个文件没有备份，需人工处理');
}

main();
