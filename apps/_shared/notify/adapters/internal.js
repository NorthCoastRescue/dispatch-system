/**
 * 平台内通知适配器：复用 user_notifications + Socket。
 */
'use strict';

const { displayCategory, categoryLabelOfKind } = require('../message');

function createInternalAdapter(opts) {
    const o = opts || {};
    const db = o.db;
    const store = o.notificationStore;
    const io = o.io || null;
    const hrefFor = typeof o.hrefFor === 'function' ? o.hrefFor : () => '';

    return {
        code: 'internal',
        kind: 'internal',
        async send(delivery, ctx) {
            const message = (ctx && ctx.message) || {};
            const userId = Number(delivery.userId);
            if (!userId) return { ok: true, skipped: true, reason: 'no_user' };
            const [item] = await store.create(db, [{
                userId,
                kind: message.kind || 'system',
                level: message.level || 'info',
                category: displayCategory(message.kind),
                title: message.title || '',
                message: message.message || '',
                eventId: ctx && ctx.eventId,
                refType: ctx && ctx.refType,
                refId: ctx && ctx.refId,
                dedupeKey: ctx && ctx.dedupeKey,
                actorUserId: ctx && ctx.actorUserId
            }]);
            if (!item || !item.inserted) return { ok: true, skipped: true, reason: 'duplicate' };
            if (io) {
                io.to('user:' + userId).emit('notification', {
                    id: item.id,
                    kind: message.kind || 'system',
                    level: message.level || 'info',
                    category: displayCategory(message.kind),
                    categoryLabel: categoryLabelOfKind(message.kind),
                    title: message.title || '',
                    message: message.message || '',
                    eventId: ctx && ctx.eventId != null ? Number(ctx.eventId) : null,
                    href: hrefFor(userId, ctx || {}),
                    read: false,
                    at: new Date().toISOString()
                });
                try {
                    const unread = await store.unreadCount(db, userId);
                    io.to('user:' + userId).emit('notification_unread', { unread });
                } catch (_) { /* ignore */ }
            }
            return { ok: true, providerMsgId: String(item.id) };
        },
        classifyError(err) {
            return { retryable: false, code: (err && err.code) || 'internal_failed', message: String((err && err.message) || '站内通知写入失败') };
        }
    };
}

module.exports = { createInternalAdapter };
