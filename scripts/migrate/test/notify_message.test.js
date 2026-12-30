/**
 * 统一消息模型（文档 v2.2 第 7 章）单测：类别/标准标题/跳转/白名单/模板协作。
 * 不连接数据库。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const message = require('../../../apps/_shared/notify/message');
const template = require('../../../apps/_shared/notify/template');

const BASE = {
    eventKey: 'dispatch.assignment.offered',
    module: 'dispatch',
    summary: '派发甲',
    dedupeKey: 'dispatch:assign:1:2',
    subjectId: 7,
    occurredAt: new Date('2026-12-10T10:00:00Z'),
    payload: {
        message: '请确认是否接受本次派发',
        reportType: '医疗事件求助',
        location: 'A 区',
        eventNo: 'E-1',
        secret: '不应进入消息'
    }
};

test('标准动作：类别、标题、跳转目标由集中映射派生', () => {
    const r = message.build(BASE);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.message.title, '新的派遣');
    assert.strictEqual(r.message.category, 'event');
    assert.strictEqual(r.message.categoryLabel, '事件通知');
    assert.deepStrictEqual(r.message.detailAction, { target: 'event', id: 7 });
    assert.strictEqual(r.message.kind, 'assign');
    assert.strictEqual(r.message.body, '编号 E-1\n医疗事件求助\nA 区\n请确认是否接受本次派发');
});

test('未登记的标准业务动作必须拒绝', () => {
    assert.deepStrictEqual(message.build({ eventKey: 'foo.bar' }), { ok: false, error: 'unknown_action' });
});

test('类型专属扩展字段走白名单，缺失字段不出现', () => {
    const r = message.build(BASE);
    assert.strictEqual(r.message.extension.reportType, '医疗事件求助');
    assert.strictEqual(r.message.extension.eventNo, 'E-1');
    assert.strictEqual(r.message.extension.secret, undefined);

    const bare = message.build({ ...BASE, payload: { message: 'x' } });
    assert.strictEqual(bare.message.extension.location, undefined);
    assert.strictEqual(Object.keys(bare.message.extension).length, 0);
});

test('模板只能覆盖排版：标题仍取标准标题', () => {
    const r = message.build(BASE);
    const plain = template.build(BASE, null, r.message);
    assert.strictEqual(plain.title, '新的派遣');

    const custom = template.build(BASE, { subject: '', body: '{{event.title}} / {{time.short}}' }, r.message);
    assert.strictEqual(custom.title, '新的派遣');
    assert.ok(custom.message.indexOf('新的派遣') === 0);
});

test('管理后台目录包含类别与标准标题', () => {
    const cat = message.catalog();
    assert.strictEqual(cat['dispatch.assignment.offered'].title, '新的派遣');
    assert.strictEqual(cat['dispatch.emergency.triggered'].categoryLabel, '紧急报警通知');
});

test('旧的通用兜底动作不再是合法动作，必须按未登记拒绝', () => {
    assert.deepStrictEqual(message.build({ eventKey: 'dispatch.station.message' }), { ok: false, error: 'unknown_action' });
});

test('站内展示分组按 kind 集中映射，与消息类别语义分离', () => {
    assert.strictEqual(message.displayCategory('assign'), '收到派发');
    assert.strictEqual(message.displayCategory('emergency'), '紧急呼救');
    assert.strictEqual(message.displayCategory('unicast'), '单呼');
    assert.strictEqual(message.displayCategory('unknown_kind'), '系统通知');
    assert.notStrictEqual(message.displayCategory('event'), message.CATEGORY_LABEL.event);
});

test('五类标准类别标签由 kind 派生，供站内展示', () => {
    assert.strictEqual(message.categoryLabelOfKind('event'), '事件通知');
    assert.strictEqual(message.categoryLabelOfKind('assign'), '事件通知');
    assert.strictEqual(message.categoryLabelOfKind('arrival'), '事件通知');
    assert.strictEqual(message.categoryLabelOfKind('unicast'), '信息通知');
    assert.strictEqual(message.categoryLabelOfKind('broadcast'), '信息通知');
    assert.strictEqual(message.categoryLabelOfKind('emergency'), '紧急报警通知');
    assert.strictEqual(message.categoryLabelOfKind('emergency_cancel'), '紧急报警通知');
    assert.strictEqual(message.categoryLabelOfKind('unknown_kind'), '系统通知');
});

test('事件缺失字段隐藏：只输出已有字段行', () => {
    const r = message.build({
        eventKey: 'dispatch.event.created',
        module: 'dispatch',
        summary: '新事件',
        payload: { eventNo: 'EVT-1', eventTitle: '甲区' }
    });
    assert.strictEqual(r.message.body, '编号 EVT-1');
    assert.strictEqual(r.message.title, '新的事件');
});

test('展示等级由业务提供并统一到消息模型，非法值回退内置等级', () => {
    const warn = message.build({ ...BASE, level: 'warning' });
    assert.strictEqual(warn.message.level, 'warning');
    const bogus = message.build({ ...BASE, level: 'bogus' });
    assert.strictEqual(bogus.message.level, 'info');
});

test('站内与外部渠道使用同一标准标题与业务语义', () => {
    const r = message.build(BASE);
    const internal = template.build(BASE, null, r.message);
    const wecom = template.build(BASE, null, r.message);
    assert.strictEqual(internal.title, wecom.title);
    assert.strictEqual(internal.message, wecom.message);
    assert.strictEqual(internal.category, '事件通知');
    assert.deepStrictEqual(r.message.detailAction, { target: 'event', id: 7 });
});

// 真实业务动作场景：标题 / 类别 / 站内展示分组 / detail_action / 渠道渲染
const AT = new Date('2026-12-10T10:00:00Z');
const EVENT_FIELDS = { eventNo: '20261210100000-000001', reportType: '医疗事件求助', location: 'A 区 3 楼' };
const SCENARIOS = [
    { name: '新事件', key: 'dispatch.event.created', payload: EVENT_FIELDS, title: '新的事件', display: '新事件', target: 'event', id: 9 },
    { name: '新派遣', key: 'dispatch.assignment.offered', payload: { ...EVENT_FIELDS, message: '请确认是否接受本次派发' }, title: '新的派遣', display: '收到派发', target: 'event', id: 9 },
    { name: '派遣接受', key: 'dispatch.assignment.accepted', payload: EVENT_FIELDS, title: '派遣已接受', display: '接受调度', target: 'event', id: 9 },
    { name: '派遣拒绝', key: 'dispatch.assignment.declined', payload: EVENT_FIELDS, title: '派遣被拒绝', display: '拒绝调度', target: 'event', id: 9 },
    { name: '取消派遣', key: 'dispatch.assignment.cancelled', payload: { ...EVENT_FIELDS, message: '调度已取消本次派发' }, title: '派遣已取消', display: '取消指派', target: 'event', id: 9 },
    { name: '事件完成', key: 'dispatch.event.completed', payload: EVENT_FIELDS, title: '事件已完成', display: '事件完成', target: 'event', id: 9 },
    { name: '事件重开', key: 'dispatch.event.reopened', payload: { ...EVENT_FIELDS, message: '原因：误关闭' }, title: '事件已重新开启', display: '事件重开', target: 'event', id: 9 },
    { name: '事件更新', key: 'dispatch.event.updated', payload: EVENT_FIELDS, title: '事件信息已更新', display: '事件变更', target: 'event', id: 9 },
    { name: '信息通知', key: 'dispatch.message.unicast', payload: { sender: '张三', content: '请到 B 区支援' }, title: '收到一条单呼', display: '单呼', target: 'message', id: null },
    { name: '紧急报警', key: 'dispatch.emergency.triggered', payload: { initiator: '李四', triggeredAt: AT }, title: '紧急报警', display: '紧急呼救', target: 'emergency', id: null },
    { name: '紧急解除', key: 'dispatch.emergency.cancelled', payload: { initiator: '李四' }, title: '紧急报警已解除', display: '紧急解除', target: 'emergency', id: null }
];

SCENARIOS.forEach((s) => {
    test('场景：' + s.name, () => {
        const r = message.build({
            eventKey: s.key, module: 'dispatch', summary: s.name,
            subjectType: s.id == null ? '' : 'event', subjectId: s.id,
            occurredAt: AT, dedupeKey: 'test:' + s.key, payload: s.payload
        });
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.message.title, s.title);
        assert.strictEqual(message.displayCategory(r.message.kind), s.display);
        assert.deepStrictEqual(r.message.detailAction, { target: s.target, id: s.id });
        assert.strictEqual(r.message.occurredAt.toISOString(), AT.toISOString());
        // 事件编号/类型/地点的展示
        if (s.payload.eventNo) assert.ok(r.message.body.indexOf(s.payload.eventNo) !== -1);
        if (s.payload.reportType) assert.ok(r.message.body.indexOf(s.payload.reportType) !== -1);
        if (s.payload.location) assert.ok(r.message.body.indexOf(s.payload.location) !== -1);
        if (s.payload.sender) assert.ok(r.message.body.indexOf(s.payload.sender) !== -1);
        if (s.payload.initiator) assert.ok(r.message.body.indexOf(s.payload.initiator) !== -1);
        // 平台内与企业微信使用同一标准标题与正文
        const platform = template.build({ eventKey: s.key, module: 'dispatch', summary: s.name, payload: s.payload }, null, r.message);
        const wecom = template.build({ eventKey: s.key, module: 'dispatch', summary: s.name, payload: s.payload }, null, r.message);
        assert.strictEqual(platform.title, s.title);
        assert.strictEqual(platform.message, wecom.message);
        assert.ok(wecom.text.indexOf(s.title) === 0, '企业微信文本以标准标题开头');
    });
});
