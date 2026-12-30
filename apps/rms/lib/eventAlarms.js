/**
 * 事件关联视频报警（G7）：读取与解除关联。
 *
 * 权限：事件访问（dispatch.view/dispatch.event.update + 事件组织范围）由路由 eventOrgGuard 校验；
 * 报警数据必须同时满足 device.view 的设备组织范围，并在 SQL 查询层过滤。
 */
'use strict';

const permissions = require('../../_shared/permissions');
const deviceScope = require('../../device/lib/scope');

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

function parsePaging(query) {
    const q = query || {};
    const page = Math.max(1, parseInt(q.page, 10) || 1);
    const size = Math.min(Math.max(parseInt(q.size, 10) || 50, 1), 100);
    return { page, size };
}

/** 报警设备的 device.view 组织范围 SQL 条件（兼容已删除设备的历史快照）；无 device.view 权限返回 null。 */
function deviceViewScope(user, opts) {
    const perms = (opts && opts.permissions) || permissions;
    const scope = (opts && opts.deviceScope) || deviceScope;
    if (!user || !perms.hasPermission(user, 'device.view')) return null;
    return scope.scopeClause(perms.allowedScopes(user, 'device.view'), 'd', {
        branch: 'COALESCE(d.branch_id, a.branch_id_snapshot)',
        site: 'COALESCE(d.site_id, a.site_id_snapshot)',
        agency: 'COALESCE(d.agency_id, a.agency_id_snapshot)',
        shared: 'COALESCE(d.is_shared, a.is_shared_snapshot, 0)'
    });
}

async function findAlarmWithDevice(db, alarmId) {
    const [rows] = await db.query(
        `SELECT a.*, COALESCE(d.device_no, a.device_no_snapshot) AS device_no,
                COALESCE(d.name, a.device_name_snapshot) AS device_name,
                COALESCE(d.branch_id, a.branch_id_snapshot) AS branch_id,
                COALESCE(d.site_id, a.site_id_snapshot) AS site_id,
                COALESCE(d.agency_id, a.agency_id_snapshot) AS agency_id,
                COALESCE(d.is_shared, a.is_shared_snapshot, 0) AS is_shared
           FROM device_gb28181_alarms a LEFT JOIN devices d ON d.id=a.device_id
          WHERE a.id=? LIMIT 1`,
        [Number(alarmId) || 0]
    );
    return rows[0] || null;
}

/** 事件关联报警列表：COUNT 与分页列表使用同一设备范围过滤条件。 */
async function listForEvent(db, user, eventId, query, opts) {
    const sc = deviceViewScope(user, opts);
    if (!sc) throw httpError(403, '权限不足：device.view');
    const { page, size } = parsePaging(query);
    const where = 'a.event_id=? AND ' + sc.sql;
    const params = [Number(eventId) || 0].concat(sc.params);
    const [[countRow]] = await db.query(
        `SELECT COUNT(*) AS total
           FROM device_gb28181_alarms a LEFT JOIN devices d ON d.id=a.device_id
          WHERE ${where}`,
        params
    );
    const [rows] = await db.query(
        `SELECT a.id, a.channel_id, a.alarm_time, a.alarm_priority, a.alarm_method,
                a.alarm_type, a.description, a.alarm_status, a.handled_status,
                COALESCE(d.device_no, a.device_no_snapshot) AS device_no,
                COALESCE(d.name, a.device_name_snapshot) AS device_name
           FROM device_gb28181_alarms a LEFT JOIN devices d ON d.id=a.device_id
          WHERE ${where}
          ORDER BY a.alarm_time DESC, a.id DESC LIMIT ? OFFSET ?`,
        params.concat([size, (page - 1) * size])
    );
    return {
        items: rows,
        total: Number(countRow && countRow.total) || 0,
        page,
        size
    };
}

/**
 * 解除报警与事件关联：先校验设备范围，再校验关联，写入使用条件更新避免并发改变关联。
 * 成功后才由调用方写事件日志；失败不产生成功审计。
 */
async function unlinkFromEvent(db, user, eventId, alarmId, opts) {
    const o = opts || {};
    const perms = o.permissions || permissions;
    const scope = o.deviceScope || deviceScope;
    const alarm = await findAlarmWithDevice(db, alarmId);
    if (!alarm) throw httpError(404, '报警记录不存在');
    if (!user || !scope.deviceInScope(user, 'device.view', alarm, perms)) {
        throw httpError(403, '无权操作该设备报警');
    }
    if (Number(alarm.event_id) !== Number(eventId)) {
        throw httpError(409, '该报警未关联当前事件');
    }
    const actorName = o.actorUsername != null ? String(o.actorUsername).slice(0, 64) : null;
    const [res] = await db.query(
        `UPDATE device_gb28181_alarms
            SET event_id=NULL, handled_status='new', handled_by=?, handled_at=NOW()
          WHERE id=? AND event_id=?`,
        [actorName, alarm.id, Number(eventId)]
    );
    if (!res || Number(res.affectedRows) === 0) {
        throw httpError(409, '该报警未关联当前事件');
    }
    return alarm;
}

module.exports = { findAlarmWithDevice, listForEvent, unlinkFromEvent };
