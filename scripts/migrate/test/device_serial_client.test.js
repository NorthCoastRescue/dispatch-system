/**
 * RS232 现场客户端接入：NMEA、分帧、WBGT 指标与风险规则、客户端配置与准入纯逻辑测试。
 * 不连接真实数据库/硬件；真实 Broker/串口联调另行报告。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const parser = require('../../../apps/device/lib/parser');
const serialParse = require('../../../apps/device/lib/serialParse');
const { FrameSplitter } = require('../../../apps/device/lib/serialFraming');
const serialNmea = require('../../../apps/device/lib/serialNmea');
const serialClients = require('../../../apps/device/lib/serialClients');
const serialWs = require('../../../apps/device/lib/serialWs');
const wbgtRisk = require('../../../apps/device/lib/wbgtRisk');

function nmea(body) {
    let xor = 0;
    for (let i = 0; i < body.length; i += 1) xor ^= body.charCodeAt(i) & 0xFF;
    return '$' + body + '*' + xor.toString(16).toUpperCase().padStart(2, '0');
}

test('NMEA：GGA/RMC 校验通过后解析坐标、海拔、卫星、速度、航向与设备时间', () => {
    const gga = nmea('GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,');
    const res = serialNmea.parse(gga, { receivedAt: new Date('2026-12-28T04:00:00Z') });
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    const by = {};
    res.points.forEach((p) => { by[p.metric_code] = p; });
    assert.ok(Math.abs(by.latitude.value_num - 48.1173) < 1e-4);
    assert.ok(Math.abs(by.longitude.value_num - 11.5166667) < 1e-4);
    assert.strictEqual(by.altitude.value_num, 545.4);
    assert.strictEqual(by.satellite_count.value_num, 8);
    assert.strictEqual(by.fix_quality.value_num, 1);
    assert.strictEqual(res.captured_at_source, 'device');
    assert.ok(by.measurement_timestamp.value_text);

    const rmc = nmea('GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W');
    const r2 = serialNmea.parse(rmc);
    assert.strictEqual(r2.ok, true, JSON.stringify(r2));
    const by2 = {};
    r2.points.forEach((p) => { by2[p.metric_code] = p; });
    assert.ok(Math.abs(by2.speed.value_num - 11.5235) < 1e-3);
    assert.strictEqual(by2.heading.value_num, 84.4);
    assert.strictEqual(r2.captured_at_source, 'device');
});

test('NMEA：校验和错误/缺失拒绝；无定位不产出经纬度；GSA/GSV 可解析', () => {
    const bad = nmea('GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,').replace(/\*[0-9A-F]{2}$/, '*00');
    const resBad = serialNmea.parse(bad);
    assert.strictEqual(resBad.ok, false);
    assert.strictEqual(resBad.error.code, 'nmea_checksum_failed');
    assert.strictEqual(serialNmea.parse('$GPGGA,123519').ok, false);

    const noFix = serialNmea.parse(nmea('GPGGA,123519,4807.038,N,01131.000,E,0,00,,,M,,M,,'));
    assert.strictEqual(noFix.ok, true);
    assert.strictEqual(noFix.points.some((p) => p.metric_code === 'latitude' || p.metric_code === 'longitude'), false);
    assert.strictEqual(noFix.points.find((p) => p.metric_code === 'fix_quality').value_num, 0);

    const gsa = serialNmea.parse(nmea('GPGSA,A,3,04,05,09,12,24,25,29,31,,,,,1.8,1.2,1.5'));
    assert.strictEqual(gsa.ok, true);
    const gsaBy = {};
    gsa.points.forEach((p) => { gsaBy[p.metric_code] = p; });
    assert.strictEqual(gsaBy.gps_fix_type.value_num, 3);
    assert.strictEqual(gsaBy.satellite_count.value_num, 8);
    assert.strictEqual(gsaBy.hdop.value_num, 1.2);

    const gsv = serialNmea.parse(nmea('GPGSV,2,1,08,01,40,083,41,02,17,308,42,03,10,123,43,04,25,250,44'));
    assert.strictEqual(gsv.ok, true);
    assert.strictEqual(gsv.points.find((p) => p.metric_code === 'satellite_count').value_num, 8);
});

test('解析模板：NMEA 格式校验/解析并输出标准化指标', () => {
    const v = parser.validateTemplate({ sentence_types: ['GGA', 'RMC'] }, {}, 'nmea');
    assert.strictEqual(v.ok, true, JSON.stringify(v.errors));
    const parsed = parser.parseMessage({ format: 'nmea', schema: v.schema, mapping: v.mapping },
        nmea('GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,'));
    assert.strictEqual(parsed.ok, true, JSON.stringify(parsed));
    assert.ok(parsed.points.some((p) => p.metric_code === 'latitude'));
    const disabled = parser.parseMessage({ format: 'nmea', schema: { sentence_types: ['RMC'] }, mapping: {} },
        nmea('GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,'));
    assert.strictEqual(disabled.ok, false);
    assert.strictEqual(disabled.error.code, 'nmea_sentence_disabled');
});

test('标准指标：WBGT/环境指标扩展与同义字段复用', () => {
    const schema = {
        root: 'object',
        fields: {
            ts: { type: 'datetime' },
            w: { type: 'number' },
            rh: { type: 'number' },
            ap: { type: 'number' },
            bg: { type: 'number' }
        }
    };
    const mapping = {
        time: { source: 'ts', type: 'datetime', time_format: 'auto' },
        fields: [
            { metric: 'wbgt', source: 'w', type: 'number', required: true, unit: 'C' },
            { metric: 'relative_humidity', source: 'rh', type: 'number', unit: '%' },
            { metric: 'air_pressure', source: 'ap', type: 'number', unit: 'hPa' },
            { metric: 'black_globe_temperature', source: 'bg', type: 'number', unit: 'C' },
            { metric: 'heat_stress_level', source: 'w', type: 'number' }
        ]
    };
    const v = parser.validateTemplate(schema, mapping, 'json');
    assert.strictEqual(v.ok, true, JSON.stringify(v.errors));
    const parsed = parser.parseMessage(v, { ts: '2026-12-28T10:00:00', w: 31.2, rh: 55, ap: 1002, bg: 34.5 });
    assert.strictEqual(parsed.ok, true, JSON.stringify(parsed));
    const by = {};
    parsed.points.forEach((p) => { by[p.metric_code] = p; });
    assert.strictEqual(by.wbgt.value_num, 31.2);
    assert.strictEqual(by.wbgt.unit, 'C');
    assert.strictEqual(by.humidity.value_num, 55);
    assert.strictEqual(by.pressure.value_num, 1002);
    assert.strictEqual(by.black_globe_temperature.value_num, 34.5);
    assert.strictEqual(by.relative_humidity, undefined, '同义字段归一化复用 humidity');
});

test('分帧扩展：JSON 连续/多行/嵌套流与长度字段分帧', () => {
    const js = new FrameSplitter({ mode: 'json_stream', max_frame_bytes: 128 });
    let r = js.feed(Buffer.from('noise{"a":1}{"b":{"c":"x}y"}}\n[1,2'));
    assert.deepStrictEqual(r.frames.map((f) => f.toString()), ['{"a":1}', '{"b":{"c":"x}y"}}']);
    assert.strictEqual(r.errors.some((e) => e.reason === 'noise_discarded'), true);
    r = js.feed(Buffer.from(',3]'));
    assert.deepStrictEqual(r.frames.map((f) => f.toString()), ['[1,2,3]']);

    const lf = new FrameSplitter({ mode: 'length_field', length_offset: 1, length_bytes: 2, length_endian: 'big', max_frame_bytes: 64 });
    const frame = Buffer.from([0xAA, 0x00, 0x05, 0x11, 0x22]);
    const frame2 = Buffer.from([0xAA, 0x00, 0x04, 0x33]);
    r = lf.feed(Buffer.concat([frame, frame2.subarray(0, 2)]));
    assert.deepStrictEqual(r.frames.map((f) => f.toString('hex')), ['aa00051122']);
    r = lf.feed(frame2.subarray(2));
    assert.deepStrictEqual(r.frames.map((f) => f.toString('hex')), ['aa000433']);

    const v = serialParse.validateFrameConfig({ mode: 'length_field', length_offset: 1, length_bytes: 2 }, 'schema.frame', []);
    assert.strictEqual(v.length_bytes, 2);
    const bad = [];
    serialParse.validateFrameConfig({ mode: 'length_field', length_bytes: 3 }, 'schema.frame', bad);
    assert.ok(bad.length > 0);
});

test('WBGT 热应激：阈值严格递增、风险等级与传感器异常跳过；客户端帧配置与准入检查', async () => {
    const rule = { low_max: 18, medium_max: 23, high_max: 28, very_high_max: 30, branch_id: 1, site_id: 0, agency_id: 0, scene: '', job_type: '' };
    assert.strictEqual(wbgtRisk.riskLevelOf(17.9, rule), 'low');
    assert.strictEqual(wbgtRisk.riskLevelOf(18, rule), 'medium');
    assert.strictEqual(wbgtRisk.riskLevelOf(23, rule), 'high');
    assert.strictEqual(wbgtRisk.riskLevelOf(28, rule), 'very_high');
    assert.strictEqual(wbgtRisk.riskLevelOf(30, rule), 'extreme');
    assert.strictEqual(wbgtRisk._private.validThresholds(rule), true);
    assert.strictEqual(wbgtRisk._private.validThresholds({ low_max: 20, medium_max: 18, high_max: 28, very_high_max: 30 }), false);
    assert.strictEqual(wbgtRisk._private.sensorBad({ sensor_status: 'fault' }), true);
    assert.strictEqual(wbgtRisk._private.sensorBad({ sensor_status: 'ok' }), false);

    const db = {
        query: async () => [[
            Object.assign({ id: 2, enabled: 1 }, rule, { job_type: '高温作业' }),
            Object.assign({ id: 1, enabled: 1 }, rule)
        ]]
    };
    const found = await wbgtRisk.findRule(db, { branch_id: 1, site_id: 0, agency_id: 0 }, { jobType: '高温作业' });
    assert.strictEqual(found.id, 2);
    const fallback = await wbgtRisk.findRule(db, { branch_id: 1, site_id: 0, agency_id: 0 }, {});
    assert.strictEqual(fallback.id, 1);

    assert.strictEqual(serialClients.clientFrameConfigOf('json', {}).mode, 'json_stream');
    assert.strictEqual(serialClients.clientFrameConfigOf('nmea', {}).mode, 'delimiter');
    assert.strictEqual(serialClients.clientFrameConfigOf('serial', { frame: { mode: 'fixed', length: 8 } }).mode, 'fixed');
    assert.strictEqual(serialClients.clientProtocolTypeOf('nmea', {}), 'nmea');
    assert.strictEqual(serialClients.clientProtocolTypeOf('serial', { payload_format: 'text' }), 'text');
    assert.strictEqual(serialClients.configVersionOf([{ a: 1 }]), serialClients.configVersionOf([{ a: 1 }]));

    const bad = serialWs._private.admissionError({
        client_status: 'pending', enabled: 1, device_status: 'enabled', access_protocol: 'rs232',
        c_branch_id: 1, d_branch_id: 1, c_site_id: 0, d_site_id: 0, c_agency_id: 0, d_agency_id: 0,
        p_id: 1, parser_status: 'active'
    }, true);
    assert.strictEqual(bad, 'client_disabled');
    const orgBad = serialWs._private.admissionError({
        client_status: 'enabled', enabled: 1, device_status: 'enabled', access_protocol: 'rs232',
        c_branch_id: 1, d_branch_id: 2, c_site_id: 0, d_site_id: 0, c_agency_id: 0, d_agency_id: 0,
        p_id: 1, parser_status: 'active'
    }, true);
    assert.strictEqual(orgBad, 'org_mismatch');
    const ok = serialWs._private.admissionError({
        client_status: 'enabled', enabled: 1, device_status: 'enabled', access_protocol: 'rs232',
        c_branch_id: 1, d_branch_id: 1, c_site_id: 0, d_site_id: 0, c_agency_id: 0, d_agency_id: 0,
        p_id: 1, parser_status: 'active'
    }, true);
    assert.strictEqual(ok, '');

    const decText = serialWs._private.decodeRawFrame({ raw_data: '{"lat":38.9}', data_format: 'json' }, 'json');
    assert.strictEqual(decText.ok, true);
    assert.strictEqual(decText.rawInput, '{"lat":38.9}');
    const decHex = serialWs._private.decodeRawFrame({ raw_data: 'AA 55 01', data_format: 'hex' }, 'binary');
    assert.strictEqual(decHex.ok, true);
    assert.strictEqual(decHex.byteLength, 3);
    assert.strictEqual(serialWs._private.decodeRawFrame({ raw_data: 'ZZ', data_format: 'hex' }, 'binary').ok, false);
});
