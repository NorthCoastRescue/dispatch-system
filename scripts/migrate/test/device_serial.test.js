/**
 * 设备管理阶段五：RS232 串口声明式解析、分帧与跨平台参数校验（纯逻辑，不连接数据库/真实硬件）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const parser = require('../../../apps/device/lib/parser');
const serialParse = require('../../../apps/device/lib/serialParse');
const { FrameSplitter } = require('../../../apps/device/lib/serialFraming');
const platform = require('../../../apps/device/lib/serialPlatform');

function buildSerialTemplate(schema, mapping) {
    const v = parser.validateTemplate(schema, mapping, 'serial');
    assert.strictEqual(v.ok, true, JSON.stringify(v.errors || []));
    return { format: v.format, schema: v.schema, mapping: v.mapping };
}

const BASE_SCHEMA = {
    payload_format: 'binary',
    frame: { mode: 'fixed', length: 5, max_frame_bytes: 32 },
    checksum: { type: 'sum8', offset: 4, length: 1 },
    fields: {
        temp: { type: 'number', offset: 0, length: 2, endian: 'big', signed: true, number_format: 'int', scale: 0.1 },
        humi: { type: 'number', offset: 2, length: 2, endian: 'little', signed: false, number_format: 'int', scale: 0.01 }
    }
};
const BASE_MAPPING = {
    fields: [
        { metric: 'temperature', source: 'temp', type: 'number', required: true, unit: 'C' },
        { metric: 'humidity', source: 'humi', type: 'number', unit: '%' }
    ]
};

/* ---------------- 跨平台参数与端口校验 ---------------- */

test('平台：Windows COM 与 Linux /dev 端口命名校验，拒绝错误平台格式', () => {
    assert.deepStrictEqual(platform.validatePortName('com3', 'win32'), { ok: true, port_name: 'COM3' });
    assert.strictEqual(platform.validatePortName('COM1', 'win32').ok, true);
    assert.strictEqual(platform.validatePortName('/dev/ttyUSB0', 'win32').ok, false);
    assert.strictEqual(platform.validatePortName('COM3', 'linux').ok, false);

    assert.strictEqual(platform.validatePortName('/dev/ttyS0', 'linux').ok, true);
    assert.strictEqual(platform.validatePortName('/dev/ttyUSB0', 'linux').ok, true);
    assert.strictEqual(platform.validatePortName('/dev/ttyACM0', 'linux').ok, true);
    assert.strictEqual(platform.validatePortName('/dev/pts/3', 'linux').ok, true);
    assert.strictEqual(platform.validatePortName('/dev/../etc/passwd', 'linux').ok, false);
    assert.strictEqual(platform.validatePortName('COM3', 'linux').ok, false);
    assert.strictEqual(platform.validatePortName('', 'linux').ok, false);
});

test('平台：串口参数校验（常见波特率、数据位、停止位、校验位、流控制、超时与重连）', () => {
    const ok = platform.validateParams({
        baud_rate: 115200, data_bits: 8, stop_bits: 1.5, parity: 'even',
        flow_control: 'hardware', receive_timeout_ms: 300, auto_reconnect: true, reconnect_interval_ms: 2000
    });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.params.stop_bits, 1.5);
    assert.strictEqual(ok.params.parity, 'even');

    assert.strictEqual(platform.validateParams({ baud_rate: 12345 }).ok, false);
    assert.strictEqual(platform.validateParams({ data_bits: 9 }).ok, false);
    assert.strictEqual(platform.validateParams({ stop_bits: 3 }).ok, false);
    assert.strictEqual(platform.validateParams({ parity: 'nope' }).ok, false);
    assert.strictEqual(platform.validateParams({ flow_control: 'dtr' }).ok, false);
    assert.strictEqual(platform.validateParams({ receive_timeout_ms: 1 }).ok, false);
    assert.strictEqual(platform.validateParams({ reconnect_interval_ms: 50 }).ok, false);
    assert.strictEqual(platform.validateParams({ auto_reconnect: 'maybe' }).ok, false);

    const opt = platform.toSerialPortOptions('/dev/ttyUSB0', ok.params);
    assert.strictEqual(opt.path, '/dev/ttyUSB0');
    assert.strictEqual(opt.baudRate, 115200);
    assert.strictEqual(opt.rtscts, true);
    assert.strictEqual(opt.xon, false);
});

test('平台：串口枚举（Windows 列表与 Linux /dev 补全及权限状态）', async () => {
    const winList = [{ path: 'COM3', manufacturer: 'USB', serialNumber: 'SN1' }];
    const winFakeSp = { SerialPort: { list: async () => winList } };
    const win = await platform.enumeratePorts({ platform: 'win32', serialPort: winFakeSp });
    assert.strictEqual(win.ok, true);
    assert.deepStrictEqual(win.ports.map((p) => p.path), ['COM3']);
    assert.strictEqual(win.ports[0].serial_number, 'SN1');

    const linuxFakeSp = { SerialPort: { list: async () => [{ path: '/dev/ttyUSB0', manufacturer: 'FTDI' }] } };
    const linuxFakeFs = {
        readdirSync: () => ['ttyS0', 'ttyUSB0', 'null'],
        accessSync: (p) => { if (p === '/dev/ttyS0') throw new Error('EACCES'); },
        constants: { R_OK: 4, W_OK: 2 }
    };
    const lin = await platform.enumeratePorts({ platform: 'linux', serialPort: linuxFakeSp, fs: linuxFakeFs });
    assert.strictEqual(lin.ok, true);
    assert.deepStrictEqual(lin.ports.map((p) => p.path), ['/dev/ttyS0', '/dev/ttyUSB0']);
    const byPath = {};
    lin.ports.forEach((p) => { byPath[p.path] = p; });
    assert.strictEqual(byPath['/dev/ttyS0'].accessible, false);
    assert.strictEqual(byPath['/dev/ttyUSB0'].accessible, true);

    const unavailable = await platform.enumeratePorts({ platform: 'win32', serialPort: null });
    assert.strictEqual(unavailable.ok, false);
    assert.deepStrictEqual(unavailable.ports, []);
});

/* ---------------- 流式分帧 ---------------- */

test('分帧：分隔符帧支持分片、多帧粘连、末尾残余与超长处理', () => {
    const sp = new FrameSplitter({ mode: 'delimiter', delimiter: '\n', max_frame_bytes: 8 });
    let r = sp.feed(Buffer.from('AB'));
    assert.strictEqual(r.frames.length, 0);
    r = sp.feed(Buffer.from('C\nDE'));
    assert.deepStrictEqual(r.frames.map((f) => f.toString()), ['ABC']);
    r = sp.feed(Buffer.from('F\nGH\n'));
    assert.deepStrictEqual(r.frames.map((f) => f.toString()), ['DEF', 'GH']);
    r = sp.feed(Buffer.from('PART'));
    assert.strictEqual(r.frames.length, 0);
    const end = sp.flush();
    assert.strictEqual(end.errors[0].reason, 'incomplete_frame');
    assert.strictEqual(Buffer.from(end.errors[0].data_hex, 'hex').toString(), 'PART');

    const large = new FrameSplitter({ mode: 'delimiter', delimiter: '\n', max_frame_bytes: 4 });
    const big = large.feed(Buffer.from('12345\n'));
    assert.strictEqual(big.errors[0].reason, 'frame_too_large');
});

test('分帧：固定长度帧与帧头帧尾帧（含噪声丢弃与跨分片）', () => {
    const fixed = new FrameSplitter({ mode: 'fixed', length: 3, max_frame_bytes: 16 });
    const f1 = fixed.feed(Buffer.from('ABCDEFG'));
    assert.deepStrictEqual(f1.frames.map((x) => x.toString()), ['ABC', 'DEF']);
    const f2 = fixed.flush();
    assert.strictEqual(f2.errors[0].reason, 'incomplete_frame');

    const hf = new FrameSplitter({
        mode: 'header_footer', header_hex: 'aa55', footer_hex: '0d0a', max_frame_bytes: 32
    });
    let h = hf.feed(Buffer.from('11aa55', 'hex'));
    assert.strictEqual(h.frames.length, 0);
    h = hf.feed(Buffer.from('01020d0a3333aa5503', 'hex'));
    assert.strictEqual(h.frames.length, 1);
    assert.strictEqual(h.frames[0].toString('hex'), 'aa5501020d0a');
    assert.ok(h.errors.some((e) => e.reason === 'noise_discarded'));
    h = hf.feed(Buffer.from('040d0a', 'hex'));
    assert.strictEqual(h.frames.length, 1);
    assert.strictEqual(h.frames[0].toString('hex'), 'aa5503040d0a');
});

test('分帧：超时帧由 flush 输出，超长缓冲区被拒绝', () => {
    const timeout = new FrameSplitter({ mode: 'timeout', max_frame_bytes: 8 });
    const r1 = timeout.feed(Buffer.from('ABC'));
    assert.strictEqual(r1.frames.length, 0);
    assert.strictEqual(timeout.flush().frames[0].toString(), 'ABC');
    const r2 = timeout.feed(Buffer.from('123456789'));
    assert.strictEqual(r2.errors[0].reason, 'frame_too_large');
    assert.strictEqual(timeout.flush().frames.length, 0);
});

/* ---------------- 串口声明式解析 ---------------- */

test('串口模板校验：保留 JSON 模板，支持 serial 声明式配置并拒绝脚本/未知项', () => {
    const json = parser.validateTemplate({ root: 'object', fields: { a: { type: 'number' } } }, { fields: [{ metric: 'temperature', source: 'a', type: 'number' }] });
    assert.strictEqual(json.ok, true);
    assert.strictEqual(json.format, 'json');

    const serial = buildSerialTemplate(BASE_SCHEMA, BASE_MAPPING);
    assert.strictEqual(serial.format, 'serial');
    assert.strictEqual(serial.schema.checksum.type, 'sum8');

    const badKey = parser.validateTemplate(Object.assign({}, BASE_SCHEMA, { script: 'x' }), BASE_MAPPING, 'serial');
    assert.strictEqual(badKey.ok, false);
    const badField = parser.validateTemplate({
        payload_format: 'binary',
        frame: { mode: 'fixed', length: 2, max_frame_bytes: 8 },
        fields: { temp: { type: 'number', offset: 0, length: 3, number_format: 'int' } }
    }, BASE_MAPPING, 'serial');
    assert.strictEqual(badField.ok, false);
    assert.ok(badField.errors.some((e) => e.includes('int 长度')));

    const badSplit = parser.validateTemplate({
        payload_format: 'binary',
        frame: { mode: 'fixed', length: 2, max_frame_bytes: 8 },
        fields: { temp: { type: 'number', split: { delimiter: ',', index: 0 } } }
    }, { fields: [{ metric: 'temperature', source: 'temp', type: 'number' }] }, 'serial');
    assert.strictEqual(badSplit.ok, false);

    const jsonWithSerial = parser.validateTemplate({
        root: 'object',
        serial: { mode: 'delimiter', delimiter: '\n', max_frame_bytes: 1024 },
        fields: { temp: { type: 'number' } }
    }, { fields: [{ metric: 'temperature', source: 'temp', type: 'number' }] });
    assert.strictEqual(jsonWithSerial.ok, true);
    assert.strictEqual(jsonWithSerial.schema.serial.mode, 'delimiter');
    assert.strictEqual(serialParse.frameConfigOf(jsonWithSerial).mode, 'delimiter');
});

test('串口解析：二进制帧字段偏移、字节序、符号位、比例换算、校验与超长/校验失败', () => {
    const tpl = buildSerialTemplate(BASE_SCHEMA, BASE_MAPPING);
    // temp=215(0x00D7)->21.5C；humi=5500(0x157C little)->55%；sum8(00+D7+7C+15)=0x68
    const frame = Buffer.from('00D77C1568', 'hex');
    const res = parser.parseMessage(tpl, frame, {});
    assert.strictEqual(res.ok, true, JSON.stringify(res.error));
    const byMetric = {};
    res.points.forEach((p) => { byMetric[p.metric_code] = p; });
    assert.strictEqual(byMetric.temperature.value_num, 21.5);
    assert.strictEqual(byMetric.humidity.value_num, 55);
    assert.strictEqual(res.raw_text, '00d77c1568');

    const badSum = Buffer.from('00D77C1569', 'hex');
    const failed = parser.parseMessage(tpl, badSum, {});
    assert.strictEqual(failed.ok, false);
    assert.strictEqual(failed.error.code, 'checksum_failed');

    const tooShort = parser.parseMessage(tpl, Buffer.from('00D77C', 'hex'), {});
    assert.strictEqual(tooShort.ok, false);
    assert.strictEqual(tooShort.error.code, 'checksum_failed');
});

test('串口解析：文本分隔字段提取与单位转换、缺失字段默认值与必填', () => {
    const tpl = buildSerialTemplate({
        payload_format: 'text',
        encoding: 'ascii',
        frame: { mode: 'delimiter', delimiter: '\n', max_frame_bytes: 64 },
        fields: {
            temp_f: { type: 'number', split: { delimiter: ',', index: 0 } },
            humi: { type: 'number', split: { delimiter: ',', index: 1 } },
            status: { type: 'string', split: { delimiter: ',', index: 2 }, required: false }
        }
    }, {
        fields: [
            { metric: 'temperature', source: 'temp_f', type: 'number', required: true, unit: 'C', unit_from: 'F' },
            { metric: 'humidity', source: 'humi', type: 'number', unit: '%' },
            { metric: 'device_status', source: 'status', type: 'string', default: 'unknown' }
        ]
    });
    const ok = parser.parseMessage(tpl, '77,55,ok', {});
    assert.strictEqual(ok.ok, true, JSON.stringify(ok.error));
    const byMetric = {};
    ok.points.forEach((p) => { byMetric[p.metric_code] = p; });
    assert.strictEqual(byMetric.temperature.value_num, 25);
    assert.strictEqual(byMetric.humidity.value_num, 55);
    assert.strictEqual(byMetric.device_status.value_text, 'ok');

    const withDefault = parser.parseMessage(tpl, '77,55', {});
    assert.strictEqual(withDefault.ok, true);
    assert.strictEqual(withDefault.points.find((p) => p.metric_code === 'device_status').value_text, 'unknown');

    const badNumber = parser.parseMessage(tpl, ',55', {});
    assert.strictEqual(badNumber.ok, false);
    assert.strictEqual(badNumber.error.code, 'type_convert_failed');

    const requiredTpl = buildSerialTemplate({
        payload_format: 'text',
        encoding: 'ascii',
        frame: { mode: 'delimiter', delimiter: '\n', max_frame_bytes: 64 },
        fields: {
            temp_f: { type: 'number', split: { delimiter: ',', index: 0 }, required: true },
            humi: { type: 'number', split: { delimiter: ',', index: 1 }, required: true }
        }
    }, {
        fields: [
            { metric: 'temperature', source: 'temp_f', type: 'number', unit: 'C', unit_from: 'F' },
            { metric: 'humidity', source: 'humi', type: 'number', unit: '%' }
        ]
    });
    const missingRequired = parser.parseMessage(requiredTpl, '77', {});
    assert.strictEqual(missingRequired.ok, false);
    assert.strictEqual(missingRequired.error.code, 'missing_required_field');
});

test('串口解析：十六进制文本帧、CRC16 Modbus 与 CRC16 CCITT-FALSE 校验', () => {
    const data = Buffer.from('00D77C15', 'hex');
    const crcModbus = serialParse.computeChecksum('crc16_modbus', data);
    const modbusFrame = Buffer.concat([data, Buffer.from([crcModbus & 0xFF, (crcModbus >> 8) & 0xFF])]);
    const modbusTpl = buildSerialTemplate({
        payload_format: 'hex',
        frame: { mode: 'fixed', length: 12, max_frame_bytes: 32 },
        checksum: { type: 'crc16_modbus', offset: 4, length: 2, range_start: 0, range_end: 4 },
        fields: {
            temp: { type: 'number', offset: 0, length: 2, endian: 'big', signed: true, number_format: 'int', scale: 0.1 },
            humi: { type: 'number', offset: 2, length: 2, endian: 'little', signed: false, number_format: 'int', scale: 0.01 }
        }
    }, BASE_MAPPING);
    // hex 文本帧为 8 个数据字符 + 4 个 CRC 字符 = 12 字节 ASCII
    const hexText = modbusFrame.toString('hex');
    const ok = parser.parseMessage(modbusTpl, hexText, {});
    assert.strictEqual(ok.ok, true, JSON.stringify(ok.error));
    assert.strictEqual(ok.points.find((p) => p.metric_code === 'temperature').value_num, 21.5);

    const crcC = serialParse.computeChecksum('crc16_ccitt_false', data);
    const ccFrame = Buffer.concat([data, Buffer.from([(crcC >> 8) & 0xFF, crcC & 0xFF])]);
    const ccTpl = buildSerialTemplate({
        payload_format: 'binary',
        frame: { mode: 'fixed', length: 6, max_frame_bytes: 32 },
        checksum: { type: 'crc16_ccitt_false', offset: 4, length: 2, endian: 'big' },
        fields: {
            temp: { type: 'number', offset: 0, length: 2, endian: 'big', signed: true, number_format: 'int', scale: 0.1 }
        }
    }, { fields: [{ metric: 'temperature', source: 'temp', type: 'number' }] });
    assert.strictEqual(parser.parseMessage(ccTpl, ccFrame, {}).ok, true);
    const corrupted = Buffer.from(ccFrame);
    corrupted[0] ^= 0xFF;
    assert.strictEqual(parser.parseMessage(ccTpl, corrupted, {}).error.code, 'checksum_failed');
});

test('串口解析：字符串编码、无符号/浮点、校验范围与字段类型校验', () => {
    const strTpl = buildSerialTemplate({
        payload_format: 'binary',
        frame: { mode: 'fixed', length: 4, max_frame_bytes: 16 },
        fields: {
            tag: { type: 'string', offset: 0, length: 3, encoding: 'ascii' },
            flag: { type: 'boolean', offset: 3, length: 1, number_format: 'int' },
            temp: { type: 'number', offset: 0, length: 4, number_format: 'float32', endian: 'big' }
        }
    }, {
        fields: [
            { metric: 'device_status', source: 'tag', type: 'string' },
            { metric: 'power_on', source: 'flag', type: 'boolean' }
        ]
    });
    const res = parser.parseMessage(strTpl, Buffer.from([0x41, 0x42, 0x43, 0x01]), {});
    assert.strictEqual(res.ok, true, JSON.stringify(res.error));
    const byMetric = {};
    res.points.forEach((p) => { byMetric[p.metric_code] = p; });
    assert.strictEqual(byMetric.device_status.value_text, 'ABC');
    assert.strictEqual(byMetric.power_on.value_num, 1);

    const schemaMismatch = buildSerialTemplate({
        payload_format: 'binary',
        frame: { mode: 'fixed', length: 2, max_frame_bytes: 16 },
        fields: { temp: { type: 'integer', offset: 0, length: 2, endian: 'big', number_format: 'int', min: 0, max: 100 } }
    }, { fields: [{ metric: 'temperature', source: 'temp', type: 'number' }] });
    const badValue = parser.parseMessage(schemaMismatch, Buffer.from('03E8', 'hex'), {});
    assert.strictEqual(badValue.ok, false);
    assert.strictEqual(badValue.error.code, 'schema_validation_failed');
});

test('串口解析：非法十六进制、空结果与 JSON 模板行为不变', () => {
    const tpl = buildSerialTemplate(BASE_SCHEMA, BASE_MAPPING);
    const invalidHex = parser.parseMessage(tpl, 'ZZ', { inputEncoding: 'hex' });
    assert.strictEqual(invalidHex.ok, false);
    assert.strictEqual(invalidHex.error.code, 'invalid_hex');

    const emptyTpl = buildSerialTemplate({
        payload_format: 'text',
        frame: { mode: 'delimiter', delimiter: '\n', max_frame_bytes: 16 },
        fields: { a: { type: 'string', offset: 0, length: 1, required: true } }
    }, { fields: [{ metric: 'temperature', source: 'a', type: 'number', required: true }] });
    assert.strictEqual(parser.parseMessage(emptyTpl, 'x', {}).ok, false);

    const jsonTpl = parser.validateTemplate({ root: 'object', fields: { t: { type: 'number' } } },
        { fields: [{ metric: 'temperature', source: 't', type: 'number' }] });
    const jsonRes = parser.parseMessage({ schema: jsonTpl.schema, mapping: jsonTpl.mapping }, '{"t":12}', {});
    assert.strictEqual(jsonRes.ok, true);
    assert.strictEqual(jsonRes.points[0].value_num, 12);
    assert.strictEqual(jsonTpl.ok, true);
});
