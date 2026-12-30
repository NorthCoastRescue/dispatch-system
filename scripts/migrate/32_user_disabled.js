/**
 * 账号禁用标记
 *
 * 人员档案状态改为「失效 / 离队」时，对应登录账号会被禁用。
 * 本脚本为 users 表补上 disabled 字段（幂等）。
 *
 * 用法：
 *   node scripts/migrate/32_user_disabled.js           # 只检查
 *   node scripts/migrate/32_user_disabled.js --apply   # 执行
 */
'use strict';

const { getOrgPool } = require('../../apps/_shared/orgDb');

const db = getOrgPool();
const APPLY = process.argv.includes('--apply');

(async () => {
    const [cols] = await db.query("SHOW COLUMNS FROM users LIKE 'disabled'");
    if (cols.length) {
        console.log('users.disabled 已存在，无需变更。');
        process.exit(0);
    }
    console.log('计划：ALTER TABLE users ADD COLUMN disabled TINYINT NOT NULL DEFAULT 0');
    if (!APPLY) {
        console.log('\n加 --apply 执行。');
        process.exit(0);
    }
    await db.query(
        "ALTER TABLE users ADD COLUMN disabled TINYINT NOT NULL DEFAULT 0 COMMENT '1=登录禁用（人员档案失效/离职时自动设置）'"
    );
    const [after] = await db.query("SHOW COLUMNS FROM users LIKE 'disabled'");
    console.log('完成：', JSON.stringify(after));
    process.exit(0);
})().catch((err) => {
    console.error('迁移失败：', err.message);
    process.exit(2);
});
