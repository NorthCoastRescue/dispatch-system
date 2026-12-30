/**
 * 设备告警统一业务对象单元测试（不连接数据库与 MQTT Broker）：
 * - 消息语义分类与恢复判定（不硬编码厂商字段）
 * - 阈值规则优先级与继承（设备 > 组织 > 全局 > 默认）
 * - 入库告警评估：低电量去重/恢复、普通故障、SOS 走调度事件、未识别待映射、WBGT 不产生告警
 * - MQTT 幂等键（消息 ID 优先；无时间不丢弃周期数据）
 * - GB28181 报警语义分流（bodycam SOS vs 视频设备告警）
 * - MQTT SOS 事件幂等与字段（createForDeviceSos）
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');
const deviceAlarms = require(path.join(ROOT, 'apps/device/lib/deviceAlarms'));
const { dedupeInfo } = require(path.join(ROOT, 'apps/device/lib/mqttManager'));
const { classifyGbAlarm } = require(path.join(ROOT, 'apps/device/lib/alarms'));
const { createForDeviceSos } = require(path.join(ROOT, 'apps/rms/lib/deviceAlarmEvents'));

function memDb(opts) {
    const o = opts || {};
    const state = {
        alarms: [],
        audits: [],
        rules: o.rules || [],
        nextId: 1
    };
    const db = {
        state,
        async query(sql, params) {
            const text = String(sql);
            const p = params || [];
            if (/FROM device_alarm_rules WHERE enabled=1/.test(text)) return [state.rules];
            if (/FROM device_admin_logs/.test(text)) return [state.audits];
            if (/INSERT INTO device_admin_logs/.test(text)) {
                state.audits.push({
                    device_no: p[0], action: p[1], actor: p[3],
                    before: p[4] ? JSON.parse(p[4]) : null,
                    after: p[5] ? JSON.parse(p[5]) : null
                });
                return [{ insertId: state.audits.length }];
            }
            if (/SELECT id, username, role FROM users WHERE disabled=0/.test(text)) return [[]];
            if (/SELECT \* FROM device_alarms WHERE active_dedupe=\? AND status IN/.test(text)) {
                return [state.alarms.filter((a) => a.active_dedupe === p[0]
                    && (a.status === 'active' || a.status === 'acknowledged'))];
            }
            if (/SELECT \* FROM device_alarms WHERE active_dedupe=\?/.test(text)) {
                return [state.alarms.filter((a) => a.active_dedupe === p[0])];
            }
            if (/SELECT \* FROM device_alarms WHERE id=\?/.test(text)) {
                return [state.alarms.filter((a) => Number(a.id) === Number(p[0]))];
            }
            if (/INSERT INTO device_alarms/.test(text)) {
                const id = state.nextId++;
                const row = {
                    id, device_id: p[0], device_no: p[1], device_name: p[2],
                    branch_id: p[3], site_id: p[4], agency_id: p[5],
                    alarm_type: p[6], alarm_level: p[7], source: p[8],
                    title: p[9], summary: p[10], detail_json: p[11], raw_text: p[12],
                    status: 'active', active_dedupe: p[13], repeat_count: 1,
                    first_at: p[14] || '2026-12-29 10:00:00', last_at: p[15] || '2026-12-29 10:00:00',
                    event_id: p[16], gb_alarm_id: p[17]
                };
                state.alarms.push(row);
                return [{ insertId: id }];
            }
            if (/UPDATE device_alarms\s+SET device_name=\?/.test(text)) {
                const row = state.alarms.find((a) => Number(a.id) === Number(p[10]));
                if (row && (row.status === 'active' || row.status === 'acknowledged')) {
                    row.device_name = p[0]; row.alarm_level = p[4]; row.source = p[5];
                    row.title = p[6]; row.summary = p[7]; row.last_at = '2026-12-29 10:05:00';
                    row.repeat_count = (Number(row.repeat_count) || 1) + 1;
                }
                return [{ affectedRows: row ? 1 : 0 }];
            }
            if (/UPDATE device_alarms\s+SET status='recovered'/.test(text)) {
                const row = state.alarms.find((a) => Number(a.id) === Number(p[0]));
                if (row && (row.status === 'active' || row.status === 'acknowledged')) {
                    row.status = 'recovered'; row.recovered_at = '2026-12-29 10:10:00'; row.active_dedupe = null;
                }
                return [{ affectedRows: row ? 1 : 0 }];
            }
            throw new Error('unexpected sql: ' + text.slice(0, 120));
        }
    };
    return db;
}

const DEVICE = {
    id: 7, device_no: 'SIM-MQTT-ALARM-001', name: '测试报警器',
    device_type: 'sensor', access_protocol: 'mqtt', branch_id: 14, site_id: 0, agency_id: 0
};

function pts(pairs) {
    return Object.keys(pairs).map((k) => {
        const v = pairs[k];
        return typeof v === 'number'
            ? { metric_code: k, value_num: v }
            : { metric_code: k, value_text: v };
    });
}

test('语义分类：SOS/低电量/故障/正常/未知与复合恢复值', () => {
    assert.equal(deviceAlarms.eventTypeKey('sos'), 'sos');
    assert.equal(deviceAlarms.eventTypeKey('emergency_button'), 'sos');
    assert.equal(deviceAlarms.eventTypeKey('紧急报警'), 'sos');
    assert.equal(deviceAlarms.eventTypeKey('low_battery'), 'low_battery');
    assert.equal(deviceAlarms.eventTypeKey('battery_low'), 'low_battery');
    assert.equal(deviceAlarms.eventTypeKey('device_fault'), 'fault');
    assert.equal(deviceAlarms.eventTypeKey('故障'), 'fault');
    assert.equal(deviceAlarms.eventTypeKey('normal'), 'normal');
    assert.equal(deviceAlarms.eventTypeKey('fault_recovered'), 'normal');
    assert.equal(deviceAlarms.eventTypeKey('alarm_cleared'), 'normal');
    assert.equal(deviceAlarms.eventTypeKey('battery_recovered'), 'normal');
    assert.equal(deviceAlarms.eventTypeKey('厂家私有代码X9'), 'unknown');
    assert.equal(deviceAlarms.isRecoveryValue('正常'), true);
    assert.equal(deviceAlarms.isRecoveryValue('alarm'), false);
    assert.equal(deviceAlarms.isAlarmValue('fault'), true);
    assert.equal(deviceAlarms.isNeutralValue(''), true);
});

test('阈值规则：设备规则 > 组织规则（站点/单位越具体优先）> 全局 > 代码默认', async () => {
    deviceAlarms.clearRuleCache();
    const rules = [
        { id: 1, branch_id: 0, site_id: 0, agency_id: 0, device_no: '', battery_low_pct: 25, heartbeat_interval_sec: 90, enabled: 1 },
        { id: 2, branch_id: 14, site_id: 0, agency_id: 0, device_no: '', battery_low_pct: 30, enabled: 1 },
        { id: 3, branch_id: 14, site_id: 3, agency_id: 0, device_no: '', battery_low_pct: 35, enabled: 1 },
        { id: 4, branch_id: 14, site_id: 3, agency_id: 4, device_no: '', battery_low_pct: 40, enabled: 1 },
        { id: 5, branch_id: 14, site_id: 0, agency_id: 0, device_no: 'SIM-MQTT-ALARM-001', battery_low_pct: 15, enabled: 1 }
    ];
    const db = memDb({ rules });

    const dev = Object.assign({}, DEVICE);
    const r1 = await deviceAlarms.effectiveRule(db, dev);
    assert.equal(r1.source, 'device_rule');
    assert.equal(r1.battery_low_pct, 15);
    assert.equal(r1.heartbeat_interval_sec, 60, '设备规则未填字段沿用默认');

    deviceAlarms.clearRuleCache();
    const r2 = await deviceAlarms.effectiveRule(db, Object.assign({}, DEVICE, { device_no: 'OTHER', site_id: 3, agency_id: 4 }));
    assert.equal(r2.source, 'org_rule');
    assert.equal(r2.battery_low_pct, 40);

    deviceAlarms.clearRuleCache();
    const r3 = await deviceAlarms.effectiveRule(db, Object.assign({}, DEVICE, { device_no: 'OTHER', site_id: 3, agency_id: 0 }));
    assert.equal(r3.battery_low_pct, 35);

    deviceAlarms.clearRuleCache();
    const r4 = await deviceAlarms.effectiveRule(db, Object.assign({}, DEVICE, { device_no: 'OTHER', site_id: 99, agency_id: 0 }));
    assert.equal(r4.battery_low_pct, 30, '分局级规则覆盖该分局下未单独配置的站点');

    deviceAlarms.clearRuleCache();
    const r5 = await deviceAlarms.effectiveRule(db, Object.assign({}, DEVICE, { device_no: 'OTHER', branch_id: 99 }));
    assert.equal(r5.source, 'global_rule');
    assert.equal(r5.battery_low_pct, 25);

    deviceAlarms.clearRuleCache();
    const r6 = await deviceAlarms.effectiveRule(db, Object.assign({}, DEVICE, { device_no: 'OTHER', branch_id: 0 }));
    assert.equal(r6.source, 'global_rule');
    assert.equal(r6.battery_low_pct, 25);

    deviceAlarms.clearRuleCache();
    const r7 = await deviceAlarms.effectiveRule(memDb({ rules: [] }), DEVICE);
    assert.equal(r7.source, 'defaults');
    assert.equal(r7.battery_low_pct, 20);
    assert.equal(r7.heartbeat_interval_sec + r7.offline_tolerance_sec, 300);
});

test('低电量：持续低电量更新同一活动告警，恢复后记录恢复且不创建调度事件', async () => {
    deviceAlarms.clearRuleCache();
    const db = memDb();
    const events = [];
    const original = require(path.join(ROOT, 'apps/rms/lib/deviceAlarmEvents'));
    const originalHandle = original.handle;
    original.handle = async (d, payload) => { events.push(payload); return { event_id: 1 }; };
    try {
        await deviceAlarms.evaluateIngest(db, DEVICE, pts({ battery_level: 12 }), '2026-12-29 10:00:00', { source: 'mqtt' });
        assert.equal(db.state.alarms.length, 1);
        assert.equal(db.state.alarms[0].alarm_type, 'low_battery');
        assert.equal(db.state.alarms[0].status, 'active');
        assert.equal(db.state.alarms[0].repeat_count, 1);
        assert.ok(db.state.audits.some((a) => a.action === 'device.alarm.triggered'));

        await deviceAlarms.evaluateIngest(db, DEVICE, pts({ battery_level: 10 }), '2026-12-29 10:05:00', { source: 'mqtt' });
        assert.equal(db.state.alarms.length, 1, '持续低电量不新建告警');
        assert.equal(db.state.alarms[0].repeat_count, 2);

        await deviceAlarms.evaluateIngest(db, DEVICE, pts({ battery_level: 80 }), '2026-12-29 10:10:00', { source: 'mqtt' });
        assert.equal(db.state.alarms.length, 1);
        assert.equal(db.state.alarms[0].status, 'recovered');
        assert.ok(db.state.audits.some((a) => a.action === 'device.alarm.recovered'));
        assert.equal(events.length, 0, '低电量不得创建调度事件');
    } finally {
        original.handle = originalHandle;
    }
});

test('普通故障：故障上报产生设备告警，恢复语义结束告警', async () => {
    deviceAlarms.clearRuleCache();
    const db = memDb();
    await deviceAlarms.evaluateIngest(db, DEVICE,
        pts({ event_type: 'device_fault', alarm_status: 'alarm', fault_code: 'E01' }),
        '2026-12-29 10:00:00', { source: 'mqtt', rawText: '{"event_type":"device_fault"}' });
    assert.equal(db.state.alarms.length, 1);
    assert.equal(db.state.alarms[0].alarm_type, 'device_fault');
    assert.ok(db.state.alarms[0].raw_text && db.state.alarms[0].raw_text.includes('device_fault'));

    await deviceAlarms.evaluateIngest(db, DEVICE,
        pts({ event_type: 'fault_recovered', alarm_status: 'normal' }),
        '2026-12-29 10:03:00', { source: 'mqtt' });
    assert.equal(db.state.alarms.length, 1);
    assert.equal(db.state.alarms[0].status, 'recovered');
});

test('SOS：进入调度事件链路，不写设备告警也不按低电量处理', async () => {
    deviceAlarms.clearRuleCache();
    const db = memDb();
    const handled = [];
    const original = require(path.join(ROOT, 'apps/rms/lib/deviceAlarmEvents'));
    const originalHandle = original.handle;
    original.handle = async (d, payload) => { handled.push(payload); return { event_id: 88, duplicate: false }; };
    try {
        await deviceAlarms.evaluateIngest(db, DEVICE,
            pts({ event_type: 'sos', alarm_status: 'alarm', battery_level: 8 }),
            '2026-12-29 10:00:00', { source: 'mqtt', latitude: 38.9, longitude: 121.6, rawText: '{"event_type":"sos"}' });
        assert.equal(handled.length, 1);
        assert.equal(handled[0].trigger, 'mqtt_sos');
        assert.equal(handled[0].alarm.latitude, 38.9);
        assert.equal(handled[0].alarm.battery_level, 8);
        assert.equal(db.state.alarms.length, 0, 'SOS 不得写入设备告警');
        assert.ok(db.state.audits.some((a) => a.action === 'device.sos.received' && a.after.event_id === 88));
    } finally {
        original.handle = originalHandle;
    }
});

test('未识别告警语义：仅记录待映射审计，不猜测业务类型', async () => {
    deviceAlarms.clearRuleCache();
    const db = memDb();
    await deviceAlarms.evaluateIngest(db, DEVICE,
        pts({ event_type: 'vendor_x9', alarm_status: 'alarm' }),
        '2026-12-29 10:00:00', { source: 'mqtt' });
    assert.equal(db.state.alarms.length, 0);
    const audit = db.state.audits.find((a) => a.action === 'device.alarm.unmapped');
    assert.ok(audit, '应记录待映射审计');
    assert.equal(audit.after.event_type, 'vendor_x9');
});

test('WBGT 数据不进入设备告警', async () => {
    deviceAlarms.clearRuleCache();
    const db = memDb();
    await deviceAlarms.evaluateIngest(db, Object.assign({}, DEVICE, { device_type: 'sensor' }),
        pts({ wbgt: 37.5, temperature: 38, humidity: 70 }),
        '2026-12-29 10:00:00', { source: 'mqtt' });
    assert.equal(db.state.alarms.length, 0);
    assert.equal(db.state.audits.length, 0);
});

test('MQTT 幂等键：消息 ID 优先；无 ID 按发生时间+语义+指纹；无时间不丢弃周期数据', () => {
    const topic = 'areon/14/devices/SIM-MQTT-GPS-001/up';
    const a = dedupeInfo(topic, 'SIM-MQTT-GPS-001', JSON.stringify({ msg_id: 'm-1', battery_level: 50, timestamp: '2026-12-29T10:00:00Z' }));
    const b = dedupeInfo(topic, 'SIM-MQTT-GPS-001', JSON.stringify({ msg_id: 'm-1', battery_level: 49, timestamp: '2026-12-29T10:00:05Z' }));
    assert.equal(a.reason, 'message_id');
    assert.equal(a.key, b.key, '同一消息 ID 判定为重复投递');

    const c = dedupeInfo(topic, 'SIM-MQTT-GPS-001', JSON.stringify({ timestamp: '2026-12-29T10:00:00Z', battery_level: 50 }));
    const d = dedupeInfo(topic, 'SIM-MQTT-GPS-001', JSON.stringify({ timestamp: '2026-12-29T10:00:00Z', battery_level: 50 }));
    const e = dedupeInfo(topic, 'SIM-MQTT-GPS-001', JSON.stringify({ timestamp: '2026-12-29T10:00:05Z', battery_level: 50 }));
    assert.equal(c.reason, 'occurrence_fingerprint');
    assert.equal(c.key, d.key, '相同发生时间与内容判为传输重复');
    assert.notEqual(c.key, e.key, '不同发生时间的相同数值是新的测量');

    const f = dedupeInfo(topic, 'SIM-MQTT-GPS-001', JSON.stringify({ battery_level: 50 }));
    assert.equal(f, null, '无消息 ID 且无发生时间不得按内容哈希丢弃');
    const g = dedupeInfo(topic, 'SIM-MQTT-GPS-001', JSON.stringify({ msg_id: 'm-2' }));
    assert.notEqual(a.key, g.key);
});

test('GB28181 报警语义分流：bodycam SOS 走事件，视频运行异常走设备告警', () => {
    assert.deepEqual(classifyGbAlarm({ device_type: 'bodycam' }, { description: 'VM780 SOS 紧急报警' }), { kind: 'sos' });
    assert.equal(classifyGbAlarm({ device_type: 'bodycam' }, { description: '设备报警' }).kind, 'sos');
    assert.equal(classifyGbAlarm({ device_type: 'bodycam' }, { description: '视频遮挡报警' }).type, 'video_occlusion');
    assert.equal(classifyGbAlarm({ device_type: 'camera' }, { description: '视频画面遮挡' }).type, 'video_occlusion');
    assert.equal(classifyGbAlarm({ device_type: 'camera' }, { description: '视频冲击异常' }).type, 'video_shock');
    assert.equal(classifyGbAlarm({ device_type: 'camera' }, { description: '存储空间已满' }).type, 'video_storage_full');
    assert.equal(classifyGbAlarm({ device_type: 'camera' }, { description: '存储空间不足' }).type, 'video_storage_low');
    assert.equal(classifyGbAlarm({ device_type: 'camera' }, { description: '设备离线' }).type, 'video_offline');
    assert.equal(classifyGbAlarm({ device_type: 'camera' }, { description: '未知报警' }).type, 'video_alarm');
});

test('MQTT SOS 事件：幂等（未完成不重复建）、关联设备/绑定人员/组织/定位', async () => {
    const calls = [];
    const db = {
        async query(sql, params) {
            const text = String(sql);
            calls.push({ text, params: params || [] });
            if (/FROM device_event_links l LEFT JOIN events e/.test(text)) return [[]];
            if (/FROM device_bindings b/.test(text)) {
                return [[{ id: 3, subject_type: 'member', subject_id: 111, subject_label: '测试队员', member_name: '测试队员', branch_id: 14, site_id: 5, agency_id: 6 }]];
            }
            if (/WHERE u\.member_id=\?/.test(text)) return [[{ id: 169, username: 'sim_field_a', status: 1, display_name: '测试队员' }]];
            if (/FROM positions_latest WHERE device_id=\?/.test(text)) return [[]];
            if (/SELECT COALESCE\(MAX\(CAST\(SUBSTRING_INDEX/.test(text)) return [[{ n: 0 }]];
            if (/INSERT INTO events/.test(text)) return [{ insertId: 901 }];
            if (/UPDATE events SET event_no/.test(text)) return [{ affectedRows: 1 }];
            if (/INSERT INTO device_event_links/.test(text)) return [{ affectedRows: 1 }];
            if (/UPDATE users SET status = 5/.test(text)) return [{ affectedRows: 1 }];
            throw new Error('unexpected sql: ' + text.slice(0, 120));
        }
    };
    const out = await createForDeviceSos(db, {
        trigger: 'mqtt_sos',
        device: { id: 7, device_no: 'SIM-MQTT-ALARM-001', name: '测试报警器', device_type: 'sensor', branch_id: 14, site_id: 5, agency_id: 6 },
        alarm: { description: 'SOS 紧急报警', event_type: 'sos', alarm_time: '2026-12-29 10:00:00', latitude: 38.914, longitude: 121.614, battery_level: 8 }
    });
    assert.equal(out.event_id, 901);
    assert.equal(out.trigger, 'mqtt_sos');
    assert.equal(out.source, 'device');
    assert.equal(out.priority, 1);
    assert.equal(out.location.latitude, 38.914);
    assert.equal(out.location.longitude, 121.614);
    assert.equal(out.binding.subject_id, 111);
    assert.equal(out.emergency.userId, 169);
    assert.ok(out.description.includes('MQTT 紧急按钮/SOS'));
    assert.ok(out.description.includes('电量：8%'));
    const insert = calls.find((c) => /INSERT INTO events/.test(c.text));
    assert.equal(insert.params[insert.params.length - 1], 169, '事件 responder_id 关联绑定人员账号');
    const link = calls.find((c) => /INSERT INTO device_event_links/.test(c.text));
    assert.deepEqual(link.params, ['SIM-MQTT-ALARM-001', 901]);

    // 已存在未完成 SOS 链接 → 直接返回已有事件，不重复创建
    const dupCalls = [];
    const dupDb = {
        async query(sql, params) {
            const text = String(sql);
            dupCalls.push(text);
            if (/FROM device_event_links l LEFT JOIN events e/.test(text)) {
                return [[{ event_id: 901, status: '未完成', event_no: '20261229-0001' }]];
            }
            throw new Error('unexpected sql: ' + text.slice(0, 120));
        }
    };
    const dup = await createForDeviceSos(dupDb, {
        device: { id: 7, device_no: 'SIM-MQTT-ALARM-001', device_type: 'sensor' },
        alarm: { description: 'SOS 紧急报警' }
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.event_id, 901);
    assert.equal(dupCalls.some((s) => /INSERT INTO events/.test(s)), false, '重复 SOS 不得再建事件');
});
