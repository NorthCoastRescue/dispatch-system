/**
 * 库存设置并入统一系统设置
 *
 * 背景：库存模块早期把有效期阈值写在 settings(category='inventory')，
 * 但未注册到 systemSettings 的 CATEGORY_DEFS，因此只出现在库存自己的设置页。
 * 现在统一由「系统设置 → 库存与装备」维护，本脚本负责数据规整：
 *   1) 补齐 4 个规范键（缺失时写入默认值，已有值保留）；
 *   2) 归一化取值（数字取整并落在合法区间，开关统一成 0/1）；
 *   3) 删除已废弃的 expiry_by_category（分类级阈值改由 inv_categories 维护）。
 *
 * 用法：
 *   node scripts/migrate/31_inventory_settings_to_system.js           # 只检查
 *   node scripts/migrate/31_inventory_settings_to_system.js --apply   # 执行
 */
'use strict';

const { getOrgPool } = require('../../apps/_shared/orgDb');
const systemSettings = require('../../apps/_shared/systemSettings');

const db = getOrgPool();
const APPLY = process.argv.includes('--apply');
const CATEGORY = 'inventory';

const defs = (systemSettings.CATEGORY_DEFS.inventory || {}).fields || {};
const CANONICAL = Object.keys(defs);
const OBSOLETE = ['expiry_by_category'];

function clampNumber(raw, field) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return String(field.default);
    const min = field.min != null ? field.min : 0;
    const max = field.max != null ? field.max : 3650;
    return String(Math.min(max, Math.max(min, Math.round(n))));
}

function normalizeToggle(raw, field) {
    const v = String(raw == null ? '' : raw).trim().toLowerCase();
    if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return '1';
    if (v === '0' || v === 'false' || v === 'off' || v === 'no') return '0';
    return field.default === '0' ? '0' : '1';
}

(async () => {
    console.log('== 库存设置并入系统设置 ==');
    console.log('模式：', APPLY ? 'APPLY（会写入数据库）' : 'dry-run（只检查）');

    const [rows] = await db.query(
        "SELECT setting_key, setting_value FROM settings WHERE category=? ORDER BY setting_key", [CATEGORY]);
    const current = {};
    rows.forEach((r) => { current[r.setting_key] = r.setting_value; });
    console.log('现有键：', JSON.stringify(current));

    const plan = [];
    for (const key of CANONICAL) {
        const field = defs[key];
        if (current[key] == null) {
            plan.push({ action: 'insert', key, value: field.default, reason: '缺失，写入默认值' });
            continue;
        }
        const normalized = field.type === 'toggle'
            ? normalizeToggle(current[key], field)
            : (field.type === 'number' ? clampNumber(current[key], field) : String(current[key]));
        if (normalized !== String(current[key])) {
            plan.push({ action: 'update', key, value: normalized, reason: '归一化：' + current[key] + ' → ' + normalized });
        }
    }
    for (const key of OBSOLETE) {
        if (current[key] != null) plan.push({ action: 'delete', key, reason: '已废弃（分类级阈值改由 inv_categories 维护）' });
    }

    if (!plan.length) {
        console.log('无需变更。');
        process.exit(0);
    }
    console.log('\n计划：');
    plan.forEach((p) => console.log('  -', p.action, p.key, p.value != null ? '= ' + p.value : '', '（' + p.reason + '）'));

    if (!APPLY) {
        console.log('\n加 --apply 执行。');
        process.exit(0);
    }

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        for (const p of plan) {
            if (p.action === 'delete') {
                await conn.query('DELETE FROM settings WHERE category=? AND setting_key=?', [CATEGORY, p.key]);
            } else {
                await conn.query(
                    `INSERT INTO settings (category, setting_key, setting_value) VALUES (?, ?, ?)
                     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
                    [CATEGORY, p.key, p.value]);
            }
        }
        await conn.commit();
    } catch (err) {
        await conn.rollback();
        console.error('写入失败：', err.message);
        process.exit(2);
    } finally {
        conn.release();
    }

    // 让运行中的进程重新加载（本进程内）；其它进程重启后生效
    try { await systemSettings.loadSettings(); } catch (_) { /* ignore */ }

    const [after] = await db.query(
        "SELECT setting_key, setting_value FROM settings WHERE category=? ORDER BY setting_key", [CATEGORY]);
    console.log('完成，当前值：', JSON.stringify(after));
    process.exit(0);
})().catch((err) => {
    console.error('迁移失败：', err.message);
    process.exit(2);
});
