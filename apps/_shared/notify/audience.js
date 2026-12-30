/**
 * 接收对象解析（唯一实现）。
 *
 * 普通/紧急统一口径：事件组织范围内、账号有效、成员在职、具备 viewer 权限，
 * 再叠加规则 include/exclude；无成员档案的系统账号默认不进入。
 */
'use strict';

const permissions = require('../permissions');

function parseRule(raw) {
    let v = raw;
    if (typeof v === 'string') {
        try { v = JSON.parse(v); } catch { v = null; }
    }
    return v && typeof v === 'object' ? v : {};
}

function userKey(entry) {
    const s = String(entry || '');
    const m = /^user:(\d+)$/.exec(s);
    return m ? Number(m[1]) : 0;
}

/**
 * 纯过滤：candidates 为已按组织范围/在职/停用筛选过的行。
 * @param {Array} candidates
 * @param {object} event 标准化事件（含 org）
 * @param {{permissionCode?:string, recipientRule?:object, api?:object}} opts
 */
function filterCandidates(candidates, event, opts) {
    const o = opts || {};
    const api = o.api || permissions;
    const code = o.permissionCode || 'dispatch.view';
    const rule = parseRule(o.recipientRule);
    const include = new Set((Array.isArray(rule.include) ? rule.include : []).map(userKey).filter(Boolean));
    const exclude = new Set((Array.isArray(rule.exclude) ? rule.exclude : []).map(userKey).filter(Boolean));
    const org = event.org || {};
    const recipients = [];
    const excluded = [];
    const seen = new Set();

    for (const row of Array.isArray(candidates) ? candidates : []) {
        const userId = Number(row.id) || 0;
        if (!userId || seen.has(userId)) continue;
        seen.add(userId);
        if (Number(row.disabled) !== 0) { excluded.push({ userId, reason: 'disabled' }); continue; }
        // 有成员档案时必须有在职状态；无成员档案的系统账号仅在业务已定向选择时放行
        if (row.member_id && String(row.member_status || '') !== 'active') { excluded.push({ userId, reason: 'member_inactive' }); continue; }
        if (!row.member_id && !o.skipScope) { excluded.push({ userId, reason: 'member_inactive' }); continue; }
        if (exclude.has(userId)) { excluded.push({ userId, reason: 'rule_excluded' }); continue; }
        if (include.size && !include.has(userId)) { excluded.push({ userId, reason: 'rule_not_included' }); continue; }
        const user = { id: userId, role: row.role };
        if (!api.hasPermission(user, code)) { excluded.push({ userId, reason: 'no_permission' }); continue; }
        // 业务已按组织范围筛过的定向接收人（targetUserIds）不再用空组织重复判范围；账号与权限仍复核
        if (!o.skipScope && !api.isSuperAdmin(user)) {
            const scope = api.allowedScopes(user, code);
            if (!api.scopeAllows(scope, org.branchId, org.siteId, org.agencyId)) {
                excluded.push({ userId, reason: 'out_of_scope' });
                continue;
            }
        }
        recipients.push({
            userId,
            memberId: Number(row.member_id) || null,
            username: row.username || null,
            phone: row.phone ? String(row.phone) : '',
            email: row.email ? String(row.email) : '',
            channels: ['internal'],
            reason: 'event_org+active_member+' + code
        });
    }
    return { recipients, excluded };
}

/** 从数据库解析候选集并过滤；db 查询只读。 */
async function resolveAudience(db, event, opts) {
    const o = opts || {};
    const org = (event && event.org) || {};
    const targetIds = Array.isArray(event && event.targetUserIds) ? event.targetUserIds.map(Number).filter((n) => n > 0) : [];
    const exclude = new Set((event && event.excludeUserIds) || []);
    let rows = [];
    if (targetIds.length) {
        const placeholders = targetIds.map(() => '?').join(',');
        const [list] = await db.query(
            `SELECT u.id, u.username, u.role, COALESCE(u.disabled, 0) AS disabled,
                    v.id AS member_id, v.status AS member_status, v.phone, v.email,
                    COALESCE(v.branch_id,s.branch_id) AS branch_id,
                    COALESCE(v.site_id,a.site_id) AS site_id,
                    COALESCE(v.agency_id,0) AS agency_id
               FROM users u
               LEFT JOIN members v ON v.id = u.member_id
               LEFT JOIN agencies a ON a.id = v.agency_id
               LEFT JOIN sites s ON s.id = COALESCE(v.site_id,a.site_id)
              WHERE u.id IN (${placeholders})`,
            targetIds
        );
        rows = list;
    } else {
        if (!Number(org.branchId)) {
            return { recipients: [], excluded: [{ userId: null, reason: 'no_org_scope' }] };
        }
        const branchId = Number(org.branchId);
        const siteId = Number(org.siteId) || 0;
        const agencyId = Number(org.agencyId) || 0;
        const [list] = await db.query(
            `SELECT u.id, u.username, u.role, COALESCE(u.disabled, 0) AS disabled,
                    v.id AS member_id, v.status AS member_status, v.phone, v.email,
                    COALESCE(v.branch_id,s.branch_id) AS branch_id,
                    COALESCE(v.site_id,a.site_id) AS site_id,
                    COALESCE(v.agency_id,0) AS agency_id
               FROM users u
               JOIN members v ON v.id = u.member_id
               LEFT JOIN agencies a ON a.id = v.agency_id
               LEFT JOIN sites s ON s.id = COALESCE(v.site_id,a.site_id)
              WHERE COALESCE(u.disabled, 0) = 0
                AND v.status = 'active'
                AND COALESCE(v.branch_id,s.branch_id) = ?
                AND (? = 0 OR COALESCE(v.site_id,a.site_id) = ?)
                AND (? = 0 OR COALESCE(v.agency_id,0) = ?)`,
            [branchId, siteId, siteId, agencyId, agencyId]
        );
        rows = list;
    }
    const filtered = filterCandidates(rows, event, {
        permissionCode: o.permissionCode,
        recipientRule: o.recipientRule,
        api: o.api || permissions,
        skipScope: !!o.skipScope
    });
    if (exclude.size) {
        filtered.recipients = filtered.recipients.filter((r) => !exclude.has(Number(r.userId)));
    }
    return filtered;
}

module.exports = { resolveAudience, filterCandidates, parseRule };
