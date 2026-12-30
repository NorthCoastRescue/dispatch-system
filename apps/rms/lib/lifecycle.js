/**
 * 事件生命周期状态机
 *
 * 状态来源全部是真实业务动作，不新增"为凑数"的状态：
 *   pending     待受理  —— 仅历史事件（新事件创建即受理）
 *   accepted    已受理  —— 事件创建时自动受理，不记录确认动作
 *   dispatched  已派发  —— 至少一个任务/指派处于 offered
 *   responded   已接受  —— 执行人接受指派
 *   arrived     已到场  —— 执行人到场（原 users.status=4）
 *   handling    处置中  —— 到场后开始处置（显式动作）
 *   completed   已完成  —— complete_event
 *   closed      已结案  —— 归档前最后一次确认，默认只读
 *
 * 约定：
 *   - 只允许前进到相邻/跨级允许状态，禁止回退（回退只允许 reopen，且必须写原因）。
 *   - events.status（'未完成'/'已完成'）继续同步，保证旧页面与旧接口不受影响。
 */
'use strict';

const STATES = {
    pending: { label: '待受理', order: 1 },
    accepted: { label: '已受理', order: 2 },
    dispatched: { label: '已派发', order: 3 },
    responded: { label: '已接受', order: 4 },
    arrived: { label: '已到场', order: 5 },
    handling: { label: '处置中', order: 6 },
    completed: { label: '已完成', order: 7 },
    closed: { label: '已结案', order: 8 }
};

/** 允许的流转（to 列表） */
const TRANSITIONS = {
    pending: ['accepted', 'completed'],
    accepted: ['dispatched', 'completed'],
    dispatched: ['responded', 'arrived', 'completed'],
    responded: ['arrived', 'completed'],
    arrived: ['handling', 'completed'],
    handling: ['completed'],
    completed: ['closed'],
    closed: []
};

/** 需要 dispatch.event.update（调度主管）才能执行的目标状态；其余由执行人本人推进 */
const CONTROL_ONLY = new Set(['accepted', 'completed', 'closed', 'dispatched']);

/**
 * 由业务动作自动推进、不需要人工点按钮的状态：
 *   dispatched —— 任务/人员一旦指派即算（不要求接受）
 *   responded  —— 执行人在任务中接受指派时自动记录
 *   arrived    —— 任意执行人标记「到达现场」后自动记录
 * 前端据此隐藏这些"标记xxx"按钮，避免调度员重复操作。
 */
const AUTO_STATES = new Set(['dispatched', 'responded', 'arrived']);

function label(state) {
    return (STATES[state] && STATES[state].label) || state || '';
}

function isState(s) {
    return Object.prototype.hasOwnProperty.call(STATES, s);
}

/**
 * 校验流转。
 * @returns {{ok:boolean, code?:string, message?:string}}
 */
function check(from, to) {
    if (!isState(to)) return { ok: false, code: 'BAD_STATE', message: '未知状态：' + to };
    if (from === to) return { ok: false, code: 'NOOP', message: '事件已处于' + label(to) };
    const allowed = TRANSITIONS[from] || [];
    if (allowed.indexOf(to) === -1) {
        return {
            ok: false,
            code: 'ILLEGAL_TRANSITION',
            message: '不允许从「' + label(from) + '」流转到「' + label(to) + '」'
        };
    }
    return { ok: true };
}

/** 目标状态是否只能由调度主管操作 */
function requireControl(to) {
    return CONTROL_ONLY.has(to);
}

/** 由状态推导旧的 status 枚举，保持旧代码兼容 */
function legacyStatus(state) {
    return state === 'completed' || state === 'closed' ? '已完成' : '未完成';
}

/**
 * 执行流转：更新 events + 写 rms_event_logs。
 * 调用方负责权限校验与业务副作用（人员状态、通知）。
 *
 * @param {object} db
 * @param {object} opts { eventId, from, to, actorUserId, actorUsername, reason, ip, device, userAgent }
 * @param {function} writeLog writeEventLog(db, entry)
 */
async function apply(db, opts, writeLog) {
    const to = opts.to;
    const sets = ['lifecycle = ?', 'accepted_at = COALESCE(accepted_at, ?)'];
    const params = [to, to === 'accepted' ? new Date() : null];
    if (to === 'handling') { sets.push('handling_at = COALESCE(handling_at, NOW())'); }
    if (to === 'completed') { sets.push("status = '已完成'", 'completed_at = COALESCE(completed_at, NOW())'); }
    if (to === 'closed') { sets.push("status = '已完成'", 'closed_at = NOW()', 'closed_by_user_id = ?', 'close_reason = ?'); params.push(opts.actorUserId || null, opts.reason || null); }
    params.push(opts.eventId);
    await db.query('UPDATE events SET ' + sets.join(', ') + ' WHERE id = ?', params);

    if (typeof writeLog === 'function') {
        await writeLog(db, {
            action: 'lifecycle_' + to,
            actorUserId: opts.actorUserId != null ? opts.actorUserId : null,
            actorUsername: opts.actorUsername || null,
            eventId: opts.eventId,
            eventTitle: opts.eventTitle || null,
            summary: '事件状态：' + label(opts.from) + ' → ' + label(to) + (opts.reason ? '（原因：' + opts.reason + '）' : ''),
            detail: { from: opts.from, to: to, reason: opts.reason || null },
            ip: opts.ip || null,
            device: opts.device || null,
            userAgent: opts.userAgent || null
        });
    }
}

/**
 * 前进到目标状态（只在顺序更靠后时生效，用于任务动作的自动联动）。
 * 已结案/已完成不自动回退。
 */
async function advance(db, opts, writeLog) {
    const order = (STATES[opts.to] && STATES[opts.to].order) || 0;
    const curOrder = (STATES[opts.from] && STATES[opts.from].order) || 0;
    if (!order || order <= curOrder) return false;
    if (opts.from === 'closed' || opts.from === 'completed') return false;
    await apply(db, Object.assign({}, opts, { to: opts.to }), writeLog);
    return true;
}

/** 前端可用的状态定义（含允许的下一步；auto=true 表示由业务动作自动推进） */
function describe(state) {
    return {
        state: state,
        label: label(state),
        order: (STATES[state] && STATES[state].order) || 0,
        next: (TRANSITIONS[state] || []).map(function (s) {
            return {
                state: s,
                label: label(s),
                need_control: requireControl(s),
                auto: AUTO_STATES.has(s)
            };
        })
    };
}

module.exports = { STATES, TRANSITIONS, AUTO_STATES, label, isState, check, requireControl, legacyStatus, apply, advance, describe };
