/**
 * 统一位置标准与轨迹算法单元测试（纯函数，不连接数据库）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const standard = require('../../../apps/_shared/positionStandard');

function localText(ms) {
    return standard.formatLocal(new Date(ms));
}

test('位置规范化：有效坐标/时间、范围校验、无效时间与坐标系转换', () => {
    const now = new Date(2026, 11, 28, 10, 0, 0).getTime();
    const ok = standard.normalizePositionInput({
        latitude: 30.5, longitude: 120.5, altitude: 12.5, accuracy: 5,
        speed: 1.5, heading: 450, positioning_time: '2026-12-28 09:59:30'
    }, { source: 'mqtt', receivedAt: new Date(now), now });
    assert.strictEqual(ok.valid, true);
    assert.strictEqual(ok.latitude, 30.5);
    assert.strictEqual(ok.longitude, 120.5);
    assert.strictEqual(ok.heading, 90);
    assert.strictEqual(ok.accuracy, 5);
    assert.strictEqual(ok.altitude, 12.5);
    assert.strictEqual(ok.positioning_source, 'mqtt');
    assert.strictEqual(ok.positioning_time_text, '2026-12-28 09:59:30');
    assert.strictEqual(ok.received_time_text, localText(now));

    assert.strictEqual(standard.normalizePositionInput({ latitude: 0, longitude: 0, positioning_time: '2026-12-28 09:00:00' }, { now }).valid, false);
    assert.strictEqual(standard.normalizePositionInput({ latitude: 91, longitude: 120, positioning_time: '2026-12-28 09:00:00' }, { now }).valid, false);
    assert.strictEqual(standard.normalizePositionInput({ latitude: 30, longitude: 181, positioning_time: '2026-12-28 09:00:00' }, { now }).valid, false);
    assert.strictEqual(standard.normalizePositionInput({ latitude: 30, longitude: 120, positioning_time: 'not-a-time' }, { now }).reason, 'invalid_time');
    assert.strictEqual(standard.normalizePositionInput({ latitude: 30, longitude: 120, positioning_time: '1990-01-01 00:00:00' }, { now }).reason, 'invalid_time');

    // 无定位时间时默认接收时间（MQTT 常见），但显式空时间拒绝
    const noTime = standard.normalizePositionInput({ lat: 30.1, lon: 120.1 }, { now, receivedAt: new Date(now) });
    assert.strictEqual(noTime.valid, true);
    assert.strictEqual(noTime.positioning_time_text, localText(now));

    // GCJ-02 输入转换为 WGS84，禁止未知坐标系
    const wgs = standard.normalizePositionInput({ latitude: 30.5, longitude: 120.5, positioning_time: '2026-12-28 09:00:00' }, { now });
    const gcj = standard.wgs84ToGcj02(wgs.latitude, wgs.longitude);
    const back = standard.normalizePositionInput({
        latitude: gcj.lat, longitude: gcj.lng, coord_type: 'gcj02', positioning_time: '2026-12-28 09:00:00'
    }, { now });
    assert.strictEqual(back.valid, true);
    assert.ok(Math.abs(back.latitude - 30.5) < 1e-4);
    assert.ok(Math.abs(back.longitude - 120.5) < 1e-4);
    assert.strictEqual(standard.normalizePositionInput({
        latitude: 30, longitude: 120, coord_type: 'bd09', positioning_time: '2026-12-28 09:00:00'
    }, { now }).reason, 'unsupported_coord_type');
});

test('定位状态：实时定位 / 最后已知位置 / 定位异常 / 无有效定位', () => {
    const now = new Date(2026, 11, 28, 10, 0, 0).getTime();
    const fresh = standard.positionMeta(new Date(now - 60 * 1000), { now });
    assert.strictEqual(fresh.state, 'realtime');
    assert.strictEqual(fresh.state_label, '实时定位');
    const stale = standard.positionMeta(new Date(now - 10 * 60 * 1000), { now });
    assert.strictEqual(stale.state, 'last_known');
    assert.strictEqual(stale.freshness, 'stale');
    const expired = standard.positionMeta(new Date(now - 60 * 60 * 1000), { now });
    assert.strictEqual(expired.state, 'last_known');
    assert.strictEqual(expired.freshness, 'expired');
    const invalid = standard.positionMeta(new Date(now - 10 * 1000), { now, is_valid: 0 });
    assert.strictEqual(invalid.state, 'invalid');
    assert.strictEqual(invalid.state_label, '定位异常');
    const none = standard.positionMeta(null, { now });
    assert.strictEqual(none.state, 'none');
});

test('轨迹摘要：时间排序、总距离、平均/最高速度、断点与数据不足', () => {
    const base = new Date(2026, 11, 28, 10, 0, 0).getTime();
    const points = [
        { lat: 30.0000, lon: 120.0000, captured_at: new Date(base + 60 * 1000), speed: 2 },
        { lat: 30.0000, lon: 120.0000, captured_at: new Date(base), speed: 1 },
        { lat: 30.0010, lon: 120.0000, captured_at: new Date(base + 120 * 1000), speed: 3 }
    ];
    const summary = standard.summarizeTrack(points);
    assert.strictEqual(summary.total, 3);
    assert.ok(new Date(summary.first_positioning_time).getTime() === base);
    assert.ok(summary.distance_m > 100);
    assert.ok(summary.avg_speed_mps > 0);
    assert.strictEqual(summary.max_speed_mps, 3);
    assert.strictEqual(summary.break_count, 0);
    assert.strictEqual(summary.integrity.has_breaks, false);

    const gapPoints = [
        { lat: 30.0000, lon: 120.0000, captured_at: new Date(base) },
        { lat: 30.0010, lon: 120.0000, captured_at: new Date(base + 60 * 1000) },
        { lat: 30.0100, lon: 120.0000, captured_at: new Date(base + 60 * 60 * 1000) }
    ];
    const gapSummary = standard.summarizeTrack(gapPoints);
    assert.strictEqual(gapSummary.break_count, 1);
    assert.strictEqual(gapSummary.integrity.has_breaks, true);
    assert.strictEqual(gapSummary.breaks[0].gap_sec, 3540);
    // 断点区间不参与距离：只统计第一段 < 150m，而不是跨断点累计
    assert.ok(gapSummary.distance_m > 0 && gapSummary.distance_m < 200);

    const single = standard.summarizeTrack([{ lat: 30, lon: 120, captured_at: new Date(base) }]);
    assert.strictEqual(single.total, 1);
    assert.strictEqual(single.distance_m, null);
    assert.strictEqual(single.avg_speed_mps, null);
    assert.strictEqual(single.integrity.single_point, true);
    const empty = standard.summarizeTrack([]);
    assert.strictEqual(empty.total, 0);
    assert.strictEqual(empty.integrity.empty, true);
});

test('轨迹抽稀：保留时间顺序、首尾点与断点边界，不修改原始记录', () => {
    const base = new Date(2026, 11, 28, 10, 0, 0).getTime();
    const points = [];
    for (let i = 0; i < 600; i += 1) {
        const ms = base + i * 10 * 1000 + (i > 300 ? 20 * 60 * 1000 : 0);
        points.push({
            id: i,
            lat: 30 + Math.sin(i / 30) * 0.001 + i * 0.00001,
            lon: 120 + i * 0.00002,
            captured_at: new Date(ms),
            speed: 1 + (i % 5)
        });
    }
    const snapshot = JSON.stringify(points);
    const thinned = standard.thinPoints(points, 120);
    assert.ok(thinned.length < points.length);
    assert.ok(thinned.length <= 140);
    assert.strictEqual(thinned[0].id, 0);
    assert.strictEqual(thinned[thinned.length - 1].id, 599);
    for (let i = 1; i < thinned.length; i += 1) {
        assert.ok(new Date(thinned[i].captured_at).getTime() >= new Date(thinned[i - 1].captured_at).getTime());
        assert.ok(thinned[i].id > thinned[i - 1].id);
    }
    // 断点两端的点保留
    assert.ok(thinned.some((p) => p.id === 300));
    assert.ok(thinned.some((p) => p.id === 301));
    assert.strictEqual(JSON.stringify(points), snapshot, '原始轨迹记录不能被修改或删除');
    // 少量点不抽稀
    assert.strictEqual(standard.thinPoints(points.slice(0, 5), 10).length, 5);
});

test('查询时间窗口：默认 24 小时、跨度限制与非法范围拒绝', () => {
    const now = new Date(2026, 11, 28, 10, 0, 0).getTime();
    const win = standard.parseTimeWindow('', '', now);
    assert.strictEqual(win.toDate.getTime(), now);
    assert.strictEqual(win.fromDate.getTime(), now - 24 * 3600 * 1000);
    assert.throws(() => standard.parseTimeWindow('2026-01-01 00:00:00', '2026-12-28 00:00:00', now), /不能超过/);
    assert.throws(() => standard.parseTimeWindow('2026-12-28 12:00:00', '2026-12-28 10:00:00', now), /不能晚于/);
    assert.throws(() => standard.parseTimeWindow('bad-time', '2026-12-28 10:00:00', now), /开始时间无效/);
});
