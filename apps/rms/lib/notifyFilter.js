/**
 * 通知接收人资格判定（纯函数，便于单测）。
 *
 * SQL 负责组织范围与在职/停用等基础过滤；本模块负责"逐人权限校验 + 组织范围二次确认"，
 * 避免把权限判断散落在各个 socket 处理器里。
 */
'use strict';

/** 账号是否具备 dispatch.view（row 至少包含 id、role） */
function hasDispatchView(row, checkPermission) {
    if (!row) return false;
    const id = Number(row.id) || 0;
    if (!id) return false;
    return !!checkPermission({ id, role: row.role }, 'dispatch.view');
}

/**
 * 指挥官是否可作为普通调度通知接收人。
 * 必须同时满足：事件组织范围内、账号未停用、成员在职、具备 dispatch.view。
 * @param {object} row 查询结果（id/role/disabled/member_id/member_status/branch_id/site_id/agency_id）
 * @param {{branchId:number,siteId?:number,agencyId?:number}} scope
 * @param {(user:object, code:string)=>boolean} checkPermission
 */
function commanderAllowed(row, scope, checkPermission) {
    const s = scope || {};
    const branchId = Number(s.branchId) || 0;
    const siteId = Number(s.siteId) || 0;
    const agencyId = Number(s.agencyId) || 0;
    if (!row || !branchId) return false;
    if (Number(row.disabled) !== 0) return false;
    if (!row.member_id || String(row.member_status || '') !== 'active') return false;
    if (Number(row.branch_id) !== branchId) return false;
    if (agencyId && Number(row.agency_id) !== agencyId) return false;
    if (!agencyId && siteId && Number(row.site_id) !== siteId) return false;
    return hasDispatchView(row, checkPermission);
}

module.exports = { hasDispatchView, commanderAllowed };
