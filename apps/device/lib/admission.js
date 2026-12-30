/**
 * MQTT 消息接入 AREON 的准入判定（§7.4）。
 *
 * 2A：尚无设备级凭据，has_credential=0，所有消息都不得进入正式业务处理；
 * 2B：设备必须有生效凭据，且档案/服务状态正常。
 *
 * 拒绝只做计数与脱敏日志，不保存未知设备报文。
 */
'use strict';

// Broker 设备级认证/ACL 状态由系统设置 device_access.mqtt_broker_auth_verified 提供，
// 调用方必须显式传入 brokerAuthVerified；不再从 .env 读取，避免第二套配置来源。
const counters = new Map();
const lastLog = new Map();

/** 同一设备同一原因最多每分钟记一条，避免拒绝洪泛刷日志 */
function logRejection(deviceNo, reason) {
    const key = deviceNo + '|' + reason;
    const now = Date.now();
    if (now - (lastLog.get(key) || 0) < 60000) return;
    lastLog.set(key, now);
    if (lastLog.size > 2000) {
        for (const [k, t] of lastLog) if (now - t > 60000) lastLog.delete(k);
    }
    console.warn('[device-admission] rejected', JSON.stringify({ device_no: deviceNo, reason: reason }));
}

function bump(reason) {
    counters.set(reason, (counters.get(reason) || 0) + 1);
}

/** 纯判定，便于单元测试 */
function evaluateAdmission(row, opts) {
    if (!row) return { allowed: false, reason: 'unknown_device' };
    if (String(row.status) !== 'enabled') return { allowed: false, reason: 'device_not_enabled' };
    if (opts && opts.requireMqttProtocol && row.access_protocol && String(row.access_protocol) !== 'mqtt') {
        return { allowed: false, reason: 'protocol_mismatch' };
    }
    if (opts && opts.organizationId != null && opts.organizationId !== '') {
        const org = row.branch_id == null ? '0' : String(row.branch_id);
        if (org !== String(opts.organizationId)) return { allowed: false, reason: 'org_mismatch' };
    }
    if (Number(row.service_enabled) !== 1) return { allowed: false, reason: 'service_disabled' };
    if (Number(row.has_credential) !== 1) return { allowed: false, reason: 'credential_missing' };
    return { allowed: true, reason: 'ok' };
}

async function admit(db, deviceNo, opts) {
    const o = opts || {};
    const no = String(deviceNo == null ? '' : deviceNo).trim().slice(0, 100);
    if (!no) {
        bump('missing_device_no');
        return { allowed: false, reason: 'missing_device_no' };
    }
    if (o.brokerAuthVerified !== true) {
        bump('broker_auth_unverified');
        logRejection(no, 'broker_auth_unverified');
        return { allowed: false, reason: 'broker_auth_unverified' };
    }
    let rows;
    try {
        [rows] = await db.query(
            `SELECT d.id, d.device_no, d.status, d.branch_id, d.access_protocol,
                    (SELECT MAX(s.enabled) FROM device_services s
                      WHERE s.device_id=d.id AND s.service_type IN ('gps_mqtt','mqtt')) AS service_enabled,
                    (SELECT COUNT(*) FROM device_credentials c
                      WHERE c.device_id=d.id AND c.is_active=1) AS has_credential
               FROM devices d WHERE d.device_no=? LIMIT 1`,
            [no]
        );
    } catch (err) {
        // 2A 可能尚未执行迁移 69：没有凭据表时视为无凭据，仍然拒绝
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
        [rows] = await db.query(
            `SELECT d.id, d.device_no, d.status, d.branch_id, d.access_protocol,
                    (SELECT MAX(s.enabled) FROM device_services s
                      WHERE s.device_id=d.id AND s.service_type IN ('gps_mqtt','mqtt')) AS service_enabled,
                    0 AS has_credential
               FROM devices d WHERE d.device_no=? LIMIT 1`,
            [no]
        );
    }
    const verdict = evaluateAdmission(rows[0], {
        organizationId: o.organizationId,
        requireMqttProtocol: o.requireMqttProtocol
    });
    if (!verdict.allowed) {
        bump(verdict.reason);
        // 只记录设备编号与原因，不记录原始报文
        logRejection(no, verdict.reason);
        return Object.assign({ device_no: no }, verdict);
    }
    try {
        await db.query(
            `UPDATE device_services SET status='online', last_seen_at=NOW()
              WHERE device_id=? AND service_type IN ('gps_mqtt','mqtt')`,
            [rows[0].id]
        );
    } catch (_) { /* 状态回写失败不影响消息准入 */ }
    return Object.assign({
        device_no: no,
        device_id: Number(rows[0].id),
        branch_id: rows[0].branch_id == null ? null : Number(rows[0].branch_id)
    }, verdict);
}

function stats() {
    const out = { total_rejected: 0, by_reason: {} };
    for (const [reason, count] of counters) {
        out.by_reason[reason] = count;
        out.total_rejected += count;
    }
    return out;
}

module.exports = { evaluateAdmission, admit, stats };
