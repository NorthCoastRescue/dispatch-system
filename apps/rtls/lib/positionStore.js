/**
 * RTLS 位置持久化（兼容旧调用）：统一委托给 apps/_shared/positionStore.js。
 *
 * 坐标统一存 WGS84；出图由前端转 GCJ-02；写入失败只记录日志，不影响实时大屏。
 */
'use strict';

const shared = require('../../_shared/positionStore');

const SAMPLE_INTERVAL_MS = shared.SAMPLE_INTERVAL_MS;

async function branchOf(db, deviceId) {
    try {
        const [config] = await db.query('SELECT branch_id FROM device_config WHERE device_id=? LIMIT 1', [deviceId]);
        return config.length && config[0].branch_id != null ? Number(config[0].branch_id) : null;
    } catch (_) {
        return null;
    }
}

/**
 * @param {object} db 位置库连接（mysql2/promise）
 * @param {string} deviceId 设备编号（device_config.device_id / device_no）
 * @param {object} data { lat, lon, batt, speed, heading, ts, building_code, floor_code, zone_code, origin, source, accuracy, altitude, coord_type, raw }
 */
async function persist(db, deviceId, data) {
    if (!db || !deviceId) return { saved: false, reason: 'missing_device' };
    const d = data || {};
    const branchId = await branchOf(db, deviceId);
    const raw = d.raw !== undefined ? d.raw : {
        lat: d.lat, lon: d.lon, batt: d.batt, speed: d.speed, heading: d.heading,
        ts: d.ts, building_code: d.building_code, floor_code: d.floor_code,
        zone_code: d.zone_code, origin: d.origin, accuracy: d.accuracy, altitude: d.altitude
    };
    const tsNum = Number(d.ts);
    const positioningTime = Number.isFinite(tsNum) && tsNum > 0 ? new Date(tsNum) : new Date();
    return shared.record(db, {
        deviceNo: String(deviceId),
        branchId,
        source: d.source || d.positioning_source || 'mqtt',
        latitude: d.lat != null ? d.lat : d.latitude,
        longitude: d.lon != null ? d.lon : d.longitude,
        accuracy: d.accuracy,
        altitude: d.altitude,
        speed: d.speed,
        heading: d.heading,
        batt: d.batt,
        positioning_time: positioningTime,
        receivedTime: new Date(),
        coord_type: d.coord_type || d.crs,
        origin: d.origin,
        building_code: d.building_code,
        floor_code: d.floor_code,
        zone_code: d.zone_code,
        raw
    }).catch((err) => {
        console.warn('[positions] persist:', err && err.message ? err.message : err);
        return { saved: false, reason: 'error' };
    });
}

module.exports = { persist, SAMPLE_INTERVAL_MS, record: shared.record, markInvalid: shared.markInvalid };
