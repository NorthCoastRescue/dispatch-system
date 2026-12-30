/**
 * 设备接入配置归属：MQTT 全局配置唯一来源为系统设置 device_access.mqtt_*，
 * 不再回落到 .env 或独立配置文件；密码加密落库、对前端/日志掩码。
 * 不连接数据库。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const settings = require('../../../apps/_shared/systemSettings');

const MQTT_DEFAULTS = {
    brokerUrl: '',
    port: 1883,
    vhost: '/',
    username: '',
    password: '',
    clientId: 'areon-device-mqtt',
    qos: 1,
    autoConnect: false,
    autoReconnect: true,
    reconnectIntervalMs: 5000,
    keepaliveSec: 60,
    connectTimeoutMs: 10000,
    brokerAuthVerified: false,
    topicFilter: 'owntracks/#'
};

test('MQTT 接入配置：未配置时使用默认值且不读取 .env 兜底', () => {
    const cfg = settings.resolveMqttConfig(settings.defaults(), {
        brokerUrl: 'mqtt://192.168.1.18:1883',
        topicFilter: 'owntracks/#'
    });
    assert.deepStrictEqual(cfg, MQTT_DEFAULTS);
});

test('MQTT 接入配置：默认值包含未配置 Broker 地址', () => {
    const cfg = settings.resolveMqttConfig(null);
    assert.strictEqual(cfg.brokerUrl, '');
    assert.strictEqual(cfg.port, 1883);
    assert.strictEqual(cfg.vhost, '/');
    assert.strictEqual(cfg.clientId, 'areon-device-mqtt');
    assert.strictEqual(cfg.qos, 1);
    assert.strictEqual(cfg.autoConnect, false);
    assert.strictEqual(cfg.autoReconnect, true);
    assert.strictEqual(cfg.reconnectIntervalMs, 5000);
    assert.strictEqual(cfg.keepaliveSec, 60);
    assert.strictEqual(cfg.connectTimeoutMs, 10000);
    assert.strictEqual(cfg.brokerAuthVerified, false);
});

test('MQTT 接入配置：仅从系统设置读取并补全端口、保留认证与连接参数', () => {
    const cfg = settings.resolveMqttConfig({
        device_access: {
            mqtt_broker_url: '192.168.1.18',
            mqtt_port: '1884',
            mqtt_vhost: 'areon',
            mqtt_username: 'areon_svc',
            mqtt_password: 'secret',
            mqtt_client_id: 'areon-prod',
            mqtt_qos: '2',
            mqtt_auto_connect: '1',
            mqtt_auto_reconnect: '0',
            mqtt_reconnect_interval_ms: '15000',
            mqtt_keepalive_sec: '45',
            mqtt_connect_timeout_ms: '8000',
            mqtt_broker_auth_verified: '1',
            mqtt_topic_filter: 'areon/+/devices/+/up'
        }
    }, { brokerUrl: 'mqtt://should-be-ignored:1883', topicFilter: 'owntracks/#' });
    assert.strictEqual(cfg.brokerUrl, 'mqtt://192.168.1.18:1884');
    assert.strictEqual(cfg.port, 1884);
    assert.strictEqual(cfg.vhost, 'areon');
    assert.strictEqual(cfg.username, 'areon_svc');
    assert.strictEqual(cfg.password, 'secret');
    assert.strictEqual(cfg.clientId, 'areon-prod');
    assert.strictEqual(cfg.qos, 2);
    assert.strictEqual(cfg.autoConnect, true);
    assert.strictEqual(cfg.autoReconnect, false);
    assert.strictEqual(cfg.reconnectIntervalMs, 15000);
    assert.strictEqual(cfg.keepaliveSec, 45);
    assert.strictEqual(cfg.connectTimeoutMs, 8000);
    assert.strictEqual(cfg.brokerAuthVerified, true);
    assert.strictEqual(cfg.topicFilter, 'areon/+/devices/+/up');
});

test('MQTT 接入配置：URL 自带端口优先于 mqtt_port', () => {
    const cfg = settings.resolveMqttConfig({
        device_access: { mqtt_broker_url: 'mqtts://broker.example.com:8883', mqtt_port: '1883' }
    });
    assert.strictEqual(cfg.brokerUrl, 'mqtts://broker.example.com:8883');
});

test('MQTT 接入配置：拒绝 URL 内嵌凭据或非法协议', () => {
    const creds = settings.resolveMqttConfig({
        device_access: { mqtt_broker_url: 'mqtt://user:pass@192.168.1.18:1883' }
    });
    assert.strictEqual(creds.brokerUrl, '');
    const http = settings.resolveMqttConfig({
        device_access: { mqtt_broker_url: 'http://192.168.1.18:1883' }
    });
    assert.strictEqual(http.brokerUrl, '');
    const bad = settings.resolveMqttConfig({
        device_access: { mqtt_broker_url: '::::' }
    });
    assert.strictEqual(bad.brokerUrl, '');
});

test('MQTT Broker 地址校验：留空合法，内嵌凭据/非法协议/格式错误返回明确原因', () => {
    assert.strictEqual(settings.validateMqttBrokerUrl(''), '');
    assert.strictEqual(settings.validateMqttBrokerUrl('mqtt://192.168.1.18:1883'), '');
    assert.match(settings.validateMqttBrokerUrl('mqtt://user:pass@192.168.1.18:1883'), /不得包含用户名或密码/);
    assert.match(settings.validateMqttBrokerUrl('http://192.168.1.18'), /无效/);
    assert.match(settings.validateMqttBrokerUrl('::::'), /无效/);
});

test('MQTT 接入配置：数值参数越界时兜底收敛', () => {
    const cfg = settings.resolveMqttConfig({
        device_access: {
            mqtt_broker_url: 'mqtt://192.168.1.18',
            mqtt_qos: '9',
            mqtt_reconnect_interval_ms: '10',
            mqtt_keepalive_sec: '1',
            mqtt_connect_timeout_ms: '999999999'
        }
    });
    assert.strictEqual(cfg.qos, 2);
    assert.strictEqual(cfg.reconnectIntervalMs, 500);
    assert.strictEqual(cfg.keepaliveSec, 5);
    assert.strictEqual(cfg.connectTimeoutMs, 60000);
});

test('设备接入分类：MQTT 字段完整且密码按掩码下发', () => {
    const def = settings.CATEGORY_DEFS.device_access;
    assert.ok(def, '需要 device_access 分类');
    const mqtt = def.sections.mqtt.fields;
    ['mqtt_broker_url', 'mqtt_port', 'mqtt_vhost', 'mqtt_username', 'mqtt_password',
        'mqtt_client_id', 'mqtt_qos', 'mqtt_auto_connect', 'mqtt_auto_reconnect',
        'mqtt_reconnect_interval_ms', 'mqtt_keepalive_sec', 'mqtt_connect_timeout_ms',
        'mqtt_broker_auth_verified'].forEach((key) => {
        assert.ok(mqtt[key], '缺少 MQTT 配置字段: ' + key);
    });
    const defaults = settings.defaults();
    assert.strictEqual(defaults.device_access.mqtt_port, '1883');
    assert.strictEqual(defaults.device_access.mqtt_vhost, '/');
    assert.strictEqual(defaults.device_access.mqtt_client_id, 'areon-device-mqtt');
    assert.strictEqual(defaults.device_access.mqtt_qos, '1');
    assert.strictEqual(defaults.device_access.mqtt_auto_connect, '0');
    assert.strictEqual(defaults.device_access.mqtt_auto_reconnect, '1');
    assert.strictEqual(defaults.device_access.mqtt_broker_auth_verified, '0');

    const redacted = settings.redactSettingsForClient({
        device_access: { mqtt_username: 'svc', mqtt_password: 'top-secret' }
    });
    assert.strictEqual(redacted.device_access.mqtt_username, 'svc');
    assert.strictEqual(redacted.device_access.mqtt_password, settings.SECRET_MASK);
    assert.ok(!JSON.stringify(redacted).includes('top-secret'));
});

test('设备接入分类：MQTT、GB28181 与 RS232 串口接入均有配置字段', () => {
    const def = settings.CATEGORY_DEFS.device_access;
    assert.ok(def.sections.mqtt.fields.mqtt_broker_url);
    assert.ok(def.sections.gb28181.fields.gb28181_enabled);
    assert.ok(def.sections.gb28181.fields.sip_server_id);
    assert.ok(def.sections.gb28181.fields.sip_port);
    assert.ok(def.sections.gb28181.fields.heartbeat_timeout_sec);
    assert.ok(def.sections.gb28181.fields.sip_bind_ip);
    assert.ok(def.sections.gb28181.fields.media_bind_ip);
    assert.ok(def.sections.gb28181.fields.media_rtp_port_start);
    assert.ok(def.sections.gb28181.fields.media_rtp_port_end);
    assert.ok(def.sections.rs232.fields.rs232_enabled);
    assert.ok(def.sections.rs232.fields.rs232_default_baud_rate);
    assert.ok(def.sections.rs232.fields.rs232_default_data_bits);
    assert.ok(def.sections.rs232.fields.rs232_default_stop_bits);
    assert.ok(def.sections.rs232.fields.rs232_default_parity);
    assert.ok(def.sections.rs232.fields.rs232_default_flow_control);
    assert.ok(def.sections.rs232.fields.rs232_log_retention_days);
    const defaults = settings.defaults();
    assert.strictEqual(defaults.device_access.gb28181_enabled, '0', 'GB28181 默认关闭');
    assert.strictEqual(defaults.device_access.sip_port, '5060');
    assert.strictEqual(defaults.device_access.heartbeat_timeout_sec, '180');
    assert.strictEqual(defaults.device_access.rs232_enabled, '0', 'RS232 默认关闭');
    assert.strictEqual(defaults.device_access.rs232_default_baud_rate, '9600');
});

test('GB28181 协议服务配置：默认关闭，系统设置优先，端口范围兜底修正', () => {
    const def = settings.resolveGb28181Config(settings.defaults(), {});
    assert.strictEqual(def.enabled, false);
    assert.strictEqual(def.sip_port, 5060);
    assert.strictEqual(def.sip_bind_ip, '0.0.0.0');
    assert.strictEqual(def.media_rtp_port_start, 30000);
    assert.strictEqual(def.media_rtp_port_end, 30100);

    const cfg = settings.resolveGb28181Config({
        device_access: {
            gb28181_enabled: '1',
            sip_server_id: '34020000002000000001',
            sip_realm: '3402000000',
            sip_port: '15060',
            sip_bind_ip: '127.0.0.1',
            heartbeat_timeout_sec: '60',
            media_bind_ip: '127.0.0.1',
            media_rtp_port_start: '31000',
            media_rtp_port_end: '31100'
        }
    }, {});
    assert.strictEqual(cfg.enabled, true);
    assert.strictEqual(cfg.sip_port, 15060);
    assert.strictEqual(cfg.sip_realm, '3402000000');
    assert.strictEqual(cfg.heartbeat_timeout_sec, 60);
    assert.strictEqual(cfg.media_rtp_port_start, 31000);
    assert.strictEqual(cfg.media_rtp_port_end, 31100);

    const fixed = settings.resolveGb28181Config({
        device_access: { media_rtp_port_start: '5000', media_rtp_port_end: '5000' }
    }, {});
    assert.strictEqual(fixed.media_rtp_port_end, 5100, '结束端口不大于起始端口时自动修正');
});

test('首次安装设备接入：空表单默认不自动连接，补齐 MQTT / GB28181 / RS232 后通过系统设置校验', () => {
    const setup = require('../../../apps/_shared/setup');
    const empty = setup.buildDeviceAccess({});
    assert.strictEqual(empty.mqtt_auto_connect, '0');
    assert.strictEqual(empty.gb28181_enabled, '0');
    assert.strictEqual(empty.rs232_enabled, '0');

    const da = setup.buildDeviceAccess({
        mqtt_broker_url: '192.168.1.18',
        mqtt_port: '1884',
        mqtt_username: 'areon_svc',
        mqtt_password: 'secret',
        mqtt_qos: '2',
        gb28181_enabled: '1',
        sip_server_id: '34020000002000000001',
        sip_realm: '3402000000',
        sip_port: '5060',
        rs232_enabled: '1',
        rs232_default_baud_rate: '115200'
    });
    assert.strictEqual(da.mqtt_auto_connect, '1');
    assert.deepStrictEqual(setup.deviceAccessErrors(da), []);

    const candidate = settings.defaults();
    candidate.rms.rms_firstaid_form_enabled = '0';
    candidate.branding.internal_platform_name = 'AREON';
    candidate.branding.public_site_url = 'https://example.com';
    candidate.branding.public_site_label = '官网';
    candidate.branding.footer_copyright = '© 2026 X';
    candidate.device_access = Object.assign({}, candidate.device_access, da);
    assert.deepStrictEqual(settings.validateSettings(candidate), []);

    assert.match(setup.deviceAccessErrors(setup.buildDeviceAccess({ mqtt_username: 'u' }))[0], /Broker/);
    assert.match(setup.deviceAccessErrors(setup.buildDeviceAccess({ gb28181_enabled: '1' }))[0], /SIP 服务器编号/);
});
