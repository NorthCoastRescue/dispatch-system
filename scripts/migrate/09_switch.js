/**
 * 09_switch.js —— 切换应用配置到统一库（不重启服务）
 *
 * 默认只打印计划（dry-run）。
 * 实际写入必须同时提供：--apply --confirm-maintenance
 *
 * 说明：
 * - 只修改 .env 的 DB_NAME（以及根 .env 的 DB_UNIFIED / DB_EXPECT_NAME）；
 * - 修改前为每个文件生成 .bak-unify-<时间戳> 备份；
 * - 不重启、不停服；停服与重启由运维在维护窗口执行。
 *
 * 用法：
 *   node scripts/migrate/09_switch.js --root "\\\\192.168.1.18\\统一平台"
 *   node scripts/migrate/09_switch.js --root "..." --apply --confirm-maintenance
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT, targetConfig, logger } = require('./lib');

const log = logger('switch');

function args() {
    const a = process.argv.slice(2);
    const get = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
    return { root: get('--root') || ROOT, apply: a.includes('--apply'), confirm: a.includes('--confirm-maintenance') };
}

function upsert(lines, key, value) {
    let found = false;
    const out = lines.map((line) => {
        if (new RegExp('^\\s*' + key + '\\s*=').test(line)) { found = true; return key + '=' + value; }
        return line;
    });
    if (!found) out.push(key + '=' + value);
    return out;
}

function main() {
    const opt = args();
    const dbName = targetConfig().database;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const plan = [
        { file: path.join(opt.root, '.env'), extra: { DB_UNIFIED: '1', DB_NAME: dbName, DB_EXPECT_NAME: dbName } },
        { file: path.join(opt.root, 'apps', 'portal', '.env'), extra: { DB_NAME: dbName } },
        { file: path.join(opt.root, 'apps', 'rms', '.env'), extra: { DB_NAME: dbName } },
        { file: path.join(opt.root, 'apps', 'rtls', '.env'), extra: { DB_NAME: dbName } }
    ];

    log.info('目标库=' + dbName + ' 根目录=' + opt.root + ' 模式=' + (opt.apply ? 'APPLY' : 'DRY-RUN'));
    for (const p of plan) {
        if (!fs.existsSync(p.file)) {
            log.warn('文件不存在，跳过：' + p.file);
            continue;
        }
        const raw = fs.readFileSync(p.file, 'utf8');
        let lines = raw.split(/\r?\n/);
        for (const [k, v] of Object.entries(p.extra)) lines = upsert(lines, k, v);
        if (opt.apply) {
            if (!opt.confirm) {
                log.error('拒绝写入：必须显式加 --confirm-maintenance（确认已进入维护窗口、服务已停止写入）');
                process.exit(1);
            }
            const bak = p.file + '.bak-unify-' + stamp;
            fs.copyFileSync(p.file, bak);
            fs.writeFileSync(p.file, lines.join('\n'), 'utf8');
            log.info('已更新 ' + p.file + '（备份 ' + path.basename(bak) + '）');
        } else {
            log.info('[计划] ' + p.file + ' → ' + JSON.stringify(p.extra));
        }
    }

    log.info('切换检查清单（必须逐项确认）：');
    [
        '1. 已停止 Portal / RMS / RTLS / Inventory / 所有 Worker 与定时任务',
        '2. 已确认 MQTT 不再写入旧 RTLS 服务（或 broker 已暂停投递）',
        '3. 已完成最终备份与最终差异补迁',
        '4. 08_validate.js 全部通过',
        '5. 按顺序重启服务，并执行 SELECT DATABASE(); 应全部为 ' + dbName,
        '6. 检查 /api/health 的 database.same_database = true',
        '7. 旧库设置为只读，并保留 ≥30 天'
    ].forEach((s) => log.info('  ' + s));
}

main();
