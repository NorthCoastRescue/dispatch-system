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

module.exports = { hasDispatchView };
