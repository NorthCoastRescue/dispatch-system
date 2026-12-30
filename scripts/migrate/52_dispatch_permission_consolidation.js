/**
 * 迁移 52：Dispatch 权限收口（13 项）历史授权转换
 *
 * 背景：
 *   权限目录已收口为 13 项 Dispatch 能力，以下旧权限码不再作为独立授权项：
 *     - dispatch.task.view / dispatch.task.create / dispatch.task.assign
 *         → 任务功能已移除，直接删除历史授权
 *     - dispatch.event.view / dispatch.personnel.view
 *         → 查看能力归入 dispatch.view
 *     - dispatch.event.close / dispatch.event.emergency
 *         → 归入 dispatch.event.update
 *     - dispatch.personnel.unassign
 *         → 归入 dispatch.personnel.dispatch
 *
 * 本脚本只处理 perm_role_grants（角色授权），不修改 perm_roles / perm_user_roles，
 * 因此角色与用户授权关系不会丢失；其他模块的权限码原样保留。
 *
 * 特点：
 *   - 默认 dry-run，只打印计划；加 --apply 才写入；
 *   - 幂等：正式权限码不重复写入，旧码已不存在时跳过；
 *   - 未知权限码保持原样并告警，避免误删其他模块授权；
 *   - 执行结束时打印回滚 SQL。
 *
 * 用法：
 *   node scripts/migrate/52_dispatch_permission_consolidation.js           # dry-run
 *   node scripts/migrate/52_dispatch_permission_consolidation.js --apply   # 执行
 */
'use strict';

const { getOrgPool } = require('../../apps/_shared/orgDb');
const catalog = require('../../apps/_shared/permissionCatalog');
const permissions = require('../../apps/_shared/permissions');

const APPLY = process.argv.indexOf('--apply') !== -1;

function insertSql(row, code) {
    return `INSERT INTO perm_role_grants (role_id, branch_id, site_id, agency_id, permission_code, created_by) VALUES (`
        + [Number(row.role_id) || 0, Number(row.branch_id) || 0, Number(row.site_id) || 0,
            Number(row.agency_id) || 0, `'${code}'`, row.created_by == null ? 'NULL' : Number(row.created_by)].join(', ')
        + ');';
}

function deleteSql(row) {
    return `DELETE FROM perm_role_grants WHERE role_id = ${Number(row.role_id) || 0}`
        + ` AND branch_id = ${Number(row.branch_id) || 0}`
        + ` AND site_id = ${Number(row.site_id) || 0}`
        + ` AND agency_id = ${Number(row.agency_id) || 0}`
        + ` AND permission_code = '${String(row.permission_code)}';`;
}

async function main() {
    const db = getOrgPool();
    await permissions.ensureTables(db);

    const [rows] = await db.query(
        `SELECT id, role_id, branch_id, site_id, agency_id, permission_code, created_by
           FROM perm_role_grants ORDER BY id`
    );

    // 现有正式权限码 -> 角色 + 范围列表
    const existing = new Map();
    rows.forEach((r) => {
        const code = String(r.permission_code || '').trim();
        if (!catalog.PERMISSIONS[code]) return;
        const key = (Number(r.role_id) || 0) + '|' + code;
        if (!existing.has(key)) existing.set(key, []);
        existing.get(key).push(r);
    });

    function broadness(row) {
        if (!(Number(row.branch_id) || 0)) return 3;
        if (!(Number(row.site_id) || 0)) return 2;
        if (!(Number(row.agency_id) || 0)) return 1;
        return 0;
    }
    /** target 的授权范围是否覆盖 source（同角色内比较） */
    function covers(target, source) {
        const b = Number(target.branch_id) || 0;
        if (!b) return true;
        if (b !== (Number(source.branch_id) || 0)) return false;
        const s = Number(target.site_id) || 0;
        if (!s) return true;
        if (s !== (Number(source.site_id) || 0)) return false;
        const a = Number(target.agency_id) || 0;
        return !a || a === (Number(source.agency_id) || 0);
    }

    const removeRows = [];
    const mapRows = [];
    const unknownRows = [];

    rows.forEach((r) => {
        const code = String(r.permission_code || '').trim();
        if (catalog.PERMISSIONS[code]) return;
        if (catalog.isRemovedCode(code)) {
            removeRows.push({ row: r, code });
            return;
        }
        const codes = catalog.storedCodes(code);
        if (!codes.length) {
            unknownRows.push({ row: r, code });
            return;
        }
        mapRows.push({ row: r, code, codes });
    });

    // 计算需要写入的正式授权：范围小者优先，已有更宽/同范围授权时不重复写入；
    // 已有更窄授权时不扩大范围，记录为冲突并保留最小权限。
    const pendingInserts = [];
    const conflicts = [];
    let covered = 0;
    mapRows.sort((a, b) => broadness(a.row) - broadness(b.row) || a.row.id - b.row.id);
    mapRows.forEach((item) => {
        item.targets = [];
        item.conflicts = [];
        const codes = Array.from(new Set(item.codes)).filter((c) => catalog.PERMISSIONS[c]);
        codes.forEach((code) => {
            const key = (Number(item.row.role_id) || 0) + '|' + code;
            const list = existing.get(key) || [];
            if (list.some((ex) => covers(ex, item.row))) { covered += 1; return; }
            if (list.length) {
                item.conflicts.push(code);
                conflicts.push({
                    role: item.row.role_id,
                    scope: item.row.branch_id + '/' + item.row.site_id + '/' + item.row.agency_id,
                    code,
                    existing: list.map((ex) => ex.branch_id + '/' + ex.site_id + '/' + ex.agency_id).join(',')
                });
                return;
            }
            list.push(item.row);
            existing.set(key, list);
            item.targets.push(code);
            pendingInserts.push({ row: item.row, code });
        });
    });

    console.log('=== 迁移 52：Dispatch 权限收口（' + (APPLY ? 'APPLY' : 'dry-run') + '）===');
    console.log('扫描授权记录: ' + rows.length);
    console.log('待删除（废弃任务权限）: ' + removeRows.length);
    console.log('待转换（归并到正式权限）: ' + mapRows.length);
    console.log('待写入正式权限: ' + pendingInserts.length + (covered ? '（已覆盖跳过 ' + covered + '）' : ''));
    console.log('范围冲突（不扩大，跳过写入）: ' + conflicts.length);
    console.log('未知权限码（保持原样）: ' + unknownRows.length);

    if (removeRows.length) {
        console.log('\n-- 删除废弃任务权限 --');
        removeRows.forEach((i) => console.log(`role=${i.row.role_id} scope=${i.row.branch_id}/${i.row.site_id}/${i.row.agency_id} ${i.code}`));
    }
    if (mapRows.length) {
        console.log('\n-- 归并转换 --');
        mapRows.forEach((i) => console.log(`role=${i.row.role_id} scope=${i.row.branch_id}/${i.row.site_id}/${i.row.agency_id} ${i.code} -> ${i.targets.join(', ') || '(已覆盖，无需写入)'}${i.conflicts.length ? ' [跳过扩大范围: ' + i.conflicts.join(', ') + ']' : ''}`));
    }
    if (unknownRows.length) {
        console.log('\n-- 未知权限码（未处理，请人工确认） --');
        unknownRows.forEach((i) => console.log(`id=${i.row.id} role=${i.row.role_id} ${i.code}`));
    }
    if (conflicts.length) {
        console.log('\n-- 范围冲突明细（旧码删除后不写入更宽的新码，避免提权） --');
        conflicts.forEach((c) => console.log(`role=${c.role} scope=${c.scope} ${c.code} 已有范围=${c.existing}`));
    }

    console.log('\n回滚 SQL：');
    if (!removeRows.length && !mapRows.length) console.log('-- 无需回滚（没有发生变更）');
    mapRows.forEach((i) => console.log(insertSql(i.row, i.code)));
    pendingInserts.forEach((i) => console.log(deleteSql({ ...i.row, permission_code: i.code })));
    removeRows.forEach((i) => console.log(insertSql(i.row, i.code)));

    if (!APPLY) {
        console.log('\n[dry-run] 未写入。确认后加 --apply 执行。');
        return;
    }

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        for (const i of mapRows) {
            await conn.query(
                'DELETE FROM perm_role_grants WHERE id = ?',
                [i.row.id]
            );
        }
        for (const i of removeRows) {
            await conn.query('DELETE FROM perm_role_grants WHERE id = ?', [i.row.id]);
        }
        for (const i of pendingInserts) {
            await conn.query(
                `INSERT INTO perm_role_grants (role_id, branch_id, site_id, agency_id, permission_code, created_by)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [Number(i.row.role_id) || 0, Number(i.row.branch_id) || 0, Number(i.row.site_id) || 0,
                    Number(i.row.agency_id) || 0, i.code, i.row.created_by == null ? null : Number(i.row.created_by)]
            );
        }
        await conn.commit();
    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }

    await permissions.refresh();
    console.log('\n已写入：删除 ' + (mapRows.length + removeRows.length) + ' 条旧授权，新增 ' + pendingInserts.length + ' 条正式授权。');
    console.log('权限缓存已刷新。');
}

main()
    .then(() => process.exit(0))
    .catch((err) => { console.error(err); process.exit(1); });
