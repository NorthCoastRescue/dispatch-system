/**
 * 设备统一运行状态：多来源定位选择、新鲜度、在线判定、绑定与视图权限裁剪。
 * 纯单元测试，不连接数据库。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const state = require('../../../apps/device/lib/deviceState');

const NOW = Date.parse('2026-12-21T10:00:00+08:00');
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();

test('定位时效：300 秒内有效，超过 30 分钟视为过期', () => {
    const fresh = state.freshness(NOW - 60 * 1000, NOW);
    assert.strictEqual(fresh.state, 'fresh');
    assert.strictEqual(fresh.fresh, true);
    const stale = state.freshness(NOW - 10 * 60 * 1000, NOW);
    assert.strictEqual(stale.state, 'stale');
    assert.strictEqual(stale.fresh, false);
    const expired = state.freshness(NOW - 31 * 60 * 1000, NOW);
    assert.strictEqual(expired.state, 'expired');
    assert.strictEqual(state.freshness(null, NOW).state, 'none');
});

test('多来源定位：不覆盖来源，优先设备协议对应来源并明确标记', () => {
    const pos = state.buildPosition({
        accessProtocol: 'gb28181',
        enabled: true,
        mqttLat: 30.1,
        mqttLon: 120.1,
        mqttOrigin: 'gps',
        mqttCapturedAt: iso(2 * 60 * 1000),
        gbLatitude: 30.2,
        gbLongitude: 120.2,
        gbLocatedAt: iso(30 * 1000),
        gbIsValid: 1
    }, NOW);
    assert.strictEqual(pos.valid, true);
    assert.strictEqual(pos.source_type, 'gb28181');
    assert.strictEqual(pos.source_label, 'GB28181 定位');
    assert.strictEqual(pos.latitude, 30.2);
    assert.strictEqual(pos.sources.length, 2);
    assert.strictEqual(pos.sources.find((s) => s.type === 'mqtt').latitude, 30.1);
});

test('GB28181 定位无效或过期时，不把旧位置当作实时位置', () => {
    const invalid = state.buildPosition({
        accessProtocol: 'gb28181',
        enabled: true,
        gbLatitude: 30.2,
        gbLongitude: 120.2,
        gbLocatedAt: iso(30 * 1000),
        gbIsValid: 0
    }, NOW);
    assert.strictEqual(invalid.valid, false);
    assert.strictEqual(invalid.state, 'invalid');
    assert.strictEqual(invalid.latitude, null);
    assert.strictEqual(invalid.last_latitude, 30.2);

    const expired = state.buildPosition({
        accessProtocol: 'gb28181',
        enabled: true,
        gbLatitude: 30.2,
        gbLongitude: 120.2,
        gbLocatedAt: iso(20 * 60 * 1000),
        gbIsValid: 1
    }, NOW);
    assert.strictEqual(expired.valid, false);
    assert.strictEqual(expired.state, 'stale');
    assert.strictEqual(expired.last_latitude, 30.2);

    const freshMqtt = state.buildPosition({
        accessProtocol: 'gb28181',
        enabled: true,
        mqttLat: 30.3,
        mqttLon: 120.3,
        mqttCapturedAt: iso(60 * 1000),
        gbLatitude: 30.2,
        gbLongitude: 120.2,
        gbLocatedAt: iso(20 * 60 * 1000),
        gbIsValid: 1
    }, NOW);
    assert.strictEqual(freshMqtt.valid, true);
    assert.strictEqual(freshMqtt.source_type, 'mqtt');
    assert.strictEqual(freshMqtt.latitude, 30.3);
    assert.strictEqual(freshMqtt.sources.length, 2);
});

test('执法记录仪：GB28181 注册与定位共同决定在线、能力与报警', () => {
    const row = {
        id: 9,
        device_no: 'VM780-1',
        name: '张三执法记录仪',
        device_type: 'bodycam',
        access_protocol: 'gb28181',
        status: 'enabled',
        is_shared: 0,
        branch_id: 1,
        config_enabled: 1,
        sip_device_id: '34020000001320000780',
        register_status: 'registered',
        last_heartbeat_at: iso(30 * 1000),
        last_register_at: iso(60 * 1000),
        channel_count: 1,
        online_channel_count: 1,
        primary_channel_id: '34020000001320000781',
        primary_channel_name: 'VM780 主通道',
        primary_channel_online: 1,
        gb_latitude: 30.5,
        gb_longitude: 120.5,
        gb_located_at: iso(20 * 1000),
        gb_is_valid: 1,
        gb_source: 'gb28181'
    };
    const st = state.buildState(row, {
        now: NOW,
        alarm: { last_alarm: { id: 1, description: 'SOS', alarm_time: iso(60 * 1000), handled_status: 'new' }, pending_alarms: 1 }
    });
    assert.strictEqual(st.online, true);
    assert.strictEqual(st.online_state, 'online');
    assert.strictEqual(st.position.valid, true);
    assert.strictEqual(st.position.source_type, 'gb28181');
    assert.strictEqual(st.capabilities.video, true);
    assert.strictEqual(st.capabilities.video_ready, true);
    assert.strictEqual(st.capabilities.position, true);
    assert.strictEqual(st.capabilities.alarm, true);
    assert.strictEqual(st.alarm.pending_alarms, 1);
    assert.strictEqual(st.gb28181.primary_channel_id, '34020000001320000781');
});

test('设备停用后不展示实时位置与在线；未注册且无心跳为离线', () => {
    const disabled = state.buildState({
        device_no: 'GPS-1', device_type: 'gps', access_protocol: 'mqtt', status: 'disabled', config_enabled: 1,
        mqtt_lat: 30.1, mqtt_lon: 120.1, mqtt_captured_at: iso(60 * 1000)
    }, { now: NOW });
    assert.strictEqual(disabled.online, false);
    assert.strictEqual(disabled.online_state, 'disabled');
    assert.strictEqual(disabled.position.valid, false);
    assert.strictEqual(disabled.position.state, 'disabled');
    assert.strictEqual(disabled.position.latitude, null);
    assert.strictEqual(disabled.position.last_latitude, 30.1);

    const offline = state.buildState({
        device_no: 'BC-1', device_type: 'bodycam', access_protocol: 'gb28181', status: 'enabled', config_enabled: 1,
        sip_device_id: '34020000001320000790', register_status: 'registered',
        last_heartbeat_at: iso(20 * 60 * 1000)
    }, { now: NOW });
    assert.strictEqual(offline.online, false);
    assert.strictEqual(offline.online_state, 'offline');
});

test('视图裁剪：无 rtls.live.view 时不下发 MQTT 定位；无 device.view 时整体隐藏', () => {
    const st = state.buildState({
        device_no: 'GPS-1', device_type: 'gps', access_protocol: 'mqtt', status: 'enabled', config_enabled: 1,
        mqtt_lat: 30.1, mqtt_lon: 120.1, mqtt_captured_at: iso(60 * 1000)
    }, { now: NOW });
    assert.strictEqual(st.position.valid, true);
    const stripped = state.projectForViewer(st, { allowDevice: true, allowMqttPosition: false });
    assert.strictEqual(stripped.lat, null);
    assert.strictEqual(stripped.position.valid, false);
    assert.strictEqual(stripped.position.sources.length, 0);
    assert.strictEqual(state.projectForViewer(st, { allowDevice: false }), null);
});

test('批量加载：有效绑定只取未过期关系，并合并设备在线与定位状态', async () => {
    const queries = [];
    const db = {
        async query(sql, params) {
            const text = String(sql);
            queries.push({ text, params });
            if (/FROM device_bindings/.test(text)) {
                assert.match(text, /valid_from IS NULL OR b\.valid_from <= NOW\(\)/);
                return [[{
                    id: 3, device_id: 'VM780-1', subject_type: 'member', subject_id: 5,
                    subject_label: '张三', valid_from: null, branch_id: 1
                }]];
            }
            if (/FROM devices d/.test(text)) {
                return [[{
                    id: 9, device_no: 'VM780-1', name: '张三记录仪', device_type: 'bodycam',
                    access_protocol: 'gb28181', status: 'enabled', branch_id: 1, site_id: 0, agency_id: 0,
                    is_shared: 0, config_enabled: 1, nickname: '张三记录仪', config_branch_id: 1, health_state: 'ok',
                    branch_name: '北岸安迅救援', site_name: '主站点', agency_name: '急救单位'
                }]];
            }
            if (/FROM device_gb28181 WHERE/.test(text)) {
                return [[{
                    device_id: 9, sip_device_id: '34020000001320000780', transport: 'UDP',
                    register_status: 'registered', last_register_at: new Date(NOW - 60000),
                    last_heartbeat_at: new Date(NOW - 30000), channel_count: 1, online_channel_count: 1
                }]];
            }
            if (/FROM device_positions/.test(text)) {
                return [[{
                    device_id: 9, latitude: 30.5, longitude: 120.5, accuracy: 5, source: 'gb28181',
                    located_at: new Date(NOW - 20000), received_at: new Date(NOW - 10000), is_valid: 1
                }]];
            }
            if (/FROM device_gb28181_channels/.test(text)) {
                return [[{ device_id: 9, channel_id: '34020000001320000781', name: '主通道', is_online: 1 }]];
            }
            if (/FROM device_services/.test(text)) return [[]];
            if (/device_gb28181_alarms[\s\S]*rn=1/.test(text)) {
                return [[{ device_id: 9, id: 7, alarm_time: new Date(NOW - 60000), alarm_type: 'SOS', description: 'SOS 报警', handled_status: 'new' }]];
            }
            if (/COUNT\(\*\) n[\s\S]*device_gb28181_alarms/.test(text)) {
                return [[{ device_id: 9, n: 1 }]];
            }
            if (/FROM positions_latest/.test(text)) return [[]];
            return [[]];
        }
    };
    const result = await state.loadStates(db, { onlyBound: true, now: NOW });
    assert.strictEqual(result.bindingByMember.get(5).device_id, 'VM780-1');
    const st = result.byDeviceNo.get('VM780-1');
    assert.ok(st);
    assert.strictEqual(st.online, true);
    assert.strictEqual(st.position.valid, true);
    assert.strictEqual(st.position.source_type, 'gb28181');
    assert.strictEqual(st.alarm.pending_alarms, 1);
    assert.ok(result.bindingByDevice.get('VM780-1'));
    assert.strictEqual(st.branch_name, '北岸安迅救援');
    assert.strictEqual(st.site_name, '主站点');
    assert.strictEqual(st.agency_name, '急救单位');
});
