/**
 * DEPRECATED：原库存 v3 “清空重建”迁移脚本已停用。
 *
 * 本入口现在只做只读预检，不再删除、重建或改名任何库存表。
 * 任何 --apply / --execute / --force 都会被拒绝。
 *
 * 用法：
 *   node scripts/migrate/33_inventory_v3_simplify.js preflight --confirm-db=beian
 */
'use strict';

const { assertSafeArgs, main } = require('./inventory/cli');

function run(argv) {
    assertSafeArgs(argv);
    return main(['preflight'].concat(argv || []));
}

if (require.main === module) {
    Promise.resolve()
        .then(() => run(process.argv.slice(2)))
        .catch((err) => {
            console.error('[33_inventory_v3_simplify] ' + (err && err.message ? err.message : err));
            process.exit(1);
        });
}

module.exports = { run, assertSafeArgs };
