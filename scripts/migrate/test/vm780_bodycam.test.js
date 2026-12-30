/**
 * VM780 / 执法记录仪专项：MobilePosition 解析、定位持久化、GB28181 绑定类型与报警坐标。
 * 纯单元测试，不连接数据库。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const position = require('../../../services/gb28181/sip/position');
const alarm = require('../../../services/gb28181/sip/alarm');
const positions = require('../../../apps/device/lib/positions');
const gb = require('../../../apps/device/lib/gb28181');

test('MobilePosition 解析：有效报文与缺省/非法字段', () => {
    const xml = '<Notify><CmdType>MobilePosition</CmdType><SN>12</SN>'
        + '<DeviceID>34020000001320000780</DeviceID><Time>2026-12-19T10:20:30</Time>'
        + '<Longitude>120.1234</Longitude><Latitude>30.5678</Latitude>'
        + '<Speed>1.5</Speed><Direction>90</Direction><Altitude>12.5</Altitude></Notify>';
    const p = position.parseMobilePosition(xml);
    assert.deepStrictEqual(p, {
        sn: '12',
        channel_id: '34020000001320000780',
        time: '2026-12-19T10:20:30',
        longitude: 120.1234,
        latitude: 30.5678,
        speed: 1.5,
        direction: 90,
        altitude: 12.5
    });
    assert.strictEqual(position.parseMobilePosition(xml.replace('<Time>2026-12-19T10:20:30</Time>', '')), null);
    assert.strictEqual(position.parseMobilePosition(xml.replace('120.1234', '181')), null);
    assert.strictEqual(position.parseMobilePosition(xml.replace('120.1234', '0').replace('30.5678', '0')), null);
    assert.strictEqual(position.parseMobilePosition(xml.replace('120.1234', '')), null);
});

test('定位规范化：范围校验、零坐标、时间合法性与时效判断', () => {
    const ok = positions.normalizePosition({ latitude: 30.5, longitude: 120.5, time: '2026-12-19T10:20:30', source: 'gb28181' });
    assert.strictEqual(ok.valid, true);
    assert.strictEqual(ok.located_at, '2026-12-19 10:20:30');
    assert.strictEqual(ok.latitude, 30.5);
    assert.strictEqual(positions.normalizePosition({ latitude: 0, longitude: 0, time: '2026-12-19T10:20:30' }).valid, false);
    assert.strictEqual(positions.normalizePosition({ latitude: 91, longitude: 120, time: '2026-12-19T10:20:30' }).valid, false);
    assert.strictEqual(positions.normalizePosition({ latitude: 30, longitude: 120, time: '' }).valid, false);
    assert.strictEqual(positions.normalizeTime('2026-12-19T10:20:30'), '2026-12-19 10:20:30');
    assert.strictEqual(positions.normalizeTime('not-a-time'), '');
    const fresh = positions.present({
        latitude: 30, longitude: 120, source: 'gb28181', located_at: '2026-12-19 10:20:30',
        received_at: '2026-12-19 10:20:31', is_valid: 1
    });
    assert.strictEqual(fresh.is_valid, true);
    assert.strictEqual(fresh.max_age_sec, positions.MAX_AGE_SEC);
});

test('定位落库：有效写入、无效标记与表未迁移降级', async () => {
    const calls = [];
    const db = {
        async query(sql, params) {
            calls.push({ sql: String(sql), params });
            return [{}];
        }
    };
    const saved = await positions.save(db, { device_id: 7 }, {
        latitude: 30.5, longitude: 120.5, time: '2026-12-19T10:20:30', accuracy: 5, source: 'gb28181'
    });
    assert.strictEqual(saved.saved, true);
    assert.strictEqual(saved.valid, true);
    assert.match(calls[0].sql, /INSERT INTO device_positions/);
    assert.strictEqual(calls[0].params[0], 7);
    assert.strictEqual(calls[0].params[1], 30.5);
    assert.strictEqual(calls[0].params[2], 120.5);

    const invalidCalls = [];
    const invalidDb = {
        async query(sql, params) { invalidCalls.push({ sql: String(sql), params }); return [{}]; }
    };
    const invalid = await positions.save(invalidDb, { device_id: 7 }, { latitude: 0, longitude: 0, time: '2026-12-19T10:20:30' });
    assert.strictEqual(invalid.valid, false);
    assert.strictEqual(invalid.saved, false);
    assert.match(invalidCalls[0].sql, /SET is_valid=0/);

    const missingDb = {
        async query() {
            const err = new Error('missing table');
            err.code = 'ER_NO_SUCH_TABLE';
            throw err;
        }
    };
    const degraded = await positions.save(missingDb, { device_id: 7 }, {
        latitude: 30.5, longitude: 120.5, time: '2026-12-19T10:20:30'
    });
    assert.strictEqual(degraded.allowed, true);
    assert.strictEqual(degraded.saved, false);
    assert.strictEqual(degraded.reason, 'not_migrated');
});

test('地图图层查询：仅 bodycam、有效且未过期，并拼接组织范围条件', async () => {
    const queries = [];
    const db = {
        async query(sql, params) {
            const text = String(sql);
            queries.push({ text, params });
            if (/FROM devices d\s+JOIN device_positions/.test(text)) {
                return [[{
                    id: 1, device_no: 'VM780-A', name: 'VM780', branch_id: 1, site_id: null, agency_id: null,
                    branch_name: '分局', site_name: null, agency_name: null,
                    latitude: 30.5, longitude: 120.5, accuracy: 8, speed: 0, direction: 0, altitude: 10,
                    source: 'gb28181', located_at: '2026-12-19 10:20:30', received_at: '2026-12-19 10:20:31',
                    register_status: 'registered', gb_bound: 1,
                    binding_subject_type: 'member', binding_subject_id: 5,
                    binding_subject_label: '张三 急救单位',
                    binding_member_name: '张三', binding_member_agency: '急救单位',
                    binding_member_badge: 'A01'
                }]];
            }
            if (/FROM device_gb28181_channels/.test(text)) {
                return [[{ device_id: 1, channel_id: '34020000001320000781', name: 'VM780', is_online: 1, status: 'ON' }]];
            }
            if (/device_gb28181_alarms/.test(text)) return [[]];
            return [[]];
        }
    };
    const list = await positions.listMapBodycams(db, { id: 0 });
    const base = queries[0].text;
    assert.match(base, /d\.device_type='bodycam'/);
    assert.match(base, /p\.is_valid=1/);
    assert.match(base, /p\.located_at >= \(NOW\(\) - INTERVAL \? SECOND\)/);
    assert.match(base, /d\.is_shared = 1/);
    assert.deepStrictEqual(queries[0].params, [positions.MAX_AGE_SEC]);
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].device_type, 'bodycam');
    assert.strictEqual(list[0].latitude, 30.5);
    assert.strictEqual(list[0].channel_id, '34020000001320000781');
    assert.strictEqual(list[0].channel_online, true);
    assert.strictEqual(list[0].gb_bound, true);
    assert.deepStrictEqual(list[0].person, {
        id: 5, name: '张三', agency: '急救单位', badge_number: 'A01'
    });
});

test('GB28181 绑定类型：camera 与 bodycam 允许，其他类型拒绝', async () => {
    function fakeDb(deviceType) {
        return {
            async query(sql) {
                const text = String(sql);
                if (/SELECT 1 FROM device_gb28181 LIMIT 1/.test(text)) return [[]];
                if (/SELECT id, device_no, device_type, status(?:, access_protocol)? FROM devices/.test(text)) {
                    return [[{ id: 9, device_no: 'DEV-1', device_type: deviceType, status: 'enabled', access_protocol: 'gb28181' }]];
                }
                if (/SELECT device_id FROM device_gb28181/.test(text)) return [[]];
                return [[]];
            }
        };
    }
    const params = { sip_device_id: '34020000001320000780', sip_realm: '3402000000', sip_username: '34020000001320000780', transport: 'UDP' };
    const bodycam = await gb.bind(fakeDb('bodycam'), 'DEV-1', params, null, null);
    assert.strictEqual(bodycam.sip_device_id, params.sip_device_id);
    const camera = await gb.bind(fakeDb('camera'), 'DEV-1', params, null, null);
    assert.strictEqual(camera.sip_device_id, params.sip_device_id);
    await assert.rejects(() => gb.bind(fakeDb('gps'), 'DEV-1', params, null, null), /只有摄像机或执法记录仪设备可绑定/);
    await assert.rejects(() => gb.bind(fakeDb('bodycam'), 'DEV-1', { sip_device_id: '123' }, null, null), /20 位数字/);
});

test('Alarm 解析：缺省经纬度为 null，不落成 0', () => {
    const a = alarm.parseAlarm('<Notify><CmdType>Alarm</CmdType><SN>1</SN>'
        + '<DeviceID>34020000001320000780</DeviceID><AlarmPriority>1</AlarmPriority>'
        + '<AlarmMethod>1</AlarmMethod><AlarmTime>2026-12-19T20:17:36</AlarmTime>'
        + '<AlarmDescription>VM780 SOS 紧急报警</AlarmDescription><AlarmType>1</AlarmType>'
        + '<AlarmStatus>1</AlarmStatus></Notify>');
    assert.strictEqual(a.longitude, null);
    assert.strictEqual(a.latitude, null);
    assert.strictEqual(a.description, 'VM780 SOS 紧急报警');
});
