/**
 * MQTT 服务端集成单元测试：
 * - RabbitMQ HTTP auth/ACL 逻辑（mqttAuth）
 * - AREON MQTT 连接管理器（mqttManager，注入 fake mqttLib / fake db / ingest）
 * 不连接真实 RabbitMQ 与数据库；真实集成测试另行报告。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');

const secretBox = require('../../../apps/_shared/secretBox');
const mqttAuth = require('../../../apps/device/lib/mqttAuth');
const { createMqttManager, TOPIC_UP_FILTER, MAX_PAYLOAD_BYTES } = require('../../../apps/device/lib/mqttManager');

secretBox.configure({ secret: 'unit-test-secret' });

function cfgOf(overrides) {
    return Object.assign({
        vhost: '/',
        username: 'areon_svc',
        password: 'svc-pass',
        brokerAuthVerified: true,
        qos: 1
    }, overrides || {});
}

function mqttSettings(overrides) {
    return {
        device_access: Object.assign({
            mqtt_broker_url: 'mqtt://192.168.1.18',
            mqtt_port: '1883',
            mqtt_vhost: '/',
            mqtt_username: 'areon_svc',
            mqtt_password: 'svc-pass',
            mqtt_client_id: 'areon-test',
            mqtt_qos: '1',
            mqtt_auto_connect: '1',
            mqtt_auto_reconnect: '1',
            mqtt_reconnect_interval_ms: '3000',
            mqtt_keepalive_sec: '30',
            mqtt_connect_timeout_ms: '2000',
            mqtt_broker_auth_verified: '1'
        }, overrides || {})
    };
}

class FakeClient extends EventEmitter {
    constructor(url, options) {
        super();
        this.url = url;
        this.options = options;
        this.ended = false;
        this.endForce = null;
        this.subscribed = [];
        this.published = [];
        this.publishError = null;
    }
    subscribe(filter, opts, cb) {
        this.subscribed.push({ filter, opts });
        if (cb) cb(null);
    }
    publish(topic, payload, opts, cb) {
        this.published.push({ topic, payload: payload.toString('utf8'), opts });
        const err = this.publishError;
        setImmediate(() => (err ? cb(err) : cb(null)));
    }
    end(force, opts, cb) {
        this.ended = true;
        this.endForce = force;
        const done = typeof opts === 'function' ? opts : cb;
        if (done) done();
    }
}

function makeManager(opts) {
    const o = opts || {};
    const clients = [];
    const logs = [];
    const mqttLib = {
        connect(url, options) {
            const c = new FakeClient(url, options);
            clients.push(c);
            return c;
        }
    };
    if (o.mqttLib) {
        const custom = o.mqttLib;
        mqttLib.connect = (url, options) => {
            const c = custom(url, options);
            clients.push(c);
            return c;
        };
    }
    const fakeDb = {
        query: async (sql, params) => {
            if (/INSERT INTO device_mqtt_logs/.test(sql)) logs.push(params);
            return [[]];
        }
    };
    const ctx = {
        clients,
        logs,
        settings: mqttSettings(o.settings),
        ingestCalls: [],
        admitOpts: [],
        admitVerdict: { allowed: true, device_no: 'DEV-1', device_id: 7, branch_id: 3 },
        ingestResult: { allowed: true, parser_id: 9, points_inserted: 2 }
    };
    const manager = createMqttManager({
        mqttLib,
        loadSettings: async () => ctx.settings,
        getDb: () => fakeDb,
        admit: async (database, deviceNo, admitOpts) => {
            ctx.admitOpts.push({ deviceNo, admitOpts });
            return ctx.admitVerdict;
        },
        ingestMessage: async (deviceNo, raw, ingestOpts) => {
            ctx.ingestCalls.push({ deviceNo, raw, ingestOpts });
            if (ctx.ingestResult instanceof Error) throw ctx.ingestResult;
            return ctx.ingestResult;
        }
    });
    return { manager, ctx };
}

/* ---------------- mqttAuth ---------------- */

test('Topic 解析：识别组织、设备与方向，拒绝非法 Topic', () => {
    const up = mqttAuth.parseDeviceTopic('areon/12/devices/DEV-001/up');
    assert.deepStrictEqual(up, {
        organizationId: '12', deviceId: 'DEV-001', direction: 'up',
        topic: 'areon/12/devices/DEV-001/up'
    });
    const dot = mqttAuth.parseDeviceTopic('areon.12.devices.DEV-001.down');
    assert.strictEqual(dot.direction, 'down');
    assert.strictEqual(dot.organizationId, '12');
    assert.strictEqual(mqttAuth.parseDeviceTopic('areon/12/devices/DEV-001/sideways'), null);
    assert.strictEqual(mqttAuth.parseDeviceTopic('areon/x/devices/DEV-001/up'), null);
    assert.strictEqual(mqttAuth.parseDeviceTopic('areon/12/devices/../up'), null);
    assert.strictEqual(mqttAuth.parseDeviceTopic(''), null);
});

test('设备 Topic 生成：按组织与设备编号生成 up/down，未归属组织记为 0', () => {
    assert.strictEqual(mqttAuth.deviceTopic({ branch_id: 12, device_no: 'DEV-001' }, 'up'), 'areon/12/devices/DEV-001/up');
    assert.strictEqual(mqttAuth.deviceTopic({ branch_id: 12, device_no: 'DEV-001' }, 'down'), 'areon/12/devices/DEV-001/down');
    assert.strictEqual(mqttAuth.deviceTopic({ branch_id: null, device_no: 'DEV-2' }, 'up'), 'areon/0/devices/DEV-2/up');
});

test('设备 Topic 授权：只能写本设备 up、只能读本设备 down，跨组织/跨设备拒绝', () => {
    const device = { branch_id: 12, device_no: 'DEV-001' };
    assert.strictEqual(mqttAuth.topicAllowedForDevice(device, 'areon/12/devices/DEV-001/up', 'write'), true);
    assert.strictEqual(mqttAuth.topicAllowedForDevice(device, 'areon/12/devices/DEV-001/down', 'read'), true);
    assert.strictEqual(mqttAuth.topicAllowedForDevice(device, 'areon/12/devices/DEV-001/down', 'write'), false);
    assert.strictEqual(mqttAuth.topicAllowedForDevice(device, 'areon/12/devices/DEV-001/up', 'read'), false);
    assert.strictEqual(mqttAuth.topicAllowedForDevice(device, 'areon/13/devices/DEV-001/up', 'write'), false);
    assert.strictEqual(mqttAuth.topicAllowedForDevice(device, 'areon/12/devices/DEV-002/up', 'write'), false);
    assert.strictEqual(mqttAuth.topicAllowedForDevice(device, 'areon/12/devices/DEV-001/up', 'configure'), false);
});

test('服务账号 Topic 授权：只读上行/过滤规则，只写下行', () => {
    assert.strictEqual(mqttAuth.topicAllowedForService(TOPIC_UP_FILTER, 'read'), true);
    assert.strictEqual(mqttAuth.topicAllowedForService('areon/12/devices/DEV-001/up', 'read'), true);
    assert.strictEqual(mqttAuth.topicAllowedForService('owntracks/#', 'read'), true);
    assert.strictEqual(mqttAuth.topicAllowedForService('wbgt/#', 'read'), true);
    assert.strictEqual(mqttAuth.topicAllowedForService('areon/12/devices/DEV-001/down', 'read'), false);
    assert.strictEqual(mqttAuth.topicAllowedForService('areon/12/devices/DEV-001/down', 'write'), true);
    assert.strictEqual(mqttAuth.topicAllowedForService('areon/12/devices/DEV-001/up', 'write'), false);
    assert.strictEqual(mqttAuth.topicAllowedForService('#', 'read'), false);
});

test('Vhost 与用户名前缀：支持 RabbitMQ vhost:username 约定', () => {
    const cfg = cfgOf({ vhost: 'areon', username: 'areon_svc' });
    assert.strictEqual(mqttAuth.normalizeUsername('areon:areon_svc', cfg), 'areon_svc');
    assert.strictEqual(mqttAuth.normalizeUsername('/:areon_svc', { vhost: '/' }), 'areon_svc');
    assert.strictEqual(mqttAuth.normalizeUsername('areon_svc', cfg), 'areon_svc');
    assert.strictEqual(mqttAuth.vhostMatches(cfg, 'areon'), true);
    assert.strictEqual(mqttAuth.vhostMatches(cfg, '/'), false);
    assert.strictEqual(mqttAuth.vhostMatches({ vhost: '/' }, ''), true);
});

test('topicAllowed：仅 amq.topic 交换机，服务账号必须是配置中的连接用户名', () => {
    const cfg = cfgOf();
    const service = { type: 'service', username: 'areon_svc' };
    assert.strictEqual(mqttAuth.topicAllowed(service, cfg, {
        exchange: 'amq.topic', permission: 'read', routingKey: 'areon/+/devices/+/up'
    }), true);
    assert.strictEqual(mqttAuth.topicAllowed(service, cfg, {
        exchange: 'other.exchange', permission: 'read', routingKey: 'areon/+/devices/+/up'
    }), false);
    assert.strictEqual(mqttAuth.topicAllowed({ type: 'service', username: 'areon_mqtt_test' }, cfg, {
        exchange: 'amq.topic', permission: 'read', routingKey: 'areon/+/devices/+/up'
    }), false);
    const device = { type: 'device', branch_id: 3, device_no: 'DEV-1' };
    assert.strictEqual(mqttAuth.topicAllowed(device, cfg, {
        exchange: 'amq.topic', permission: 'write', routingKey: 'areon/3/devices/DEV-1/up'
    }), true);
    assert.strictEqual(mqttAuth.topicAllowed(device, cfg, {
        exchange: 'amq.topic', permission: 'write', routingKey: 'areon/4/devices/DEV-1/up'
    }), false);
});

test('verifyUser：服务账号密码校验、缺失凭据与 vhost 拒绝', async () => {
    const cfg = cfgOf();
    assert.deepStrictEqual(await mqttAuth.verifyUser(null, 'areon_svc', 'svc-pass', cfg, '/'), {
        ok: true, type: 'service', username: 'areon_svc'
    });
    assert.strictEqual((await mqttAuth.verifyUser(null, 'areon_svc', 'wrong', cfg, '/')).ok, false);
    assert.strictEqual((await mqttAuth.verifyUser(null, 'areon_svc', '', cfg, '/')).reason, 'missing_credentials');
    const wrongVhost = await mqttAuth.verifyUser(null, 'areon_svc', 'svc-pass', cfg, 'other');
    assert.strictEqual(wrongVhost.reason, 'vhost_denied');
    assert.strictEqual((await mqttAuth.verifyUser(null, 'unknown', 'x', cfg, '/')).ok, false);
});

test('verifyUser / resolvePrincipal：设备凭据走正式设备档案与有效凭据', async () => {
    const cipher = secretBox.encrypt('dev-pass');
    const db = {
        query: async (sql) => {
            if (/SELECT 1 FROM device_credentials/.test(sql)) return [[]];
            if (/SELECT c\.secret_ciphertext/.test(sql)) {
                return [[{
                    secret_ciphertext: cipher, username: 'dev_u1', device_id: 5,
                    device_no: 'DEV-1', status: 'enabled', service_enabled: 1
                }]];
            }
            if (/UPDATE device_services/.test(sql)) return [{}];
            if (/SELECT c\.username, d\.id/.test(sql)) {
                return [[{
                    username: 'dev_u1', id: 5, device_no: 'DEV-1',
                    device_status: 'enabled', branch_id: 12, access_protocol: 'mqtt', service_enabled: 1
                }]];
            }
            return [[]];
        }
    };
    const cfg = cfgOf();
    const verified = await mqttAuth.verifyUser(db, 'dev_u1', 'dev-pass', cfg, '/');
    assert.deepStrictEqual(verified, { ok: true, type: 'device', username: 'dev_u1', device_no: 'DEV-1' });
    assert.strictEqual((await mqttAuth.verifyUser(db, 'dev_u1', 'bad', cfg, '/')).ok, false);

    const principal = await mqttAuth.resolvePrincipal(db, 'dev_u1', cfg);
    assert.strictEqual(principal.type, 'device');
    assert.strictEqual(principal.device_no, 'DEV-1');
    assert.strictEqual(principal.branch_id, 12);

    assert.strictEqual((await mqttAuth.authorizeVhost(db, 'dev_u1', '/', cfg)).ok, true);
    assert.strictEqual((await mqttAuth.authorizeVhost(db, 'dev_u1', 'elsewhere', cfg)).reason, 'vhost_denied');

    const resOk = await mqttAuth.authorizeResource(db, 'dev_u1', '/', {
        resource: 'exchange', name: 'amq.topic', permission: 'write'
    }, cfg);
    assert.strictEqual(resOk.ok, true);
    assert.strictEqual((await mqttAuth.authorizeResource(db, 'dev_u1', '/', {
        resource: 'exchange', name: 'other', permission: 'write'
    }, cfg)).reason, 'exchange_denied');
    assert.strictEqual((await mqttAuth.authorizeResource(db, 'dev_u1', '/', {
        resource: 'queue', name: 'mqtt-subscription-clientAqos1', permission: 'read', clientId: 'clientA'
    }, cfg)).ok, true);
    assert.strictEqual((await mqttAuth.authorizeResource(db, 'dev_u1', '/', {
        resource: 'queue', name: 'some-other-queue', permission: 'read', clientId: 'clientA'
    }, cfg)).reason, 'queue_denied');

    assert.strictEqual((await mqttAuth.authorizeTopic(db, 'dev_u1', '/', {
        name: 'amq.topic', permission: 'write', routingKey: 'areon/12/devices/DEV-1/up'
    }, cfg)).ok, true);
    assert.strictEqual((await mqttAuth.authorizeTopic(db, 'dev_u1', '/', {
        name: 'amq.topic', permission: 'read', routingKey: 'areon/12/devices/DEV-1/down'
    }, cfg)).ok, true);
    assert.strictEqual((await mqttAuth.authorizeTopic(db, 'dev_u1', '/', {
        name: 'amq.topic', permission: 'write', routingKey: 'areon/12/devices/DEV-1/down'
    }, cfg)).reason, 'topic_denied');
});

/* ---------------- mqttManager ---------------- */

test('MQTT 管理器：按系统设置连接并订阅，配置未变不重复建连，配置变更仅重建连接', async () => {
    const { manager, ctx } = makeManager();
    await manager.reload();
    assert.strictEqual(ctx.clients.length, 1);
    const c1 = ctx.clients[0];
    assert.strictEqual(c1.url, 'mqtt://192.168.1.18:1883');
    assert.strictEqual(c1.options.username, 'areon_svc');
    assert.strictEqual(c1.options.password, 'svc-pass');
    assert.strictEqual(c1.options.clientId, 'areon-test');
    assert.strictEqual(c1.options.reconnectPeriod, 3000);
    assert.strictEqual(c1.options.keepalive, 30);
    assert.strictEqual(c1.options.connectTimeout, 2000);
    assert.strictEqual(manager.runtime().status, 'connecting');

    c1.emit('connect');
    assert.strictEqual(manager.runtime().status, 'connected');
    assert.deepStrictEqual(c1.subscribed, [{ filter: TOPIC_UP_FILTER, opts: { qos: 1 } }]);
    assert.deepStrictEqual(manager.runtime().subscriptions, [TOPIC_UP_FILTER]);
    assert.strictEqual(manager.runtime().password, undefined, '运行状态不得暴露密码');

    await manager.reload();
    assert.strictEqual(ctx.clients.length, 1, '配置未变化不重复建连');
    assert.strictEqual(c1.ended, false);
    assert.strictEqual(manager.runtime().subscribed, true, '配置未变化保留订阅状态');

    ctx.settings = mqttSettings({ mqtt_client_id: 'areon-test-2', mqtt_vhost: 'areon' });
    await manager.reload();
    assert.strictEqual(c1.ended, true, '配置变更需先关闭旧连接');
    assert.strictEqual(ctx.clients.length, 2);
    const c2 = ctx.clients[1];
    assert.strictEqual(c2.options.clientId, 'areon-test-2');
    assert.strictEqual(c2.options.username, 'areon:areon_svc');

    await manager.shutdown();
    assert.strictEqual(c2.ended, true);
    assert.strictEqual(manager.runtime().status, 'stopped');
});

test('MQTT 管理器：运行状态字段完整（含脱敏 Broker 地址/Topic/ClientId/连接时间）且不泄露密码', async () => {
    const { manager, ctx } = makeManager();
    await manager.reload();
    const c = ctx.clients[0];
    const before = manager.runtime();
    assert.strictEqual(before.configured, true);
    assert.strictEqual(before.connected, false);
    assert.strictEqual(before.connecting, true);
    assert.strictEqual(before.reconnecting, false);
    c.emit('connect');
    const rt = manager.runtime();
    assert.strictEqual(rt.connected, true);
    assert.strictEqual(rt.connecting, false);
    assert.strictEqual(rt.reconnecting, false);
    assert.strictEqual(rt.subscribed, true);
    assert.strictEqual(rt.brokerAddress, '192.168.1.18:1883');
    assert.strictEqual(rt.topicFilter, TOPIC_UP_FILTER);
    assert.strictEqual(rt.clientId, 'areon-test');
    assert.ok(rt.connectedAt);
    assert.strictEqual(rt.lastError, '');
    assert.deepStrictEqual(rt.subscriptions, [TOPIC_UP_FILTER]);
    assert.strictEqual('password' in rt, false);
    assert.strictEqual(rt.password_set, true);
    c.emit('close');
    const re = manager.runtime();
    assert.strictEqual(re.reconnecting, true);
    await manager.shutdown();
});

test('MQTT 管理器：重新连接单飞、清理旧消费者/订阅并返回实际连接结果', async () => {
    const { manager, ctx } = makeManager();
    await manager.reload();
    const old = ctx.clients[0];
    old.emit('connect');
    assert.strictEqual(old.subscribed.length, 1);

    const p1 = manager.forceReconnect();
    const p2 = manager.forceReconnect();
    assert.strictEqual(p1, p2, '并发重连复用同一执行');
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(ctx.clients.length, 2, '单飞仅创建一个新连接');
    const next = ctx.clients[1];
    assert.strictEqual(old.ended, true, '旧连接已关闭');
    assert.strictEqual(old.listenerCount('message'), 0, '旧连接消息监听已移除');
    next.emit('connect');
    const res = await p1;
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.code, 'connected');
    assert.strictEqual(res.runtime.status, 'connected');
    assert.strictEqual(res.runtime.subscribed, true);
    assert.deepStrictEqual(next.subscribed, [{ filter: TOPIC_UP_FILTER, opts: { qos: 1 } }]);
    await manager.shutdown();
});

test('MQTT 管理器：重新连接在订阅失败或未开启自动连接时返回实际失败结果', async () => {
    const mqttLib = (url, options) => {
        const c = new FakeClient(url, options);
        c.subscribe = (filter, opts, cb) => {
            c.subscribed.push({ filter, opts });
            if (cb) cb(new Error('Subscribe error: Unspecified error'));
        };
        return c;
    };
    const { manager, ctx } = makeManager({ mqttLib });
    const p = manager.forceReconnect();
    await new Promise((r) => setTimeout(r, 20));
    ctx.clients[0].emit('connect');
    const res = await p;
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.code, 'subscribe_failed');
    assert.match(res.message, /Subscribe error/);
    assert.strictEqual(res.runtime.connected, true);
    assert.strictEqual(res.runtime.subscribed, false);
    await manager.shutdown();

    const off = makeManager({ settings: { mqtt_auto_connect: '0' } });
    const stopped = await off.manager.forceReconnect();
    assert.strictEqual(stopped.ok, false);
    assert.strictEqual(stopped.code, 'stopped');
    assert.strictEqual(stopped.runtime.status, 'stopped');
});

test('MQTT 管理器：未开启自动连接或未配置 Broker 时不连接', async () => {
    const { manager, ctx } = makeManager({ settings: { mqtt_auto_connect: '0' } });
    await manager.reload();
    assert.strictEqual(ctx.clients.length, 0);
    assert.strictEqual(manager.runtime().status, 'stopped');

    ctx.settings = mqttSettings({ mqtt_broker_url: '' });
    await manager.reload();
    assert.strictEqual(ctx.clients.length, 0);
    assert.strictEqual(manager.runtime().status, 'unconfigured');
});

test('MQTT 管理器：上行消息按准入→解析入库→日志记录，拒绝/异常不影响服务', async () => {
    const { manager, ctx } = makeManager();
    await manager.reload();
    ctx.clients[0].emit('connect');
    const handle = manager._private.handleUpPayload;

    await handle('areon/3/devices/DEV-1/up', Buffer.from('{"a":1}'), { qos: 1 });
    assert.strictEqual(ctx.admitOpts.length, 1);
    assert.strictEqual(ctx.admitOpts[0].deviceNo, 'DEV-1');
    assert.strictEqual(ctx.admitOpts[0].admitOpts.brokerAuthVerified, true);
    assert.strictEqual(ctx.admitOpts[0].admitOpts.organizationId, '3');
    assert.strictEqual(ctx.admitOpts[0].admitOpts.requireMqttProtocol, true);
    assert.strictEqual(ctx.ingestCalls.length, 1);
    assert.strictEqual(ctx.ingestCalls[0].deviceNo, 'DEV-1');
    assert.strictEqual(ctx.ingestCalls[0].raw, '{"a":1}');
    assert.strictEqual(ctx.ingestCalls[0].ingestOpts.source, 'mqtt');
    assert.strictEqual(ctx.logs.length, 1);
    assert.strictEqual(ctx.logs[0][1], 'DEV-1');
    assert.strictEqual(ctx.logs[0][2], 'areon/3/devices/DEV-1/up');
    assert.strictEqual(ctx.logs[0][3], 'up');
    assert.strictEqual(ctx.logs[0][4], 1);
    assert.strictEqual(ctx.logs[0][5], '{"a":1}');
    assert.strictEqual(ctx.logs[0][8], 'ingested');
    assert.strictEqual(ctx.logs[0][10], 9);
    assert.strictEqual(ctx.logs[0][11], 2);
    assert.strictEqual(manager.runtime().ingested_count, 1);

    // 未登记/未授权准入拒绝：不解析、不落原始报文
    ctx.admitVerdict = { allowed: false, reason: 'unknown_device' };
    await handle('areon/3/devices/UNKNOWN/up', Buffer.from('{"a":2}'), { qos: 1 });
    assert.strictEqual(ctx.ingestCalls.length, 1);
    assert.strictEqual(ctx.logs.length, 1);
    assert.strictEqual(manager.runtime().rejected_count, 1);

    // 跨组织 Topic：由准入判定拒绝
    ctx.admitVerdict = { allowed: false, reason: 'org_mismatch' };
    await handle('areon/999/devices/DEV-1/up', Buffer.from('{"a":3}'), { qos: 1 });
    assert.strictEqual(ctx.ingestCalls.length, 1);
    assert.strictEqual(manager.runtime().rejected_count, 2);

    // 解析失败：保留原始报文与失败原因
    ctx.admitVerdict = { allowed: true, device_no: 'DEV-1', device_id: 7 };
    ctx.ingestResult = { allowed: false, reason: 'parse_failed', error: { code: 'parse_failed' } };
    await handle('areon/3/devices/DEV-1/up', Buffer.from('{"bad":}'), { qos: 1 });
    assert.strictEqual(ctx.logs.length, 2);
    assert.strictEqual(ctx.logs[1][5], '{"bad":}');
    assert.strictEqual(ctx.logs[1][8], 'parse_failed');
    assert.strictEqual(ctx.logs[1][9], 'parse_failed');

    // 解析器抛异常：不崩溃，记为失败
    ctx.ingestResult = new Error('boom');
    await handle('areon/3/devices/DEV-1/up', Buffer.from('{"x":1}'), { qos: 1 });
    assert.strictEqual(ctx.logs.length, 3);
    assert.strictEqual(ctx.logs[2][8], 'rejected');
    assert.strictEqual(ctx.logs[2][9], 'ingest_error');

    // 超大消息：准入后拒绝并保留截断原文日志
    ctx.ingestResult = { allowed: true, parser_id: 9, points_inserted: 1 };
    const huge = Buffer.alloc(MAX_PAYLOAD_BYTES + 10, 0x61);
    await handle('areon/3/devices/DEV-1/up', huge, { qos: 0 });
    assert.strictEqual(ctx.logs.length, 4);
    assert.strictEqual(ctx.logs[3][5].length, 4096);
    assert.strictEqual(ctx.logs[3][6], 1);
    assert.strictEqual(ctx.logs[3][8], 'rejected');
    assert.strictEqual(ctx.logs[3][9], 'payload_too_large');
    assert.strictEqual(ctx.logs[3][7], MAX_PAYLOAD_BYTES + 10);

    // 空消息
    ctx.ingestResult = { allowed: true, parser_id: 9, points_inserted: 1 };
    await handle('areon/3/devices/DEV-1/up', Buffer.from('   '), { qos: 0 });
    assert.strictEqual(ctx.logs.length, 5);
    assert.strictEqual(ctx.logs[4][8], 'rejected');
    assert.strictEqual(ctx.logs[4][9], 'empty_payload');

    // 非法 Topic：只计数
    const before = ctx.logs.length;
    await handle('areon/3/devices/DEV-1/other', Buffer.from('{}'), { qos: 0 });
    assert.strictEqual(ctx.logs.length, before);

    await manager.shutdown();
});

test('MQTT 管理器：下行发布校验连接/大小并记录结果与失败原因', async () => {
    const { manager, ctx } = makeManager();
    const device = { id: 7, device_no: 'DEV-1', branch_id: 3 };
    await assert.rejects(() => manager.publishDown(device, '{"cmd":"reboot"}'), /MQTT 服务未连接/);

    await manager.reload();
    const client = ctx.clients[0];
    client.emit('connect');

    const result = await manager.publishDown(device, '{"cmd":"reboot"}', { qos: 1 });
    assert.deepStrictEqual(result, {
        topic: 'areon/3/devices/DEV-1/down', bytes: 16, qos: 1
    });
    assert.strictEqual(client.published.length, 1);
    assert.strictEqual(client.published[0].topic, 'areon/3/devices/DEV-1/down');
    assert.strictEqual(client.published[0].opts.qos, 1);
    assert.strictEqual(ctx.logs[0][3], 'down');
    assert.strictEqual(ctx.logs[0][8], 'published');
    assert.strictEqual(manager.runtime().published_count, 1);

    await assert.rejects(() => manager.publishDown(device, ''), /不能为空/);
    await assert.rejects(() => manager.publishDown(device, Buffer.alloc(MAX_PAYLOAD_BYTES + 1, 0x61)), /不能超过/);

    client.publishError = new Error('broker rejected');
    await assert.rejects(() => manager.publishDown(device, '{"cmd":"x"}'), /MQTT 下行发布失败/);
    assert.strictEqual(ctx.logs[ctx.logs.length - 1][3], 'down');
    assert.strictEqual(ctx.logs[ctx.logs.length - 1][8], 'publish_failed');
    assert.match(ctx.logs[ctx.logs.length - 1][9], /broker rejected/);
    assert.strictEqual(manager.runtime().publish_fail_count, 1);

    client.emit('close');
    assert.strictEqual(manager.runtime().status, 'reconnecting');
    client.emit('reconnect');
    assert.strictEqual(manager.runtime().reconnect_count, 1);
    await manager.shutdown();
});

test('MQTT 接入提示：仅返回 Broker 连接参数，不含账号密码', () => {
    const { buildConnectionHint } = require('../../../apps/device/lib/mqttRoutes');
    const hint = buildConnectionHint({
        brokerUrl: 'mqtt://192.168.1.18:1884', port: 1883, vhost: '/site-a', qos: 2,
        username: 'service-user', password: 'service-secret'
    });
    assert.strictEqual(hint.configured, true);
    assert.strictEqual(hint.broker.host, '192.168.1.18');
    assert.strictEqual(hint.broker.port, 1884);
    assert.strictEqual(hint.broker.vhost, '/site-a');
    assert.strictEqual(hint.broker.qos, 2);
    assert.strictEqual(JSON.stringify(hint).includes('service-user'), false);
    assert.strictEqual(JSON.stringify(hint).includes('service-secret'), false);
    const empty = buildConnectionHint({});
    assert.strictEqual(empty.configured, false);
    assert.strictEqual(empty.broker.url, '');
    assert.strictEqual(empty.broker.host, '');
    assert.strictEqual(empty.broker.port, 1883);
});

test('MQTT 管理器：连接测试成功/失败返回诊断信息且清理临时客户端', async () => {
    const clients = [];
    const mqttLib = {
        connect: (url, options) => {
            const c = new EventEmitter();
            c.endCalled = false;
            c.end = () => { c.endCalled = true; };
            c.removeAllListeners = EventEmitter.prototype.removeAllListeners;
            clients.push({ client: c, url, options });
            return c;
        }
    };
    const manager = createMqttManager({
        mqttLib,
        loadSettings: async () => mqttSettings(),
        getDb: () => ({ query: async () => [[]] }),
        admit: async () => ({ allowed: false }),
        ingestMessage: async () => ({ allowed: false })
    });

    const baseCfg = {
        brokerUrl: 'mqtt://192.168.1.18:1883',
        vhost: '/',
        username: 'areon_svc',
        password: 'svc-pass',
        clientId: 'areon-test',
        qos: 1,
        autoConnect: true,
        autoReconnect: true,
        reconnectIntervalMs: 3000,
        keepaliveSec: 30,
        connectTimeoutMs: 2000,
        brokerAuthVerified: true
    };

    const pOk = manager.testConnection(baseCfg);
    process.nextTick(() => clients[0].client.emit('connect'));
    const ok = await pOk;
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.code, 'connected');
    assert.strictEqual(clients[0].client.endCalled, true);
    assert.match(clients[0].options.clientId, /^areon-test-test-/);
    assert.strictEqual(clients[0].options.reconnectPeriod, 0);

    const pErr = manager.testConnection(baseCfg);
    process.nextTick(() => clients[1].client.emit('error', new Error('ECONNREFUSED')));
    const failed = await pErr;
    assert.strictEqual(failed.ok, false);
    assert.strictEqual(failed.code, 'connect_failed');
    assert.match(failed.message, /ECONNREFUSED/);
    assert.strictEqual(clients[1].client.endCalled, true);

    const unconfigured = await manager.testConnection(Object.assign({}, baseCfg, { brokerUrl: '' }));
    assert.strictEqual(unconfigured.ok, false);
    assert.strictEqual(unconfigured.code, 'unconfigured');
});
