'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const gb = require('../../../apps/device/lib/gb28181');

test('通道地图位置：室外经纬度规范化与范围校验', () => {
    const out = gb.normalizeChannelMapLocation({
        location_type: 'outdoor', latitude: '39.9088', longitude: '116.3975', location_desc: ' 北门立柱 '
    });
    assert.equal(out.map_location_type, 'outdoor');
    assert.equal(out.map_lat, 39.9088);
    assert.equal(out.map_lng, 116.3975);
    assert.equal(out.map_location_desc, '北门立柱');
    assert.equal(out.map_building_id, null);

    assert.throws(() => gb.normalizeChannelMapLocation({ location_type: 'outdoor', latitude: 91, longitude: 0 }), /纬度/);
    assert.throws(() => gb.normalizeChannelMapLocation({ location_type: 'outdoor', latitude: 0, longitude: 181 }), /经度/);
    assert.throws(() => gb.normalizeChannelMapLocation({ location_type: 'outdoor', latitude: '', longitude: 0 }), /纬度/);
});

test('通道地图位置：室内建筑楼层平面图与归一化坐标', () => {
    const out = gb.normalizeChannelMapLocation({
        location_type: 'indoor', building_id: 'BLD-0001', floor_id: 'F1',
        floor_plan_id: '12', x: '0.25', y: '0.75', zone_id: 'ZONE-0001', location_desc: '东侧走廊'
    });
    assert.equal(out.map_location_type, 'indoor');
    assert.equal(out.map_building_id, 'BLD-0001');
    assert.equal(out.map_floor_id, 'F1');
    assert.equal(out.map_floor_plan_id, 12);
    assert.equal(out.map_x, 0.25);
    assert.equal(out.map_y, 0.75);
    assert.equal(out.map_zone_id, 'ZONE-0001');
    assert.equal(out.map_lat, null);

    assert.throws(() => gb.normalizeChannelMapLocation({ location_type: 'indoor', floor_id: 'F1', floor_plan_id: 1, x: 0, y: 0 }), /building_id/);
    assert.throws(() => gb.normalizeChannelMapLocation({ location_type: 'indoor', building_id: 'B', floor_plan_id: 1, x: 0, y: 0 }), /floor_id/);
    assert.throws(() => gb.normalizeChannelMapLocation({ location_type: 'indoor', building_id: 'B', floor_id: 'F1', x: 0, y: 0 }), /floor_plan_id/);
    assert.throws(() => gb.normalizeChannelMapLocation({ location_type: 'indoor', building_id: 'B', floor_id: 'F1', floor_plan_id: 1, x: 1.5, y: 0 }), /x/);
    assert.throws(() => gb.normalizeChannelMapLocation({ location_type: 'indoor', building_id: 'B', floor_id: 'F1', floor_plan_id: 1, x: 0, y: -1 }), /y/);
    assert.throws(() => gb.normalizeChannelMapLocation({ location_type: 'unknown' }), /location_type/);
});

test('通道地图位置：空类型清除位置但保留描述', () => {
    const out = gb.normalizeChannelMapLocation({ location_type: '', location_desc: '旧位置说明' });
    assert.equal(out.map_location_type, null);
    assert.equal(out.map_lat, null);
    assert.equal(out.map_x, null);
    assert.equal(out.map_location_desc, '旧位置说明');
});
