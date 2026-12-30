/**
 * 设备统一运行状态（设备档案 / 人员绑定 / 调度地图共用）。
 *
 * 位置来源：
 * - mqtt：RTLS positions_latest（MQTT/GPS 链路，WGS84）
 * - gb28181：device_positions（GB28181 MobilePosition，WGS84）
 * 只有定位有效、来源未过期（默认 300 秒）、设备启用且在线时，才作为实时位置参考。
 */
'use strict';

const positions = require('./positions');
const standard = require('../../_shared/positionStandard');

const POSITION_MAX_AGE_SEC = positions.MAX_AGE_SEC;
const POSITION_MAX_AGE_MS = POSITION_MAX_AGE_SEC * 1000;
const STALE_MS = 30 * 60 * 1000;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

const TYPE_LABELS = {
    gps: '定位设备',
    camera: '摄像机',
    bodycam: '执法记录仪',
    sensor: '传感器/按钮',
    other: '其他设备'
};
const PROTOCOL_LABELS = { mqtt: 'MQTT', gb28181: 'GB28181', rs232: 'RS232' };
const SOURCE_LABELS = Object.assign({
    mqtt: 'MQTT 定位', rs232: 'RS232 定位', client: '设备客户端定位',
    gb28181: 'GB28181 定位', beacon: '信标定位', manual: '手动定位', gps: 'GPS 定位'
}, standard.SOURCE_LABELS);

function finite(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function timeMs(v) {
    if (v == null || v === '') return null;
    if (v instanceof Date) {
        const t = v.getTime();
        return Number.isFinite(t) ? t : null;
    }
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    const text = String(v).trim();
    if (!text) return null;
    const parsed = new Date(text.includes('T') ? text : text.replace(' ', 'T'));
    const t = parsed.getTime();
    return Number.isFinite(t) ? t : null;
}

function iso(v) {
    const t = timeMs(v);
    return t == null ? null : new Date(t).toISOString();
}

function validCoord(lat, lon) {
    const la = finite(lat);
    const lo = finite(lon);
    if (la == null || lo == null) return null;
    if (la < -90 || la > 90 || lo < -180 || lo > 180) return null;
    if (Math.abs(la) < 1e-9 && Math.abs(lo) < 1e-9) return null;
    return { latitude: la, longitude: lo };
}

/** 定位时效：fresh ≤ maxAge；stale ≤ 30 分钟；超过为 expired */
function freshness(at, now, maxAgeMs) {
    const t = timeMs(at);
    const n = now == null ? Date.now() : Number(now);
    if (t == null) return { at: null, at_ms: null, age_ms: null, state: 'none', fresh: false };
    const age = Math.max(0, n - t);
    const limit = Number(maxAgeMs) || POSITION_MAX_AGE_MS;
    let state = 'expired';
    if (age <= limit) state = 'fresh';
    else if (age <= STALE_MS) state = 'stale';
    return {
        at: iso(t),
        at_ms: t,
        age_ms: age,
        state,
        fresh: state === 'fresh'
    };
}

function sourceStateLabel(state) {
    if (state === 'fresh') return standard.STATE_LABELS.realtime;
    if (state === 'invalid') return standard.STATE_LABELS.invalid;
    if (state === 'stale' || state === 'expired') return standard.STATE_LABELS.last_known;
    return standard.STATE_LABELS.none;
}

function sourceEntry(base) {
    const coord = validCoord(base.latitude, base.longitude);
    const age = freshness(base.at, base.now, POSITION_MAX_AGE_MS);
    const flag = base.is_valid === undefined || base.is_valid === null ? true : Number(base.is_valid) === 1;
    let state = age.state;
    if (base.invalid) state = 'invalid';
    else if (!coord && state === 'fresh') state = 'invalid';
    else if (flag === false) state = 'invalid';
    const valid = !!coord && flag && age.fresh;
    return {
        type: base.type,
        source: base.source || base.type,
        source_label: SOURCE_LABELS[base.source] || SOURCE_LABELS[base.type] || base.type,
        latitude: coord ? coord.latitude : null,
        longitude: coord ? coord.longitude : null,
        at: age.at,
        at_ms: age.at_ms,
        received_at: iso(base.received_at),
        age_ms: age.age_ms,
        state,
        state_label: sourceStateLabel(state),
        fresh: age.fresh,
        valid,
        accuracy: finite(base.accuracy),
        speed: finite(base.speed),
        direction: finite(base.direction),
        altitude: finite(base.altitude)
    };
}

/** 多来源不互相覆盖：全部保留在 sources 中，按规则选出用于实时展示的主来源。 */
function buildPosition(input, now) {
    const p = input || {};
    const protocol = String(p.accessProtocol || '').toLowerCase();
    const enabled = p.enabled !== false;
    const sources = [];

    const mqttActualSource = p.mqttPositioningSource
        || (p.mqttOrigin && p.mqttOrigin !== 'gps' ? p.mqttOrigin : null)
        || p.mqttSource || 'mqtt';
    const mqttCoord = validCoord(p.mqttLat, p.mqttLon);
    if (p.mqttCapturedAt || mqttCoord || p.mqttIsValid === 0) {
        sources.push(sourceEntry({
            type: 'mqtt',
            source: mqttActualSource,
            latitude: mqttCoord ? mqttCoord.latitude : null,
            longitude: mqttCoord ? mqttCoord.longitude : null,
            at: p.mqttCapturedAt,
            received_at: p.mqttReceivedAt,
            is_valid: p.mqttIsValid,
            accuracy: p.mqttAccuracy,
            speed: p.mqttSpeed,
            direction: p.mqttHeading,
            altitude: p.mqttAltitude,
            now,
            invalid: !mqttCoord
        }));
    }
    const gbCoord = validCoord(p.gbLatitude, p.gbLongitude);
    if (p.gbLocatedAt || gbCoord) {
        sources.push(sourceEntry({
            type: 'gb28181',
            source: p.gbSource || 'gb28181',
            latitude: gbCoord ? gbCoord.latitude : null,
            longitude: gbCoord ? gbCoord.longitude : null,
            at: p.gbLocatedAt,
            received_at: p.gbReceivedAt,
            is_valid: p.gbIsValid,
            accuracy: p.gbAccuracy,
            speed: p.gbSpeed,
            direction: p.gbDirection,
            altitude: p.gbAltitude,
            now,
            invalid: !gbCoord
        }));
    }

    const fresh = sources.filter((s) => s.valid);
    let primary = null;
    if (fresh.length) {
        const preferredType = protocol === 'gb28181' ? 'gb28181' : 'mqtt';
        primary = fresh.find((s) => s.type === preferredType) || fresh[0];
    }
    const withAt = sources.slice().sort((a, b) => (b.at_ms || 0) - (a.at_ms || 0));
    const last = withAt[0] || null;

    if (primary) {
        const result = Object.assign({}, primary, {
            valid: enabled,
            enabled,
            latitude: enabled ? primary.latitude : null,
            longitude: enabled ? primary.longitude : null
        });
        const posState = enabled ? 'realtime' : 'none';
        return Object.assign(result, {
            source_type: primary.type,
            source_label: primary.source_label,
            state: enabled ? primary.state : 'disabled',
            position_state: posState,
            position_state_label: standard.STATE_LABELS[posState],
            fresh: primary.fresh,
            max_age_sec: POSITION_MAX_AGE_SEC,
            received_at: primary.received_at || null,
            last_latitude: last && last.latitude != null ? last.latitude : primary.latitude,
            last_longitude: last && last.longitude != null ? last.longitude : primary.longitude,
            last_at: (last && last.at) || primary.at,
            last_source_label: (last && last.source_label) || primary.source_label,
            sources
        });
    }

    let state = 'none';
    if (sources.length) {
        if (sources.some((s) => s.state === 'invalid')) state = 'invalid';
        if (sources.some((s) => s.state === 'stale')) state = 'stale';
        if (sources.some((s) => s.state === 'expired')) state = 'expired';
        if (sources.some((s) => s.state === 'fresh')) state = enabled ? 'fresh' : 'disabled';
    }
    let positionState = 'none';
    if (last) {
        if (last.state === 'invalid') positionState = 'invalid';
        else if (last.latitude != null && last.longitude != null) positionState = 'last_known';
        else if (sources.some((s) => s.state === 'invalid')) positionState = 'invalid';
    }
    return {
        valid: false,
        enabled,
        source_type: last ? last.type : null,
        source: last ? last.source : null,
        source_label: last ? last.source_label : null,
        latitude: null,
        longitude: null,
        at: last ? last.at : null,
        at_ms: last ? last.at_ms : null,
        age_ms: last ? last.age_ms : null,
        state,
        position_state: positionState,
        position_state_label: standard.STATE_LABELS[positionState],
        fresh: !!(last && last.fresh),
        max_age_sec: POSITION_MAX_AGE_SEC,
        received_at: last ? last.received_at : null,
        accuracy: last ? last.accuracy : null,
        speed: last ? last.speed : null,
        direction: last ? last.direction : null,
        altitude: last ? last.altitude : null,
        last_latitude: last ? last.latitude : null,
        last_longitude: last ? last.longitude : null,
        last_at: last ? last.at : null,
        last_source: last ? last.source : null,
        last_source_label: last ? last.source_label : null,
        sources
    };
}

function normalizeProtocol(protocol, deviceType) {
    const p = String(protocol || '').toLowerCase();
    if (p === 'mqtt' || p === 'gb28181' || p === 'rs232') return p;
    return deviceType === 'camera' || deviceType === 'bodycam' ? 'gb28181' : 'mqtt';
}

/**
 * 单一设备的完整运行状态。row 为已合并的数据库字段（可为多次查询拼装）。
 */
function buildState(row, opts) {
    const r = row || {};
    const o = opts || {};
    const now = o.now == null ? Date.now() : Number(o.now);
    const deviceType = String(r.device_type || 'gps');
    const protocol = normalizeProtocol(r.access_protocol, deviceType);
    const status = String(r.status || 'enabled');
    const configFlag = r.config_enabled === undefined || r.config_enabled === null ? 1 : Number(r.config_enabled);
    const enabled = status === 'enabled' && configFlag !== 0;

    const gbBound = !!r.sip_device_id;
    const registerStatus = r.register_status || (gbBound ? 'unknown' : '');
    const heartbeatMs = Math.max(timeMs(r.last_heartbeat_at) || 0, timeMs(r.last_register_at) || 0) || null;
    const heartbeatFresh = !!heartbeatMs && (now - heartbeatMs) <= ONLINE_WINDOW_MS;

    const position = buildPosition({
        accessProtocol: protocol,
        enabled,
        mqttLat: r.mqtt_lat,
        mqttLon: r.mqtt_lon,
        mqttSource: r.mqtt_source,
        mqttOrigin: r.mqtt_origin,
        mqttPositioningSource: r.mqtt_positioning_source,
        mqttCapturedAt: r.mqtt_captured_at,
        mqttReceivedAt: r.mqtt_received_at,
        mqttIsValid: r.mqtt_is_valid,
        mqttAccuracy: r.mqtt_accuracy,
        mqttAltitude: r.mqtt_altitude,
        mqttSpeed: r.mqtt_speed,
        mqttHeading: r.mqtt_heading,
        gbLatitude: r.gb_latitude,
        gbLongitude: r.gb_longitude,
        gbSource: r.gb_source,
        gbLocatedAt: r.gb_located_at,
        gbReceivedAt: r.gb_received_at,
        gbIsValid: r.gb_is_valid,
        gbAccuracy: r.gb_accuracy,
        gbSpeed: r.gb_speed,
        gbDirection: r.gb_direction,
        gbAltitude: r.gb_altitude
    }, now);

    const mqttLastMs = Math.max(
        timeMs(r.mqtt_captured_at) || 0,
        timeMs(r.service_last_seen_at) || 0,
        Number.isFinite(Number(r.config_last_update)) && Number(r.config_last_update) > 100000000000
            ? Number(r.config_last_update) : 0
    ) || null;
    let online = false;
    if (enabled) {
        if (protocol === 'gb28181' || deviceType === 'camera' || deviceType === 'bodycam') {
            const registered = registerStatus === 'registered' && heartbeatFresh;
            online = registered || (position.valid && position.source_type === 'gb28181');
        } else {
            online = !!mqttLastMs && (now - mqttLastMs) <= ONLINE_WINDOW_MS;
            if (!online && position.valid && position.source_type === 'mqtt') online = true;
        }
    }
    let onlineState = 'unknown';
    if (!enabled) onlineState = 'disabled';
    else if (online) onlineState = 'online';
    else if (protocol === 'gb28181' || deviceType === 'camera' || deviceType === 'bodycam') {
        const gbKnown = gbBound && (registerStatus === 'registered' || registerStatus === 'offline'
            || registerStatus === 'rejected' || !!heartbeatMs);
        if (gbKnown) onlineState = 'offline';
    } else if (mqttLastMs) {
        onlineState = 'offline';
    }
    if (!enabled) position.valid = false;

    const lastSeenMs = protocol === 'gb28181' || deviceType === 'camera' || deviceType === 'bodycam'
        ? Math.max(heartbeatMs || 0, position.at_ms || 0) || null
        : mqttLastMs;
    const lastPositionAt = position.at || position.last_at || null;

    const capabilities = {
        video: protocol === 'gb28181' && (deviceType === 'camera' || deviceType === 'bodycam'),
        video_ready: protocol === 'gb28181' && (deviceType === 'camera' || deviceType === 'bodycam')
            && gbBound && !!r.primary_channel_id,
        position: deviceType === 'gps' || deviceType === 'bodycam',
        alarm: deviceType === 'bodycam' || deviceType === 'sensor'
    };

    const alarm = o.alarm || { last_alarm: null, pending_alarms: 0 };
    const gb28181 = {
        bound: gbBound,
        sip_device_id: r.sip_device_id || null,
        sip_realm: r.sip_realm || null,
        transport: r.transport || null,
        register_status: registerStatus || 'unknown',
        registered: registerStatus === 'registered' && heartbeatFresh,
        last_register_at: iso(r.last_register_at),
        last_heartbeat_at: iso(r.last_heartbeat_at),
        channel_count: Number(r.channel_count) || 0,
        online_channel_count: Number(r.online_channel_count) || 0,
        primary_channel_id: r.primary_channel_id || null,
        primary_channel_name: r.primary_channel_name || null,
        primary_channel_online: r.primary_channel_online == null ? false : Number(r.primary_channel_online) === 1
    };

    const nickname = r.nickname || r.name || '';
    return {
        id: r.id == null ? null : Number(r.id),
        device_no: String(r.device_no || ''),
        device_id: String(r.device_no || ''),
        name: r.name || '',
        nickname,
        device_type: deviceType,
        device_type_label: TYPE_LABELS[deviceType] || deviceType,
        access_protocol: protocol,
        access_protocol_label: PROTOCOL_LABELS[protocol] || protocol,
        status,
        enabled,
        branch_id: r.branch_id == null ? null : Number(r.branch_id),
        effective_branch_id: r.branch_id != null ? Number(r.branch_id)
            : (r.config_branch_id != null ? Number(r.config_branch_id) : null),
        site_id: r.site_id == null ? null : Number(r.site_id),
        agency_id: r.agency_id == null ? null : Number(r.agency_id),
        branch_name: r.branch_name || '',
        site_name: r.site_name || '',
        agency_name: r.agency_name || '',
        is_shared: Number(r.is_shared) === 1,
        vendor: r.vendor || '',
        model: r.model || '',
        remark: r.remark || '',
        role: r.role || '',
        icon_type: r.icon_type || '',
        config_enabled: r.config_enabled == null ? null : Number(r.config_enabled) === 1,
        health_state: r.health_state || 'ok',
        health_note: r.health_note || '',
        service_type: r.service_type || '',
        service_status: r.service_status || '',
        service_last_seen_at: iso(r.service_last_seen_at),
        online,
        online_state: onlineState,
        last_seen_at: iso(lastSeenMs),
        last_update: lastSeenMs,
        last_position_at: lastPositionAt,
        position,
        lat: position.valid ? position.latitude : null,
        lon: position.valid ? position.longitude : null,
        batt: position.valid && r.mqtt_batt != null ? Number(r.mqtt_batt) : (r.mqtt_batt != null ? Number(r.mqtt_batt) : null),
        gb28181,
        capabilities,
        alarm: {
            last_alarm: alarm.last_alarm || null,
            pending_alarms: Number(alarm.pending_alarms) || 0
        }
    };
}

/** 调度/人员视图口径：MQTT 坐标只在具备 rtls.live.view 时返回。 */
function projectForViewer(state, viewer) {
    if (!state) return null;
    const v = viewer || {};
    if (v.allowDevice === false) return null;
    if (v.allowMqttPosition !== false) return state;
    const mqttAllowed = (state.position && state.position.sources || []).filter((s) => s.type !== 'mqtt');
    if (mqttAllowed.length === (state.position && state.position.sources || []).length) return state;
    const enabled = state.enabled;
    const rebuilt = buildPositionFromSources(mqttAllowed, enabled);
    const valid = enabled && rebuilt.valid;
    return Object.assign({}, state, {
        position: rebuilt,
        lat: valid ? rebuilt.latitude : null,
        lon: valid ? rebuilt.longitude : null,
        last_position_at: rebuilt.at || rebuilt.last_at || null,
        batt: null
    });
}

function buildPositionFromSources(sources, enabled) {
    const list = (sources || []).map((s) => Object.assign({}, s));
    const fresh = list.filter((s) => s.valid);
    if (fresh.length) {
        const primary = fresh[0];
        const on = enabled !== false;
        const posState = on ? 'realtime' : 'none';
        return Object.assign({}, primary, {
            enabled: on,
            valid: on,
            latitude: on ? primary.latitude : null,
            longitude: on ? primary.longitude : null,
            source_type: primary.type,
            source_label: primary.source_label,
            state: on ? primary.state : 'disabled',
            position_state: posState,
            position_state_label: standard.STATE_LABELS[posState],
            fresh: true,
            max_age_sec: POSITION_MAX_AGE_SEC,
            received_at: primary.received_at || null,
            last_latitude: primary.latitude,
            last_longitude: primary.longitude,
            last_at: primary.at,
            last_source: primary.source,
            last_source_label: primary.source_label,
            sources: list
        });
    }
    const last = list.slice().sort((a, b) => (b.at_ms || 0) - (a.at_ms || 0))[0] || null;
    let state = 'none';
    if (list.some((s) => s.state === 'invalid')) state = 'invalid';
    if (list.some((s) => s.state === 'stale')) state = 'stale';
    if (list.some((s) => s.state === 'expired')) state = 'expired';
    if (list.some((s) => s.state === 'fresh')) state = 'fresh';
    let positionState = 'none';
    if (last) {
        if (last.state === 'invalid') positionState = 'invalid';
        else if (last.latitude != null && last.longitude != null) positionState = 'last_known';
        else if (list.some((s) => s.state === 'invalid')) positionState = 'invalid';
    }
    return {
        valid: false,
        enabled: enabled !== false,
        source_type: last ? last.type : null,
        source: last ? last.source : null,
        source_label: last ? last.source_label : null,
        latitude: null,
        longitude: null,
        at: last ? last.at : null,
        at_ms: last ? last.at_ms : null,
        age_ms: last ? last.age_ms : null,
        state,
        position_state: positionState,
        position_state_label: standard.STATE_LABELS[positionState],
        fresh: !!(last && last.fresh),
        max_age_sec: POSITION_MAX_AGE_SEC,
        received_at: last ? last.received_at : null,
        accuracy: last ? last.accuracy : null,
        speed: last ? last.speed : null,
        direction: last ? last.direction : null,
        altitude: last ? last.altitude : null,
        last_latitude: last ? last.latitude : null,
        last_longitude: last ? last.longitude : null,
        last_at: last ? last.at : null,
        last_source: last ? last.source : null,
        last_source_label: last ? last.source_label : null,
        sources: list
    };
}

function chunk(list, size) {
    const out = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
}

async function optionalQuery(db, sql, params) {
    try {
        const [rows] = await db.query(sql, params);
        return rows || [];
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return [];
        throw err;
    }
}

/**
 * 批量读取设备运行状态与有效绑定。
 * opts.deviceNos：只加载指定设备（数组）；opts.onlyBound：只加载当前有效绑定涉及的设备。
 */
async function loadStates(db, opts) {
    const o = opts || {};
    const bindingByDevice = new Map();
    const bindingByMember = new Map();
    const memberBindings = [];

    let bindings = [];
    try {
        const where = ["b.is_active=1", 'b.valid_to IS NULL', '(b.valid_from IS NULL OR b.valid_from <= NOW())'];
        const params = [];
        if (o.memberIds && o.memberIds.length) {
            where.push("b.subject_type='member'");
            where.push(`b.subject_id IN (${o.memberIds.map(() => '?').join(',')})`);
            params.push.apply(params, o.memberIds);
        }
        if (o.deviceNos && o.deviceNos.length) {
            const nos = Array.from(new Set(o.deviceNos.map((x) => String(x))));
            where.push(`b.device_id IN (${nos.map(() => '?').join(',')})`);
            params.push.apply(params, nos);
        }
        const [rows] = await db.query(
            `SELECT b.id, b.device_id, b.subject_type, b.subject_id, b.subject_label, b.valid_from, b.branch_id
               FROM device_bindings b
              WHERE ${where.join(' AND ')}
              ORDER BY b.id DESC`,
            params
        );
        bindings = rows || [];
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
    bindings.forEach((b) => {
        const no = String(b.device_id || '');
        if (no && !bindingByDevice.has(no)) bindingByDevice.set(no, b);
        if (String(b.subject_type) === 'member') {
            const vid = Number(b.subject_id) || 0;
            if (vid) {
                memberBindings.push(b);
                if (!bindingByMember.has(vid)) bindingByMember.set(vid, b);
            }
        }
    });

    let deviceNos = o.deviceNos ? Array.from(new Set(o.deviceNos.map((x) => String(x)))) : null;
    if (!deviceNos && o.onlyBound) {
        deviceNos = Array.from(new Set(bindings.map((b) => String(b.device_id || '')).filter(Boolean)));
    }

    let deviceRows = [];
    if (deviceNos && deviceNos.length) {
        for (const part of chunk(deviceNos, 400)) {
            const [rows] = await db.query(
                `SELECT d.id, d.device_no, d.name, d.device_type, d.access_protocol, d.vendor, d.model,
                        d.status, d.remark, d.branch_id, d.site_id, d.agency_id, d.is_shared,
                        org_b.name AS branch_name, org_s.name AS site_name, org_a.name AS agency_name,
                        c.nickname, c.role, c.icon_type, c.is_enabled AS config_enabled,
                        c.last_update AS config_last_update, c.lat AS config_lat, c.lon AS config_lon,
                        c.branch_id AS config_branch_id,
                        c.health_state, c.health_note
                   FROM devices d
                   LEFT JOIN device_config c ON c.device_id = d.device_no
                   LEFT JOIN branches org_b ON org_b.id = d.branch_id
                   LEFT JOIN sites org_s ON org_s.id = d.site_id
                   LEFT JOIN agencies org_a ON org_a.id = d.agency_id
                  WHERE d.device_no IN (${part.map(() => '?').join(',')})`,
                part
            );
            deviceRows = deviceRows.concat(rows || []);
        }
    } else if (!deviceNos) {
        const [rows] = await db.query(
            `SELECT d.id, d.device_no, d.name, d.device_type, d.access_protocol, d.vendor, d.model,
                    d.status, d.remark, d.branch_id, d.site_id, d.agency_id, d.is_shared,
                    org_b.name AS branch_name, org_s.name AS site_name, org_a.name AS agency_name,
                    c.nickname, c.role, c.icon_type, c.is_enabled AS config_enabled,
                    c.last_update AS config_last_update, c.lat AS config_lat, c.lon AS config_lon,
                    c.branch_id AS config_branch_id,
                    c.health_state, c.health_note
               FROM devices d
               LEFT JOIN device_config c ON c.device_id = d.device_no
               LEFT JOIN branches org_b ON org_b.id = d.branch_id
               LEFT JOIN sites org_s ON org_s.id = d.site_id
               LEFT JOIN agencies org_a ON org_a.id = d.agency_id`
        );
        deviceRows = rows || [];
    }

    // 兼容仅存在 device_config 的旧 GPS 设备（尚未同步为统一设备档案）
    const knownNos = new Set(deviceRows.map((r) => String(r.device_no)));
    if (deviceNos && deviceNos.length) {
        const missing = deviceNos.filter((no) => !knownNos.has(String(no)));
        if (missing.length) {
            for (const part of chunk(missing, 400)) {
                const [legacy] = await db.query(
                    `SELECT device_id, nickname, role, icon_type, is_enabled, branch_id, last_update,
                            lat, lon, health_state, health_note
                       FROM device_config WHERE device_id IN (${part.map(() => '?').join(',')})`,
                    part
                );
                (legacy || []).forEach((c) => {
                    deviceRows.push({
                        id: null,
                        device_no: c.device_id,
                        name: c.nickname,
                        device_type: 'gps',
                        access_protocol: 'mqtt',
                        status: Number(c.is_enabled) === 0 ? 'disabled' : 'enabled',
                        branch_id: c.branch_id,
                        site_id: null,
                        agency_id: null,
                        is_shared: 0,
                        nickname: c.nickname,
                        role: c.role,
                        icon_type: c.icon_type,
                        config_enabled: c.is_enabled,
                        config_last_update: c.last_update,
                        config_lat: c.lat,
                        config_lon: c.lon,
                        config_branch_id: c.branch_id,
                        health_state: c.health_state,
                        health_note: c.health_note,
                        legacy_config: true
                    });
                });
            }
        }
    } else if (!deviceNos) {
        const [legacy] = await db.query(
            `SELECT c.device_id, c.nickname, c.role, c.icon_type, c.is_enabled, c.branch_id, c.last_update,
                    c.lat, c.lon, c.health_state, c.health_note
               FROM device_config c
               LEFT JOIN devices d ON d.device_no = c.device_id
              WHERE d.id IS NULL`
        );
        (legacy || []).forEach((c) => {
            deviceRows.push({
                id: null,
                device_no: c.device_id,
                name: c.nickname,
                device_type: 'gps',
                access_protocol: 'mqtt',
                status: Number(c.is_enabled) === 0 ? 'disabled' : 'enabled',
                branch_id: c.branch_id,
                site_id: null,
                agency_id: null,
                is_shared: 0,
                nickname: c.nickname,
                role: c.role,
                icon_type: c.icon_type,
                config_enabled: c.is_enabled,
                config_last_update: c.last_update,
                config_lat: c.lat,
                config_lon: c.lon,
                config_branch_id: c.branch_id,
                health_state: c.health_state,
                health_note: c.health_note,
                legacy_config: true
            });
        });
    }

    const ids = deviceRows.map((r) => Number(r.id)).filter(Boolean);
    const nos = deviceRows.map((r) => String(r.device_no));
    const gbBy = new Map();
    const dpBy = new Map();
    const channelBy = new Map();
    const serviceBy = new Map();
    const alarmBy = new Map();
    const pendingBy = new Map();

    if (ids.length) {
        const gbRows = await optionalQuery(db,
            `SELECT device_id, sip_device_id, sip_realm, transport, register_status,
                    last_register_at, last_heartbeat_at, channel_count, online_channel_count
               FROM device_gb28181 WHERE device_id IN (${ids.map(() => '?').join(',')})`, ids);
        gbRows.forEach((r) => gbBy.set(Number(r.device_id), r));

        const dpRows = await optionalQuery(db,
            `SELECT device_id, latitude, longitude, accuracy, speed, direction, altitude,
                    source, located_at, received_at, is_valid
               FROM device_positions WHERE device_id IN (${ids.map(() => '?').join(',')})`, ids);
        dpRows.forEach((r) => dpBy.set(Number(r.device_id), r));

        const chRows = await optionalQuery(db,
            `SELECT device_id, channel_id, name, is_online
               FROM device_gb28181_channels
              WHERE is_stale=0 AND device_id IN (${ids.map(() => '?').join(',')})
              ORDER BY device_id, is_online DESC, channel_id`, ids);
        chRows.forEach((r) => {
            const key = Number(r.device_id);
            if (!channelBy.has(key)) channelBy.set(key, r);
        });

        const svcRows = await optionalQuery(db,
            `SELECT device_id, service_type, status, last_seen_at
               FROM device_services
              WHERE service_type IN ('gps_mqtt','mqtt')
                AND device_id IN (${ids.map(() => '?').join(',')})
              ORDER BY (status='online') DESC, id ASC`, ids);
        svcRows.forEach((r) => {
            const key = Number(r.device_id);
            if (!serviceBy.has(key)) serviceBy.set(key, r);
        });

        const alarmRows = await optionalQuery(db,
            `SELECT device_id, id, alarm_time, alarm_type, alarm_priority, description, handled_status
               FROM (
                    SELECT device_id, id, alarm_time, alarm_type, alarm_priority, description, handled_status,
                           ROW_NUMBER() OVER (PARTITION BY device_id ORDER BY alarm_time DESC, id DESC) rn
                      FROM device_gb28181_alarms
                     WHERE alarm_level='device' AND device_id IN (${ids.map(() => '?').join(',')})
               ) t WHERE t.rn=1`, ids);
        alarmRows.forEach((r) => alarmBy.set(Number(r.device_id), r));
        const pendingRows = await optionalQuery(db,
            `SELECT device_id, COUNT(*) n
               FROM device_gb28181_alarms
              WHERE alarm_level='device' AND handled_status='new' AND event_id IS NULL
                AND device_id IN (${ids.map(() => '?').join(',')})
              GROUP BY device_id`, ids);
        pendingRows.forEach((r) => pendingBy.set(Number(r.device_id), Number(r.n) || 0));
    }

    const mqttBy = new Map();
    if (nos.length) {
        const allNos = Array.from(new Set(nos));
        for (const part of chunk(allNos, 400)) {
            const marks = part.map(() => '?').join(',');
            let rows;
            try {
                rows = await optionalQuery(db,
                    `SELECT device_id, lat, lon, batt, speed, heading, source, origin, captured_at,
                            accuracy, altitude, positioning_source, received_at, is_valid
                       FROM positions_latest WHERE device_id IN (${marks})`, part);
            } catch (err) {
                if (!err || err.code !== 'ER_BAD_FIELD_ERROR') throw err;
                rows = await optionalQuery(db,
                    `SELECT device_id, lat, lon, batt, speed, heading, source, origin, captured_at
                       FROM positions_latest WHERE device_id IN (${marks})`, part);
            }
            rows.forEach((r) => mqttBy.set(String(r.device_id), r));
        }
    }

    const now = o.now == null ? Date.now() : Number(o.now);
    const byDeviceNo = new Map();
    deviceRows.forEach((r) => {
        const id = Number(r.id);
        const gb = gbBy.get(id) || {};
        const dp = dpBy.get(id) || {};
        const ch = channelBy.get(id) || {};
        const svc = serviceBy.get(id) || {};
        const mqtt = mqttBy.get(String(r.device_no)) || {};
        const lastAlarm = alarmBy.get(id) || null;
        const merged = Object.assign({}, r, {
            sip_device_id: gb.sip_device_id,
            sip_realm: gb.sip_realm,
            transport: gb.transport,
            register_status: gb.register_status,
            last_register_at: gb.last_register_at,
            last_heartbeat_at: gb.last_heartbeat_at,
            channel_count: gb.channel_count,
            online_channel_count: gb.online_channel_count,
            gb_latitude: dp.latitude,
            gb_longitude: dp.longitude,
            gb_accuracy: dp.accuracy,
            gb_speed: dp.speed,
            gb_direction: dp.direction,
            gb_altitude: dp.altitude,
            gb_source: dp.source,
            gb_located_at: dp.located_at,
            gb_received_at: dp.received_at,
            gb_is_valid: dp.is_valid,
            mqtt_lat: mqtt.lat,
            mqtt_lon: mqtt.lon,
            mqtt_batt: mqtt.batt,
            mqtt_speed: mqtt.speed,
            mqtt_heading: mqtt.heading,
            mqtt_source: mqtt.source,
            mqtt_origin: mqtt.origin,
            mqtt_captured_at: mqtt.captured_at,
            mqtt_accuracy: mqtt.accuracy,
            mqtt_altitude: mqtt.altitude,
            mqtt_positioning_source: mqtt.positioning_source,
            mqtt_received_at: mqtt.received_at,
            mqtt_is_valid: mqtt.is_valid,
            service_type: svc.service_type,
            service_status: svc.status,
            service_last_seen_at: svc.last_seen_at,
            primary_channel_id: ch.channel_id,
            primary_channel_name: ch.name,
            primary_channel_online: ch.is_online
        });
        const alarm = {
            last_alarm: lastAlarm ? {
                id: Number(lastAlarm.id),
                alarm_time: iso(lastAlarm.alarm_time),
                alarm_type: lastAlarm.alarm_type || null,
                alarm_priority: lastAlarm.alarm_priority || null,
                description: lastAlarm.description || '',
                handled_status: lastAlarm.handled_status
            } : null,
            pending_alarms: pendingBy.get(id) || 0
        };
        byDeviceNo.set(String(r.device_no), buildState(merged, { now, alarm }));
    });

    return { byDeviceNo, bindings, bindingByDevice, bindingByMember };
}

module.exports = {
    ONLINE_WINDOW_MS,
    POSITION_MAX_AGE_SEC,
    POSITION_MAX_AGE_MS,
    TYPE_LABELS,
    PROTOCOL_LABELS,
    freshness,
    buildPosition,
    buildState,
    projectForViewer,
    loadStates
};
