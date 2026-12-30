/**
 * P1 通知核心（事件/规则/接收对象/投递/重试/幂等）单测。
 * 不连接数据库：store 与 adapter 使用内存实现，接收对象 SQL 由 fake db 返回候选集。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const events = require('../../../apps/_shared/notify/event');
const rules = require('../../../apps/_shared/notify/rules');
const audience = require('../../../apps/_shared/notify/audience');
const { createDispatcher } = require('../../../apps/_shared/notify/dispatcher');
const { createNotifier } = require('../../../apps/_shared/notify');

const ORG = { branchId: 2, siteId: 0, agencyId: 7 };
const BASE_EVENT = {
    eventKey: 'dispatch.event.created',
    module: 'dispatch',
    org: ORG,
    summary: '新事件：测试',
    dedupeKey: 'dispatch:event:1'
};

function fakeStore(ruleRows) {
    let evId = 0;
    let dId = 0;
    const eventsById = new Map();
    const deliveries = new Map();
    const attempts = [];
    const updates = [];
    return {
        eventsById, deliveries, attempts, updates,
        async insertEvent(db, ev) {
            for (const item of eventsById.values()) {
                if (item.ev.dedupeKey === ev.dedupeKey) return { id: item.id, inserted: false };
            }
            evId += 1;
            eventsById.set(evId, { id: evId, ev, matchStatus: 'pending' });
            return { id: evId, inserted: true };
        },
        async listRules() { return ruleRows || []; },
        async setEventMatch(db, id, status) {
            const item = eventsById.get(Number(id));
            if (item) item.matchStatus = status;
        },
        async ensureDelivery(db, d) {
            const key = [d.eventId, d.channelCode, d.recipientType, d.recipientId].join('|');
            if (deliveries.has(key)) return { id: deliveries.get(key).id, inserted: false };
            dId += 1;
            deliveries.set(key, { id: dId, ...d, status: 'pending', attempt_count: 0 });
            return { id: dId, inserted: true };
        },
        async updateDelivery(db, id, patch) {
            updates.push({ id, patch });
            for (const d of deliveries.values()) if (d.id === Number(id)) Object.assign(d, patch);
        },
        async insertAttempt(db, a) { attempts.push(a); },
        async getDelivery(db, id) {
            for (const d of deliveries.values()) if (d.id === Number(id)) return d;
            return null;
        }
    };
}

function fakeDb(candidates) {
    return {
        async query(sql) {
            if (/FROM users u/.test(sql)) return [candidates];
            return [[]];
        }
    };
}

function audienceApi() {
    return {
        hasPermission: (user, code) => code === 'dispatch.view' && [1, 2].indexOf(Number(user.id)) !== -1,
        isSuperAdmin: () => false,
        allowedScopes: () => ({}),
        scopeAllows: () => true
    };
}

const CANDIDATES = [
    { id: 1, username: '甲', role: 'member', disabled: 0, member_id: 11, member_status: 'active', phone: '13800000000', branch_id: 2, site_id: 0, agency_id: 7 },
    { id: 2, username: '乙', role: 'member', disabled: 0, member_id: 12, member_status: 'active', phone: '', branch_id: 2, site_id: 0, agency_id: 7 },
    { id: 3, username: '丙', role: 'member', disabled: 0, member_id: 13, member_status: 'active', phone: '13800000001', branch_id: 2, site_id: 0, agency_id: 7 },
    { id: 4, username: '丁', role: 'member', disabled: 0, member_id: 14, member_status: 'inactive', phone: '13800000002', branch_id: 2, site_id: 0, agency_id: 7 },
    { id: 5, username: '系统', role: 'admin', disabled: 0, member_id: null, member_status: null, phone: '13800000003', branch_id: 2, site_id: 0, agency_id: 7 }
];

test('事件标准化：必填校验与默认值', () => {
    assert.strictEqual(events.normalize({}).ok, false);
    assert.strictEqual(events.normalize({ ...BASE_EVENT, dedupeKey: '' }).ok, false);
    const ok = events.normalize({ ...BASE_EVENT, severity: 'unknown' });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.event.severity, 'info');
    assert.deepStrictEqual(ok.event.org, ORG);
    assert.ok(ok.event.occurredAt instanceof Date);

    assert.strictEqual(events.normalize({ ...BASE_EVENT, level: 'warning' }).event.level, 'warning');
    assert.strictEqual(events.normalize({ ...BASE_EVENT, level: 'bogus' }).event.level, '');
});

test('规则匹配：通配、优先级、严重级别，未命中不产生外部渠道', () => {
    const rows = [
        { id: 1, module: 'dispatch', event_key: 'dispatch.event.*', severity_min: 'info', internal_enabled: 1, external_enabled: 1, channel_codes: '["wecom"]', priority: 10, enabled: 1, quiet_hours_respect: 0 },
        { id: 2, module: 'dispatch', event_key: 'dispatch.event.created', severity_min: 'warning', internal_enabled: 1, external_enabled: 1, channel_codes: '["wecom"]', priority: 99, enabled: 1 }
    ];
    const ev = events.normalize(BASE_EVENT).event;
    const picked = rules.pickRule(rows, ev);
    assert.strictEqual(picked.id, 1, 'warning 级规则不应命中 info 事件');
    const plan = rules.planFor(ev, picked);
    assert.strictEqual(plan.status, 'matched');
    assert.strictEqual(plan.external, true);

    const unmatched = rules.planFor(ev, null);
    assert.strictEqual(unmatched.status, 'unmatched');
    assert.strictEqual(unmatched.internal, true);
    assert.strictEqual(unmatched.external, false);

    assert.strictEqual(rules.wildcardMatch('dispatch.*', 'dispatch.event.created'), true);
    assert.strictEqual(rules.wildcardMatch('dispatch.event.created', 'dispatch.event.created'), true);
    assert.strictEqual(rules.wildcardMatch('dispatch.event.created', 'dispatch.event.reopened'), false);
});

test('接收对象：停用/离职/无权限/越范围/系统账号被排除，include/exclude 生效', async () => {
    const ev = { org: ORG, eventKey: 'dispatch.event.created', module: 'dispatch', severity: 'info' };
    const result = audience.filterCandidates(CANDIDATES, ev, { api: audienceApi() });
    assert.deepStrictEqual(result.recipients.map((r) => r.userId).sort(), [1, 2]);
    const reasons = result.excluded.reduce((m, x) => { m[x.reason] = (m[x.reason] || 0) + 1; return m; }, {});
    assert.strictEqual(reasons.no_permission, 1);
    assert.strictEqual(reasons.member_inactive, 2, '离职成员与无成员档案的系统账号都应排除');

    const limited = audience.filterCandidates(CANDIDATES, ev, {
        api: audienceApi(),
        recipientRule: { include: ['user:2'], exclude: ['user:1'] }
    });
    assert.deepStrictEqual(limited.recipients.map((r) => r.userId), [2]);

    const noOrg = await audience.resolveAudience(fakeDb(CANDIDATES), { org: { branchId: 0 } }, { api: audienceApi() });
    assert.deepStrictEqual(noOrg.recipients, []);
    assert.strictEqual(noOrg.excluded[0].reason, 'no_org_scope');
});

test('定向接收人：无成员档案的系统账号仅在 skipScope 下放行', () => {
    const api = {
        hasPermission: (u, c) => c === 'dispatch.view',
        isSuperAdmin: () => false,
        allowedScopes: () => ({}),
        scopeAllows: () => false
    };
    const rows = [{ id: 99, username: 'sys', role: 'admin', disabled: 0, member_id: null, member_status: null }];
    assert.strictEqual(audience.filterCandidates(rows, { org: { branchId: 1 } }, { api }).recipients.length, 0);
    const pre = audience.filterCandidates(rows, { org: {} }, { api, skipScope: true });
    assert.deepStrictEqual(pre.recipients.map((r) => r.userId), [99]);
});

test('投递重试：可重试错误逐次留 attempt，成功后保留历史失败', async () => {
    const store = fakeStore([]);
    let calls = 0;
    const adapter = {
        send: async () => {
            calls += 1;
            if (calls < 3) {
                const err = new Error('网络抖动');
                err.code = 'network';
                throw err;
            }
            return { ok: true, requestId: 'req-1' };
        },
        classifyError: (err) => ({ retryable: true, code: err.code, message: err.message })
    };
    const dispatcher = createDispatcher({ store, adapters: { internal: adapter }, wait: async () => {}, backoffMs: [1, 1, 1] });
    const seeded = await store.ensureDelivery(null, { eventId: 1, channelCode: 'internal', recipientType: 'user', recipientId: 'u1', userId: 1 });
    await dispatcher.enqueue({ id: seeded.id, channelCode: 'internal', attempt_count: 0 });
    const delivery = store.deliveries.get('1|internal|user|u1');
    assert.strictEqual(delivery.status, 'delivered');
    assert.strictEqual(delivery.attempt_count, 3);
    assert.strictEqual(store.attempts.length, 3);
    assert.deepStrictEqual(store.attempts.map((a) => a.result), ['retryable_error', 'retryable_error', 'success']);
});

test('投递重试：不可重试错误直接 failed，仅一条 attempt；缺适配器标记 skipped', async () => {
    const store = fakeStore([]);
    const adapter = {
        send: async () => { const e = new Error('配置错误'); e.code = 'config'; throw e; },
        classifyError: (err) => ({ retryable: false, code: err.code, message: err.message })
    };
    const dispatcher = createDispatcher({ store, adapters: { internal: adapter }, wait: async () => {} });
    const seeded = await store.ensureDelivery(null, { eventId: 1, channelCode: 'internal', recipientType: 'user', recipientId: 'u2', userId: 2 });
    await dispatcher.enqueue({ id: seeded.id, channelCode: 'internal', attempt_count: 0 });
    const delivery = store.deliveries.get('1|internal|user|u2');
    assert.strictEqual(delivery.status, 'failed');
    assert.strictEqual(store.attempts.length, 1);
    assert.strictEqual(store.attempts[0].result, 'final_error');

    const store2 = fakeStore([]);
    const d2 = createDispatcher({ store: store2, adapters: {} });
    const seeded2 = await store2.ensureDelivery(null, { eventId: 1, channelCode: 'wecom', recipientType: 'user', recipientId: 'u3', userId: 3 });
    const res = await d2.enqueue({ id: seeded2.id, channelCode: 'wecom', attempt_count: 0 });
    assert.strictEqual(res.status, 'skipped');
    assert.strictEqual(store2.deliveries.get('1|wecom|user|u3').status, 'skipped');
});

test('publish：未命中规则只发站内，幂等重复不新增投递', async () => {
    const store = fakeStore([]);
    const sent = [];
    const notifier = createNotifier({
        db: fakeDb(CANDIDATES),
        store,
        audienceApi: audienceApi(),
        adapters: {
            internal: { send: async (d) => { sent.push(d.channelCode + ':' + d.userId); return { ok: true }; } }
        }
    });
    const first = await notifier.publish({ ...BASE_EVENT });
    await notifier.dispatcher.drain();
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.matchStatus, 'unmatched');
    assert.strictEqual(first.deliveries, 2);
    assert.deepStrictEqual(sent.sort(), ['internal:1', 'internal:2']);

    const second = await notifier.publish({ ...BASE_EVENT });
    assert.strictEqual(second.duplicate, true);
    assert.strictEqual(second.deliveries, 0);
    assert.strictEqual(store.deliveries.size, 2);
});

test('publish：未登记的标准业务动作被拒绝，不产生投递', async () => {
    const store = fakeStore([]);
    const notifier = createNotifier({
        db: fakeDb(CANDIDATES),
        store,
        audienceApi: audienceApi(),
        adapters: { internal: { send: async () => ({ ok: true }) } }
    });
    const res = await notifier.publish({ ...BASE_EVENT, eventKey: 'foo.unknown', dedupeKey: 'dispatch:unknown:1' });
    assert.strictEqual(res.error, 'unknown_action');
    assert.strictEqual(res.deliveries, 0);
    assert.strictEqual(store.deliveries.size, 0);
});

test('publish：上下文 eventId 使用业务事件ID，非事件通知为 null', async () => {
    const store = fakeStore([]);
    const seen = [];
    const notifier = createNotifier({
        db: fakeDb(CANDIDATES),
        store,
        audienceApi: audienceApi(),
        adapters: { internal: { send: async (d, ctx) => { seen.push(ctx.eventId); return { ok: true }; } } }
    });
    await notifier.publish({ ...BASE_EVENT, subjectType: 'event', subjectId: 321, dedupeKey: 'dispatch:event:321' });
    await notifier.dispatcher.drain();
    assert.deepStrictEqual(seen, [321, 321]);

    seen.length = 0;
    await notifier.publish({
        ...BASE_EVENT,
        eventKey: 'dispatch.message.broadcast',
        summary: '广播',
        dedupeKey: 'dispatch:broadcast:1'
    });
    await notifier.dispatcher.drain();
    assert.deepStrictEqual(seen, [null, null]);
});

test('publish：internalOnly 时强制只发站内，规则中的外部渠道不再重复投递', async () => {
    const store = fakeStore([{
        id: 12, module: 'dispatch', event_key: 'dispatch.message.*', severity_min: 'info',
        internal_enabled: 1, external_enabled: 1, channel_codes: '["wecom"]',
        priority: 100, enabled: 1, quiet_hours_respect: 0
    }]);
    const sent = [];
    const notifier = createNotifier({
        db: fakeDb(CANDIDATES),
        store,
        audienceApi: audienceApi(),
        adapters: {
            internal: { send: async (d) => { sent.push('internal:' + d.userId); return { ok: true }; } },
            wecom: { send: async (d) => { sent.push('wecom:' + d.userId); return { ok: true }; } }
        }
    });
    const res = await notifier.publish({
        ...BASE_EVENT,
        eventKey: 'dispatch.message.broadcast',
        summary: '广播',
        dedupeKey: 'dispatch:broadcast:internal-only',
        internalOnly: true
    });
    await notifier.dispatcher.drain();
    assert.strictEqual(res.matchStatus, 'matched');
    assert.strictEqual(res.deliveries, 2);
    assert.deepStrictEqual(sent.sort(), ['internal:1', 'internal:2']);
});

test('定向接收人：skipScope 不再用空组织重复判范围，但仍校验权限；未标记则按范围排除', async () => {
    const scopedApi = {
        hasPermission: (user, code) => code === 'dispatch.view' && [1, 2].indexOf(Number(user.id)) !== -1,
        isSuperAdmin: () => false,
        allowedScopes: () => ({}),
        scopeAllows: () => false
    };
    const store = fakeStore([]);
    const sent = [];
    const notifier = createNotifier({
        db: fakeDb(CANDIDATES),
        store,
        audienceApi: scopedApi,
        adapters: { internal: { send: async (d) => { sent.push(Number(d.userId)); return { ok: true }; } } }
    });
    const res = await notifier.publish({
        ...BASE_EVENT, dedupeKey: 'skipscope:1', targetUserIds: [1, 2], skipScope: true
    });
    await notifier.dispatcher.drain();
    assert.strictEqual(res.deliveries, 2);
    assert.deepStrictEqual(sent.sort(), [1, 2]);

    sent.length = 0;
    const res2 = await notifier.publish({
        ...BASE_EVENT, eventKey: 'dispatch.event.updated', summary: '更新',
        dedupeKey: 'skipscope:2', targetUserIds: [1, 2]
    });
    await notifier.dispatcher.drain();
    assert.strictEqual(res2.deliveries, 0);
    assert.strictEqual(res2.excluded[0].reason, 'out_of_scope');
});

test('投递跳过（渠道未配置）记录原因，不静默', async () => {
    const store = fakeStore([]);
    const adapter = { send: async () => ({ ok: true, skipped: true, reason: 'no_webhook_url' }) };
    const dispatcher = createDispatcher({ store, adapters: { webhook: adapter }, wait: async () => {} });
    const seeded = await store.ensureDelivery(null, {
        eventId: 1, channelCode: 'webhook', recipientType: 'endpoint', recipientId: 'webhook', userId: null
    });
    await dispatcher.enqueue({ id: seeded.id, channelCode: 'webhook', attempt_count: 0 });
    const d = store.deliveries.get('1|webhook|endpoint|webhook');
    assert.strictEqual(d.status, 'skipped');
    assert.strictEqual(d.last_error, 'no_webhook_url');
    assert.strictEqual(store.attempts[0].result, 'skipped');
    assert.strictEqual(store.attempts[0].errorCode, 'no_webhook_url');
});

test('publish：Webhook 只发一条端点投递，SMTP 只发有邮箱的人', async () => {
    const store = fakeStore([{
        id: 11, module: 'dispatch', event_key: 'dispatch.event.*', severity_min: 'info',
        internal_enabled: 0, external_enabled: 1, channel_codes: '["webhook","smtp"]',
        priority: 100, enabled: 1, quiet_hours_respect: 0, recipient_rule: null
    }]);
    const candidates = [
        { id: 1, username: '甲', role: 'member', disabled: 0, member_id: 11, member_status: 'active', phone: '', email: 'a@example.com', branch_id: 2, site_id: 0, agency_id: 7 },
        { id: 2, username: '乙', role: 'member', disabled: 0, member_id: 12, member_status: 'active', phone: '', email: '', branch_id: 2, site_id: 0, agency_id: 7 }
    ];
    const sent = [];
    const notifier = createNotifier({
        db: fakeDb(candidates),
        store,
        audienceApi: audienceApi(),
        adapters: {
            webhook: { send: async (d) => { sent.push('webhook:' + d.recipientType); return { ok: true }; } },
            smtp: { send: async (d) => { sent.push('smtp:' + d.userId + ':' + d.email); return { ok: true }; } }
        }
    });
    const res = await notifier.publish({ ...BASE_EVENT, dedupeKey: 'dispatch:event:3' });
    await notifier.dispatcher.drain();
    assert.strictEqual(res.matchStatus, 'matched');
    assert.strictEqual(res.deliveries, 2, 'webhook 1 条 + 甲 smtp 1 条');
    assert.deepStrictEqual(sent.sort(), ['smtp:1:a@example.com', 'webhook:endpoint']);
});

test('publish：命中外部规则时按渠道建投递，无手机号不发企业微信', async () => {
    const store = fakeStore([{
        id: 10, module: 'dispatch', event_key: 'dispatch.event.*', severity_min: 'info',
        internal_enabled: 1, external_enabled: 1, channel_codes: '["wecom"]',
        priority: 100, enabled: 1, quiet_hours_respect: 0, recipient_rule: null
    }]);
    const sent = [];
    const notifier = createNotifier({
        db: fakeDb(CANDIDATES),
        store,
        audienceApi: audienceApi(),
        adapters: {
            internal: { send: async (d) => { sent.push('internal:' + d.userId); return { ok: true }; } },
            wecom: { send: async (d) => { sent.push('wecom:' + d.userId); return { ok: true }; } }
        }
    });
    const res = await notifier.publish({ ...BASE_EVENT, dedupeKey: 'dispatch:event:2' });
    await notifier.dispatcher.drain();
    assert.strictEqual(res.matchStatus, 'matched');
    assert.strictEqual(res.deliveries, 3, '甲 internal+wecom，乙仅 internal');
    assert.deepStrictEqual(sent.sort(), ['internal:1', 'internal:2', 'wecom:1']);
});
