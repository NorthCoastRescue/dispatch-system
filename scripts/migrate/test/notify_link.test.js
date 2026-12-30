'use strict';

const test = require('node:test');
const assert = require('node:assert');
const link = require('../../../apps/_shared/notify/link');

test('通知链接：派遣与事件按业务打开对应页面', () => {
    assert.strictEqual(link.pathFor({ eventKey: 'dispatch.assignment.offered', eventId: 12 }), '/rms/index.html');
    assert.strictEqual(link.pathFor({ eventKey: 'dispatch.assignment.cancelled', eventId: 12 }), '/rms/index.html');
    assert.strictEqual(link.pathFor({ eventKey: 'dispatch.event.created', eventId: 12 }), '/rms/event/detail/12');
    assert.strictEqual(link.pathFor({ eventKey: 'dispatch.emergency.triggered' }), '/rms/dispatch.html');
    assert.strictEqual(link.pathFor({ eventKey: 'device.alarm.triggered', refId: 7 }), '/device/alarms.html?id=7');
    assert.strictEqual(link.pathFor({ eventKey: 'video.alarm.triggered', refId: 9 }), '/device/alarms.html?id=9');
    assert.strictEqual(link.pathFor({ eventKey: 'device.wbgt.risk.triggered' }), '/wbgt/');
    assert.strictEqual(link.pathFor({ eventKey: 'inventory.stock.expiring' }), '/inventory/');
    assert.strictEqual(link.pathFor({ eventKey: 'unknown.event' }), '');
});

test('通知链接：文本追加链接并给链接保留长度', () => {
    const url = 'https://example.test/rms/index.html';
    const out = link.attach({ text: '标题\n内容' }, url);
    assert.strictEqual(out.link, url);
    assert.ok(out.text.endsWith('\n' + url));
    const long = link.attach({ text: '字'.repeat(2100) }, url);
    assert.ok(long.text.endsWith('\n' + url));
    assert.ok(long.text.length <= 2000);
});

test('通知链接：绝对地址来自环境变量并去除末尾斜杠', async () => {
    const oldNotify = process.env.NOTIFY_BASE_URL;
    const oldPublic = process.env.PUBLIC_BASE_URL;
    delete process.env.PUBLIC_BASE_URL;
    process.env.NOTIFY_BASE_URL = 'https://example.test/';
    try {
        const url = await link.urlFor({ eventKey: 'dispatch.assignment.offered' });
        assert.strictEqual(url, 'https://example.test/rms/index.html');
    } finally {
        if (oldNotify === undefined) delete process.env.NOTIFY_BASE_URL; else process.env.NOTIFY_BASE_URL = oldNotify;
        if (oldPublic === undefined) delete process.env.PUBLIC_BASE_URL; else process.env.PUBLIC_BASE_URL = oldPublic;
    }
});
