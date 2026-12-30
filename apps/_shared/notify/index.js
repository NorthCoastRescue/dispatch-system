/**
 * 统一通知入口（P1 核心）。
 *
 * 流程：事件标准化 → 事件幂等落库 → 规则匹配 → 接收对象计算 → 建投递任务 → 异步投递。
 * 约束：publish() 永不向业务抛错；外部渠道仅在显式规则命中时才会产生投递。
 */
'use strict';

const store = require('./store');
const events = require('./event');
const messageModel = require('./message');
const rules = require('./rules');
const audience = require('./audience');
const template = require('./template');
const notifyLink = require('./link');
const { createDispatcher } = require('./dispatcher');

function parseQuietHours(raw) {
    let v = raw;
    if (typeof v === 'string') {
        try { v = JSON.parse(v); } catch { v = null; }
    }
    return v && typeof v === 'object' ? v : null;
}

function inQuietHours(raw, now) {
    const q = parseQuietHours(raw);
    if (!q || !q.start || !q.end) return false;
    const toMin = (s) => {
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(s));
        return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
    };
    const start = toMin(q.start);
    const end = toMin(q.end);
    if (start < 0 || end < 0) return false;
    const cur = now.getHours() * 60 + now.getMinutes();
    return start <= end ? (cur >= start && cur < end) : (cur >= start || cur < end);
}

function createNotifier(opts) {
    const o = opts || {};
    if (!o.db) throw new Error('createNotifier 需要 db');
    const db = o.db;
    const logger = o.logger || console;
    const adapters = o.adapters || {};
    const storeImpl = o.store || store;
    const dispatcher = o.dispatcher || createDispatcher({
        db,
        store: storeImpl,
        adapters,
        maxAttempts: o.maxAttempts,
        backoffMs: o.backoffMs,
        wait: o.wait,
        timeoutMs: o.timeoutMs,
        logger
    });

    async function publish(input, ctx) {
        try {
            const internalOnly = !!(input && input.internalOnly);
            const normalized = events.normalize(input);
            if (!normalized.ok) {
                logger.warn('[notify] 事件无效:', normalized.error);
                return { ok: false, error: normalized.error };
            }
            const ev = normalized.event;
            const saved = await storeImpl.insertEvent(db, ev);
            if (!saved.inserted) {
                return { ok: true, duplicate: true, eventId: saved.id, deliveries: 0 };
            }

            // 统一消息模型：未登记的标准业务动作拒绝投递，避免各模块绕过标准标题
            const built = messageModel.build(ev);
            if (!built.ok) {
                await storeImpl.setEventMatch(db, saved.id, 'unmatched', null);
                // 已落库为 match_status='unmatched'，可在通知设置页查询；这里再输出可定位的上下文
                const detail = 'eventKey=' + ev.eventKey + ' module=' + ev.module
                    + ' subject=' + (ev.subjectId == null ? '-' : ev.subjectId)
                    + ' occurredAt=' + ev.occurredAt.toISOString();
                if (ev.severity === 'critical' || ev.eventKey.indexOf('emergency') !== -1) {
                    logger.error('[notify] 紧急类通知动作未登记，已拒绝并记录待处理:', detail);
                } else {
                    logger.warn('[notify] 未登记的标准业务动作，已拒绝投递:', detail);
                }
                return { ok: true, eventId: saved.id, matchStatus: 'unmatched', deliveries: 0, error: built.error };
            }
            const msg = built.message;

            const ruleRows = await storeImpl.listRules(db, ev.module);
            const rule = rules.pickRule(ruleRows, ev);
            const plan = rules.planFor(ev, rule);
            // 业务已显式直达渠道（单呼/广播）时，只记站内，避免规则再次外发造成重复投递
            if (internalOnly) {
                plan.internal = true;
                plan.external = false;
                plan.channels = [];
            }
            await storeImpl.setEventMatch(db, saved.id, plan.status, plan.ruleId);

            // 渠道各自独立：只要站内或任一外部渠道开启就继续；全关才算未命中
            if (!plan.internal && !plan.external) {
                const detail = 'eventKey=' + ev.eventKey + ' rule=' + (plan.ruleId == null ? '-' : plan.ruleId);
                if (ev.severity === 'critical' || ev.eventKey.indexOf('emergency') !== -1) {
                    logger.error('[notify] 紧急通知的规则未启用任何渠道，已记录未投递:', detail);
                } else {
                    logger.warn('[notify] 规则未启用任何渠道，已记录未投递:', detail);
                }
                return { ok: true, eventId: saved.id, matchStatus: plan.status, matched: plan.status === 'matched', deliveries: 0 };
            }

            const resolved = await audience.resolveAudience(db, ev, {
                permissionCode: (plan.recipientRule && plan.recipientRule.permission) || ev.permissionCode || undefined,
                recipientRule: plan.recipientRule,
                skipScope: ev.skipScope,
                api: o.audienceApi
            });
            // 接收对象为空属于需关注异常：不静默（普通记 warn，紧急记 error）
            if (!resolved.recipients.length) {
                const where = 'eventKey=' + ev.eventKey + ' module=' + ev.module
                    + ' subject=' + (ev.subjectId == null ? '-' : ev.subjectId)
                    + ' excluded=' + (resolved.excluded ? resolved.excluded.length : 0);
                if (ev.severity === 'critical' || ev.eventKey.indexOf('emergency') !== -1) {
                    logger.error('[notify] 紧急通知无可用接收对象:', where);
                } else {
                    logger.warn('[notify] 通知无可用接收对象:', where);
                }
            }

            // 详情跳转与 user_notifications.event_id 必须指向业务事件，而不是本通知事件行的自增ID
            const businessEventId = ev.subjectType === 'event' && ev.subjectId ? Number(ev.subjectId) : null;
            const baseCtx = Object.assign({}, ctx || {}, {
                eventId: businessEventId,
                dedupeKey: ev.dedupeKey,
                actorUserId: ev.actor.userId,
                refType: ev.subjectType || null,
                refId: ev.subjectId,
                detailAction: msg.detailAction || null
            });

            let created = 0;
            let channelEnabled = null;
            if (typeof storeImpl.listChannels === 'function') {
                const channelRows = await storeImpl.listChannels(db).catch(() => []);
                channelEnabled = new Map(channelRows.map((c) => [String(c.code), Number(c.enabled) === 1]));
            }
            const channels = [];
            if (plan.internal) channels.push('internal');
            if (plan.external) {
                plan.channels.forEach((code) => {
                    if (channels.indexOf(code) !== -1) return;
                    if (channelEnabled && channelEnabled.has(code) && !channelEnabled.get(code)) return;
                    channels.push(code);
                });
            }
            let linkUrl = '';
            if (channels.some((code) => code !== 'internal')) {
                linkUrl = await notifyLink.urlFor(Object.assign({}, ev, {
                    eventId: businessEventId,
                    refId: baseCtx.refId,
                    detailAction: baseCtx.detailAction
                })).catch(() => '');
            }
            // 端点渠道（Webhook）：一次事件只发一条，不按人拆分
            if (channels.indexOf('webhook') !== -1) {
                const wh = await storeImpl.ensureDelivery(db, {
                    eventId: saved.id,
                    ruleId: plan.ruleId,
                    channelCode: 'webhook',
                    recipientType: 'endpoint',
                    recipientId: 'webhook',
                    userId: null,
                    detail: { reason: 'endpoint' }
                });
                if (wh.inserted) {
                    created += 1;
                    const whTpl = typeof storeImpl.getTemplate === 'function'
                        ? await storeImpl.getTemplate(db, plan.templateCode || ev.eventKey, 'webhook').catch(() => null)
                        : null;
                    const whMessage = notifyLink.attach(template.build(ev, whTpl || o.templateRow || null, msg), linkUrl);
                    dispatcher.enqueue({
                        id: wh.id,
                        eventId: saved.id,
                        channelCode: 'webhook',
                        recipientType: 'endpoint',
                        recipientId: 'webhook',
                        userId: null,
                        attempt_count: 0,
                        detail: { reason: 'endpoint' }
                    }, Object.assign({}, baseCtx, { message: whMessage, event: ev })).catch(() => {});
                }
            }
            for (const recipient of resolved.recipients) {
                for (const channelCode of channels) {
                    if (channelCode === 'webhook') continue;
                    if (channelCode === 'wecom' && !recipient.phone) continue;
                    if (channelCode === 'smtp' && !recipient.email) continue;
                    const pref = typeof storeImpl.getPreference === 'function'
                        ? await storeImpl.getPreference(db, recipient.userId, channelCode, ev.module).catch(() => null)
                        : null;
                    const silenced = ev.severity !== 'critical' && pref
                        && (Number(pref.enabled) === 0 || inQuietHours(pref.quiet_hours, new Date()));
                    const d = await storeImpl.ensureDelivery(db, {
                        eventId: saved.id,
                        ruleId: plan.ruleId,
                        channelCode,
                        recipientType: 'user',
                        recipientId: String(recipient.userId),
                        userId: recipient.userId,
                        detail: { reason: recipient.reason, username: recipient.username || null }
                    });
                    if (!d.inserted) continue;
                    created += 1;
                    if (silenced) {
                        await storeImpl.updateDelivery(db, d.id, {
                            status: 'skipped',
                            last_error: Number(pref.enabled) === 0 ? 'preference_disabled' : 'quiet_hours'
                        });
                        continue;
                    }
                    const tpl = typeof storeImpl.getTemplate === 'function'
                        ? await storeImpl.getTemplate(db, plan.templateCode || ev.eventKey, channelCode).catch(() => null)
                        : null;
                    let message = template.build(ev, tpl || o.templateRow || null, msg);
                    if (channelCode !== 'internal') message = notifyLink.attach(message, linkUrl);
                    dispatcher.enqueue({
                        id: d.id,
                        eventId: saved.id,
                        channelCode,
                        recipientType: 'user',
                        recipientId: String(recipient.userId),
                        userId: recipient.userId,
                        email: recipient.email || '',
                        attempt_count: 0,
                        detail: { reason: recipient.reason }
                    }, Object.assign({}, baseCtx, { message, event: ev })).catch(() => {});
                }
            }

            return {
                ok: true,
                eventId: saved.id,
                matchStatus: plan.status,
                matched: plan.status === 'matched',
                deliveries: created,
                excluded: resolved.excluded
            };
        } catch (err) {
            logger.warn('[notify] publish 失败:', err && err.message ? err.message : err);
            return { ok: false, error: 'notify_failed' };
        }
    }

    return { publish, dispatcher };
}

module.exports = { createNotifier };
