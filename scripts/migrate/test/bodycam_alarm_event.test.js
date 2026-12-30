/**
 * 执法记录仪报警归入事件与绑定人员紧急状态联动（数据层单元测试，不连接数据库）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');
const { createForBodycamAlarm } = require(path.join(ROOT, 'apps/rms/lib/deviceAlarmEvents'));

function fakeDb(opts) {
    const o = opts || {};
    const calls = [];
    const db = {
        calls,
        async query(sql, params) {
            const text = String(sql);
            calls.push({ sql: text, params: params || [] });
            if (/SELECT id, event_id FROM device_gb28181_alarms WHERE id=\?/.test(text)) {
                return [o.alarmRow ? [o.alarmRow] : []];
            }
            if (/FROM device_bindings b/.test(text)) {
                return [o.binding ? [o.binding] : []];
            }
            if (/WHERE u\.member_id=\?/.test(text)) {
                return [o.user ? [o.user] : []];
            }
            if (/FROM device_positions/.test(text)) {
                return [o.position ? [o.position] : []];
            }
            if (/SELECT id FROM branches/.test(text)) {
                return [o.branches || [{ id: 1 }]];
            }
            if (/INSERT INTO events/.test(text)) {
                return [{ insertId: o.eventId || 501, affectedRows: 1 }];
            }
            if (/SELECT COALESCE\(MAX\(CAST\(SUBSTRING_INDEX/.test(text)) {
                return [[{ n: o.seq || 0 }]];
            }
            if (/UPDATE events SET event_no/.test(text)) {
                return [{ affectedRows: 1 }];
            }
            if (/UPDATE device_gb28181_alarms/.test(text)) {
                return [{ affectedRows: 1 }];
            }
            if (/UPDATE users SET status = 5/.test(text)) {
                return [{ affectedRows: 1 }];
            }
            throw new Error('unexpected sql: ' + text.slice(0, 120));
        }
    };
    return db;
}

const DEVICE = {
    id: 9,
    device_no: 'VM780-001',
    name: '值班执法记录仪',
    device_type: 'bodycam',
    branch_id: 2,
    site_id: 3,
    agency_id: 4
};

const ALARM = {
    id: 88,
    alarm_time: '2026-12-21 12:00:00',
    alarm_priority: '1',
    alarm_type: '1',
    description: 'VM780 SOS 紧急报警',
    latitude: 38.914,
    longitude: 121.614
};

test('执法记录仪报警：自动创建事件并按 WGS84 保存定位', async () => {
    const db = fakeDb({
        binding: {
            id: 5, subject_type: 'member', subject_id: 79, subject_label: '测试队员',
            member_name: '测试队员', branch_id: 2, site_id: 3, agency_id: 4
        },
        user: { id: 21, username: 'member79', status: 1, display_name: '测试队员' }
    });
    const out = await createForBodycamAlarm(db, { alarm: ALARM, device: DEVICE });
    assert.ok(out && out.event_id === 501);
    assert.equal(out.event_no.startsWith('2026'), true);
    assert.equal(out.source, 'device');
    assert.equal(out.priority, 1);
    assert.equal(out.location.latitude, 38.914);
    assert.equal(out.location.longitude, 121.614);
    assert.ok(out.title.includes('值班执法记录仪'));
    assert.ok(out.description.includes('VM780 SOS 紧急报警'));
    assert.ok(out.description.includes('测试队员'));

    const insert = db.calls.find((c) => /INSERT INTO events/.test(c.sql));
    assert.ok(insert, '应写入 events');
    assert.equal(insert.params[0], out.title);
    assert.equal(insert.params[2], 1);
    assert.ok(insert.params.includes('outdoor'));
    assert.equal(insert.params[insert.params.length - 1], 21, '事件 responder_id 关联绑定人员账号');

    const link = db.calls.find((c) => /UPDATE device_gb28181_alarms/.test(c.sql));
    assert.ok(link, '应回写报警 event_id');
    assert.equal(link.params[0], 501);
    assert.equal(link.params[1], 88);

    const statusUpdate = db.calls.find((c) => /UPDATE users SET status = 5/.test(c.sql));
    assert.ok(statusUpdate, '绑定人员账号应置为紧急状态');
    assert.deepEqual(statusUpdate.params, [501, 21]);
    assert.equal(out.emergency.userId, 21);
    assert.equal(out.emergency.toStatus, 5);
});

test('执法记录仪报警：未绑定人员时仅创建事件，不改人员状态', async () => {
    const db = fakeDb({ position: { latitude: 30.5, longitude: 120.5 } });
    const out = await createForBodycamAlarm(db, {
        alarm: Object.assign({}, ALARM, { latitude: null, longitude: null }),
        device: DEVICE
    });
    assert.ok(out && out.event_id === 501);
    assert.equal(out.emergency, null);
    assert.equal(out.location.latitude, 30.5, '无报警坐标时回落到设备最新有效定位');
    assert.equal(out.location.longitude, 120.5);
    assert.equal(db.calls.some((c) => /UPDATE users SET status = 5/.test(c.sql)), false);
    const insert = db.calls.find((c) => /INSERT INTO events/.test(c.sql));
    assert.equal(insert.params[insert.params.length - 1], null);
});

test('非执法记录仪报警不自动创建事件', async () => {
    const db = fakeDb({});
    const out = await createForBodycamAlarm(db, {
        alarm: ALARM,
        device: Object.assign({}, DEVICE, { device_type: 'camera' })
    });
    assert.equal(out, null);
    assert.equal(db.calls.length, 0);
});

test('已关联事件的报警幂等返回，不重复建事件', async () => {
    const db = fakeDb({ alarmRow: { id: 88, event_id: 321 } });
    const out = await createForBodycamAlarm(db, { alarm: ALARM, device: DEVICE });
    assert.deepEqual(out, { duplicate: true, event_id: 321 });
    assert.equal(db.calls.some((c) => /INSERT INTO events/.test(c.sql)), false);
});

test('GB28181 报警记录：bodycam 报警把自身经纬度传给事件创建', async () => {
    const deviceAlarmEvents = require(path.join(ROOT, 'apps/rms/lib/deviceAlarmEvents'));
    const alarms = require(path.join(ROOT, 'apps/device/lib/alarms'));
    let captured = null;
    deviceAlarmEvents.register(async (payload) => {
        captured = payload;
        return { duplicate: false, event_id: 900, emergency: { userId: 5 } };
    });
    const db = {
        async query(sql) {
            const text = String(sql);
            if (/FROM device_gb28181_channels/.test(text)) return [[]];
            if (/FROM device_gb28181_alarms\s+WHERE device_id=\?/.test(text)) return [[]];
            if (/FROM devices WHERE id=\?/.test(text)) return [[Object.assign({ id: 9 }, DEVICE)]];
            if (/INSERT INTO device_gb28181_alarms/.test(text)) return [{ insertId: 77, affectedRows: 1 }];
            if (/INSERT INTO device_admin_logs/.test(text)) return [{ affectedRows: 1 }];
            throw new Error('unexpected sql: ' + text.slice(0, 100));
        }
    };
    try {
        const res = await alarms.record(db,
            { device_id: 9, device_no: 'VM780-001', sip_device_id: '34020000001320009911' },
            {
                event: 'alarm', channel_id: '34020000001320009911',
                alarm: {
                    alarm_time: '2026-12-21T12:00:00', alarm_priority: '1', alarm_type: '1',
                    description: 'SOS 紧急报警', latitude: 38.914, longitude: 121.614, dedupe_key: 'k1'
                }
            });
        assert.equal(res.event_id, 900);
        assert.ok(captured, '应回调事件创建');
        assert.equal(captured.alarm.latitude, 38.914);
        assert.equal(captured.alarm.longitude, 121.614);
        assert.equal(captured.device.device_type, 'bodycam');
    } finally {
        deviceAlarmEvents.register(null);
    }
});

test('执法记录仪报警：事件与人员状态写入失败时整体回滚', async () => {
    const conn = { begin: 0, commit: 0, rollback: 0, release: 0 };
    const base = fakeDb({
        binding: { id: 5, subject_type: 'member', subject_id: 79, subject_label: '测试队员', member_name: '测试队员' },
        user: { id: 21, username: 'member79', status: 1, display_name: '测试队员' }
    });
    const connDb = {
        query: (sql, params) => base.query(sql, params),
        async getConnection() {
            return {
                async query(sql, params) {
                    if (/UPDATE users SET status = 5/.test(String(sql))) throw new Error('users update failed');
                    return base.query(sql, params);
                },
                async beginTransaction() { conn.begin += 1; },
                async commit() { conn.commit += 1; },
                async rollback() { conn.rollback += 1; },
                release() { conn.release += 1; }
            };
        }
    };
    await assert.rejects(
        () => createForBodycamAlarm(connDb, { alarm: ALARM, device: DEVICE }),
        /users update failed/
    );
    assert.deepEqual(conn, { begin: 1, commit: 0, rollback: 1, release: 1 });
});
