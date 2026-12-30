/**
 * 通知文案：内置事件模板 + 变量替换（P2 先用内置模板，P3 再接 notify_templates）。
 */
'use strict';

const BUILTIN = {
    'dispatch.event.created': { kind: 'event', level: 'info', category: '新事件' },
    'dispatch.event.updated': { kind: 'update', level: 'info', category: '事件变更' },
    'dispatch.event.completed': { kind: 'complete', level: 'success', category: '事件完成' },
    'dispatch.event.reopened': { kind: 'reopen', level: 'warning', category: '事件重开' },
    'dispatch.assignment.offered': { kind: 'assign', level: 'info', category: '收到派发' },
    'dispatch.assignment.accepted': { kind: 'accept', level: 'success', category: '接受调度' },
    'dispatch.assignment.declined': { kind: 'reject', level: 'warning', category: '拒绝调度' },
    'dispatch.assignment.cancelled': { kind: 'unassign', level: 'warning', category: '取消指派' },
    'dispatch.assignment.arrived': { kind: 'arrival', level: 'success', category: '到达现场' },
    'dispatch.emergency.triggered': { kind: 'emergency', level: 'error', category: '紧急呼救' },
    'dispatch.emergency.cancelled': { kind: 'emergency_cancel', level: 'info', category: '紧急解除' },
    'dispatch.message.unicast': { kind: 'unicast', level: 'info', category: '单呼' },
    'dispatch.message.broadcast': { kind: 'broadcast', level: 'info', category: '广播' },
    'video.alarm.triggered': { kind: 'device_alarm', level: 'warning', category: '设备告警' },
    'device.alarm.triggered': { kind: 'device_alarm', level: 'warning', category: '设备告警' },
    'device.alarm.recovered': { kind: 'device_recovered', level: 'info', category: '告警恢复' },
    'device.wbgt.risk.triggered': { kind: 'wbgt_risk', level: 'warning', category: 'WBGT 风险' },
    'inventory.stock.expiring': { kind: 'inventory_expiry', level: 'warning', category: '库存到期' },
    'inventory.stock.expired': { kind: 'inventory_expiry', level: 'warning', category: '库存过期' }
};

function pick(obj, path) {
    return String(path).split('.').reduce((acc, key) => (acc == null ? acc : acc[key]), obj);
}

function render(body, vars) {
    return String(body == null ? '' : body).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
        const value = pick(vars, key);
        return value == null ? '' : String(value);
    });
}

function builtinPayload(event) {
    const meta = BUILTIN[event.eventKey] || { kind: 'system', level: 'info', category: '通知' };
    const p = event.payload || {};
    if (p.preformatted) {
        return {
            kind: p.kind || meta.kind,
            level: p.level || meta.level,
            category: p.category || meta.category,
            title: String(p.title || event.summary || '').slice(0, 255),
            message: String(p.message || '').slice(0, 500),
            text: [p.title, p.message].filter(Boolean).join('\n').slice(0, 2000)
        };
    }
    const title = String(p.title || p.name || event.summary || '').slice(0, 80);
    const extra = [];
    if (p.eventNo) extra.push(p.eventNo);
    if (p.reportType) extra.push(p.reportType);
    if (p.location) extra.push(p.location);
    if (p.detail) extra.push(String(p.detail).slice(0, 200));
    const message = (p.message || extra.join(' ') || event.summary || '').slice(0, 500);
    return {
        kind: meta.kind,
        level: meta.level,
        category: meta.category,
        title: title ? (meta.category + '：' + title) : meta.category,
        message,
        text: [meta.category, title, extra.join(' ')].filter(Boolean).join('\n').slice(0, 2000)
    };
}

/** 合并统一消息与 notify_templates 行（P3 启用后优先使用库内模板） */
function build(event, templateRow, message) {
    // 标准标题/类别来自 message.js；模板只能覆盖渠道排版（subject/body）
    const base = message ? {
        kind: message.kind,
        level: message.level,
        category: message.categoryLabel,
        title: message.title,
        message: message.body,
        text: message.text,
        detailAction: message.detailAction || null
    } : builtinPayload(event);
    if (!templateRow) return base;
    const vars = {
        event: Object.assign({ title: base.title, summary: event.summary, event_key: event.eventKey }, event.payload || {}),
        actor: { name: (event.actor && event.actor.username) || '' },
        time: { short: new Date(event.occurredAt).toLocaleString('zh-CN', { hour12: false }) }
    };
    const subject = templateRow.subject ? render(templateRow.subject, vars) : base.title;
    const body = templateRow.body ? render(templateRow.body, vars) : base.message;
    return Object.assign({}, base, {
        title: subject.slice(0, 255),
        message: body.slice(0, 500),
        text: body.slice(0, 2000)
    });
}

module.exports = { build, builtinPayload, BUILTIN };
