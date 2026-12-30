const express = require('express');
const mqtt = require('mqtt');
const { Pool } = require('pg');
const path = require('path');
const { loadLocalEnv, envGet } = require('../_shared/env');
const { ensureWbgtSchema } = require('../_shared/schema');
const authGuard = require('../_shared/authGuard');
const { loadSettings, resolveMqttConfig } = require('../_shared/systemSettings');
const wbgtData = require('./lib/wbgtData');

let reloadMqttImpl = null;
function reloadMqtt() {
    return reloadMqttImpl ? reloadMqttImpl() : Promise.resolve();
}

function createApp() {
    const local = loadLocalEnv(__dirname);
    const app = express();

    app.use(express.static(path.join(__dirname, 'public')));
    app.use(express.json({ limit: '64kb' }));

    const latestDataCache = {};
    const lastProcessedTime = {};

    const pool = new Pool({
        host: envGet(local, 'PG_HOST', '127.0.0.1'),
        user: envGet(local, 'PG_USER', 'postgres'),
        password: envGet(local, 'PG_PASSWORD', ''),
        database: envGet(local, 'PG_DATABASE', 'wbgt'),
        port: Number(envGet(local, 'PG_PORT', '5432'))
    });

    // 结构定义唯一来源：apps/wbgt/sql/schema.sql（PostgreSQL 独立基线）
    ensureWbgtSchema(pool).then(() => {
        console.log('[WBGT] 数据表状态检查完成：正常');
    }).catch((err) => {
        console.error('[WBGT] 数据表初始化失败:', err.message);
    });

    setInterval(async () => {
        try {
            await pool.query("DELETE FROM public.wbgt_logs WHERE created_at < NOW() - INTERVAL '12 hours'");
        } catch (err) {
            console.error('[WBGT] 清理历史数据失败:', err.message);
        }
    }, 3600000);

    // MQTT 配置统一来自系统设置 device_access.mqtt_*（不再读取 WBGT .env 的 MQTT_BROKER）。
    let mqttClient = null;

    function mqttUsername(cfg) {
        if (!cfg.username) return undefined;
        const vhost = String(cfg.vhost || '/');
        return vhost !== '/' ? (vhost + ':' + cfg.username) : cfg.username;
    }

    function parseProtocol(str) {
        const match = str.match(/W([\d.]+)C:T([\d.]+)C:T([\d.]+)C:H([\d.]+)%(?:.*)/);
        if (!match) return null;
        const [_, wbgt, ta, tg, rh] = match.map(Number);
        const es = 6.112 * Math.exp((17.67 * ta) / (ta + 243.5));
        const ea = es * (rh / 100);
        const vpd = (es - ea) / 10;
        const tnw = ta * Math.atan(0.151977 * Math.pow(rh + 8.313659, 0.5)) +
            Math.atan(ta + rh) - Math.atan(rh - 1.676331) +
            0.00391838 * Math.pow(rh, 1.5) * Math.atan(0.023101 * rh) - 4.686035;
        const sw = Math.max(0, Math.min(100, (ta - 20) * 4.5 + (100 - vpd * 10) * 0.45));
        return {
            wbgt, ta, tg, rh,
            e: parseFloat(ea.toFixed(1)),
            tnw: parseFloat(tnw.toFixed(1)),
            vpd: parseFloat(vpd.toFixed(2)),
            skin_wettedness: parseFloat(sw.toFixed(1))
        };
    }

    async function reloadMqtt() {
        if (mqttClient) {
            const old = mqttClient;
            mqttClient = null;
            try { old.end(true); } catch (_) { /* ignore */ }
        }
        let cfg;
        try { cfg = resolveMqttConfig(await loadSettings()); } catch (_) { cfg = resolveMqttConfig(null); }
        if (!cfg.autoConnect || !cfg.brokerUrl) {
            console.log('[WBGT] MQTT 未启用或未配置 Broker（系统设置 device_access.mqtt），跳过 MQTT 连接');
            return;
        }
        const options = {
            clientId: cfg.clientId + '-wbgt',
            clean: true,
            keepalive: cfg.keepaliveSec,
            connectTimeout: cfg.connectTimeoutMs,
            reconnectPeriod: cfg.autoReconnect ? cfg.reconnectIntervalMs : 0,
            protocolVersion: 4
        };
        const username = mqttUsername(cfg);
        if (username) options.username = username;
        if (cfg.password) options.password = cfg.password;
        const client = mqtt.connect(cfg.brokerUrl, options);
        mqttClient = client;
        const isCurrent = () => mqttClient === client;
        client.on('connect', () => {
            if (!isCurrent()) return;
            console.log('[WBGT] MQTT 已连接');
            client.subscribe('wbgt/#', { qos: cfg.qos }, (err) => {
                if (err && isCurrent()) console.error('[WBGT] MQTT 订阅失败:', err.message);
            });
        });
        client.on('error', (err) => {
            if (isCurrent()) console.error('[WBGT] MQTT:', err.message);
        });
        client.on('message', async (topic, message) => {
            if (!isCurrent()) return;
            const rawPayload = message.toString().trim();
            const sensorId = topic.split('/')[1] || 'unknown';
            const parsedData = parseProtocol(rawPayload);
            if (!parsedData) return;
            parsedData.sensorId = sensorId;
            latestDataCache[sensorId] = parsedData;
            const now = Date.now();
            if (lastProcessedTime[sensorId] && (now - lastProcessedTime[sensorId] < 300000)) return;
            lastProcessedTime[sensorId] = now;
            try {
                await pool.query(
                    'INSERT INTO public.wbgt_logs (sensor_id, wbgt, ta, tg, rh) VALUES ($1, $2, $3, $4, $5)',
                    [sensorId, parsedData.wbgt, parsedData.ta, parsedData.tg, parsedData.rh]
                );
            } catch (err) {
                console.error('[WBGT] 归档失败:', err.message);
            }
        });
    }

    reloadMqttImpl = reloadMqtt;
    reloadMqtt().catch((err) => console.error('[WBGT] MQTT 启动失败:', err.message));

    // 统一访问控制：WBGT 数据仅对拥有 wbgt.view 的账号开放
    const viewOnly = authGuard.requirePermission('wbgt.view', {
        json: true,
        denyMessage: '需要 WBGT 查看权限'
    });

    app.get('/api/history/:sensorId', viewOnly, async (req, res) => {
        try {
            const result = await pool.query(
                "SELECT * FROM public.wbgt_logs WHERE sensor_id = $1 AND created_at > NOW() - INTERVAL '12 hours' ORDER BY created_at ASC",
                [req.params.sensorId]
            );
            res.json(result.rows);
        } catch (err) {
            res.status(500).json({ error: '数据库内部查询错误' });
        }
    });

    app.get('/api/realtime/:sensorId', viewOnly, (req, res) => res.json(latestDataCache[req.params.sensorId] || null));
    app.get('/api/health', viewOnly, (req, res) => res.json({ status: 'ok' }));
    app.get('/api/db-status', viewOnly, async (req, res) => {
        try {
            await pool.query('SELECT 1');
            res.json({ status: 'ok' });
        } catch (e) {
            res.json({ status: 'error' });
        }
    });
    app.get('/api/mqtt-status', viewOnly, (req, res) => res.json({ status: mqttClient?.connected ? 'ok' : 'error' }));

    /* ---------------- 统一标准化数据：RS232/设备 WBGT 当前值与历史趋势 ---------------- */
    function wrap(fn) {
        return function wrapped(req, res, next) {
            Promise.resolve(fn(req, res, next)).catch(next);
        };
    }
    function auditCtx(req) {
        return {
            ip: (req && (req.ip || (req.socket && req.socket.remoteAddress))) || null,
            device: null,
            userAgent: String((req && req.headers && req.headers['user-agent']) || '').slice(0, 512) || null
        };
    }
    app.get('/api/wbgt-devices', viewOnly, wrap(async (req, res) => {
        const data = await wbgtData.listDevices(req.authUser);
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, data });
    }));
    app.get('/api/wbgt-devices/:deviceNo/latest', viewOnly, wrap(async (req, res) => {
        const data = await wbgtData.deviceLatest(req.authUser, req.params.deviceNo);
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, data });
    }));
    app.get('/api/wbgt-devices/:deviceNo/history', viewOnly, wrap(async (req, res) => {
        const data = await wbgtData.deviceHistory(req.authUser, req.params.deviceNo, req.query || {});
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, data });
    }));

    /* ---------------- 热应激风险阈值规则（按组织/场景/作业类型） ---------------- */
    app.get('/api/risk-rules', viewOnly, wrap(async (req, res) => {
        const items = await wbgtData.listRules(req.authUser);
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, data: { items } });
    }));
    const manageSettings = authGuard.requirePermission('system.settings.manage', { json: true });
    app.post('/api/risk-rules', manageSettings, wrap(async (req, res) => {
        const data = await wbgtData.createRule(req.authUser, req.body || {}, auditCtx(req));
        res.status(201).json({ success: true, data, message: '热应激风险规则已创建' });
    }));
    app.put('/api/risk-rules/:id', manageSettings, wrap(async (req, res) => {
        const data = await wbgtData.updateRule(req.authUser, req.params.id, req.body || {}, auditCtx(req));
        res.json({ success: true, data, message: '热应激风险规则已保存' });
    }));
    app.delete('/api/risk-rules/:id', manageSettings, wrap(async (req, res) => {
        const data = await wbgtData.deleteRule(req.authUser, req.params.id, auditCtx(req));
        res.json({ success: true, data, message: '热应激风险规则已删除' });
    }));

    return app;
}

module.exports = { createApp, reloadMqtt };
