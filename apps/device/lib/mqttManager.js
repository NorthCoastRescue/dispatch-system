/**
 * 设备接入 MQTT 服务端管理器（RabbitMQ / MQTT 协议）。
 *
 * 配置唯一来源：系统设置 device_access.mqtt_*（resolveMqttConfig）。
 * - 单一 MQTT 连接，重载时先关闭旧连接再建立新连接，避免重复消费者；
 * - 订阅 areon/+/devices/+/up，按 Topic 核对设备档案/组织/凭据准入后调用 ingestMessage；
 * - 原始上行/下行消息与解析/发布结果写入 device_mqtt_logs；
 * - 下行发布仅允许已连接、设备启用且具备有效 MQTT 凭据的正式设备。
 */
'use strict';

const crypto = require('crypto');
const { getCorePool } = require('../../_shared/db');
const systemSettings = require('../../_shared/systemSettings');
const parsers = require('./parsers');
const admission = require('./admission');
const mqttAuth = require('./mqttAuth');
const sharedPositionStore = require('../../_shared/positionStore');

const TOPIC_UP_FILTER = 'areon/+/devices/+/up';
const MAX_PAYLOAD_BYTES = 65536;
const MAX_LOG_TEXT_CHARS = 4096;
const LOG_RETENTION_DAYS = 30; // shortcut: 固定保留 30 天，后续有需求再纳入系统设置

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

function sanitizeError(message) {
    return String(message == null ? '' : message)
        .replace(/:\/\/[^/\s@]+@/g, '://***@')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 255);
}

function mqttConnectUsername(cfg) {
    if (!cfg.username) return undefined;
    const vhost = String(cfg.vhost || '/');
    return vhost !== '/' ? (vhost + ':' + cfg.username) : cfg.username;
}

function connectionKey(cfg) {
    return JSON.stringify({
        brokerUrl: cfg.brokerUrl,
        vhost: cfg.vhost,
        username: cfg.username,
        password: cfg.password,
        clientId: cfg.clientId,
        qos: cfg.qos,
        autoReconnect: cfg.autoReconnect,
        reconnectIntervalMs: cfg.reconnectIntervalMs,
        keepaliveSec: cfg.keepaliveSec,
        connectTimeoutMs: cfg.connectTimeoutMs
    });
}

function truncateRaw(text) {
    const value = text == null ? '' : String(text);
    const truncated = value.length > MAX_LOG_TEXT_CHARS;
    return { raw_text: truncated ? value.slice(0, MAX_LOG_TEXT_CHARS) : value, raw_truncated: truncated ? 1 : 0 };
}

const MESSAGE_ID_FIELDS = ['msg_id', 'message_id', 'msgId', 'messageId', 'uuid'];
const OCCURRENCE_FIELDS = ['timestamp', 'measurement_timestamp', 'time', 'ts', 'positioning_time', 'event_time', 'alarm_time'];

/**
 * 消息幂等键：
 * - 设备提供消息 ID → 按设备 + Topic + 消息 ID 去重；
 * - 否则仅在设备提供了发生时间时，按 Topic + 发生时间 + 消息语义 + 内容指纹去重（传输重复/重投）；
 * - 无消息 ID 且无发生时间的周期性数据不做内容哈希丢弃（相同数值可能是真实新测量）。
 */
function dedupeInfo(topic, deviceNo, text) {
    let json;
    try { json = JSON.parse(text); } catch (_) { return null; }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    let messageId = null;
    for (const k of MESSAGE_ID_FIELDS) {
        if (json[k] != null && String(json[k]).trim() !== '') { messageId = String(json[k]).trim().slice(0, 128); break; }
    }
    let occurrence = null;
    if (!messageId) {
        for (const k of OCCURRENCE_FIELDS) {
            if (json[k] != null && String(json[k]).trim() !== '') { occurrence = String(json[k]).trim().slice(0, 64); break; }
        }
        if (!occurrence) return null;
    }
    const semantic = ['event_type', 'alarm_type', 'alarm_status', 'fault_code', 'device_status', 'msg_type', 'type']
        .filter((k) => json[k] != null && String(json[k]).trim() !== '')
        .map((k) => String(json[k]).trim().slice(0, 32)).join(',');
    const rawId = messageId
        ? 'mid:' + messageId
        : 'occ:' + [topic, occurrence, semantic, crypto.createHash('sha256').update(text, 'utf8').digest('hex')].join('|');
    return {
        key: crypto.createHash('sha256').update(deviceNo + '|' + rawId, 'utf8').digest('hex'),
        messageId,
        reason: messageId ? 'message_id' : 'occurrence_fingerprint'
    };
}

function createMqttManager(deps) {
    const d = deps || {};
    const mqttLib = d.mqttLib || require('mqtt');
    const loadSettingsFn = d.loadSettings || (() => systemSettings.loadSettings());
    const getDb = d.getDb || (() => getCorePool());
    const ingestFn = d.ingestMessage || ((deviceNo, raw, opts) => parsers.ingestMessage(deviceNo, raw, opts));
    const admitFn = d.admit || ((database, deviceNo, opts) => admission.admit(database, deviceNo, opts));

    const state = {
        started: false,
        db: null,
        client: null,
        cfg: null,
        cfgKey: '',
        status: 'stopped',
        subscribed: false,
        subscribeError: '',
        lastError: '',
        lastStartedAt: null,
        lastConnectedAt: null,
        lastDisconnectedAt: null,
        lastMessageAt: null,
        lastConfigAppliedAt: null,
        reconnectCount: 0,
        receivedCount: 0,
        ingestedCount: 0,
        parseFailCount: 0,
        rejectedCount: 0,
        publishedCount: 0,
        publishFailCount: 0,
        duplicateCount: 0,
        reloading: false,
        reloadQueued: false,
        reconnectPromise: null,
        pruneTimer: null,
        testClients: new Set()
    };
    // 并发投递去重：同一幂等键在首次入库完成前再次到达时直接判重，避免查重/写库竞态
    const inflightDedupe = new Set();

    function db() {
        if (!state.db) state.db = getDb();
        return state.db;
    }

    async function writeLog(entry) {
        try {
            const e = entry || {};
            const raw = e.truncated === true
                ? { raw_text: String(e.rawText == null ? '' : e.rawText).slice(0, MAX_LOG_TEXT_CHARS), raw_truncated: 1 }
                : truncateRaw(e.rawText);
            await db().query(
                `INSERT INTO device_mqtt_logs
                    (device_id, device_no, topic, direction, qos, raw_text, raw_truncated,
                     byte_length, status, reason, parser_id, points_inserted)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                [
                    e.deviceId == null ? null : Number(e.deviceId),
                    String(e.deviceNo || '').slice(0, 100),
                    String(e.topic || '').slice(0, 255),
                    e.direction === 'down' ? 'down' : 'up',
                    Number.isInteger(Number(e.qos)) ? Math.max(0, Math.min(2, Number(e.qos))) : 1,
                    raw.raw_text,
                    raw.raw_truncated,
                    Number(e.byteLength) || 0,
                    String(e.status || 'received').slice(0, 32),
                    e.reason ? String(e.reason).slice(0, 64) : null,
                    e.parserId == null ? null : Number(e.parserId),
                    Number(e.pointsInserted) || 0
                ]
            );
        } catch (err) {
            if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
                console.warn('[mqtt] write log:', err && err.message ? err.message : err);
            }
        }
    }

    function endClient(client, force) {
        return new Promise((resolve) => {
            if (!client) return resolve();
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(finish, 1500);
            if (timer.unref) timer.unref();
            try {
                client.end(force === true, {}, finish);
            } catch (_) {
                try { client.end(true); } catch (__) { /* ignore */ }
                finish();
            }
        });
    }

    async function stopCurrent(reason) {
        const client = state.client;
        state.client = null;
        state.subscribed = false;
        state.subscribeError = '';
        // 不调用 removeAllListeners：mqtt.js 依赖内部 close 监听清理定时器，旧事件由 isCurrent() 忽略；
        // 仅移除业务消息监听，确保旧连接不再消费消息。
        if (client) {
            try { client.removeAllListeners('message'); } catch (_) { /* ignore */ }
            await endClient(client, false);
            state.lastDisconnectedAt = new Date().toISOString();
        }
        if (reason) state.cfgKey = '';
    }

    async function messageIsDuplicate(database, deviceNo, info) {
        if (!info) return false;
        try {
            const [rows] = await database.query(
                'SELECT 1 FROM device_mqtt_dedupe WHERE device_no=? AND dedupe_key=? LIMIT 1',
                [deviceNo, info.key]
            );
            return Array.isArray(rows) && rows.length > 0;
        } catch (err) {
            if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
                console.warn('[mqtt] dedupe check:', sanitizeError(err && err.message));
            }
            return false;
        }
    }

    async function rememberMessage(database, deviceNo, topic, text, info) {
        if (!info) return;
        try {
            await database.query(
                `INSERT IGNORE INTO device_mqtt_dedupe (device_no, dedupe_key, topic, message_id, source)
                 VALUES (?,?,?,?,'mqtt')`,
                [deviceNo, info.key, String(topic || '').slice(0, 255), info.messageId]
            );
        } catch (err) {
            if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
                console.warn('[mqtt] dedupe save:', sanitizeError(err && err.message));
            }
        }
    }

    async function handleUpPayload(topic, payloadBuf, packet) {
        state.receivedCount += 1;
        state.lastMessageAt = new Date().toISOString();
        const parsed = mqttAuth.parseDeviceTopic(topic);
        if (!parsed) {
            state.rejectedCount += 1;
            return;
        }
        if (!Buffer.isBuffer(payloadBuf)) payloadBuf = Buffer.from(payloadBuf || '');
        let verdict;
        try {
            verdict = await admitFn(db(), parsed.deviceId, {
                brokerAuthVerified: !!(state.cfg && state.cfg.brokerAuthVerified),
                organizationId: parsed.organizationId,
                requireMqttProtocol: true
            });
        } catch (err) {
            state.rejectedCount += 1;
            console.warn('[mqtt] admission error', parsed.deviceId, sanitizeError(err && err.message));
            return;
        }
        if (!verdict || !verdict.allowed) {
            state.rejectedCount += 1;
            // 未登记/未授权/跨组织消息只计数，不落设备原始报文（R-ADM/R-ACC）
            return;
        }
        const deviceNo = verdict.device_no;
        const qosOf = (packet && packet.qos != null) ? packet.qos : (state.cfg ? state.cfg.qos : 1);
        if (payloadBuf.length > MAX_PAYLOAD_BYTES) {
            state.rejectedCount += 1;
            console.warn('[mqtt] rejected oversized message', parsed.deviceId, payloadBuf.length);
            await writeLog({
                deviceId: verdict.device_id, deviceNo, topic, direction: 'up', qos: qosOf,
                rawText: payloadBuf.slice(0, MAX_LOG_TEXT_CHARS).toString('utf8'),
                truncated: true,
                byteLength: payloadBuf.length, status: 'rejected', reason: 'payload_too_large'
            });
            return;
        }
        const text = payloadBuf.toString('utf8');
        if (!text.trim()) {
            state.rejectedCount += 1;
            await writeLog({
                deviceId: verdict.device_id, deviceNo, topic, direction: 'up', qos: qosOf,
                rawText: '', byteLength: payloadBuf.length, status: 'rejected', reason: 'empty_payload'
            });
            return;
        }
        const dedupe = dedupeInfo(topic, deviceNo, text);
        if (dedupe && inflightDedupe.has(dedupe.key)) {
            state.duplicateCount = (state.duplicateCount || 0) + 1;
            await writeLog({
                deviceId: verdict.device_id, deviceNo, topic, direction: 'up', qos: qosOf,
                rawText: text, byteLength: payloadBuf.length,
                status: 'duplicate', reason: 'duplicate_message(' + dedupe.reason + ')'
            });
            return;
        }
        if (dedupe) inflightDedupe.add(dedupe.key);
        try {
            if (dedupe && await messageIsDuplicate(db(), deviceNo, dedupe)) {
                state.duplicateCount = (state.duplicateCount || 0) + 1;
                await writeLog({
                    deviceId: verdict.device_id, deviceNo, topic, direction: 'up', qos: qosOf,
                    rawText: text, byteLength: payloadBuf.length,
                    status: 'duplicate', reason: 'duplicate_message(' + dedupe.reason + ')'
                });
                return;
            }
            let result;
            try {
                result = await ingestFn(deviceNo, text, { source: 'mqtt', receivedAt: new Date() });
            } catch (err) {
                result = {
                    allowed: false,
                    reason: 'ingest_error',
                    error: { code: 'ingest_error', message: sanitizeError(err && err.message) }
                };
            }
            // 未绑定解析模板时，若载荷本身就是标准/常见位置 JSON（已通过设备准入），直接进入统一位置体系
            if (!(result && result.allowed) && result && result.reason === 'parser_unbound') {
                try {
                    let payload = null;
                    try { payload = JSON.parse(text); } catch (_) { payload = null; }
                    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
                        const lat = payload.latitude != null ? payload.latitude : payload.lat;
                        const lon = payload.longitude != null ? payload.longitude
                            : (payload.lng != null ? payload.lng : payload.lon);
                        if (lat != null && lon != null) {
                            const stored = await sharedPositionStore.record(db(), {
                                deviceNo,
                                branchId: verdict.branch_id,
                                source: 'mqtt',
                                latitude: lat,
                                longitude: lon,
                                altitude: payload.altitude != null ? payload.altitude : payload.alt,
                                accuracy: payload.accuracy,
                                speed: payload.speed != null ? payload.speed : payload.vel,
                                heading: payload.heading != null ? payload.heading
                                    : (payload.direction != null ? payload.direction : payload.bearing),
                                positioning_time: payload.positioning_time || payload.position_time
                                    || payload.time || payload.ts || payload.timestamp || payload.tst || new Date(),
                                receivedTime: new Date(),
                                coord_type: payload.coord_type || payload.crs || payload.coordinate_system || 'wgs84',
                                raw: text
                            });
                            if (stored && stored.saved) {
                                result = {
                                    allowed: true,
                                    reason: 'position_ingested',
                                    points_inserted: 0,
                                    position: stored
                                };
                            }
                        }
                    }
                } catch (err) {
                    console.warn('[mqtt] direct position:', sanitizeError(err && err.message));
                }
            }
            const ok = !!(result && result.allowed);
            const status = ok ? 'ingested' : (result && result.reason === 'parse_failed' ? 'parse_failed' : 'rejected');
            const reason = ok ? '' : ((result && result.error && result.error.code) || (result && result.reason) || 'rejected');
            if (ok) state.ingestedCount += 1;
            else state.parseFailCount += 1;
            if (ok) await rememberMessage(db(), deviceNo, topic, text, dedupe);
            await writeLog({
                deviceId: verdict.device_id,
                deviceNo,
                topic,
                direction: 'up',
                qos: qosOf,
                rawText: text,
                byteLength: payloadBuf.length,
                status,
                reason,
                parserId: result && result.parser_id,
                pointsInserted: result && result.points_inserted
            });
        } finally {
            if (dedupe) inflightDedupe.delete(dedupe.key);
        }
    }

    function startClient(cfg) {
        const options = {
            clientId: cfg.clientId,
            clean: true,
            keepalive: cfg.keepaliveSec,
            connectTimeout: cfg.connectTimeoutMs,
            reconnectPeriod: cfg.autoReconnect ? cfg.reconnectIntervalMs : 0,
            protocolVersion: 4
        };
        const username = mqttConnectUsername(cfg);
        if (username) options.username = username;
        if (cfg.password) options.password = cfg.password;

        let client;
        try {
            client = mqttLib.connect(cfg.brokerUrl, options);
        } catch (err) {
            state.status = 'error';
            state.lastError = sanitizeError(err && err.message);
            return;
        }
        state.client = client;
        state.status = 'connecting';
        state.lastError = '';
        state.lastDisconnectedAt = null;
        const isCurrent = () => state.client === client;

        client.on('connect', () => {
            if (!isCurrent()) return;
            state.status = 'connected';
            state.subscribed = false;
            state.subscribeError = '';
            state.lastError = '';
            state.lastConnectedAt = new Date().toISOString();
            try {
                client.subscribe(TOPIC_UP_FILTER, { qos: cfg.qos }, (err) => {
                    if (!isCurrent()) return;
                    if (err) {
                        state.subscribed = false;
                        state.subscribeError = sanitizeError(err.message || err);
                        state.lastError = state.subscribeError;
                        console.warn('[mqtt] 订阅失败:', state.lastError);
                    } else {
                        state.subscribed = true;
                        state.subscribeError = '';
                    }
                });
            } catch (err) {
                state.subscribeError = sanitizeError(err && err.message);
                state.lastError = state.subscribeError;
            }
            console.log('[mqtt] 已连接并订阅', TOPIC_UP_FILTER, 'vhost=' + cfg.vhost);
        });
        client.on('reconnect', () => {
            if (!isCurrent()) return;
            state.status = 'reconnecting';
            state.subscribed = false;
            state.subscribeError = '';
            state.reconnectCount += 1;
        });
        client.on('close', () => {
            if (!isCurrent()) return;
            state.subscribed = false;
            state.lastDisconnectedAt = new Date().toISOString();
            state.status = cfg.autoReconnect ? 'reconnecting' : 'disconnected';
        });
        client.on('offline', () => {
            if (!isCurrent()) return;
            state.subscribed = false;
            if (state.status === 'connected') state.status = 'disconnected';
        });
        client.on('error', (err) => {
            if (!isCurrent()) return;
            state.lastError = sanitizeError(err && err.message);
            state.status = cfg.autoReconnect ? 'reconnecting' : 'error';
            console.warn('[mqtt] 连接错误:', state.lastError);
        });
        client.on('message', (topic, payload, packet) => {
            if (!isCurrent()) return;
            handleUpPayload(topic, payload, packet).catch((err) => {
                state.rejectedCount += 1;
                console.warn('[mqtt] 消息处理异常:', sanitizeError(err && err.message));
            });
        });
    }

    async function reload() {
        if (state.reloading) {
            state.reloadQueued = true;
            return;
        }
        state.reloading = true;
        try {
            let settings = null;
            try { settings = await loadSettingsFn(); } catch (_) { settings = null; }
            const cfg = systemSettings.resolveMqttConfig(settings);
            state.cfg = cfg;
            state.lastConfigAppliedAt = new Date().toISOString();
            const wanted = !!(cfg.autoConnect && cfg.brokerUrl);
            const key = connectionKey(cfg);
            if (wanted && state.client && state.cfgKey === key) {
                return; // 配置未变化：保留现有连接与订阅状态
            }
            state.subscribed = false;
            await stopCurrent('reload');
            state.cfgKey = key;
            if (!wanted) {
                state.status = cfg.autoConnect ? 'unconfigured' : 'stopped';
                state.lastError = '';
                return;
            }
            startClient(cfg);
        } catch (err) {
            state.status = 'error';
            state.lastError = sanitizeError(err && err.message);
        } finally {
            state.reloading = false;
            if (state.reloadQueued) {
                state.reloadQueued = false;
                const timer = setTimeout(() => { reload().catch(() => {}); }, 50);
                if (timer.unref) timer.unref();
            }
        }
    }

    async function pruneLogs() {
        try {
            await db().query(
                'DELETE FROM device_mqtt_logs WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY) LIMIT 5000',
                [LOG_RETENTION_DAYS]
            );
            // shortcut: 幂等键保留 7 天，超期重复投递不再拦截；需要更长窗口时改为可配置
            await db().query(
                'DELETE FROM device_mqtt_dedupe WHERE created_at < DATE_SUB(NOW(), INTERVAL 7 DAY) LIMIT 5000'
            ).catch(() => {});
        } catch (err) {
            if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
                console.warn('[mqtt] prune logs:', err && err.message ? err.message : err);
            }
        }
    }

    async function start(database) {
        if (state.started) return;
        state.started = true;
        if (database) state.db = database;
        state.lastStartedAt = new Date().toISOString();
        await reload();
        state.pruneTimer = setInterval(() => { pruneLogs().catch(() => {}); }, 3600000);
        if (state.pruneTimer.unref) state.pruneTimer.unref();
    }

    async function shutdown() {
        state.started = false;
        if (state.pruneTimer) clearInterval(state.pruneTimer);
        state.pruneTimer = null;
        const tests = Array.from(state.testClients);
        state.testClients.clear();
        for (const tc of tests) await endClient(tc, true);
        await stopCurrent('shutdown');
        state.status = 'stopped';
    }

    async function settingsChanged() {
        return reload();
    }

    function waitForConnection(timeoutMs, baseReconnects) {
        return new Promise((resolve) => {
            let done = false;
            let poll = null;
            let timer = null;
            const finish = (res) => {
                if (done) return;
                done = true;
                if (poll) clearInterval(poll);
                if (timer) clearTimeout(timer);
                resolve(res);
            };
            const evaluate = () => {
                if (state.status === 'connected' && state.subscribed) {
                    return finish({ ok: true, code: 'connected', message: 'MQTT 重新连接成功' });
                }
                if (state.subscribeError) {
                    return finish({
                        ok: false,
                        code: 'subscribe_failed',
                        message: 'MQTT 已连接但订阅失败：' + state.subscribeError
                    });
                }
                if (state.status === 'error') {
                    return finish({ ok: false, code: 'connect_failed', message: state.lastError || 'MQTT 连接失败' });
                }
                if (state.status === 'disconnected') {
                    return finish({ ok: false, code: 'connect_failed', message: state.lastError || 'MQTT 连接已断开' });
                }
                if (state.status === 'reconnecting' && (state.lastError || state.reconnectCount > baseReconnects)) {
                    return finish({ ok: false, code: 'connect_failed', message: state.lastError || 'MQTT 连接失败，等待自动重连' });
                }
                if (state.status === 'unconfigured' || state.status === 'stopped') {
                    return finish({
                        ok: false,
                        code: state.status === 'unconfigured' ? 'unconfigured' : 'stopped',
                        message: state.status === 'unconfigured' ? '未配置 MQTT Broker 地址' : '未开启 MQTT 自动连接'
                    });
                }
                return undefined;
            };
            poll = setInterval(evaluate, 100);
            if (poll.unref) poll.unref();
            timer = setTimeout(() => finish({
                ok: false,
                code: 'timeout',
                message: state.lastError || '等待 MQTT 连接结果超时'
            }), timeoutMs);
            if (timer.unref) timer.unref();
            evaluate();
        });
    }

    function forceReconnect() {
        if (state.reconnectPromise) return state.reconnectPromise;
        state.reconnectPromise = (async () => {
            try {
                const baseReconnects = state.reconnectCount;
                await stopCurrent('manual');
                await reload();
                const cfg = state.cfg || systemSettings.resolveMqttConfig(null);
                const wanted = !!(cfg.autoConnect && cfg.brokerUrl);
                if (!wanted) {
                    return {
                        ok: false,
                        code: cfg.autoConnect ? 'unconfigured' : 'stopped',
                        message: cfg.autoConnect ? '未配置 MQTT Broker 地址' : '未开启 MQTT 自动连接',
                        runtime: runtime()
                    };
                }
                const waitMs = Math.min(Math.max(Number(cfg.connectTimeoutMs) || 10000, 2000), 15000) + 2000;
                const result = await waitForConnection(waitMs, baseReconnects);
                return Object.assign(result, { runtime: runtime() });
            } finally {
                state.reconnectPromise = null;
            }
        })();
        return state.reconnectPromise;
    }

    function runtime() {
        const cfg = state.cfg || systemSettings.resolveMqttConfig(null);
        const brokerHost = (() => {
            if (!cfg.brokerUrl) return '';
            try { return new URL(cfg.brokerUrl).host; } catch (_) { return ''; }
        })();
        const connecting = state.status === 'connecting';
        const reconnecting = state.status === 'reconnecting';
        return {
            status: state.status,
            configured: !!cfg.brokerUrl,
            connected: state.status === 'connected',
            connecting,
            reconnecting,
            broker: brokerHost,
            brokerAddress: brokerHost,
            vhost: cfg.vhost,
            client_id: cfg.clientId,
            clientId: cfg.clientId,
            topic_filter: TOPIC_UP_FILTER,
            topicFilter: TOPIC_UP_FILTER,
            legacy_topic_filter: cfg.topicFilter,
            qos: cfg.qos,
            auto_connect: cfg.autoConnect,
            auto_reconnect: cfg.autoReconnect,
            reconnect_interval_ms: cfg.reconnectIntervalMs,
            keepalive_sec: cfg.keepaliveSec,
            connect_timeout_ms: cfg.connectTimeoutMs,
            broker_auth_verified: cfg.brokerAuthVerified,
            username_set: !!cfg.username,
            password_set: !!cfg.password,
            last_error: state.lastError || '',
            lastError: state.lastError || '',
            last_started_at: state.lastStartedAt,
            last_connected_at: state.lastConnectedAt,
            connectedAt: state.lastConnectedAt,
            last_disconnected_at: state.lastDisconnectedAt,
            last_message_at: state.lastMessageAt,
            lastMessageAt: state.lastMessageAt,
            last_config_applied_at: state.lastConfigAppliedAt,
            reconnect_count: state.reconnectCount,
            received_count: state.receivedCount,
            ingested_count: state.ingestedCount,
            duplicate_count: state.duplicateCount || 0,
            parse_fail_count: state.parseFailCount,
            rejected_count: state.rejectedCount,
            published_count: state.publishedCount,
            publish_fail_count: state.publishFailCount,
            subscribed: state.subscribed,
            subscriptions: state.subscribed ? [TOPIC_UP_FILTER] : []
        };
    }

    function testConnection(cfgInput) {
        const cfg = cfgInput || state.cfg || systemSettings.resolveMqttConfig(null);
        if (!cfg.brokerUrl) {
            return Promise.resolve({ ok: false, code: 'unconfigured', message: '未配置 MQTT Broker 地址' });
        }
        const startedAt = Date.now();
        return new Promise((resolve) => {
            let client = null;
            let done = false;
            const finish = (res) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                const out = Object.assign({ elapsed_ms: Date.now() - startedAt }, res);
                if (client) {
                    const c = client;
                    client = null;
                    state.testClients.delete(c);
                    try { c.end(true); } catch (_) { /* ignore */ }
                }
                resolve(out);
            };
            const timeoutMs = Math.min(Number(cfg.connectTimeoutMs) || 6000, 6000);
            const timer = setTimeout(() => {
                finish({ ok: false, code: 'timeout', message: 'MQTT 连接超时' });
            }, timeoutMs + 200);
            if (timer.unref) timer.unref();
            try {
                const options = {
                    clientId: (cfg.clientId || 'areon-device-mqtt') + '-test-' + crypto.randomBytes(3).toString('hex'),
                    clean: true,
                    keepalive: cfg.keepaliveSec,
                    connectTimeout: timeoutMs,
                    reconnectPeriod: 0,
                    protocolVersion: 4
                };
                const username = mqttConnectUsername(cfg);
                if (username) options.username = username;
                if (cfg.password) options.password = cfg.password;
                client = mqttLib.connect(cfg.brokerUrl, options);
                state.testClients.add(client);
                const current = client;
                client.once('connect', () => {
                    if (client !== current) return;
                    finish({ ok: true, code: 'connected', message: 'MQTT 连接成功' });
                });
                client.once('error', (err) => {
                    if (client !== current) return;
                    finish({ ok: false, code: 'connect_failed', message: sanitizeError(err && err.message) });
                });
            } catch (err) {
                finish({ ok: false, code: 'connect_failed', message: sanitizeError(err && err.message) });
            }
        });
    }

    async function publishDown(device, payloadInput, opts) {
        const o = opts || {};
        if (!state.client || state.status !== 'connected') {
            throw httpError(503, 'MQTT 服务未连接，无法发布下行消息');
        }
        const payload = Buffer.isBuffer(payloadInput)
            ? payloadInput
            : Buffer.from(typeof payloadInput === 'string' ? payloadInput : JSON.stringify(payloadInput), 'utf8');
        if (!payload.length) throw httpError(400, '下行消息内容不能为空');
        if (payload.length > MAX_PAYLOAD_BYTES) throw httpError(400, '单条消息不能超过 ' + MAX_PAYLOAD_BYTES + ' 字节');
        const qosRaw = o.qos === undefined || o.qos === null || o.qos === '' ? (state.cfg ? state.cfg.qos : 1) : Number(o.qos);
        const qos = [0, 1, 2].indexOf(qosRaw) !== -1 ? qosRaw : 1;
        const topic = mqttAuth.deviceTopic(device, 'down');
        const text = payload.toString('utf8');
        const client = state.client;
        try {
            await new Promise((resolve, reject) => {
                try {
                    client.publish(topic, payload, { qos }, (err) => (err ? reject(err) : resolve()));
                } catch (err) {
                    reject(err);
                }
            });
        } catch (err) {
            state.publishFailCount += 1;
            await writeLog({
                deviceId: device.id, deviceNo: device.device_no, topic, direction: 'down', qos,
                rawText: text, byteLength: payload.length, status: 'publish_failed',
                reason: sanitizeError(err && err.message)
            });
            throw httpError(502, 'MQTT 下行发布失败：' + sanitizeError(err && err.message));
        }
        state.publishedCount += 1;
        state.lastMessageAt = new Date().toISOString();
        await writeLog({
            deviceId: device.id, deviceNo: device.device_no, topic, direction: 'down', qos,
            rawText: text, byteLength: payload.length, status: 'published', reason: ''
        });
        return { topic, bytes: payload.length, qos };
    }

    return {
        start,
        shutdown,
        reload,
        settingsChanged,
        forceReconnect,
        runtime,
        testConnection,
        publishDown,
        pruneLogs,
        _private: {
            handleUpPayload,
            writeLog,
            truncateRaw,
            dedupeInfo,
            connectionKey,
            mqttConnectUsername,
            sanitizeError
        }
    };
}

const singleton = createMqttManager();

module.exports = Object.assign({ createMqttManager, TOPIC_UP_FILTER, MAX_PAYLOAD_BYTES, dedupeInfo }, singleton);
