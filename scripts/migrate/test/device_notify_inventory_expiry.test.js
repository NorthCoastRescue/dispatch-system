'use strict';

const test = require('node:test');
const assert = require('node:assert');
const prefs = require('../../../apps/device/lib/deviceNotifyPrefs');
const expiry = require('../../../apps/inventory/lib/expiryNotifier');
const message = require('../../../apps/_shared/notify/message');

test('设备通知开关：默认开启，告警与离线可分别关闭', () => {
    assert.strictEqual(prefs.allowed(prefs.DEFAULTS, 'offline'), true);
    assert.strictEqual(prefs.allowed(prefs.DEFAULTS, 'low_battery'), true);
    assert.strictEqual(prefs.allowed({ alarm_enabled: true, offline_enabled: false }, 'offline'), false);
    assert.strictEqual(prefs.allowed({ alarm_enabled: true, offline_enabled: false }, 'video_offline'), false);
    assert.strictEqual(prefs.allowed({ alarm_enabled: false, offline_enabled: true }, 'device_fault'), false);
    assert.strictEqual(prefs.allowed({ alarm_enabled: false, offline_enabled: true }, 'offline'), true);
    assert.strictEqual(prefs.groupOf('video_offline'), 'offline');
    assert.strictEqual(prefs.groupOf('video_alarm'), 'alarm');
});

test('库存到期通知：过期/即将过期与重复提醒去重键', () => {
    const now = new Date(2026, 11, 30, 12, 0, 0);
    assert.strictEqual(expiry._private.daysLeft('2026-12-30', now), 0);
    assert.strictEqual(expiry._private.daysLeft('2026-12-29', now), -1);
    assert.strictEqual(expiry._private.daysLeft('2027-01-02', now), 3);
    assert.strictEqual(expiry._private.eventKeyFor(-1), 'inventory.stock.expired');
    assert.strictEqual(expiry._private.eventKeyFor(0), 'inventory.stock.expiring');
    const row = { id: 7, expiry_date: '2026-12-31' };
    const ms = now.getTime();
    const k1 = expiry._private.dedupeKeyFor(row, 1, 24, ms);
    const k2 = expiry._private.dedupeKeyFor(row, 1, 24, ms + 24 * 3600000);
    assert.notStrictEqual(k1, k2);
    const once1 = expiry._private.dedupeKeyFor(row, 1, 0, ms);
    const once2 = expiry._private.dedupeKeyFor(row, 1, 0, ms + 24 * 3600000);
    assert.strictEqual(once1, once2);
});

test('库存到期通知：统一消息模型可生成标准通知', () => {
    const built = message.build({
        eventKey: 'inventory.stock.expiring',
        module: 'inventory',
        summary: '急救包将于 2027-01-02 到期（剩余 3 天）',
        severity: 'warning',
        dedupeKey: 'k',
        occurredAt: new Date(),
        payload: { itemName: '急救包', expiryDate: '2027-01-02', daysLeft: 3, message: '急救包将于 2027-01-02 到期（剩余 3 天）' }
    });
    assert.strictEqual(built.ok, true);
    assert.strictEqual(built.message.title, '物资即将过期');
    assert.strictEqual(built.message.kind, 'inventory_expiry');
    assert.strictEqual(message.categoryLabelOfKind('inventory_expiry'), '库存通知');
});
