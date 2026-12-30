/**
 * 外部渠道（企业微信 / Webhook / SMTP）通知里的“一键打开”链接。
 * 复用现有通知跳转规则；站点根地址取 PUBLIC_BASE_URL（apps/rms/.env 或环境变量），
 * 其次 NOTIFY_BASE_URL，未配置时回退本机端口。
 */
'use strict';

const path = require('path');
const { loadLocalEnv, envGet } = require('../env');

const rmsLocal = loadLocalEnv(path.join(__dirname, '..', '..', 'rms'));

const FIXED = {
    'dispatch.assignment.offered': '/rms/index.html',
    'dispatch.assignment.cancelled': '/rms/index.html',
    'dispatch.message.unicast': '/rms/index.html',
    'dispatch.message.broadcast': '/rms/index.html',
    'dispatch.emergency.triggered': '/rms/dispatch.html',
    'dispatch.emergency.cancelled': '/rms/dispatch.html',
    'device.wbgt.risk.triggered': '/wbgt/',
    'inventory.stock.expiring': '/inventory/',
    'inventory.stock.expired': '/inventory/',
    'inventory.stock.shortage': '/inventory/',
    'forms.approval.approved': '/forms/',
    'forms.approval.rejected': '/forms/'
};

function pathFor(event) {
    const ev = event || {};
    const key = String(ev.eventKey || '');
    if (FIXED[key]) return FIXED[key];
    const eventId = ev.eventId != null ? Number(ev.eventId) : (ev.subjectType === 'event' ? Number(ev.subjectId) : 0);
    const refId = ev.refId != null ? Number(ev.refId) : (ev.subjectId != null ? Number(ev.subjectId) : 0);
    if (/^(device|video)\.alarm\./.test(key)) {
        return refId ? '/device/alarms.html?id=' + refId : '/device/alarms.html';
    }
    if (/^dispatch\./.test(key)) {
        return eventId ? '/rms/event/detail/' + eventId : '/rms/dispatch.html';
    }
    const target = ev.detailAction && ev.detailAction.target ? String(ev.detailAction.target) : '';
    if (target === 'event') return eventId ? '/rms/event/detail/' + eventId : '/rms/dispatch.html';
    if (target === 'device_alarm' || target === 'alarm') return refId ? '/device/alarms.html?id=' + refId : '/device/alarms.html';
    if (target === 'wbgt') return '/wbgt/';
    if (target === 'inventory') return '/inventory/';
    if (target === 'approval') return '/forms/';
    if (target === 'message') return '/rms/index.html';
    if (target === 'emergency') return '/rms/dispatch.html';
    return '';
}

async function baseUrl() {
    let base = envGet(rmsLocal, 'PUBLIC_BASE_URL', '') || process.env.NOTIFY_BASE_URL || '';
    base = String(base || '').trim().replace(/\/+$/, '');
    if (!base) base = 'http://127.0.0.1:' + (process.env.PORT || 12000);
    if (!/^[a-z][a-z0-9+.-]*:/i.test(base)) base = 'http://' + base;
    return base;
}

async function urlFor(event) {
    const p = pathFor(event);
    if (!p) return '';
    const base = await baseUrl();
    return base + (p.charAt(0) === '/' ? p : '/' + p);
}

/** 把链接追加到文本末尾，并把裁剪空间留给链接，避免链接被 2000 字上限截断。 */
function attach(message, linkUrl) {
    const url = String(linkUrl || '').trim();
    if (!url) return message;
    const base = String(message.text || message.message || '').trim();
    const room = Math.max(0, 2000 - url.length - 1);
    const body = base ? (base.length > room ? base.slice(0, room) + '\n' + url : base + '\n' + url) : url;
    return Object.assign({}, message, { link: url, text: body.slice(0, 2000) });
}

module.exports = { pathFor, baseUrl, urlFor, attach };
