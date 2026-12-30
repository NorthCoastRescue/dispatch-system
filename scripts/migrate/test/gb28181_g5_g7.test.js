/**
 * G5/G6/G7 协议层单元测试：RecordInfo、PTZCmd、Alarm、回放 SDP。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const record = require('../../../services/gb28181/sip/record');
const ptz = require('../../../services/gb28181/sip/ptz');
const alarm = require('../../../services/gb28181/sip/alarm');
const sdp = require('../../../services/gb28181/sip/sdp');
const alarms = require('../../../apps/device/lib/alarms');

const RECORD_XML = `<?xml version="1.0" encoding="GB2312"?>
<Response><CmdType>RecordInfo</CmdType><SN>7</SN><DeviceID>34020000001320000001</DeviceID>
<Name>防暴半球</Name><SumNum>2</SumNum><RecordList Num="2">
<Item><DeviceID>34020000001320000001</DeviceID><Name>202612131000</Name>
<FilePath>/record/1000.mp4</FilePath><StartTime>2026-12-13T10:00:00</StartTime>
<EndTime>2026-12-13T10:10:00</EndTime><Type>time</Type><FileSize>104857600</FileSize></Item>
<Item><DeviceID>34020000001320000001</DeviceID><Name>202612131100</Name>
<FilePath>/record/1100.mp4</FilePath><StartTime>2026-12-13T11:00:00</StartTime>
<EndTime>2026-12-13T11:05:00</EndTime><Type>alarm</Type><FileSize>52428800</FileSize></Item>
</RecordList></Response>`;

test('RecordInfo 解析多文件与类型/大小', () => {
    const parsed = record.parseRecordInfo(RECORD_XML);
    assert.equal(parsed.sn, 7);
    assert.equal(parsed.sum, 2);
    assert.equal(parsed.items.length, 2);
    assert.equal(parsed.items[0].file_path, '/record/1000.mp4');
    assert.equal(parsed.items[0].start_time, '2026-12-13T10:00:00');
    assert.equal(parsed.items[1].type, 'alarm');
    assert.equal(parsed.items[1].file_size, 52428800);
});

test('RecordCollector 多包聚合按文件去重并完成', async () => {
    const collector = new record.RecordCollector({ timeoutMs: 50, idleMs: 20 });
    const one = record.parseRecordInfo(RECORD_XML.replace('<SumNum>2</SumNum>', '<SumNum>3</SumNum>'));
    collector.accept(one);
    collector.accept(one);
    const result = await collector.wait();
    assert.equal(result.records.length, 2);
    assert.equal(result.complete, false);
    assert.equal(result.reason, 'idle');
});

test('PTZCmd 方向/停止/变倍/预置位编码与校验码', () => {
    assert.equal(ptz.buildPtzCmd({ command: 'up', speed: 31 }), 'A50F0108001F00DC');
    assert.equal(ptz.buildPtzCmd({ command: 'left', speed: 31 }), 'A50F01021F0000D6');
    assert.equal(ptz.buildPtzCmd({ command: 'stop' }), 'A50F0100000000B5');
    assert.equal(ptz.buildPtzCmd({ command: 'zoom-in' }), 'A50F0110000010D5');
    assert.equal(ptz.buildPtzCmd({ command: 'preset-set', preset: 1 }), 'A50F018100010037');
    assert.equal(ptz.buildPtzCmd({ command: 'preset-goto', preset: 1 }), 'A50F018200010038');
    assert.equal(ptz.buildPtzCmd({ command: 'preset-set', preset: 0 }), null);
    assert.equal(ptz.buildPtzCmd({ command: 'unknown' }), null);
});

test('Alarm 解析字段与去重键稳定', () => {
    const xml = '<Notify><CmdType>Alarm</CmdType><SN>3</SN>'
        + '<DeviceID>34020000001320000001</DeviceID><AlarmPriority>1</AlarmPriority>'
        + '<AlarmMethod>2</AlarmMethod><AlarmTime>2026-12-13T12:00:00</AlarmTime>'
        + '<AlarmDescription>视频遮挡</AlarmDescription><AlarmType>5</AlarmType>'
        + '<AlarmStatus>1</AlarmStatus><Longitude>113.1</Longitude><Latitude>23.2</Latitude></Notify>';
    const a = alarm.parseAlarm(xml);
    assert.equal(a.alarm_priority, '1');
    assert.equal(a.alarm_description || a.description, '视频遮挡');
    assert.equal(a.longitude, 113.1);
    assert.equal(a.dedupe_key.length, 64);
    const b = alarm.parseAlarm(xml);
    assert.equal(a.dedupe_key, b.dedupe_key);
    const c = alarm.parseAlarm(xml.replace('</AlarmStatus>', '</AlarmStatus>').replace('<AlarmStatus>1', '<AlarmStatus>0'));
    assert.equal(a.dedupe_key, c.dedupe_key, '状态变化不应改变报警身份键');
    assert.notEqual(a.dedupe_key, alarm.parseAlarm(xml.replace('视频遮挡', '视频遮挡-其他')).dedupe_key);
    assert.equal(alarm.parseAlarm('<Notify><DeviceID>1</DeviceID></Notify>'), null);
});

test('回放/下载 SDP 带时间范围与模式', () => {
    const playback = sdp.buildOffer({
        serverId: '34020000002000000001', ip: '192.168.1.9', port: 30000, ssrc: '0996944327',
        mode: 'playback', startTime: 1765584000, endTime: 1765587600,
        channelId: '34020000001320000001'
    });
    assert.match(playback, /s=Playback/);
    assert.match(playback, /u=34020000001320000001:0/);
    assert.match(playback, /t=1765584000 1765587600/);
    const download = sdp.buildOffer({
        serverId: '34020000002000000001', ip: '192.168.1.9', port: 30000, ssrc: '0996944327',
        mode: 'download', startTime: 1765584000, endTime: 1765587600,
        channelId: '34020000001320000001'
    });
    assert.match(download, /s=Download/);
    assert.match(download, /u=34020000001320000001:0/);
    assert.match(download, /a=downloadspeed:1/);
    const live = sdp.buildOffer({
        serverId: '34020000002000000001', ip: '192.168.1.9', port: 30000, ssrc: '0996944327'
    });
    assert.match(live, /s=Play\r\n/);
    assert.match(live, /t=0 0/);
});

test('GB28181 时间转数据库 DATETIME', () => {
    assert.equal(alarms.dbTime('2026-12-13T10:00:00'), '2026-12-13 10:00:00');
    assert.equal(alarms.dbTime('2026-12-13 10:00:00'), '2026-12-13 10:00:00');
    assert.equal(alarms.dbTime('not-a-time'), null);
});
