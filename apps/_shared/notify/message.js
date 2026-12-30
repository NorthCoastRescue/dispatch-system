/**
 * 统一消息模型（实施文档 v2.2 第 7 章）。
 * 只做"业务事件 → 通知类别 / 标准标题 / 详情跳转动作"的集中派生，不查库、不发送。
 * 业务模块只提供 event_key 与字段，不得自行拼接标题。
 */
'use strict';

const { BUILTIN } = require('./template');
const { LEVELS } = require('./event');

const CATEGORY_LABEL = {
    event: '事件通知',
    message: '信息通知',
    approval: '审核通知',
    emergency: '紧急报警通知',
    inventory: '库存通知',
    device: '设备告警通知',
    wbgt: 'WBGT 风险通知',
    system: '系统通知'
};

// event_key → 类别 + 标准标题 + 详情目标（标题集中管理，见文档 7.6）
const ACTIONS = {
    'dispatch.event.created': { category: 'event', title: '新的事件', target: 'event' },
    'dispatch.event.updated': { category: 'event', title: '事件信息已更新', target: 'event' },
    'dispatch.event.completed': { category: 'event', title: '事件已完成', target: 'event' },
    'dispatch.event.reopened': { category: 'event', title: '事件已重新开启', target: 'event' },
    'dispatch.assignment.offered': { category: 'event', title: '新的派遣', target: 'event' },
    'dispatch.assignment.cancelled': { category: 'event', title: '派遣已取消', target: 'event' },
    'dispatch.assignment.accepted': { category: 'event', title: '派遣已接受', target: 'event' },
    'dispatch.assignment.declined': { category: 'event', title: '派遣被拒绝', target: 'event' },
    'dispatch.assignment.arrived': { category: 'event', title: '已到达现场', target: 'event' },
    'dispatch.emergency.triggered': { category: 'emergency', title: '紧急报警', target: 'emergency' },
    'dispatch.emergency.cancelled': { category: 'emergency', title: '紧急报警已解除', target: 'emergency' },
    'dispatch.message.unicast': { category: 'message', title: '收到一条单呼', target: 'message' },
    'dispatch.message.broadcast': { category: 'message', title: '收到一条广播', target: 'message' },
    'dispatch.sla.warning': { category: 'event', title: 'SLA 预警', target: 'event' },
    'dispatch.sla.timeout': { category: 'event', title: '事件已超时', target: 'event' },
    'forms.approval.approved': { category: 'approval', title: '审核已通过', target: 'approval' },
    'forms.approval.rejected': { category: 'approval', title: '审核未通过', target: 'approval' },
    'inventory.stock.shortage': { category: 'inventory', title: '物资库存不足', target: 'inventory' },
    'inventory.stock.expired': { category: 'inventory', title: '物资已过期', target: 'inventory' },
    'inventory.stock.expiring': { category: 'inventory', title: '物资即将过期', target: 'inventory' },
    'video.alarm.triggered': { category: 'device', title: '设备告警', target: 'device_alarm' },
    'device.alarm.triggered': { category: 'device', title: '设备告警', target: 'device_alarm' },
    'device.alarm.recovered': { category: 'device', title: '设备告警已恢复', target: 'device_alarm' },
    'device.wbgt.risk.triggered': { category: 'wbgt', title: '热应激风险预警', target: 'wbgt' }
};

// user_notifications.category 是站内通知的展示分组，与消息模型的 category 语义不同。
// 集中映射保证新旧通知在通知中心使用同一套分组，不批量重写历史记录。
const DISPLAY_CATEGORY = {
    event: '新事件',
    update: '事件变更',
    complete: '事件完成',
    reopen: '事件重开',
    assign: '收到派发',
    unassign: '取消指派',
    accept: '接受调度',
    reject: '拒绝调度',
    arrival: '到达现场',
    emergency: '紧急呼救',
    emergency_cancel: '紧急解除',
    unicast: '单呼',
    broadcast: '广播',
    device_alarm: '设备告警',
    device_recovered: '告警恢复',
    wbgt_risk: 'WBGT 风险',
    inventory_expiry: '库存到期',
    system: '系统通知'
};

function displayCategory(kind) {
    return DISPLAY_CATEGORY[String(kind || '')] || DISPLAY_CATEGORY.system;
}

// user_notifications.kind → 五类标准类别（仅用于展示标签，不写入展示分组列）
const KIND_CATEGORY = {
    event: 'event', update: 'event', complete: 'event', reopen: 'event',
    assign: 'event', unassign: 'event', accept: 'event', reject: 'event', arrival: 'event',
    emergency: 'emergency', emergency_cancel: 'emergency',
    unicast: 'message', broadcast: 'message',
    device_alarm: 'device', device_recovered: 'device',
    wbgt_risk: 'wbgt',
    inventory_expiry: 'inventory',
    system: 'system'
};

function categoryLabelOfKind(kind) {
    return CATEGORY_LABEL[KIND_CATEGORY[String(kind || '')]] || CATEGORY_LABEL.system;
}

// 类型专属扩展字段白名单（文档 7.5）：未列出的 payload 字段不进入消息
const EXT_FIELDS = {
    event: ['eventNo', 'reportType', 'location', 'eventTitle', 'assignee'],
    message: ['sender', 'content', 'channelKind'],
    approval: ['approvalType', 'approvalContent', 'result', 'reviewer', 'reviewedAt'],
    emergency: ['initiator', 'triggeredAt', 'batchId'],
    inventory: ['itemName', 'anomalyType', 'currentQty', 'targetQty', 'expiryDate', 'daysLeft'],
    device: ['deviceNo', 'deviceName', 'alarmType', 'alarmTypeLabel', 'alarmLevel', 'status', 'recoveredAt']
};

function text(v, max) {
    return String(v == null ? '' : v).trim().slice(0, max || 500);
}

function extension(category, payload) {
    const p = payload || {};
    const out = {};
    (EXT_FIELDS[category] || []).forEach((key) => {
        if (p[key] == null || p[key] === '') return;
        out[key] = typeof p[key] === 'number' ? p[key] : text(p[key], 200);
    });
    return out;
}

/** 摘要正文：字段行 + 业务给的 message/detail；字段缺失自动省略 */
function bodyOf(category, payload, summary) {
    const p = payload || {};
    const direct = text(p.message || p.detail || '', 500);
    const bits = [];
    if (category === 'event') {
        if (p.eventNo) bits.push('编号 ' + p.eventNo);
        if (p.reportType) bits.push(p.reportType);
        if (p.location) bits.push(p.location);
    } else if (category === 'message') {
        if (p.sender) bits.push(p.sender);
        if (p.content) bits.push(p.content);
    } else if (category === 'approval') {
        if (p.approvalType) bits.push(p.approvalType);
        if (p.approvalContent) bits.push(p.approvalContent);
        if (p.result) bits.push(p.result === 'approved' ? '通过' : '未通过');
    } else if (category === 'emergency') {
        if (p.initiator) bits.push(p.initiator);
    } else if (category === 'inventory') {
        if (p.itemName) bits.push(p.itemName);
        if (p.currentQty != null && p.targetQty != null) bits.push(p.currentQty + ' / ' + p.targetQty);
    }
    // 字段逐行展示，不再用装饰性分隔符堆在一行
    const head = bits.join('\n');
    const body = [head, direct].filter(Boolean).join('\n');
    return body ? body.slice(0, 500) : text(summary, 500);
}

/** 业务事件 → 统一消息；未登记的 event_key 返回 unknown_action，由调用方拒绝投递 */
function build(event) {
    const ev = event || {};
    const def = ACTIONS[ev.eventKey];
    if (!def) return { ok: false, error: 'unknown_action' };
    const meta = BUILTIN[ev.eventKey] || { kind: 'system', level: 'info' };
    const level = LEVELS.indexOf(ev.level) !== -1 ? ev.level : meta.level;
    const body = bodyOf(def.category, ev.payload, ev.summary);
    const title = def.title;
    return {
        ok: true,
        message: {
            messageId: 'msg:' + text(ev.dedupeKey || ev.eventKey, 191),
            eventKey: ev.eventKey,
            category: def.category,
            categoryLabel: CATEGORY_LABEL[def.category] || CATEGORY_LABEL.system,
            action: ev.eventKey,
            title,
            body,
            text: [title, body].filter(Boolean).join('\n').slice(0, 2000),
            kind: meta.kind,
            level,
            occurredAt: ev.occurredAt || new Date(),
            module: ev.module || '',
            detailAction: {
                target: def.target || '',
                id: ev.subjectId == null ? null : Number(ev.subjectId)
            },
            extension: extension(def.category, ev.payload)
        }
    };
}

/** 供管理后台展示：事件 → 类别 + 标准标题（只读） */
function catalog() {
    const out = {};
    Object.keys(ACTIONS).forEach((key) => {
        const def = ACTIONS[key];
        out[key] = {
            category: def.category,
            categoryLabel: CATEGORY_LABEL[def.category] || CATEGORY_LABEL.system,
            title: def.title
        };
    });
    return out;
}

module.exports = { build, catalog, displayCategory, categoryLabelOfKind, ACTIONS, CATEGORY_LABEL, DISPLAY_CATEGORY };
