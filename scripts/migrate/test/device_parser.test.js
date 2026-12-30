/**
 * 设备管理阶段三：JSON 解析模板、字段映射、标准化与组织隔离（纯逻辑，不连接数据库）。
 * 真实调用 apps/device/lib/parser.js 与 apps/device/lib/parsers.js 的导出实现。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const catalog = require('../../../apps/_shared/permissionCatalog');
const permissions = require('../../../apps/_shared/permissions');
const parser = require('../../../apps/device/lib/parser');
const parsers = require('../../../apps/device/lib/parsers');

const priv = parsers._private;

const BASE_SCHEMA = {
    root: 'object',
    required: ['timestamp', 'data.temp'],
    required_metrics: ['temperature'],
    fields: {
        timestamp: { type: 'string', required: true },
        'data.temp': { type: 'number', min: -100, max: 200 },
        'data.humi': { type: 'number' },
        'data.status': { type: 'string', enum: ['ok', 'warn'] }
    }
};

const BASE_MAPPING = {
    time: { source: 'timestamp', type: 'datetime', time_format: 'auto' },
    fields: [
        { metric: 'temperature', source: 'data.temp', type: 'number', required: true, unit: 'C', unit_from: 'F' },
        { metric: 'humidity', source: 'data.humi', type: 'number', default: 50, unit: '%' },
        { metric: 'device_status', source: 'data.status', type: 'string', required: false }
    ]
};

function buildTemplate(schema, mapping) {
    const v = parser.validateTemplate(schema, mapping);
    assert.strictEqual(v.ok, true, JSON.stringify(v.errors || []));
    return { schema: v.schema, mapping: v.mapping };
}

function scopedUser(grants) {
    const built = permissions.scopesFromGrants(grants);
    return { id: 90001, username: 'parser_test', previewScopes: built.scopes };
}

/* ---------------- 权限目录 ---------------- */

test('权限目录：新增解析模板管理与标准化数据查看权限', () => {
    assert.strictEqual(catalog.PERMISSION_IDS.length, 51);
    assert.strictEqual(catalog.PERMISSIONS['rtls.device.manage'], undefined, '旧 GPS 设备管理权限已移出目录');
    assert.ok(catalog.PERMISSIONS['device.parser.manage']);
    assert.ok(catalog.PERMISSIONS['device.data.view']);
    assert.strictEqual(catalog.PERMISSIONS['device.parser.manage'].kind, 'action');
    assert.strictEqual(catalog.PERMISSIONS['device.data.view'].kind, 'view');
    assert.ok(catalog.impliedCodes('device.view').indexOf('device.parser.manage') !== -1);
});

/* ---------------- 模板校验 ---------------- */

test('模板校验：合法 schema/mapping 规范化且 checksum 稳定', () => {
    const first = parser.validateTemplate(BASE_SCHEMA, BASE_MAPPING);
    const second = parser.validateTemplate(JSON.stringify(BASE_SCHEMA), JSON.stringify(BASE_MAPPING));
    assert.strictEqual(first.ok, true);
    assert.strictEqual(second.ok, true);
    assert.strictEqual(first.checksum, second.checksum);
    assert.match(first.checksum, /^[0-9a-f]{64}$/);
    assert.strictEqual(first.mapping.time.time_format, 'auto');
    assert.strictEqual(first.mapping.fields[1].default, 50);
    const changed = parser.validateTemplate(BASE_SCHEMA, Object.assign({}, BASE_MAPPING, {
        fields: BASE_MAPPING.fields.map((f) => (f.metric === 'humidity' ? Object.assign({}, f, { default: 60 }) : f))
    }));
    assert.notStrictEqual(changed.checksum, first.checksum);
});

test('模板校验：非法 JSON、未知配置、未知指标、source 未声明、必填与默认值冲突', () => {
    assert.strictEqual(parser.validateTemplate('{bad', BASE_MAPPING).ok, false);
    assert.strictEqual(parser.validateTemplate(BASE_SCHEMA, 'not-json').ok, false);
    assert.strictEqual(parser.validateTemplate({ foo: 1 }, BASE_MAPPING).ok, false);
    assert.strictEqual(parser.validateTemplate(BASE_SCHEMA, { fields: BASE_MAPPING.fields, extra: 1 }).ok, false);
    assert.strictEqual(parser.validateTemplate({ root: 'x' }, BASE_MAPPING).ok, false);

    const unknownMetric = parser.validateTemplate(BASE_SCHEMA, {
        fields: [{ metric: 'not_a_metric', source: 'data.temp', type: 'number' }]
    });
    assert.strictEqual(unknownMetric.ok, false);
    assert.ok(unknownMetric.errors.some((e) => e.includes('指标编码不合法')));

    const undeclaredSource = parser.validateTemplate(BASE_SCHEMA, {
        fields: [{ metric: 'temperature', source: 'data.unknown', type: 'number' }]
    });
    assert.strictEqual(undeclaredSource.ok, false);
    assert.ok(undeclaredSource.errors.some((e) => e.includes('未在 schema 中声明')));

    const requiredDefault = parser.validateTemplate(BASE_SCHEMA, {
        fields: [{ metric: 'temperature', source: 'data.temp', type: 'number', required: true, default: 20 }]
    });
    assert.strictEqual(requiredDefault.ok, false);
    assert.ok(requiredDefault.errors.some((e) => e.includes('必填字段不允许配置 default')));

    const missingRequiredMetric = parser.validateTemplate(BASE_SCHEMA, {
        fields: [{ metric: 'humidity', source: 'data.humi', type: 'number' }]
    });
    assert.strictEqual(missingRequiredMetric.ok, false);
    assert.ok(missingRequiredMetric.errors.some((e) => e.includes('必填指标未在 mapping.fields 中定义')));
});

test('模板校验：单位转换白名单、禁止路径与限制项', () => {
    const badUnit = parser.validateTemplate(BASE_SCHEMA, {
        fields: [{ metric: 'temperature', source: 'data.temp', type: 'number', unit: 'C', unit_from: 'kg' }]
    });
    assert.strictEqual(badUnit.ok, false);
    assert.ok(badUnit.errors.some((e) => e.includes('不支持的单位转换')));

    const unitNoTarget = parser.validateTemplate(BASE_SCHEMA, {
        fields: [{ metric: 'temperature', source: 'data.temp', type: 'number', unit_from: 'F' }]
    });
    assert.strictEqual(unitNoTarget.ok, false);

    const unitOnString = parser.validateTemplate(BASE_SCHEMA, {
        fields: [{ metric: 'device_status', source: 'data.status', type: 'string', unit: 'x' }]
    });
    assert.strictEqual(unitOnString.ok, false);

    const badTimeFormat = parser.validateTemplate(BASE_SCHEMA, {
        fields: [{ metric: 'humidity', source: 'data.humi', type: 'number', time_format: 'iso' }]
    });
    assert.strictEqual(badTimeFormat.ok, false);

    const protoPath = parser.validateTemplate(BASE_SCHEMA, {
        fields: [{ metric: 'temperature', source: 'data.__proto__', type: 'number' }]
    });
    assert.strictEqual(protoPath.ok, false);
    assert.ok(protoPath.errors.some((e) => e.includes('禁止访问')));

    const hugeSchema = 'x'.repeat(parser.LIMITS.templateBytes + 1);
    assert.strictEqual(parser.validateTemplate(hugeSchema, BASE_MAPPING).ok, false);

    assert.strictEqual(parser.validateTemplate(BASE_SCHEMA, { fields: [] }).ok, false);
});

/* ---------------- 路径解析 ---------------- */

test('路径解析：嵌套、$ 前缀、数组展开与禁止字段', () => {
    const nested = parser.parsePath('$.data.env.temp');
    assert.strictEqual(nested.error, undefined);
    assert.strictEqual(nested.canonical, 'data.env.temp');

    const arr = parser.parsePath('readings[].value');
    assert.strictEqual(arr.error, undefined);
    assert.strictEqual(arr.canonical, 'readings.[].value');
    const resolved = parser.resolvePath({ readings: [{ value: 1 }, { value: 2 }] }, arr.tokens);
    assert.deepStrictEqual(resolved.values, [1, 2]);
    assert.strictEqual(resolved.missing, false);

    assert.ok(parser.parsePath('__proto__.x').error);
    assert.ok(parser.parsePath('a.constructor.b').error);
    assert.ok(parser.parsePath('a..b').error);
    assert.ok(parser.parsePath('a[0]').error);
    assert.ok(parser.parsePath('$').error);
    assert.ok(parser.parsePath('a.b;process').error);
    assert.ok(parser.parsePath('a'.repeat(10) + '.' + 'b'.repeat(250)).error);

    const notArray = parser.resolvePath({ readings: { value: 1 } }, arr.tokens);
    assert.ok(notArray.error);
    const tooMany = parser.resolvePath({ list: new Array(parser.LIMITS.arrayItems + 1).fill(1) },
        parser.parsePath('list[]').tokens);
    assert.ok(tooMany.error);
});

/* ---------------- 消息解析 ---------------- */

test('普通对象解析：字段映射、单位转换（F→C）、默认值与设备时间', () => {
    const template = buildTemplate(BASE_SCHEMA, BASE_MAPPING);
    const raw = JSON.stringify({
        timestamp: '2026-12-19T10:20:30',
        data: { temp: 77, status: 'ok' }
    });
    const res = parser.parseMessage(template, raw, {});
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.raw_text, raw);
    assert.strictEqual(res.captured_at, '2026-12-19 10:20:30');
    assert.strictEqual(res.captured_at_source, 'device');
    const byMetric = {};
    res.points.forEach((p) => { byMetric[p.metric_code] = p; });
    assert.strictEqual(byMetric.temperature.value_num, 25);
    assert.strictEqual(byMetric.temperature.unit, 'C');
    assert.strictEqual(byMetric.humidity.value_num, 50);
    assert.strictEqual(byMetric.humidity.unit, '%');
    assert.strictEqual(byMetric.device_status.value_text, 'ok');
});

test('嵌套对象与不同类型字段映射', () => {
    const schema = {
        root: 'object',
        fields: {
            'sensor.env.temp_c': { type: 'number' },
            'sensor.env.level': { type: 'string' },
            'sensor.meta.active': {}
        }
    };
    const mapping = {
        time: { source: 'sensor.env.temp_c', type: 'datetime', time_format: 'unix_s', required: false },
        fields: [
            { metric: 'temperature', source: 'sensor.env.temp_c', type: 'number', unit: 'C' },
            { metric: 'device_status', source: 'sensor.env.level', type: 'string' },
            { metric: 'power_on', source: 'sensor.meta.active', type: 'boolean' }
        ]
    };
    const template = buildTemplate(schema, mapping);
    const res = parser.parseMessage(template, {
        sensor: {
            env: { temp_c: 1766101230, level: '7' },
            meta: { active: 'yes' }
        }
    }, {});
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.captured_at_source, 'device');
    assert.match(res.captured_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const byMetric = {};
    res.points.forEach((p) => { byMetric[p.metric_code] = p; });
    assert.strictEqual(byMetric.temperature.value_num, 1766101230);
    assert.strictEqual(byMetric.device_status.value_text, '7');
    assert.strictEqual(byMetric.power_on.value_num, 1);
    assert.strictEqual(byMetric.power_on.value_text, 'true');
});

test('数组根与数组字段通配解析', () => {
    const schema = {
        root: 'array',
        fields: { '[].temp': { type: 'number' }, '[].ts': { type: 'datetime' } }
    };
    const mapping = {
        fields: [
            { metric: 'temperature', source: '[].temp', type: 'number', unit: 'C' },
            { metric: 'timestamp', source: '[].ts', type: 'datetime', time_format: 'unix_ms' }
        ]
    };
    const template = buildTemplate(schema, mapping);
    const res = parser.parseMessage(template, [
        { temp: 20, ts: 1766101230000 },
        { temp: 21, ts: 1766101231000 }
    ], { receivedAt: '2026-12-19T10:20:30' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.captured_at_source, 'received');
    assert.strictEqual(res.captured_at, '2026-12-19 10:20:30');
    assert.strictEqual(res.points.length, 4);
    const values = res.points.filter((p) => p.metric_code === 'temperature').map((p) => p.value_num);
    assert.deepStrictEqual(values, [20, 21]);
    assert.ok(res.raw_text.includes('1766101230000'));

    const rootMismatch = parser.parseMessage(template, { temp: 20 }, {});
    assert.strictEqual(rootMismatch.ok, false);
    assert.strictEqual(rootMismatch.error.code, 'root_mismatch');
});

test('时间转换：Unix 秒/毫秒、ISO 与非法时间', () => {
    assert.strictEqual(parser.normalizeDateTime('2026-12-19 10:20:30', 'iso'), '2026-12-19 10:20:30');
    assert.strictEqual(parser.normalizeDateTime('2026-12-19T10:20:30', 'iso'), '2026-12-19 10:20:30');
    assert.strictEqual(parser.normalizeDateTime(1766101230, 'unix_s'), parser.normalizeDateTime(1766101230000, 'unix_ms'));
    assert.strictEqual(parser.normalizeDateTime('1766101230', 'unix_s'), parser.normalizeDateTime(1766101230, 'unix_s'));
    assert.strictEqual(parser.normalizeDateTime('2026-13-40 99:99:99', 'iso'), null);
    assert.strictEqual(parser.normalizeDateTime('not-a-time', 'iso'), null);

    const template = buildTemplate(
        { root: 'object', fields: { t: { type: 'string' } } },
        { fields: [{ metric: 'timestamp', source: 't', type: 'datetime', time_format: 'iso' }] }
    );
    const bad = parser.parseMessage(template, { t: '2026-02-30T10:00:00' }, {});
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.error.code, 'type_convert_failed');
});

test('单位转换：温度、长度、速度、气压与不兼容单位', () => {
    assert.strictEqual(parser.convertUnit(212, 'F', 'C'), 100);
    assert.strictEqual(parser.convertUnit(1000, 'mm', 'm'), 1);
    assert.strictEqual(parser.convertUnit(36, 'km/h', 'm/s'), 10);
    assert.strictEqual(parser.convertUnit(1, 'kPa', 'hPa'), 10);
    assert.strictEqual(parser.convertUnit(1500, 'mV', 'V'), 1.5);
    assert.strictEqual(parser.convertUnit(5, 'C', 'kg'), null);
    assert.strictEqual(parser.convertUnit(null, 'F', 'C'), null);
    assert.strictEqual(parser.convertUnit(5, 'C', 'C'), 5);
});

test('缺失字段、默认值、类型转换失败与非法 JSON', () => {
    const template = buildTemplate(BASE_SCHEMA, BASE_MAPPING);

    const missingRequiredSchema = parser.parseMessage(template, {
        timestamp: '2026-12-19T10:20:30', data: { status: 'ok' }
    }, {});
    assert.strictEqual(missingRequiredSchema.ok, false);
    assert.strictEqual(missingRequiredSchema.error.code, 'missing_required_field');

    const missingTime = parser.parseMessage(template, { data: { temp: 70 } }, {});
    assert.strictEqual(missingTime.ok, false);
    assert.strictEqual(missingTime.error.code, 'missing_required_field');

    const badType = parser.parseMessage(template, {
        timestamp: '2026-12-19T10:20:30', data: { temp: 'not-number' }
    }, {});
    assert.strictEqual(badType.ok, false);
    assert.strictEqual(badType.error.code, 'schema_validation_failed');

    const invalidJson = parser.parseMessage(template, '{bad json', {});
    assert.strictEqual(invalidJson.ok, false);
    assert.strictEqual(invalidJson.error.code, 'invalid_json');

    const scalarRoot = parser.parseMessage(template, '123', {});
    assert.strictEqual(scalarRoot.ok, false);
    assert.strictEqual(scalarRoot.error.code, 'invalid_root');

    const optionalMapping = buildTemplate(
        {
            root: 'object',
            fields: { ta: { type: 'string' }, 'a.x': { type: 'number' }, 'b.x': {} }
        },
        {
            time: { source: 'ta', type: 'datetime' },
            fields: [
                { metric: 'temperature', source: 'a.x', type: 'number', unit: 'C' },
                { metric: 'humidity', source: 'b.x', type: 'integer', default: 7 }
            ]
        }
    );
    const defaulted = parser.parseMessage(optionalMapping, { ta: '2026-12-19T10:20:30', a: { x: 12.5 } }, {});
    assert.strictEqual(defaulted.ok, true);
    assert.strictEqual(defaulted.points.length, 2);
    assert.strictEqual(defaulted.points[1].value_num, 7);
    assert.strictEqual(defaulted.points[1].value_text, '7');

    const badInteger = parser.parseMessage(optionalMapping, { ta: '2026-12-19T10:20:30', a: { x: 12 }, b: { x: 1.5 } }, {});
    assert.strictEqual(badInteger.ok, false);
    assert.strictEqual(badInteger.error.code, 'type_convert_failed');
});

test('安全限制：超大消息、异常深度、数组规模、禁止字段与点数上限', () => {
    const template = buildTemplate(BASE_SCHEMA, BASE_MAPPING);

    const huge = JSON.stringify({ timestamp: '2026-12-19T10:20:30', data: { temp: 20 }, pad: 'x'.repeat(parser.LIMITS.messageBytes) });
    const tooLarge = parser.parseMessage(template, huge, {});
    assert.strictEqual(tooLarge.ok, false);
    assert.strictEqual(tooLarge.error.code, 'message_too_large');

    let deep = { timestamp: '2026-12-19T10:20:30', data: { temp: 20 } };
    for (let i = 0; i < 12; i++) deep = { a: deep };
    const tooDeep = parser.parseMessage(template, deep, {});
    assert.strictEqual(tooDeep.ok, false);
    assert.strictEqual(tooDeep.error.code, 'json_limit');
    assert.match(tooDeep.error.message, /深度/);

    const wideArray = parser.parseMessage(template, {
        timestamp: '2026-12-19T10:20:30', data: { temp: 20 }, list: new Array(parser.LIMITS.arrayItems + 1).fill(1)
    }, {});
    assert.strictEqual(wideArray.ok, false);
    assert.strictEqual(wideArray.error.code, 'json_limit');

    const protoKey = parser.parseMessage(template,
        '{"timestamp":"2026-12-19T10:20:30","data":{"temp":20},"__proto__":{"polluted":1}}', {});
    assert.strictEqual(protoKey.ok, false);
    assert.strictEqual(protoKey.error.code, 'json_limit');
    assert.ok(protoKey.error.message.includes('禁止字段'));

    const manySchema = { root: 'array', fields: { '[].v': { type: 'number' }, '[].w': { type: 'number' }, '[].z': { type: 'number' } } };
    const manyMapping = {
        fields: [
            { metric: 'temperature', source: '[].v', type: 'number' },
            { metric: 'humidity', source: '[].w', type: 'number' },
            { metric: 'pressure', source: '[].z', type: 'number' }
        ]
    };
    const manyTemplate = buildTemplate(manySchema, manyMapping);
    const rows = new Array(parser.LIMITS.arrayItems).fill(0).map((_, i) => ({ v: i, w: i, z: i }));
    const tooManyPoints = parser.parseMessage(manyTemplate, rows, {});
    assert.strictEqual(tooManyPoints.ok, false);
    assert.strictEqual(tooManyPoints.error.code, 'too_many_points');
});

/* ---------------- 组织隔离规则 ---------------- */

test('组织隔离：全局模板与设备组织匹配规则', () => {
    assert.strictEqual(priv.isGlobalOrg({ branch_id: 0, site_id: 0, agency_id: 0 }), true);
    assert.strictEqual(priv.isGlobalOrg({ branch_id: 1, site_id: 0, agency_id: 0 }), false);

    const globalRow = { branch_id: 0, site_id: 0, agency_id: 0 };
    const branchRow = { branch_id: 2, site_id: 0, agency_id: 0 };
    const siteRow = { branch_id: 2, site_id: 3, agency_id: 0 };
    const agencyRow = { branch_id: 2, site_id: 3, agency_id: 4 };
    const device = { branch_id: 2, site_id: 3, agency_id: 4, is_shared: 0 };

    assert.strictEqual(priv.templateAppliesToDevice(globalRow, device), true);
    assert.strictEqual(priv.templateAppliesToDevice(branchRow, device), true);
    assert.strictEqual(priv.templateAppliesToDevice(siteRow, device), true);
    assert.strictEqual(priv.templateAppliesToDevice(agencyRow, device), true);
    assert.strictEqual(priv.templateAppliesToDevice({ branch_id: 2, site_id: 9, agency_id: 0 }, device), false);
    assert.strictEqual(priv.templateAppliesToDevice({ branch_id: 2, site_id: 3, agency_id: 9 }, device), false);
    assert.strictEqual(priv.templateAppliesToDevice({ branch_id: 3, site_id: 0, agency_id: 0 }, device), false);

    const shared = { branch_id: null, site_id: null, agency_id: null, is_shared: 1 };
    assert.strictEqual(priv.templateAppliesToDevice(globalRow, shared), true);
    assert.strictEqual(priv.templateAppliesToDevice(branchRow, shared), false);

    const noOrg = { branch_id: null, site_id: null, agency_id: null, is_shared: 0 };
    assert.strictEqual(priv.templateAppliesToDevice(globalRow, noOrg), true);
    assert.strictEqual(priv.templateAppliesToDevice(branchRow, noOrg), false);
});

test('组织隔离：模板读写范围与 SQL 条件', () => {
    const branchUser = scopedUser([{ branch_id: 1, site_id: 0, agency_id: 0, permission_code: 'device.parser.manage' }]);
    const allUser = scopedUser([{ branch_id: 0, site_id: 0, agency_id: 0, permission_code: 'device.parser.manage' }]);

    const globalRow = { branch_id: 0, site_id: 0, agency_id: 0 };
    const ownRow = { branch_id: 1, site_id: 0, agency_id: 0 };
    const ownAgencyRow = { branch_id: 1, site_id: 2, agency_id: 3 };
    const otherRow = { branch_id: 2, site_id: 0, agency_id: 0 };

    assert.strictEqual(priv.canReadParser(branchUser, globalRow), true);
    assert.strictEqual(priv.canManageParser(branchUser, globalRow), false);
    assert.strictEqual(priv.canReadParser(branchUser, ownRow), true);
    assert.strictEqual(priv.canManageParser(branchUser, ownRow), true);
    assert.strictEqual(priv.canReadParser(branchUser, ownAgencyRow), true);
    assert.strictEqual(priv.canManageParser(branchUser, ownAgencyRow), true);
    assert.strictEqual(priv.canReadParser(branchUser, otherRow), false);
    assert.strictEqual(priv.canManageParser(branchUser, otherRow), false);

    assert.strictEqual(priv.canReadParser(allUser, globalRow), true);
    assert.strictEqual(priv.canManageParser(allUser, globalRow), true);
    assert.strictEqual(priv.canManageParser(allUser, otherRow), true);

    const scopeSql = priv.parserScopeSql(branchUser);
    assert.match(scopeSql.sql, /p\.branch_id=0 AND p\.site_id=0 AND p\.agency_id=0/);
    assert.match(scopeSql.sql, /p\.branch_id=\?/);
    assert.deepStrictEqual(scopeSql.params, [1]);

    const allSql = priv.parserScopeSql(allUser);
    assert.strictEqual(allSql.sql, '1=1');
    assert.deepStrictEqual(allSql.params, []);
});
