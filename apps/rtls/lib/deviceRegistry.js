/**
 * 设备统一身份与接入服务
 *
 * devices        统一设备基础身份（device_no 与 device_config.device_id 对齐）
 * device_services 设备接入服务：连接方式、配置与连接状态，独立于设备身份
 *
 * device_config 继续承载 GPS 业务数据（图标/角色/昵称/最近上报），不并入 devices。
 */
'use strict';

const orgModel = require('../../_shared/orgModel');

async function ensure(db) {
    if (require('../../_shared/schemaContract').managed()) return true;
    await orgModel.ensure(db);
    return true;
}

/**
 * 把 GPS 设备配置同步为统一设备身份，并保证每条设备有一个 GPS 接入服务记录。
 * 幂等；只在设备管理读取/写入时调用，不进入 MQTT 热路径。
 */
let lastSyncAt = 0;

async function syncFromConfig(db, force) {
    await ensure(db);
    if (!force && Date.now() - lastSyncAt < 30000) return true;
    await db.query(
        `INSERT INTO devices (device_no, name, device_type, access_protocol, status)
         SELECT dc.device_id, dc.nickname, 'gps', 'mqtt', IF(dc.is_enabled = 1, 'enabled', 'disabled')
           FROM device_config dc
          WHERE dc.device_id IS NOT NULL AND dc.device_id <> ''
         ON DUPLICATE KEY UPDATE
            name = VALUES(name),
            status = IF(devices.status = 'retired', 'retired', VALUES(status))`
    );
    await db.query(
        `INSERT INTO device_services (device_id, service_type, endpoint, enabled, status, last_seen_at)
         SELECT d.id, 'gps_mqtt', 'mqtt', IF(dc.is_enabled = 1, 1, 0), 'unknown',
                IF(dc.last_update IS NULL OR dc.last_update < 100000000000, NULL, FROM_UNIXTIME(dc.last_update / 1000))
           FROM device_config dc
           JOIN devices d ON d.device_no = dc.device_id
          WHERE d.access_protocol IS NULL OR d.access_protocol='' OR d.access_protocol='mqtt'
         ON DUPLICATE KEY UPDATE
            enabled = VALUES(enabled),
            last_seen_at = COALESCE(VALUES(last_seen_at), device_services.last_seen_at)`
    );
    lastSyncAt = Date.now();
    return true;
}

async function upsertDevice(db, data) {
    await ensure(db);
    const deviceNo = String((data && data.deviceNo) || '').trim().slice(0, 100);
    if (!deviceNo) return null;
    await db.query(
        `INSERT INTO devices (device_no, name, device_type, status, remark)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
            name = VALUES(name),
            device_type = VALUES(device_type),
            status = VALUES(status),
            remark = VALUES(remark)`,
        [
            deviceNo,
            data.name ? String(data.name).slice(0, 255) : null,
            data.deviceType ? String(data.deviceType).slice(0, 32) : 'gps',
            data.status ? String(data.status).slice(0, 16) : 'enabled',
            data.remark ? String(data.remark).slice(0, 255) : null
        ]
    );
    const [rows] = await db.query('SELECT id FROM devices WHERE device_no = ? LIMIT 1', [deviceNo]);
    return rows.length ? Number(rows[0].id) : null;
}

/** 删除 GPS 配置时保留设备身份与接入历史：标记为停用 */
async function disableDevice(db, deviceNo) {
    await ensure(db);
    await db.query("UPDATE devices SET status = 'disabled' WHERE device_no = ?", [String(deviceNo)]);
    await db.query(
        `UPDATE device_services s JOIN devices d ON d.id = s.device_id
            SET s.enabled = 0, s.status = 'offline'
          WHERE d.device_no = ?`,
        [String(deviceNo)]
    );
}

async function listServices(db, deviceNo) {
    await ensure(db);
    const [rows] = await db.query(
        `SELECT s.* FROM device_services s JOIN devices d ON d.id = s.device_id
          WHERE d.device_no = ? ORDER BY s.id`,
        [String(deviceNo)]
    );
    return rows.map((r) => ({
        id: Number(r.id),
        service_type: r.service_type,
        endpoint: r.endpoint || '',
        config: r.config_json,
        enabled: Number(r.enabled) === 1,
        status: r.status,
        last_seen_at: r.last_seen_at || null,
        last_error: r.last_error || ''
    }));
}

/** 新增/更新接入服务（不改设备身份） */
async function upsertService(db, deviceNo, data) {
    await ensure(db);
    const serviceType = String((data && data.service_type) || '').trim().slice(0, 32);
    if (!serviceType) {
        const err = new Error('缺少接入服务类型');
        err.expose = true;
        throw err;
    }
    const [dev] = await db.query('SELECT id FROM devices WHERE device_no = ? LIMIT 1', [String(deviceNo)]);
    if (!dev.length) {
        const err = new Error('设备不存在');
        err.expose = true;
        throw err;
    }
    const status = ['unknown', 'online', 'offline'].indexOf(data.status) !== -1 ? data.status : 'unknown';
    await db.query(
        `INSERT INTO device_services (device_id, service_type, endpoint, config_json, enabled, status, last_seen_at, last_error)
         VALUES (?, ?, ?, CAST(? AS JSON), ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
            endpoint = VALUES(endpoint),
            config_json = VALUES(config_json),
            enabled = VALUES(enabled),
            status = VALUES(status),
            last_seen_at = COALESCE(VALUES(last_seen_at), device_services.last_seen_at),
            last_error = VALUES(last_error)`,
        [
            dev[0].id,
            serviceType,
            data.endpoint ? String(data.endpoint).slice(0, 255) : null,
            data.config == null ? null : JSON.stringify(data.config),
            data.enabled === false ? 0 : 1,
            status,
            data.last_seen_at || null,
            data.last_error ? String(data.last_error).slice(0, 255) : null
        ]
    );
    return true;
}

module.exports = {
    ensure,
    syncFromConfig,
    upsertDevice,
    disableDevice,
    listServices,
    upsertService
};
