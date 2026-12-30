/**
 * 设备组织范围：复用 permissions.allowedScopes / hasPermissionIn，不新建范围模型。
 */
'use strict';

/** 把权限范围编译成 devices 表别名上的 SQL 条件；expr 可覆盖列表达式（如历史快照 COALESCE） */
function scopeClause(scope, alias, expr) {
    const a = alias || 'd';
    if (!scope || scope.all) return { sql: '1=1', params: [] };
    const e = expr || {};
    const branchCol = e.branch || `${a}.branch_id`;
    const siteCol = e.site || `${a}.site_id`;
    const agencyCol = e.agency || `${a}.agency_id`;
    const sharedCol = e.shared || `${a}.is_shared`;
    const clauses = [];
    const params = [];
    for (const [branchId, branch] of scope.branches) {
        if (branch.all) {
            clauses.push(`${branchCol} = ?`);
            params.push(branchId);
            continue;
        }
        for (const [siteId, site] of branch.sites) {
            if (site.all) {
                clauses.push(`(${branchCol} = ? AND ${siteCol} = ?)`);
                params.push(branchId, siteId);
                continue;
            }
            for (const agencyId of site.agencies) {
                clauses.push(`(${branchCol} = ? AND ${siteCol} = ? AND ${agencyCol} = ?)`);
                params.push(branchId, siteId, agencyId);
            }
        }
        for (const agencyId of branch.agencies) {
            clauses.push(`(${branchCol} = ? AND ${agencyCol} = ?)`);
            params.push(branchId, agencyId);
        }
    }
    // 共享基础设施设备对所有具备查看权限的人可见；维护仍要求系统级范围
    clauses.push(`${sharedCol} = 1`);
    return { sql: '(' + clauses.join(' OR ') + ')', params };
}

function isSystemScope(scope) {
    return !!(scope && scope.all);
}

/** 某台设备是否在用户该权限的范围内 */
function deviceInScope(user, code, device, permissions) {
    const scope = permissions.allowedScopes(user, code);
    if (isSystemScope(scope)) return true;
    if (!device) return false;
    if (code !== 'device.manage' && code !== 'device.delete') {
        if (Number(device.is_shared) === 1) return true;
    }
    if (device.branch_id == null) return false;
    return permissions.hasPermissionIn(
        user,
        code,
        Number(device.branch_id) || 0,
        Number(device.agency_id) || 0,
        Number(device.site_id) || 0
    );
}

module.exports = { scopeClause, isSystemScope, deviceInScope };
