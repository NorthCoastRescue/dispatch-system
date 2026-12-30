/**
 * 设备实时定位（Body Camera / GB28181 MobilePosition）。
 *
 * - device_positions：每台设备最新一条定位，保留来源、定位时间与有效性；
 * - 无有效定位或定位过期时地图不展示；
 * - 执法记录仪位置独立于普通摄像机通道位置（device_gb28181_channels.map_*）。
 */
'use strict';

const permissions = require('../../_shared/permissions');
const scope = require('./scope');
const standard = require('../../_shared/positionStandard');
const sharedStore = require('../../_shared/positionStore');

const MAX_AGE_SEC = standard.MAX_AGE_SEC;

function finiteOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/** GB28181 / ISO 时间转 MySQL DATETIME（本地时间字符串）；无法解析返回空串。 */
function normalizeTime(value) {
    if (value == null || value === '') return '';
    const parsed = standard.parseTimeValue(value);
    return parsed ? standard.formatLocal(parsed) : '';
}

function timeOf(v) {
    if (v instanceof Date) return v.getTime();
    const s = normalizeTime(v);
    if (!s) return NaN;
    const d = new Date(s.replace(' ', 'T'));
    return d.getTime();
}

function normalizePosition(input) {
    const p = input || {};
    const norm = standard.normalizePositionInput(p, {
        source: p.source || 'gb28181',
        requireTime: true,
        coordType: p.coord_type || p.crs || 'wgs84'
    });
    return {
        valid: norm.valid,
        latitude: norm.latitude,
        longitude: norm.longitude,
        accuracy: norm.accuracy,
        speed: norm.speed,
        direction: norm.heading,
        altitude: norm.altitude,
        source: norm.positioning_source,
        located_at: norm.valid ? norm.positioning_time_text : '',
        raw: p
    };
}

/** 位置格式化为接口输出，包含有效性与时效判断。 */
function present(row) {
    if (!row) return null;
    const flag = Number(row.is_valid) === 1;
    const meta = standard.positionMeta(row.located_at, { is_valid: flag });
    const fresh = meta.freshness === 'fresh';
    return {
        latitude: row.latitude == null ? null : Number(row.latitude),
        longitude: row.longitude == null ? null : Number(row.longitude),
        accuracy: row.accuracy == null ? null : Number(row.accuracy),
        speed: row.speed == null ? null : Number(row.speed),
        direction: row.direction == null ? null : Number(row.direction),
        altitude: row.altitude == null ? null : Number(row.altitude),
        source: row.source || 'gb28181',
        located_at: row.located_at || null,
        received_at: row.received_at || null,
        is_valid: flag,
        fresh,
        valid: flag && fresh,
        state: meta.state,
        state_label: meta.state_label,
        max_age_sec: MAX_AGE_SEC
    };
}

async function getForDevice(db, deviceId) {
    const id = Number(deviceId) || 0;
    if (!id) return null;
    try {
        const [rows] = await db.query(
            `SELECT device_id, latitude, longitude, accuracy, speed, direction, altitude,
                    source, located_at, received_at, is_valid
               FROM device_positions WHERE device_id=? LIMIT 1`,
            [id]
        );
        return rows.length ? present(rows[0]) : null;
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return null;
        throw err;
    }
}

/** GB28181 MobilePosition 回调落库。无效定位保留“无效”状态，不参与地图展示。 */
async function save(db, row, input) {
    const deviceId = Number(row && row.device_id) || 0;
    if (!deviceId) return { allowed: false, reason: 'invalid_device' };
    const pos = normalizePosition(input);
    const raw = JSON.stringify(pos.raw || {}).slice(0, 2048);
    try {
        if (!pos.valid) {
            try {
                await db.query(
                    `UPDATE device_positions SET is_valid=0, received_at=NOW(), raw_json=?
                      WHERE device_id=?`,
                    [raw, deviceId]
                );
            } catch (err) {
                if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
            }
            return { allowed: true, reason: 'invalid_position', saved: false, valid: false };
        }
        await db.query(
            `INSERT INTO device_positions
                (device_id, latitude, longitude, accuracy, speed, direction, altitude,
                 source, located_at, received_at, is_valid, raw_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), 1, ?)
             ON DUPLICATE KEY UPDATE
                latitude=VALUES(latitude), longitude=VALUES(longitude), accuracy=VALUES(accuracy),
                speed=VALUES(speed), direction=VALUES(direction), altitude=VALUES(altitude),
                source=VALUES(source), located_at=VALUES(located_at), received_at=NOW(),
                is_valid=1, raw_json=VALUES(raw_json)`,
            [deviceId, pos.latitude, pos.longitude, pos.accuracy, pos.speed, pos.direction,
                pos.altitude, pos.source, pos.located_at, raw]
        );
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') {
            return { allowed: true, reason: 'not_migrated', saved: false };
        }
        throw err;
    }
    // 统一历史轨迹：有效 GB28181 定位同步写入 positions_samples（最新位置仍以 device_positions 为准）
    if (row && row.device_no) {
        try {
            await sharedStore.record(db, {
                deviceNo: String(row.device_no).slice(0, 100),
                branchId: row.branch_id,
                source: 'gb28181',
                latitude: pos.latitude,
                longitude: pos.longitude,
                accuracy: pos.accuracy,
                speed: pos.speed,
                heading: pos.direction,
                altitude: pos.altitude,
                positioning_time: pos.located_at,
                receivedTime: new Date(),
                origin: 'gps',
                raw: pos.raw,
                updateLatest: false
            });
        } catch (err) {
            console.warn('[positions] unified sample:', err && err.message ? err.message : err);
        }
    }
    return {
        allowed: true,
        reason: 'ok',
        saved: true,
        valid: true,
        position: {
            latitude: pos.latitude,
            longitude: pos.longitude,
            accuracy: pos.accuracy,
            speed: pos.speed,
            direction: pos.direction,
            altitude: pos.altitude,
            source: pos.source,
            located_at: pos.located_at
        }
    };
}

/** 地图执法记录仪图层：有效、未过期、设备启用且在当前用户组织范围内。 */
async function listMapBodycams(db, user) {
    const sc = scope.scopeClause(permissions.allowedScopes(user, 'device.view'), 'd');
    const params = sc.params.concat([MAX_AGE_SEC]);
    let rows;
    try {
        const [result] = await db.query(
            `SELECT d.id, d.device_no, d.name, d.branch_id, d.site_id, d.agency_id,
                    b.name AS branch_name, s.name AS site_name, a.name AS agency_name,
                    p.latitude, p.longitude, p.accuracy, p.speed, p.direction, p.altitude,
                    p.source, p.located_at, p.received_at,
                    g.register_status,
                    EXISTS (SELECT 1 FROM device_gb28181 gg WHERE gg.device_id=d.id) AS gb_bound,
                    bd.subject_type AS binding_subject_type, bd.subject_id AS binding_subject_id,
                    bd.subject_label AS binding_subject_label,
                    m.name AS binding_member_name, m.agency AS binding_member_agency,
                    m.badge_number AS binding_member_badge
               FROM devices d
               JOIN device_positions p ON p.device_id=d.id AND p.is_valid=1
               LEFT JOIN device_gb28181 g ON g.device_id=d.id
               LEFT JOIN device_bindings bd ON bd.device_id=d.device_no
                    AND bd.is_active=1 AND bd.valid_to IS NULL
                    AND (bd.valid_from IS NULL OR bd.valid_from <= NOW())
               LEFT JOIN members m ON bd.subject_type='member' AND m.id=bd.subject_id
               LEFT JOIN branches b ON b.id=d.branch_id
               LEFT JOIN sites s ON s.id=d.site_id
               LEFT JOIN agencies a ON a.id=d.agency_id
              WHERE ${sc.sql}
                AND d.device_type='bodycam'
                AND d.status='enabled'
                AND p.located_at >= (NOW() - INTERVAL ? SECOND)
              ORDER BY d.device_no`,
            params
        );
        rows = result;
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return [];
        throw err;
    }
    if (!rows.length) return [];
    const deviceIds = rows.map((r) => Number(r.id));
    const placeholders = deviceIds.map(() => '?').join(',');

    let channels = [];
    let latest = [];
    let pending = [];
    try {
        const [ch] = await db.query(
            `SELECT device_id, channel_id, name, is_online, status
               FROM device_gb28181_channels
              WHERE device_id IN (${placeholders}) AND is_stale=0
              ORDER BY device_id, is_online DESC, channel_id`,
            deviceIds
        );
        channels = ch;
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
    try {
        const [la] = await db.query(
            `SELECT device_id, id, alarm_time, alarm_type, alarm_priority, description, handled_status
               FROM (
                    SELECT device_id, id, alarm_time, alarm_type, alarm_priority, description, handled_status,
                           ROW_NUMBER() OVER (PARTITION BY device_id ORDER BY alarm_time DESC, id DESC) rn
                      FROM device_gb28181_alarms
                     WHERE alarm_level='device' AND device_id IN (${placeholders})
               ) t WHERE t.rn=1`,
            deviceIds
        );
        latest = la;
        const [pe] = await db.query(
            `SELECT device_id, COUNT(*) n
               FROM device_gb28181_alarms
              WHERE alarm_level='device' AND handled_status='new' AND event_id IS NULL
                AND device_id IN (${placeholders})
              GROUP BY device_id`,
            deviceIds
        );
        pending = pe;
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }

    const channelBy = new Map();
    channels.forEach((c) => {
        if (!channelBy.has(Number(c.device_id))) channelBy.set(Number(c.device_id), c);
    });
    const latestBy = new Map();
    latest.forEach((a) => latestBy.set(Number(a.device_id), a));
    const pendingBy = new Map();
    pending.forEach((a) => pendingBy.set(Number(a.device_id), Number(a.n) || 0));

    return rows.map((r) => {
        const id = Number(r.id);
        const ch = channelBy.get(id) || null;
        const alarm = latestBy.get(id) || null;
        return {
            device_no: r.device_no,
            device_name: r.name || r.device_no,
            device_type: 'bodycam',
            branch_id: r.branch_id == null ? null : Number(r.branch_id),
            branch_name: r.branch_name || null,
            site_id: r.site_id == null ? null : Number(r.site_id),
            site_name: r.site_name || null,
            agency_id: r.agency_id == null ? null : Number(r.agency_id),
            agency_name: r.agency_name || null,
            latitude: Number(r.latitude),
            longitude: Number(r.longitude),
            accuracy: r.accuracy == null ? null : Number(r.accuracy),
            speed: r.speed == null ? null : Number(r.speed),
            direction: r.direction == null ? null : Number(r.direction),
            altitude: r.altitude == null ? null : Number(r.altitude),
            source: r.source || 'gb28181',
            located_at: r.located_at,
            received_at: r.received_at,
            register_status: r.register_status || 'unknown',
            gb_bound: Number(r.gb_bound) === 1,
            binding: r.binding_subject_type ? {
                subject_type: r.binding_subject_type,
                subject_id: r.binding_subject_id == null ? null : Number(r.binding_subject_id),
                subject_label: r.binding_subject_label || ''
            } : null,
            person: r.binding_subject_type === 'member' && r.binding_subject_id != null ? {
                id: Number(r.binding_subject_id),
                name: r.binding_member_name || '',
                agency: r.binding_member_agency || '',
                badge_number: r.binding_member_badge || ''
            } : null,
            channel_id: ch ? ch.channel_id : null,
            channel_name: ch ? (ch.name || ch.channel_id) : null,
            channel_online: ch ? Number(ch.is_online) === 1 : false,
            last_alarm: alarm ? {
                id: Number(alarm.id),
                alarm_time: alarm.alarm_time,
                alarm_type: alarm.alarm_type || null,
                alarm_priority: alarm.alarm_priority || null,
                description: alarm.description || '',
                handled_status: alarm.handled_status
            } : null,
            pending_alarms: pendingBy.get(id) || 0
        };
    });
}

module.exports = {
    MAX_AGE_SEC,
    normalizePosition,
    normalizeTime,
    present,
    save,
    getForDevice,
    listMapBodycams
};
