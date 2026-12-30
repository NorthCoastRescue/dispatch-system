/**
 * 统一业务事件：标准化与校验。
 * 只做"事件事实"的收敛，不查库、不判断渠道、不发通知。
 */
'use strict';

const SEVERITIES = ['info', 'warning', 'critical'];
const SEVERITY_RANK = { info: 1, warning: 2, critical: 3 };
// 展示等级（铃铛颜色）：与 severity（规则阈值/静默豁免）不是一回事
const LEVELS = ['info', 'success', 'warning', 'error'];
const MAX = {
    eventKey: 64,
    module: 32,
    subjectType: 24,
    summary: 500,
    dedupeKey: 191,
    actorUsername: 64
};

function text(v, max) {
    return String(v == null ? '' : v).trim().slice(0, max);
}

function toInt(v) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function normalize(input) {
    const src = input || {};
    const eventKey = text(src.eventKey, MAX.eventKey);
    const module = text(src.module, MAX.module);
    const summary = text(src.summary, MAX.summary);
    const dedupeKey = text(src.dedupeKey, MAX.dedupeKey);
    if (!eventKey) return { ok: false, error: 'eventKey 不能为空' };
    if (!module) return { ok: false, error: 'module 不能为空' };
    if (!summary) return { ok: false, error: 'summary 不能为空' };
    if (!dedupeKey) return { ok: false, error: 'dedupeKey 不能为空（必须由业务给出稳定值）' };

    const severity = SEVERITIES.indexOf(src.severity) !== -1 ? src.severity : 'info';
    const org = src.org || src.organizationScope || {};
    const actor = src.actor || {};
    const occurredAt = src.occurredAt ? new Date(src.occurredAt) : new Date();
    if (Number.isNaN(occurredAt.getTime())) return { ok: false, error: 'occurredAt 无效' };
    const idList = (v) => [...new Set((Array.isArray(v) ? v : []).map(toInt).filter((n) => n > 0))];

    return {
        ok: true,
        event: {
            eventKey,
            module,
            subjectType: text(src.subjectType || (src.subject && src.subject.type), MAX.subjectType),
            subjectId: src.subjectId != null ? toInt(src.subjectId)
                : (src.subject && src.subject.id != null ? toInt(src.subject.id) : null),
            org: {
                branchId: toInt(org.branchId),
                siteId: toInt(org.siteId),
                agencyId: toInt(org.agencyId)
            },
            severity,
            // 业务展示等级；由调用方按动作语义给出，未给则用消息模型内置等级
            level: LEVELS.indexOf(src.level) !== -1 ? src.level : '',
            occurredAt,
            actor: {
                userId: actor.userId != null ? toInt(actor.userId) : null,
                username: text(actor.username, MAX.actorUsername) || null
            },
            summary,
            payload: src.payload && typeof src.payload === 'object' ? src.payload : null,
            dedupeKey,
            targetUserIds: idList(src.targetUserIds),
            excludeUserIds: idList(src.excludeUserIds),
            // 定向接收人已由业务按组织范围筛过，统一层只复核账号与权限
            skipScope: !!src.skipScope,
            permissionCode: text(src.permissionCode, 64) || ''
        }
    };
}

module.exports = { normalize, SEVERITIES, SEVERITY_RANK, LEVELS, MAX };
