/**
 * 设备通知开关：按设备控制是否发送设备告警 / 离线通知。
 * 关闭只影响通知投递，设备告警记录与审计始终保留。
 */
'use strict';

const DEFAULTS = { alarm_enabled: true, offline_enabled: true };
const OFFLINE_TYPES = new Set(['offline', 'video_offline']);

function groupOf(alarmType) {
    return OFFLINE_TYPES.has(String(alarmType || '')) ? 'offline' : 'alarm';
}

function allowed(prefs, alarmType) {
    const p = prefs || DEFAULTS;
    return groupOf(alarmType) === 'offline'
        ? p.offline_enabled !== false
        : p.alarm_enabled !== false;
}

async function get(db, deviceNo) {
    try {
        const [rows] = await db.query(
            'SELECT alarm_enabled, offline_enabled FROM device_notify_prefs WHERE device_no=? LIMIT 1',
            [String(deviceNo || '').slice(0, 100)]
        );
        if (!rows.length) return Object.assign({}, DEFAULTS);
        return {
            alarm_enabled: Number(rows[0].alarm_enabled) !== 0,
            offline_enabled: Number(rows[0].offline_enabled) !== 0
        };
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return Object.assign({}, DEFAULTS);
        throw err;
    }
}

async function save(db, deviceNo, prefs, actor) {
    const p = prefs || {};
    const alarm = p.alarm_enabled !== false && p.alarm_enabled !== 0 && p.alarm_enabled !== '0';
    const offline = p.offline_enabled !== false && p.offline_enabled !== 0 && p.offline_enabled !== '0';
    await db.query(
        `INSERT INTO device_notify_prefs (device_no, alarm_enabled, offline_enabled, updated_by)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE alarm_enabled=VALUES(alarm_enabled),
           offline_enabled=VALUES(offline_enabled), updated_by=VALUES(updated_by)`,
        [String(deviceNo || '').slice(0, 100), alarm ? 1 : 0, offline ? 1 : 0, actor || null]
    );
    return { alarm_enabled: alarm, offline_enabled: offline };
}

module.exports = { DEFAULTS, groupOf, allowed, get, save };
