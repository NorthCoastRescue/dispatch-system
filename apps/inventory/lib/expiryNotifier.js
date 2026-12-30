/**
 * 库存到期提醒：按系统设置 inventory.expiry_notify / expiry_repeat_hours 定时巡检，
 * 复用统一通知核心（inventory.stock.expiring / inventory.stock.expired）。
 * 关闭提醒只影响通知，库存状态照常计算。
 */
'use strict';

const path = require('path');
const { getOrgPool } = require('../../_shared/orgDb');
const permissions = require('../../_shared/permissions');
const systemSettings = require('../../_shared/systemSettings');
const store = require('./store');

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;
const FIRST_DELAY_MS = 10 * 1000;
let timer = null;
let firstTimer = null;
let running = false;
let notifyIo = null;
let notifier = null;

function daysLeft(expiryDate, now) {
    const d = new Date(String(expiryDate || '').slice(0, 10) + 'T00:00:00');
    if (Number.isNaN(d.getTime())) return null;
    const base = now || new Date();
    const today = new Date(base.getFullYear(), base.getMonth(), base.getDate());
    return Math.round((d.getTime() - today.getTime()) / 86400000);
}

function eventKeyFor(days) {
    return days != null && days < 0 ? 'inventory.stock.expired' : 'inventory.stock.expiring';
}

function dedupeKeyFor(row, days, repeatHours, nowMs) {
    const hours = Number(repeatHours) > 0 ? Number(repeatHours) : 0;
    const period = hours > 0 ? String(Math.floor((nowMs || Date.now()) / (hours * 3600000))) : 'once';
    return ['inventory-expiry', row.id, eventKeyFor(days), String(row.expiry_date || ''), period].join(':');
}

function getNotifier(db) {
    if (notifier) return notifier;
    const { createNotifier } = require('../../_shared/notify');
    const { createInternalAdapter } = require('../../_shared/notify/adapters/internal');
    const { createWecomAdapter } = require('../../_shared/notify/adapters/wecom');
    const { createWebhookAdapter } = require('../../_shared/notify/adapters/webhook');
    const { createSmtpAdapter } = require('../../_shared/notify/adapters/smtp');
    const { lookupPhoneByUserId, sendTextToAll } = require('../../rms/lib/wecom');
    const notificationStore = require('../../rms/lib/notifications');
    const channelConfig = async () => {
        const settings = await systemSettings.loadSettings();
        return (settings && settings.rms) || {};
    };
    notifier = createNotifier({
        db,
        adapters: {
            internal: createInternalAdapter({
                db,
                notificationStore,
                io: notifyIo,
                hrefFor: (userId) => (permissions.hasPermission({ id: Number(userId) }, 'inventory.view') ? '/inventory/' : '')
            }),
            wecom: createWecomAdapter({
                db,
                lookupPhone: lookupPhoneByUserId,
                sendText: (text, phones) => sendTextToAll(text, path.join(__dirname, '..', '..', 'rms'), { mentionMobiles: phones })
            }),
            webhook: createWebhookAdapter({
                getConfig: async () => {
                    const rms = await channelConfig();
                    return { url: rms.webhook_url, secret: rms.webhook_secret };
                }
            }),
            smtp: createSmtpAdapter({
                getConfig: async () => {
                    const rms = await channelConfig();
                    return {
                        host: rms.smtp_host, port: rms.smtp_port, secure: rms.smtp_secure,
                        user: rms.smtp_user, password: rms.smtp_password, from: rms.smtp_from
                    };
                }
            })
        },
        logger: console
    });
    return notifier;
}

async function recipientsFor(db, org) {
    const [users] = await db.query('SELECT id, username, role FROM users WHERE COALESCE(disabled,0)=0 LIMIT 2000');
    return (users || []).filter((u) => permissions.isSuperAdmin(u)
        || (org.branchId && permissions.hasPermissionIn(
            u, 'inventory.view', Number(org.branchId) || 0,
            Number(org.agencyId) || 0, Number(org.siteId) || 0
        ))).map((u) => Number(u.id)).filter((id) => id > 0);
}

async function tick(db, opts) {
    if (!db || running) return { checked: 0, skipped: 'busy' };
    running = true;
    try {
        const settings = await store.expirySettings();
        if (!settings.notify) return { checked: 0, skipped: 'notify_disabled' };
        const warn = Math.max(0, Number(settings.warn) || 0);
        const [rows] = await db.query(
            `SELECT s.id, s.name, s.unit, s.actual_qty, s.required_qty, s.holder_type, s.holder_id,
                    DATE_FORMAT(s.expiry_date, '%Y-%m-%d') AS expiry_date
               FROM inv_stock s
              WHERE s.expiry_date IS NOT NULL
                AND s.expiry_date <= DATE_ADD(CURDATE(), INTERVAL ? DAY)
              ORDER BY s.expiry_date ASC, s.id ASC`,
            [warn]
        );
        const now = (opts && opts.now) || new Date();
        const nowMs = now.getTime();
        const notifierInstance = (opts && opts.notifier) || getNotifier(db);
        let checked = 0;
        let published = 0;
        for (const row of rows || []) {
            const days = daysLeft(row.expiry_date, now);
            if (days == null) continue;
            checked += 1;
            const org = await store.orgOfHolder(db, row.holder_type, row.holder_id);
            const targets = await recipientsFor(db, org);
            if (!targets.length) continue;
            const expired = days < 0;
            const summary = expired
                ? `${row.name} 已过期 ${Math.abs(days)} 天（有效期 ${row.expiry_date}）`
                : `${row.name} 将于 ${row.expiry_date} 到期（剩余 ${days} 天）`;
            const res = await notifierInstance.publish({
                eventKey: eventKeyFor(days),
                module: 'inventory',
                summary,
                severity: 'warning',
                level: expired ? 'error' : 'warning',
                dedupeKey: dedupeKeyFor(row, days, settings.repeatHours, nowMs),
                subjectType: 'inventory_stock',
                subjectId: row.id,
                org: {
                    branchId: Number(org.branchId) || 0,
                    siteId: Number(org.siteId) || 0,
                    agencyId: Number(org.agencyId) || 0
                },
                targetUserIds: targets,
                skipScope: true,
                occurredAt: now,
                permissionCode: 'inventory.view',
                payload: {
                    itemName: row.name,
                    anomalyType: expired ? 'expired' : 'expiring',
                    expiryDate: row.expiry_date,
                    daysLeft: days,
                    currentQty: Number(row.actual_qty) || 0,
                    targetQty: Number(row.required_qty) || 0,
                    message: summary
                }
            }, {});
            if (!res || (res.deliveries && res.deliveries > 0)) published += 1;
        }
        return { checked, published };
    } finally {
        running = false;
    }
}

function start(io) {
    if (timer) return;
    notifyIo = io || null;
    notifier = null;
    const db = getOrgPool();
    const interval = Math.max(60000, Number(process.env.INVENTORY_EXPIRY_CHECK_MS) || DEFAULT_INTERVAL_MS);
    timer = setInterval(() => {
        tick(db).catch((err) => console.warn('[inventory-expiry] tick:', err && err.message ? err.message : err));
    }, interval);
    if (timer.unref) timer.unref();
    firstTimer = setTimeout(() => {
        tick(db).catch((err) => console.warn('[inventory-expiry] tick:', err && err.message ? err.message : err));
    }, FIRST_DELAY_MS);
    if (firstTimer.unref) firstTimer.unref();
}

function stop() {
    if (timer) clearInterval(timer);
    if (firstTimer) clearTimeout(firstTimer);
    timer = null;
    firstTimer = null;
    notifier = null;
    notifyIo = null;
}

module.exports = {
    start,
    stop,
    tick,
    _private: { daysLeft, eventKeyFor, dedupeKeyFor, recipientsFor }
};
