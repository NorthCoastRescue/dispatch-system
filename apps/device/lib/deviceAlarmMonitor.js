/**
 * 设备离线 / 定位超时巡检（仅 MQTT/RS232 等非 GB28181 设备；GB28181 由 SIP 注册/心跳与会话事件驱动）。
 *
 * - 按设备心跳周期 + 容忍时间判定离线（规则来自 device_alarm_rules / device_config 时间戳）；
 * - 设备恢复通信由 ingestMessage 立即恢复离线告警，巡检只负责超时触发与兜底恢复；
 * - 在线但超过定位超时无有效位置且最新定位有效时，产生定位超时告警；
 * - 仅写设备告警，不创建调度事件；不重复创建同一持续告警。
 */
'use strict';

const deviceAlarms = require('./deviceAlarms');

const DEFAULT_INTERVAL_MS = 15000;
let timer = null;
let running = false;

function msOf(v) {
    if (v == null || v === '') return null;
    if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
    const t = Date.parse(String(v).includes('T') ? String(v) : String(v).replace(' ', 'T'));
    return Number.isFinite(t) ? t : null;
}

function normalizeRow(r) {
    const lastCandidates = [
        msOf(r.p_captured_at), msOf(r.p_received_at), msOf(r.service_last_seen_at),
        r.config_last_update != null && Number(r.config_last_update) > 100000000000 ? Number(r.config_last_update) : null,
        msOf(r.serial_last_seen_at)
    ].filter((x) => x != null);
    return {
        id: Number(r.id),
        device_no: r.device_no,
        name: r.name || r.device_no,
        device_type: r.device_type,
        access_protocol: r.access_protocol,
        branch_id: r.branch_id == null ? null : Number(r.branch_id),
        site_id: r.site_id == null ? null : Number(r.site_id),
        agency_id: r.agency_id == null ? null : Number(r.agency_id),
        is_shared: Number(r.is_shared) === 1 ? 1 : 0,
        last_seen_ms: lastCandidates.length ? Math.max.apply(null, lastCandidates) : null,
        last_valid_position_at: r.last_valid_position_at || null,
        latest_position_valid: r.p_is_valid == null ? null : Number(r.p_is_valid) === 1,
        positioning_source: r.positioning_source || ''
    };
}

async function tick(db, opts) {
    if (!db || running) return { devices: 0 };
    running = true;
    try {
        let rows = [];
        try {
            const [list] = await db.query(
                `SELECT d.id, d.device_no, d.name, d.device_type, d.access_protocol,
                        d.branch_id, d.site_id, d.agency_id, d.is_shared,
                        p.captured_at AS p_captured_at, p.received_at AS p_received_at,
                        p.is_valid AS p_is_valid, p.positioning_source,
                        (SELECT MAX(s.last_seen_at) FROM device_services s WHERE s.device_id=d.id) AS service_last_seen_at,
                        (SELECT MAX(sl.last_seen_at) FROM device_serial_links sl WHERE sl.device_id=d.id) AS serial_last_seen_at,
                        c.last_update AS config_last_update,
                        (SELECT MAX(ps.captured_at) FROM positions_samples ps
                          WHERE ps.device_id=d.device_no) AS last_valid_position_at
                   FROM devices d
                   LEFT JOIN positions_latest p ON p.device_id=d.device_no
                   LEFT JOIN device_config c ON c.device_id=d.device_no
                  WHERE d.status='enabled' AND d.access_protocol IN ('mqtt','rs232')`
            );
            rows = list || [];
        } catch (err) {
            if (err && (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR')) return { devices: 0 };
            throw err;
        }
        const now = Date.now();
        let checked = 0;
        for (const raw of rows) {
            const dev = normalizeRow(raw);
            checked += 1;
            let rule;
            try { rule = await deviceAlarms.effectiveRule(db, dev); } catch (_) { continue; }
            const thresholdMs = (Number(rule.heartbeat_interval_sec) + Number(rule.offline_tolerance_sec)) * 1000;
            if (dev.last_seen_ms == null) continue;
            const offline = (now - dev.last_seen_ms) > thresholdMs;
            if (offline) {
                await deviceAlarms.recover(db, dev, ['position_stale'], { reason: 'device_offline' }).catch(() => {});
                await deviceAlarms.raise(db, {
                    device: dev,
                    alarm_type: 'offline',
                    source: dev.access_protocol || 'system',
                    title: (dev.name || dev.device_no) + ' 设备离线',
                    summary: '超过 ' + (Number(rule.heartbeat_interval_sec) + Number(rule.offline_tolerance_sec))
                        + ' 秒未收到有效通信（心跳 ' + Number(rule.heartbeat_interval_sec) + 's + 容忍 '
                        + Number(rule.offline_tolerance_sec) + 's，来源 ' + rule.source + '）',
                    detail: {
                        last_seen_at: new Date(dev.last_seen_ms).toISOString(),
                        heartbeat_interval_sec: Number(rule.heartbeat_interval_sec),
                        offline_tolerance_sec: Number(rule.offline_tolerance_sec),
                        rule_source: rule.source, rule_id: rule.rule_id
                    }
                }).catch((err) => console.warn('[device-alarm] offline:', err && err.message ? err.message : err));
            } else {
                await deviceAlarms.recover(db, dev, ['offline'], { reason: 'heartbeat_ok' }).catch(() => {});
                // 定位超时：仅当设备在线且最新位置有效（无效坐标由 position_invalid 告警承载）
                if (dev.latest_position_valid === true
                    && !/indoor|beacon|uwb|bluetooth/i.test(dev.positioning_source || '')) {
                    await deviceAlarms.evaluatePositionTimeout(db, dev, dev.last_valid_position_at, true, rule).catch(() => {});
                } else if (dev.latest_position_valid === false) {
                    await deviceAlarms.recover(db, dev, ['position_stale'], { reason: 'position_invalid' }).catch(() => {});
                }
            }
        }
        return { devices: checked };
    } finally {
        running = false;
    }
}

function start(db) {
    if (timer) return;
    const interval = Math.max(1000, Number(process.env.DEVICE_ALARM_MONITOR_MS) || DEFAULT_INTERVAL_MS);
    timer = setInterval(() => {
        tick(db).catch((err) => console.warn('[device-alarm] monitor:', err && err.message ? err.message : err));
    }, interval);
    if (timer.unref) timer.unref();
}

function stop() {
    if (timer) clearInterval(timer);
    timer = null;
}

module.exports = { start, stop, tick, _private: { normalizeRow, msOf } };
