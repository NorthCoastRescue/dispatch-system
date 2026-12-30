/**
 * 统一位置写入：positions_latest（每设备最新）+ positions_samples（历史轨迹）。
 *
 * 复用现有 RTLS 表，扩展标准字段（accuracy/altitude/positioning_source/received_at/raw_json/is_valid）；
 * 写入前统一规范化（WGS84、时间、范围校验），异常位置只标记最新状态为无效并保留原文，不写入历史；
 * 相同坐标在去重窗口内不重复写入历史，避免重复上报膨胀；
 * 迁移未执行（缺列/缺表）时降级为不写入，不影响既有接入流程。
 */
'use strict';

const standard = require('./positionStandard');

const SAMPLE_INTERVAL_MS = standard.DEDUPE_WINDOW_MS;

function isSchemaMissing(err) {
    return !!(err && (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR'));
}

function serializeRaw(raw) {
    if (raw == null) return null;
    let text;
    if (typeof raw === 'string') text = raw;
    else {
        try { text = JSON.stringify(raw); } catch (_) { text = null; }
    }
    if (text == null) return null;
    return text.slice(0, standard.RAW_MAX_CHARS);
}

function shortSource(source) {
    return String(source || 'mqtt').trim().slice(0, 16) || 'mqtt';
}

function normalizeOrigin(v) {
    const s = String(v == null ? '' : v).trim();
    return ['gps', 'beacon', 'manual'].indexOf(s) !== -1 ? s : 'gps';
}

function toBranchId(v) {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function toNumOrNull(v) {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/** 标记最新位置为“定位异常”（保留原文与接收时间；无有效坐标不伪装成位置） */
async function markInvalid(db, input) {
    const o = input || {};
    const deviceNo = String(o.deviceNo || o.device_id || '').trim().slice(0, 100);
    if (!db || !deviceNo) return { updated: false, reason: 'missing_device' };
    const receivedAt = standard.parseTimeValue(o.receivedTime || o.received_at) || new Date();
    const source = standard.normalizePositionInput({}, { source: o.source || 'mqtt' }).positioning_source;
    const raw = serializeRaw(o.raw);
    const lat = toNumOrNull(o.latitude != null ? o.latitude : o.lat);
    const lon = toNumOrNull(o.longitude != null ? o.longitude : o.lon);
    try {
        const [res] = await db.query(
            `UPDATE positions_latest
                SET is_valid=0, received_at=?, positioning_source=?, source=?, raw_json=?
              WHERE device_id=?`,
            [receivedAt, source, shortSource(source), raw, deviceNo]
        );
        if (res && Number(res.affectedRows) > 0) return { updated: true, inserted: false };
        await db.query(
            `INSERT INTO positions_latest
                (device_id, branch_id, lat, lon, source, captured_at, origin, positioning_source, received_at, raw_json, is_valid)
             VALUES (?, ?, ?, ?, ?, ?, 'gps', ?, ?, ?, 0)`,
            [
                deviceNo, toBranchId(o.branchId), lat == null ? 0 : lat, lon == null ? 0 : lon,
                shortSource(source), receivedAt, source, receivedAt, raw
            ]
        );
        return { updated: true, inserted: true };
    } catch (err) {
        if (isSchemaMissing(err)) return { updated: false, reason: 'not_migrated' };
        console.warn('[positionStore] markInvalid:', err && err.message ? err.message : err);
        return { updated: false, reason: 'error' };
    }
}

async function shouldSkipSample(db, deviceNo, norm) {
    try {
        const [rows] = await db.query(
            `SELECT lat, lon, captured_at
               FROM positions_samples
              WHERE device_id=?
              ORDER BY captured_at DESC, id DESC
              LIMIT 1`,
            [deviceNo]
        );
        if (!rows.length) return false;
        const last = rows[0];
        const lastMs = standard.timeMs(last.captured_at);
        const curMs = norm.positioning_time.getTime();
        const sameSpot = Math.abs(Number(last.lat) - norm.latitude) < 1e-7
            && Math.abs(Number(last.lon) - norm.longitude) < 1e-7;
        if (!sameSpot) return false;
        if (lastMs != null && Math.abs(curMs - lastMs) < 1000) return true;
        if (lastMs != null && Math.abs(curMs - lastMs) < standard.DEDUPE_WINDOW_MS) return true;
        return false;
    } catch (err) {
        if (isSchemaMissing(err)) return false;
        throw err;
    }
}

/**
 * 写入一条设备位置（统一入口）。
 * input: { deviceNo, branchId, source, latitude/lat, longitude/lng, altitude, accuracy, speed,
 *          heading/direction, positioningTime/positioning_time, receivedTime, raw, coord_type,
 *          origin, building_code, floor_code, zone_code, batt, updateLatest, dedupe }
 */
async function record(db, input) {
    const o = input || {};
    const deviceNo = String(o.deviceNo || o.device_id || '').trim().slice(0, 100);
    if (!db || !deviceNo) return { saved: false, valid: false, reason: 'missing_device' };
    const receivedTime = standard.parseTimeValue(o.receivedTime || o.received_at) || new Date();
    const norm = standard.normalizePositionInput({
        latitude: o.latitude != null ? o.latitude : o.lat,
        longitude: o.longitude != null ? o.longitude : (o.lng != null ? o.lng : o.lon),
        altitude: o.altitude,
        accuracy: o.accuracy,
        speed: o.speed != null ? o.speed : o.vel,
        heading: o.heading != null ? o.heading : (o.direction != null ? o.direction : o.course),
        positioning_time: o.positioning_time != null ? o.positioning_time : o.positioningTime,
        coord_type: o.coord_type != null ? o.coord_type : o.crs,
        positioning_source: o.source || o.positioning_source
    }, {
        source: o.source || o.positioning_source || 'mqtt',
        receivedAt: receivedTime,
        coordType: o.coord_type != null ? o.coord_type : o.crs
    });
    const rawText = serializeRaw(o.raw);
    if (!norm.valid) {
        const invalidated = await markInvalid(db, {
            deviceNo, branchId: o.branchId, source: norm.positioning_source,
            raw: rawText, receivedTime, latitude: norm.latitude, longitude: norm.longitude
        });
        return {
            saved: false,
            valid: false,
            reason: norm.reason,
            invalidated: !!invalidated.updated
        };
    }
    const branchId = toBranchId(o.branchId);
    const origin = normalizeOrigin(o.origin);
    const sourceText = norm.positioning_source.slice(0, 32);
    const sourceShort = shortSource(sourceText);
    const batt = toNumOrNull(o.batt);
    const building = o.building_code == null ? null : String(o.building_code).trim().slice(0, 32) || null;
    const floor = o.floor_code == null ? null : String(o.floor_code).trim().slice(0, 32) || null;
    const zone = o.zone_code == null ? null : String(o.zone_code).trim().slice(0, 32) || null;
    const posDate = norm.positioning_time;

    if (o.updateLatest !== false) {
        const cond = '(incoming.captured_at >= positions_latest.captured_at OR positions_latest.is_valid = 0)';
        try {
            await db.query(
                `INSERT INTO positions_latest
                    (device_id, branch_id, lat, lon, batt, speed, heading, source, captured_at,
                     building_code, floor_code, zone_code, origin, accuracy, altitude,
                     positioning_source, received_at, raw_json, is_valid)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1) AS incoming
                 ON DUPLICATE KEY UPDATE
                    branch_id = IF(${cond}, incoming.branch_id, positions_latest.branch_id),
                    lat = IF(${cond}, incoming.lat, positions_latest.lat),
                    lon = IF(${cond}, incoming.lon, positions_latest.lon),
                    batt = IF(${cond}, incoming.batt, positions_latest.batt),
                    speed = IF(${cond}, incoming.speed, positions_latest.speed),
                    heading = IF(${cond}, incoming.heading, positions_latest.heading),
                    building_code = IF(${cond}, incoming.building_code, positions_latest.building_code),
                    floor_code = IF(${cond}, incoming.floor_code, positions_latest.floor_code),
                    zone_code = IF(${cond}, incoming.zone_code, positions_latest.zone_code),
                    origin = IF(${cond}, incoming.origin, positions_latest.origin),
                    accuracy = IF(${cond}, incoming.accuracy, positions_latest.accuracy),
                    altitude = IF(${cond}, incoming.altitude, positions_latest.altitude),
                    positioning_source = IF(${cond}, incoming.positioning_source, positions_latest.positioning_source),
                    source = IF(${cond}, incoming.source, positions_latest.source),
                    received_at = IF(${cond}, incoming.received_at, positions_latest.received_at),
                    raw_json = IF(${cond}, incoming.raw_json, positions_latest.raw_json),
                    captured_at = IF(${cond}, incoming.captured_at, positions_latest.captured_at),
                    is_valid = IF(${cond}, 1, positions_latest.is_valid)`,
                [
                    deviceNo, branchId, norm.latitude, norm.longitude, batt, norm.speed, norm.heading,
                    sourceShort, posDate, building, floor, zone, origin, norm.accuracy, norm.altitude,
                    sourceText, norm.received_time, rawText
                ]
            );
        } catch (err) {
            if (isSchemaMissing(err)) {
                console.warn('[positionStore] positions_latest 结构未升级，跳过写入');
                return { saved: false, valid: true, reason: 'not_migrated' };
            }
            console.warn('[positionStore] latest:', err && err.message ? err.message : err);
        }
    }

    let sampleSaved = false;
    let deduped = false;
    try {
        if (o.dedupe !== false && await shouldSkipSample(db, deviceNo, norm)) {
            deduped = true;
        } else {
            await db.query(
                `INSERT INTO positions_samples
                    (device_id, branch_id, lat, lon, batt, speed, heading, captured_at,
                     building_code, floor_code, zone_code, origin, accuracy, altitude,
                     positioning_source, received_at, raw_json)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    deviceNo, branchId, norm.latitude, norm.longitude, batt, norm.speed, norm.heading,
                    posDate, building, floor, zone, origin, norm.accuracy, norm.altitude,
                    sourceText, norm.received_time, rawText
                ]
            );
            sampleSaved = true;
        }
    } catch (err) {
        if (isSchemaMissing(err)) {
            console.warn('[positionStore] positions_samples 结构未升级，跳过历史写入');
        } else {
            console.warn('[positionStore] sample:', err && err.message ? err.message : err);
        }
    }

    const meta = standard.positionMeta(posDate, { now: norm.received_time.getTime() });
    return {
        saved: sampleSaved || o.updateLatest === false,
        valid: true,
        sample_saved: sampleSaved,
        deduped,
        reason: 'ok',
        positioning_time: norm.positioning_time_text,
        received_time: norm.received_time_text,
        positioning_source: sourceText,
        state: meta.state
    };
}

module.exports = {
    SAMPLE_INTERVAL_MS,
    record,
    markInvalid,
    serializeRaw
};
