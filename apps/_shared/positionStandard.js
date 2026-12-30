/**
 * 统一位置数据标准（实时位置 / 历史轨迹共用）。
 *
 * - 坐标：库内与接口统一 WGS84；输入明确标注 gcj02 时转换为 WGS84，其他未知坐标系拒绝，禁止混用；
 * - 时间：区分定位时间（设备）与接收时间（AREON）；无效时间拒绝；
 * - 时效阈值唯一来源：实时期限 DEVICE_POSITION_MAX_AGE_SEC（默认 300 秒）、过期边界 30 分钟；
 * - 轨迹统计/断点/抽稀均只作用于返回结果，不改写原始历史记录。
 */
'use strict';

const MAX_AGE_SEC = Math.max(30, Number(process.env.DEVICE_POSITION_MAX_AGE_SEC) || 300);
const FRESH_SEC = MAX_AGE_SEC;
const STALE_SEC = 1800;
const BREAK_GAP_SEC = Math.max(60, Number(process.env.POSITION_BREAK_GAP_SEC) || 300);
const MAX_RANGE_DAYS = Math.max(1, Number(process.env.POSITION_QUERY_MAX_DAYS) || 90);
const MAX_PAGE_SIZE = 5000;
const MAX_TRACK_DEVICES = 10;
const STATS_MAX_ROWS = 50000;
const EXPORT_MAX_ROWS = 50000;
const MAX_RELIABLE_SPEED_MPS = 300;
const DEDUPE_WINDOW_MS = 60 * 1000;
const RAW_MAX_CHARS = 4096;

const SOURCE_LABELS = {
    mqtt: 'MQTT 定位',
    rs232: 'RS232 定位',
    gb28181: 'GB28181 定位',
    client: '设备客户端定位',
    beacon: '信标定位',
    manual: '手动定位',
    gps: 'GPS 定位'
};

const STATE_LABELS = {
    realtime: '实时定位',
    last_known: '最后已知位置',
    none: '无有效定位',
    invalid: '定位异常',
    disabled: '设备停用'
};

function pad2(n) { return String(n).padStart(2, '0'); }

function formatLocal(date) {
    if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return '';
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
        + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
}

function parseTimeValue(value) {
    if (value == null || value === '') return null;
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
    if (typeof value === 'number') {
        if (!Number.isFinite(value) || value <= 0) return null;
        const ms = value < 1e12 ? value * 1000 : value;
        const d = new Date(ms);
        return Number.isFinite(d.getTime()) ? d : null;
    }
    const text = String(value).trim();
    if (!text) return null;
    if (/^\d{10,13}$/.test(text)) return parseTimeValue(Number(text));
    const m = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/);
    if (m) {
        const y = Number(m[1]);
        const mo = Number(m[2]);
        const d = Number(m[3]);
        const h = Number(m[4]);
        const mi = Number(m[5]);
        const s = Number(m[6]);
        const check = new Date(y, mo - 1, d, h, mi, s);
        if (check.getFullYear() !== y || check.getMonth() !== mo - 1 || check.getDate() !== d
            || check.getHours() !== h || check.getMinutes() !== mi || check.getSeconds() !== s) return null;
        return check;
    }
    const parsed = new Date(text);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function timeMs(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const d = parseTimeValue(value);
    return d ? d.getTime() : null;
}

/** WGS84 → GCJ-02（返回 { lat, lng }），与前端 devices.js 同一算法 */
function wgs84ToGcj02(lat, lng) {
    const pi = 3.14159265358979324;
    const a = 6378245.0;
    const ee = 0.00669342162296594323;
    const x = Number(lng) - 105.0;
    const y = Number(lat) - 35.0;
    let dLat = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    dLat += (20.0 * Math.sin(6.0 * x * pi) + 20.0 * Math.sin(2.0 * x * pi)) * 2.0 / 3.0;
    dLat += (20.0 * Math.sin(y * pi) + 40.0 * Math.sin(y / 3.0 * pi)) * 2.0 / 3.0;
    dLat += (160.0 * Math.sin(y / 12.0 * pi) + 320 * Math.sin(y * pi / 30.0)) * 2.0 / 3.0;
    let dLng = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    dLng += (20.0 * Math.sin(6.0 * x * pi) + 20.0 * Math.sin(2.0 * x * pi)) * 2.0 / 3.0;
    dLng += (20.0 * Math.sin(x * pi) + 40.0 * Math.sin(x / 3.0 * pi)) * 2.0 / 3.0;
    dLng += (150.0 * Math.sin(x / 12.0 * pi) + 300.0 * Math.sin(x / 30.0 * pi)) * 2.0 / 3.0;
    const radLat = Number(lat) / 180.0 * pi;
    let magic = Math.sin(radLat);
    magic = 1 - ee * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sqrtMagic) * pi);
    dLng = (dLng * 180.0) / (a / sqrtMagic * Math.cos(radLat) * pi);
    return { lat: Number(lat) + dLat, lng: Number(lng) + dLng };
}

/** GCJ-02 → WGS84（迭代逼近，误差小于 1 米） */
function gcj02ToWgs84(lat, lng) {
    let wLat = Number(lat);
    let wLng = Number(lng);
    for (let i = 0; i < 4; i += 1) {
        const g = wgs84ToGcj02(wLat, wLng);
        wLat += Number(lat) - g.lat;
        wLng += Number(lng) - g.lng;
    }
    return { lat: wLat, lng: wLng };
}

function finiteOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function normalizeSource(v) {
    const s = String(v == null ? '' : v).trim().toLowerCase().slice(0, 32);
    return s || 'mqtt';
}

function normalizeCoordType(v) {
    const s = String(v == null ? '' : v).trim().toLowerCase();
    if (!s || s === 'wgs84' || s === 'wgs-84' || s === 'gps') return 'wgs84';
    if (s === 'gcj02' || s === 'gcj-02') return 'gcj02';
    return '';
}

function plausibleTime(date, nowMs) {
    if (!date) return false;
    const ms = date.getTime();
    if (!Number.isFinite(ms)) return false;
    if (ms < new Date(2000, 0, 1).getTime()) return false;
    if (ms > nowMs + 24 * 3600 * 1000) return false;
    return true;
}

/**
 * 统一位置输入规范化（纯函数）。
 * 支持字段：latitude/lat、longitude/lng/lon、altitude、accuracy、speed/vel、heading/direction/course、
 * positioning_time/position_time/time/located_at/ts/timestamp/tst、coord_type/crs/coordinate_system、positioning_source/source。
 * opts: { source, receivedAt, coordType, requireTime, now }
 */
function normalizePositionInput(input, opts) {
    const o = opts || {};
    const p = input || {};
    const nowMs = o.now == null ? Date.now() : Number(o.now);
    const receivedAt = parseTimeValue(o.receivedAt) || new Date(nowMs);
    const source = normalizeSource(o.source || p.positioning_source || p.source || 'mqtt');
    const rawCoordType = p.coord_type != null ? p.coord_type
        : (p.crs != null ? p.crs : (p.coordinate_system != null ? p.coordinate_system : o.coordType));
    const coordType = normalizeCoordType(rawCoordType);
    let latitude = finiteOrNull(p.latitude != null ? p.latitude : p.lat);
    let longitude = finiteOrNull(p.longitude != null ? p.longitude : (p.lng != null ? p.lng : p.lon));

    let reason = '';
    if (!coordType) {
        reason = 'unsupported_coord_type';
    } else if (coordType === 'gcj02' && latitude != null && longitude != null) {
        const w = gcj02ToWgs84(latitude, longitude);
        latitude = w.lat;
        longitude = w.lng;
    }

    const timeKeys = ['positioning_time', 'position_time', 'time', 'located_at', 'ts', 'timestamp', 'tst'];
    let hasTimeKey = false;
    let timeRaw;
    for (const key of timeKeys) {
        if (Object.prototype.hasOwnProperty.call(p, key) && p[key] !== undefined) {
            hasTimeKey = true;
            timeRaw = p[key];
            break;
        }
    }
    let positioningTime = null;
    let positioningTimeSource = 'received';
    if (hasTimeKey) {
        if (timeRaw == null || timeRaw === '') {
            if (o.requireTime || o.emptyTimeInvalid !== false) reason = reason || 'invalid_time';
        } else {
            positioningTime = parseTimeValue(timeRaw);
            if (!positioningTime || !plausibleTime(positioningTime, nowMs)) {
                reason = reason || 'invalid_time';
                positioningTime = null;
            } else {
                positioningTimeSource = 'device';
            }
        }
    } else if (!o.requireTime) {
        positioningTime = receivedAt;
    } else {
        reason = reason || 'invalid_time';
    }

    const coordsOk = latitude != null && longitude != null
        && latitude >= -90 && latitude <= 90
        && longitude >= -180 && longitude <= 180
        && !(Math.abs(latitude) < 1e-9 && Math.abs(longitude) < 1e-9);
    if (!reason && !coordsOk) reason = 'invalid_coordinate';
    const valid = !reason && !!positioningTime;

    let accuracy = finiteOrNull(p.accuracy);
    if (accuracy != null && (accuracy < 0 || accuracy > 1000000)) accuracy = null;
    let speed = finiteOrNull(p.speed != null ? p.speed : p.vel);
    if (speed != null && (speed < 0 || speed > 10000)) speed = null;
    let altitude = finiteOrNull(p.altitude);
    if (altitude != null && Math.abs(altitude) > 100000) altitude = null;
    let heading = finiteOrNull(p.heading != null ? p.heading
        : (p.direction != null ? p.direction : p.course));
    if (heading != null) heading = ((heading % 360) + 360) % 360;

    return {
        valid,
        reason: valid ? 'ok' : reason,
        latitude,
        longitude,
        altitude,
        accuracy,
        speed,
        heading,
        positioning_source: source,
        positioning_time: valid ? positioningTime : null,
        positioning_time_text: valid ? formatLocal(positioningTime) : '',
        positioning_time_source: positioningTimeSource,
        received_time: receivedAt,
        received_time_text: formatLocal(receivedAt),
        coord_type: coordType || 'unknown',
        raw: p
    };
}

/** 定位状态：实时定位 / 最后已知位置 / 无有效定位 / 定位异常 */
function positionMeta(capturedAt, opts) {
    const o = opts || {};
    const now = o.now == null ? Date.now() : Number(o.now);
    const atMs = timeMs(capturedAt);
    const ageMs = atMs == null ? null : Math.max(0, now - atMs);
    let freshness = 'none';
    if (ageMs != null) {
        if (ageMs <= FRESH_SEC * 1000) freshness = 'fresh';
        else if (ageMs <= STALE_SEC * 1000) freshness = 'stale';
        else freshness = 'expired';
    }
    const flagValid = o.is_valid === undefined || o.is_valid === null ? true : Number(o.is_valid) === 1;
    let state;
    if (o.invalid === true || !flagValid) state = 'invalid';
    else if (atMs == null) state = 'none';
    else if (freshness === 'fresh') state = 'realtime';
    else state = 'last_known';
    return {
        freshness,
        state,
        state_label: STATE_LABELS[state] || STATE_LABELS.none,
        valid: state === 'realtime',
        age_ms: ageMs,
        max_age_sec: MAX_AGE_SEC,
        stale_after_sec: STALE_SEC
    };
}

function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371008.8;
    const toRad = (v) => Number(v) * Math.PI / 180;
    const dLat = toRad(Number(lat2) - Number(lat1));
    const dLon = toRad(Number(lon2) - Number(lon1));
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
        + Math.cos(toRad(Number(lat1))) * Math.cos(toRad(Number(lat2)))
        * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function pointTimeMs(p) {
    if (!p) return null;
    return timeMs(p.captured_at != null ? p.captured_at
        : (p.positioning_time != null ? p.positioning_time : p.at));
}

/** 按原始定位时间升序排序（同一时刻保持原顺序），不按数据库插入顺序 */
function sortPointsByTime(points) {
    return (points || []).map((p, i) => ({ p, i })).sort((a, b) => {
        const ta = pointTimeMs(a.p);
        const tb = pointTimeMs(b.p);
        const va = ta == null ? Number.MAX_SAFE_INTEGER : ta;
        const vb = tb == null ? Number.MAX_SAFE_INTEGER : tb;
        if (va !== vb) return va - vb;
        return a.i - b.i;
    }).map((x) => x.p);
}

function isoOf(ms) {
    return ms == null || !Number.isFinite(ms) ? null : new Date(ms).toISOString();
}

/**
 * 轨迹摘要：记录总数、首末时间、起终点、断点、总距离/平均/最高速度（数据不足或不可靠时为 null）。
 */
function summarizeTrack(pointsInput, opts) {
    const o = opts || {};
    const points = sortPointsByTime(pointsInput);
    const gapMs = (Number(o.break_gap_sec) > 0 ? Number(o.break_gap_sec) : BREAK_GAP_SEC) * 1000;
    const total = points.length;
    const first = points[0] || null;
    const last = points[total - 1] || null;
    const firstMs = pointTimeMs(first);
    const lastMs = pointTimeMs(last);
    const breaks = [];
    let distance = 0;
    let distanceTimeSec = 0;
    let reliableSegments = 0;
    let unreliableSegments = 0;
    let maxSegSpeed = null;
    let maxGapSec = 0;
    let maxNodeSpeed = null;
    for (let i = 0; i < total; i += 1) {
        const sp = finiteOrNull(points[i].speed);
        if (sp != null && sp >= 0 && (maxNodeSpeed == null || sp > maxNodeSpeed)) maxNodeSpeed = sp;
    }
    for (let i = 1; i < total; i += 1) {
        const a = points[i - 1];
        const b = points[i];
        const ta = pointTimeMs(a);
        const tb = pointTimeMs(b);
        const lonA = finiteOrNull(a.lon != null ? a.lon : (a.longitude != null ? a.longitude : a.lng));
        const latA = finiteOrNull(a.lat != null ? a.lat : a.latitude);
        const lonB = finiteOrNull(b.lon != null ? b.lon : (b.longitude != null ? b.longitude : b.lng));
        const latB = finiteOrNull(b.lat != null ? b.lat : b.latitude);
        if (latA == null || lonA == null || latB == null || lonB == null) continue;
        if (ta == null || tb == null) continue;
        const gapSec = (tb - ta) / 1000;
        if (gapSec > maxGapSec) maxGapSec = gapSec;
        if (gapSec * 1000 > gapMs) {
            breaks.push({
                index: i - 1,
                next_index: i,
                from_time: isoOf(ta),
                to_time: isoOf(tb),
                gap_sec: Math.round(gapSec * 10) / 10
            });
            continue;
        }
        if (gapSec <= 0) continue;
        const d = haversineMeters(latA, lonA, latB, lonB);
        const v = d / gapSec;
        if (v > MAX_RELIABLE_SPEED_MPS) {
            unreliableSegments += 1;
            continue;
        }
        distance += d;
        distanceTimeSec += gapSec;
        reliableSegments += 1;
        if (maxSegSpeed == null || v > maxSegSpeed) maxSegSpeed = v;
    }
    const distanceM = reliableSegments > 0 ? Math.round(distance * 10) / 10 : null;
    const avgSpeedMps = reliableSegments > 0 && distanceTimeSec > 0
        ? Math.round((distance / distanceTimeSec) * 100) / 100 : null;
    const maxSpeedMps = maxNodeSpeed != null ? Math.max(maxNodeSpeed, maxSegSpeed || 0) : maxSegSpeed;
    const durationSec = firstMs != null && lastMs != null && lastMs >= firstMs
        ? Math.round((lastMs - firstMs) / 1000) : null;
    const notes = [];
    if (!total) notes.push('时间范围内无定位记录');
    else if (total === 1) notes.push('仅 1 个定位点，无法计算距离与速度');
    if (breaks.length) notes.push('存在 ' + breaks.length + ' 处定位中断，断点区间不参与距离计算');
    if (unreliableSegments > 0) notes.push('已排除 ' + unreliableSegments + ' 段异常速度区间');
    if (o.partial) notes.push('记录总数超过统计上限，摘要仅基于前 ' + STATS_MAX_ROWS + ' 条');
    if (opts && opts.truncated_fetch) notes.push('返回范围受单次查询上限限制');
    return {
        total,
        first_positioning_time: isoOf(firstMs),
        last_positioning_time: isoOf(lastMs),
        start: first ? {
            latitude: finiteOrNull(first.lat != null ? first.lat : first.latitude),
            longitude: finiteOrNull(first.lon != null ? first.lon : (first.longitude != null ? first.longitude : first.lng)),
            time: isoOf(firstMs)
        } : null,
        end: last ? {
            latitude: finiteOrNull(last.lat != null ? last.lat : last.latitude),
            longitude: finiteOrNull(last.lon != null ? last.lon : (last.longitude != null ? last.longitude : last.lng)),
            time: isoOf(lastMs)
        } : null,
        distance_m: distanceM,
        avg_speed_mps: avgSpeedMps,
        avg_speed_kmh: avgSpeedMps == null ? null : Math.round(avgSpeedMps * 3.6 * 100) / 100,
        max_speed_mps: maxSpeedMps == null ? null : Math.round(maxSpeedMps * 100) / 100,
        max_speed_kmh: maxSpeedMps == null ? null : Math.round(maxSpeedMps * 3.6 * 100) / 100,
        distance_reliable: reliableSegments > 0 && unreliableSegments === 0,
        duration_sec: durationSec,
        break_gap_sec: Math.round(gapMs / 1000),
        breaks,
        break_count: breaks.length,
        max_gap_sec: maxGapSec > 0 ? Math.round(maxGapSec * 10) / 10 : 0,
        integrity: {
            empty: total === 0,
            single_point: total === 1,
            has_breaks: breaks.length > 0,
            break_count: breaks.length,
            partial: !!o.partial,
            note: notes.join('；')
        }
    };
}

function perpendicularMeters(p, a, b) {
    const latRef = Number(a.lat) * Math.PI / 180;
    const kx = Math.cos(latRef) * 111320;
    const ky = 110540;
    const ax = Number(a.lon) * kx;
    const ay = Number(a.lat) * ky;
    const bx = Number(b.lon) * kx;
    const by = Number(b.lat) * ky;
    const px = Number(p.lon) * kx;
    const py = Number(p.lat) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    if (!len2) return Math.hypot(px - ax, py - ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function rdpIndices(points, from, to, epsilon) {
    const keep = new Set([from, to]);
    const stack = [[from, to]];
    while (stack.length) {
        const [s, e] = stack.pop();
        let maxDist = -1;
        let idx = -1;
        for (let i = s + 1; i < e; i += 1) {
            const d = perpendicularMeters(points[i], points[s], points[e]);
            if (d > maxDist) { maxDist = d; idx = i; }
        }
        if (idx !== -1 && maxDist > epsilon) {
            keep.add(idx);
            stack.push([s, idx], [idx, e]);
        }
    }
    return keep;
}

/**
 * 轨迹抽稀（只用于地图/回放返回，不删除原始记录）：
 * - 按定位时间顺序排序；
 * - 先在定位中断处切段，段内使用 Douglas-Peucker 简化保留基本形状，始终保留首尾点；
 * - 结果顺序与原时间顺序一致。
 */
function thinPoints(pointsInput, maxPoints) {
    const points = sortPointsByTime(pointsInput);
    const limit = Math.max(2, parseInt(maxPoints, 10) || 2000);
    if (points.length <= limit) return points.slice();
    const gapMs = BREAK_GAP_SEC * 1000;
    const runs = [];
    let start = 0;
    for (let i = 1; i < points.length; i += 1) {
        const ta = pointTimeMs(points[i - 1]);
        const tb = pointTimeMs(points[i]);
        if (ta != null && tb != null && (tb - ta) > gapMs) {
            runs.push([start, i - 1]);
            start = i;
        }
    }
    runs.push([start, points.length - 1]);

    const pointAt = (i) => {
        const p = points[i];
        return {
            lat: finiteOrNull(p.lat != null ? p.lat : p.latitude),
            lon: finiteOrNull(p.lon != null ? p.lon : (p.longitude != null ? p.longitude : p.lng))
        };
    };
    const validIndexes = points.map((p, i) => Object.assign(pointAt(i), { _i: i }))
        .filter((p) => p.lat != null && p.lon != null);
    const spanMeters = (() => {
        if (!validIndexes.length) return 0;
        let minLat = Infinity; let maxLat = -Infinity; let minLon = Infinity; let maxLon = -Infinity;
        validIndexes.forEach((p) => {
            if (p.lat < minLat) minLat = p.lat;
            if (p.lat > maxLat) maxLat = p.lat;
            if (p.lon < minLon) minLon = p.lon;
            if (p.lon > maxLon) maxLon = p.lon;
        });
        return haversineMeters(minLat, minLon, maxLat, maxLon) || 1;
    })();
    const build = (epsilon) => {
        const keep = new Set();
        runs.forEach(([s, e]) => {
            if (s === e) { keep.add(s); return; }
            keep.add(s); keep.add(e);
            const sub = [];
            for (let i = s; i <= e; i += 1) {
                const ll = pointAt(i);
                if (ll.lat != null && ll.lon != null) sub.push({ lat: ll.lat, lon: ll.lon, _i: i });
            }
            if (sub.length <= 2) return;
            const local = rdpIndices(sub, 0, sub.length - 1, epsilon);
            local.forEach((li) => keep.add(sub[li]._i));
        });
        // 首尾一定保留
        keep.add(0);
        keep.add(points.length - 1);
        return keep;
    };
    let epsilon = spanMeters / Math.max(20, limit);
    let keep = build(epsilon);
    let attempts = 0;
    while (keep.size > limit && attempts < 24) {
        epsilon *= 2;
        keep = build(epsilon);
        attempts += 1;
    }
    if (keep.size > limit) {
        const step = points.length / limit;
        const sampled = new Set([0, points.length - 1]);
        for (let i = 1; i < limit - 1; i += 1) sampled.add(Math.floor(i * step));
        runs.forEach(([s, e]) => { sampled.add(s); sampled.add(e); });
        keep = sampled;
    }
    // 轨迹近似直线时 RDP 可能只剩首尾；保留最低采样密度，便于查看节点与回放
    const minKeep = Math.min(limit, Math.max(10, Math.ceil(points.length / 50)));
    if (keep.size < minKeep) {
        const step = points.length / minKeep;
        for (let i = 0; i < minKeep && keep.size < minKeep; i += 1) keep.add(Math.min(points.length - 1, Math.floor(i * step)));
        for (let i = 1; i < points.length && keep.size < minKeep; i += 1) keep.add(i);
    }
    return Array.from(keep).sort((a, b) => a - b).map((i) => points[i]);
}

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

/** 轨迹查询时间窗口：默认最近 24 小时，最大跨度 90 天；非法时间/范围返回 400 */
function parseTimeWindow(fromInput, toInput, nowMs) {
    const now = nowMs == null ? Date.now() : Number(nowMs);
    const hasFrom = fromInput !== undefined && fromInput !== null && String(fromInput).trim() !== '';
    const hasTo = toInput !== undefined && toInput !== null && String(toInput).trim() !== '';
    const toDate = hasTo ? parseTimeValue(toInput) : new Date(now);
    if (!toDate) throw httpError(400, '结束时间无效');
    let fromDate = hasFrom ? parseTimeValue(fromInput) : null;
    if (hasFrom && !fromDate) throw httpError(400, '开始时间无效');
    if (!fromDate) fromDate = new Date(toDate.getTime() - 24 * 3600 * 1000);
    if (fromDate.getTime() > toDate.getTime()) throw httpError(400, '开始时间不能晚于结束时间');
    const rangeDays = (toDate.getTime() - fromDate.getTime()) / (24 * 3600 * 1000);
    if (rangeDays > MAX_RANGE_DAYS) {
        throw httpError(400, '查询时间范围不能超过 ' + MAX_RANGE_DAYS + ' 天');
    }
    return {
        fromDate,
        toDate,
        from: formatLocal(fromDate),
        to: formatLocal(toDate),
        range_days: Math.round(rangeDays * 100) / 100
    };
}

module.exports = {
    MAX_AGE_SEC,
    FRESH_SEC,
    STALE_SEC,
    BREAK_GAP_SEC,
    MAX_RANGE_DAYS,
    MAX_PAGE_SIZE,
    MAX_TRACK_DEVICES,
    STATS_MAX_ROWS,
    EXPORT_MAX_ROWS,
    MAX_RELIABLE_SPEED_MPS,
    DEDUPE_WINDOW_MS,
    RAW_MAX_CHARS,
    SOURCE_LABELS,
    STATE_LABELS,
    formatLocal,
    parseTimeValue,
    timeMs,
    wgs84ToGcj02,
    gcj02ToWgs84,
    normalizePositionInput,
    positionMeta,
    haversineMeters,
    sortPointsByTime,
    summarizeTrack,
    thinPoints,
    parseTimeWindow,
    httpError
};
