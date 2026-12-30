/**
 * GB28181 视频报警：统一记录、去重、通知与查询。
 *
 * 执法记录仪（bodycam）报警会自动创建调度事件并联动绑定人员紧急状态；
 * 其他设备报警仍需在 Dispatch 模块内人工关联事件。
 */
'use strict';

const path = require('path');
const audit = require('./audit');
const scope = require('./scope');
const permissions = require('../../_shared/permissions');
const deviceAlarmEvents = require('../../rms/lib/deviceAlarmEvents');
const notifyPrefs = require('./deviceNotifyPrefs');

const PRIORITY_LEVEL = { 1: 'critical', 2: 'warning' };

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

/** GB28181 时间（YYYY-MM-DDTHH:mm:ss）转 MySQL DATETIME；非法返回 null。 */
function dbTime(v) {
    const s = String(v == null ? '' : v).trim().replace(' ', 'T');
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(s)) return null;
    const d = new Date(s.slice(0, 19));
    if (!Number.isFinite(d.getTime())) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
        + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

/** 视频报警语义分流：bodycam SOS 走调度事件，其余视频/设备异常走设备告警。 */
function classifyGbAlarm(device, alarm) {
    const devType = String((device && device.device_type) || '');
    const text = [alarm && alarm.description, alarm && alarm.alarm_type].filter(Boolean).join(' ');
    const sosText = /sos|紧急|emergency|panic|求救/i.test(text);
    const nonSos = /遮挡|occlusion|冲击|shock|vibration|存储|storage|低电|battery|故障|fault|离线|offline|视频信号丢失|signal\s*loss/i.test(text);
    if (devType === 'bodycam' && (sosText || !nonSos)) return { kind: 'sos' };
    let type = 'video_alarm';
    if (/遮挡|occlusion/i.test(text)) type = 'video_occlusion';
    else if (/冲击|shock|vibration/i.test(text)) type = 'video_shock';
    else if (/存储.*满|storage.*full/i.test(text)) type = 'video_storage_full';
    else if (/存储.*(不足|低)|storage.*low/i.test(text)) type = 'video_storage_low';
    else if (/离线|offline|信号丢失|signal\s*loss/i.test(text)) type = 'video_offline';
    else if (/低电|battery/i.test(text)) type = 'low_battery';
    else if (/故障|fault/i.test(text)) type = 'device_fault';
    return { kind: 'alarm', type };
}

let notifier = null;
let notifyIo = null;

/** 由主服务注入 Socket.IO，设备告警/WBGT/视频报警站内通知与调度通知走同一实时通道。 */
function setIo(io) {
    notifyIo = io || null;
    notifier = null;
}

function getNotifier(db) {
    if (notifier) return notifier;
    const { createNotifier } = require('../../_shared/notify');
    const { createInternalAdapter } = require('../../_shared/notify/adapters/internal');
    const { createWecomAdapter } = require('../../_shared/notify/adapters/wecom');
    const { createWebhookAdapter } = require('../../_shared/notify/adapters/webhook');
    const { createSmtpAdapter } = require('../../_shared/notify/adapters/smtp');
    const { lookupPhoneByUserId, sendTextToAll } = require('../../rms/lib/wecom');
    const notificationStore = require('../../rms/lib/notifications');
    const systemSettings = require('../../_shared/systemSettings');
    const channelConfig = async () => {
        const settings = await systemSettings.loadSettings();
        return (settings && settings.rms) || {};
    };
    notifier = createNotifier({
        db,
        adapters: {
            internal: createInternalAdapter({
                db,
                notificationStore,
                io: notifyIo,
                hrefFor: (userId, ctx) => {
                    const ref = String((ctx && ctx.refType) || '');
                    const user = { id: Number(userId) };
                    if (ref === 'device_alarm' && ctx && ctx.refId) {
                        return permissions.hasPermission(user, 'device.view') ? '/device/alarms.html?id=' + Number(ctx.refId) : '';
                    }
                    if (ref === 'wbgt') return permissions.hasPermission(user, 'wbgt.view') ? '/wbgt/' : '';
                    if (ref === 'alarm') return permissions.hasPermission(user, 'device.view') ? '/device/alarms.html' : '';
                    return permissions.hasPermission(user, 'device.view') ? '/device/devices.html' : '';
                }
            }),
            wecom: createWecomAdapter({
                db,
                lookupPhone: lookupPhoneByUserId,
                sendText: (text, phones) => sendTextToAll(text, path.join(__dirname, '..', '..', 'rms'), { mentionMobiles: phones })
            }),
            webhook: createWebhookAdapter({
                getConfig: async () => {
                    const rms = await channelConfig();
                    return { url: rms.webhook_url, secret: rms.webhook_secret };
                }
            }),
            smtp: createSmtpAdapter({
                getConfig: async () => {
                    const rms = await channelConfig();
                    return {
                        host: rms.smtp_host, port: rms.smtp_port, secure: rms.smtp_secure,
                        user: rms.smtp_user, password: rms.smtp_password, from: rms.smtp_from
                    };
                }
            })
        },
        logger: console
    });
    return notifier;
}

/** 按现有通知规则推送；失败不影响报警落库。 */
async function notifyAlarm(db, alarm, device) {
    const text = [alarm && alarm.description, alarm && alarm.alarm_type].filter(Boolean).join(' ');
    const prefs = await notifyPrefs.get(db, device.device_no).catch(() => notifyPrefs.DEFAULTS);
    if (!notifyPrefs.allowed(prefs, /离线|offline|信号丢失|signal\s*loss/i.test(text) ? 'offline' : 'alarm')) return;
    // 接收人：系统管理员 + 在设备组织范围内具备 device.view 的账号
    const [users] = await db.query('SELECT id, username, role FROM users WHERE disabled=0 LIMIT 1000');
    const targets = users.filter((u) => (permissions.isSuperAdmin(u)
        || (device.branch_id && permissions.hasPermissionIn(
            u, 'device.view', Number(device.branch_id) || 0,
            Number(device.agency_id) || 0, Number(device.site_id) || 0
        )))).map((u) => u.id);
    if (!targets.length) {
        console.warn('[gb28181] 报警通知跳过：无具备设备查看权限的接收人', alarm.device_id);
        return;
    }
    const level = PRIORITY_LEVEL[String(alarm.alarm_priority)] || 'info';
    const detail = alarm.description || ('报警类型 ' + (alarm.alarm_type || alarm.alarm_method || '未知'));
    const summary = alarm.alarm_level === 'device'
        ? [device.name || alarm.sip_device_id, '设备级报警', detail].join(' ')
        : [device.name || alarm.sip_device_id, alarm.channel_id, detail].join(' ');
    await getNotifier(db).publish({
        eventKey: 'video.alarm.triggered',
        module: 'video',
        summary,
        severity: level,
        level: level === 'critical' ? 'error' : level,
        dedupeKey: 'video-alarm:' + alarm.id,
        subjectType: 'alarm',
        subjectId: alarm.id,
        org: device.branch_id ? {
            branchId: device.branch_id,
            siteId: device.site_id,
            agencyId: device.agency_id
        } : undefined,
        targetUserIds: targets,
        skipScope: true,
        occurredAt: new Date(alarm.alarm_time),
        permissionCode: 'device.view',
        payload: {
            message: summary,
            triggeredAt: alarm.alarm_time,
            deviceNo: device.device_no,
            channelId: alarm.channel_id,
            alarmLevel: alarm.alarm_level || 'channel'
        }
    }, {});
}

/** SIP 报警回调：身份已由 gb28181.handleEvent 校验，这里只做通道/设备级判定、去重与落库。 */
async function record(db, row, body) {
    const alarm = (body && body.alarm) || {};
    const channelId = String((body && body.channel_id) || alarm.channel_id || row.sip_device_id).slice(0, 64);
    if (!/^\d{20}$/.test(channelId)) return { allowed: false, reason: 'invalid_channel' };
    const [ch] = await db.query(
        'SELECT channel_id FROM device_gb28181_channels WHERE device_id=? AND channel_id=? LIMIT 1',
        [row.device_id, channelId]
    );
    // 通道存在=通道级；DeviceID 等于设备自身 SIP 编号=设备级；其他一律拒绝，不擅自关联通道
    const alarmLevel = ch.length ? 'channel' : (channelId === String(row.sip_device_id) ? 'device' : '');
    if (!alarmLevel) return { allowed: false, reason: 'unknown_channel' };
    const alarmTime = dbTime(alarm.alarm_time);
    if (!alarmTime) return { allowed: false, reason: 'invalid_alarm_time' };
    const dedupe = String(alarm.dedupe_key || '').slice(0, 64);
    if (!dedupe) return { allowed: false, reason: 'missing_dedupe' };

    // 状态变化关联：设备/通道/时间/方式/类型/描述一致、仅状态或级别变化时更新原记录，不新增、不再通知
    const [same] = await db.query(
        `SELECT id, alarm_status, alarm_priority FROM device_gb28181_alarms
          WHERE device_id=? AND channel_id=? AND alarm_time=? AND alarm_level=?
            AND COALESCE(alarm_method,'')=? AND COALESCE(alarm_type,'')=? AND COALESCE(description,'')=?
          LIMIT 1`,
        [row.device_id, channelId, alarmTime, alarmLevel,
            String(alarm.alarm_method || '').slice(0, 16),
            String(alarm.alarm_type || '').slice(0, 64),
            String(alarm.description || '').slice(0, 500)]
    );
    if (same.length) {
        const prev = same[0];
        const nextStatus = String(alarm.alarm_status || '').slice(0, 16) || null;
        const nextPriority = String(alarm.alarm_priority || '').slice(0, 8) || null;
        if (prev.alarm_status !== nextStatus || prev.alarm_priority !== nextPriority) {
            await db.query(
                'UPDATE device_gb28181_alarms SET alarm_status=?, alarm_priority=?, updated_at=NOW() WHERE id=?',
                [nextStatus, nextPriority, prev.id]
            );
        }
        // 同一报警状态变为恢复值（如 1→0 / normal）时同步恢复设备告警
        try {
            const deviceAlarms = require('./deviceAlarms');
            if (nextStatus && deviceAlarms.isRecoveryValue(nextStatus)) {
                const [devRows] = await db.query(
                    'SELECT device_no, name, device_type, branch_id, site_id, agency_id, is_shared FROM devices WHERE id=? LIMIT 1',
                    [row.device_id]
                );
                const dev = devRows[0] || null;
                if (dev) {
                    const gbKind = classifyGbAlarm(Object.assign({ id: row.device_id }, dev), alarm);
                    if (gbKind.kind !== 'sos') {
                        await deviceAlarms.recover(db, Object.assign({ id: row.device_id }, dev), [gbKind.type], {
                            reason: 'gb28181_alarm_recovered'
                        });
                    }
                }
            }
        } catch (err) {
            console.warn('[gb28181] 报警恢复联动失败', err && err.message ? err.message : err);
        }
        return { allowed: true, duplicate: true, alarm_id: prev.id, status_updated: true };
    }

    const raw = JSON.stringify({
        sn: alarm.sn || null,
        alarm_priority: alarm.alarm_priority || null,
        alarm_method: alarm.alarm_method || null,
        alarm_type: alarm.alarm_type || null,
        description: alarm.description || null,
        alarm_status: alarm.alarm_status || null,
        longitude: alarm.longitude == null ? null : alarm.longitude,
        latitude: alarm.latitude == null ? null : alarm.latitude
    }).slice(0, 4096);
    const [devRows] = await db.query(
        'SELECT device_no, name, device_type, branch_id, site_id, agency_id, is_shared FROM devices WHERE id=?',
        [row.device_id]
    );
    const device = devRows[0] || null;
    const snapshot = {
        device_no: device && device.device_no ? device.device_no : (row.device_no || null),
        device_name: device && device.name ? device.name : null,
        branch_id: device ? device.branch_id : null,
        site_id: device ? device.site_id : null,
        agency_id: device ? device.agency_id : null,
        is_shared: device ? (Number(device.is_shared) === 1 ? 1 : 0) : 0
    };

    const [r] = await db.query(
        `INSERT INTO device_gb28181_alarms
            (device_id, sip_device_id, device_no_snapshot, device_name_snapshot,
             branch_id_snapshot, site_id_snapshot, agency_id_snapshot, is_shared_snapshot,
             channel_id, alarm_time, alarm_priority, alarm_method,
             alarm_type, description, alarm_status, longitude, latitude, dedupe_key, raw_json, alarm_level)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE alarm_status=VALUES(alarm_status),
            alarm_priority=VALUES(alarm_priority), updated_at=NOW()`,
        [row.device_id, row.sip_device_id, snapshot.device_no, snapshot.device_name,
            snapshot.branch_id, snapshot.site_id, snapshot.agency_id, snapshot.is_shared,
            channelId, alarmTime,
            String(alarm.alarm_priority || '').slice(0, 8) || null,
            String(alarm.alarm_method || '').slice(0, 16) || null,
            String(alarm.alarm_type || '').slice(0, 64) || null,
            String(alarm.description || '').slice(0, 500) || null,
            String(alarm.alarm_status || '').slice(0, 16) || null,
            alarm.longitude == null ? null : Number(alarm.longitude),
            alarm.latitude == null ? null : Number(alarm.latitude),
            dedupe, raw, alarmLevel]
    );
    if (!Number(r.insertId)) {
        return { allowed: true, duplicate: true };
    }
    const saved = {
        id: r.insertId,
        device_id: row.device_id,
        sip_device_id: row.sip_device_id,
        channel_id: channelId,
        alarm_time: alarmTime,
        alarm_priority: alarm.alarm_priority || null,
        alarm_method: alarm.alarm_method || null,
        alarm_type: alarm.alarm_type || null,
        description: alarm.description || null,
        alarm_level: alarmLevel,
        latitude: alarm.latitude == null || alarm.latitude === '' ? null : Number(alarm.latitude),
        longitude: alarm.longitude == null || alarm.longitude === '' ? null : Number(alarm.longitude)
    };
    await audit.writeAudit(db, {
        deviceNo: snapshot.device_no || row.device_no,
        action: 'gb28181.alarm.received',
        actor: null,
        after: {
            alarm_id: saved.id, channel_id: channelId, alarm_level: alarmLevel,
            alarm_time: alarmTime, priority: saved.alarm_priority, method: saved.alarm_method
        },
        ctx: null
    });
    // 分流：执法记录仪 SOS → 调度事件；普通视频设备运行异常 → 设备告警（不创建调度事件）
    let linked = null;
    const deviceForEvent = device
        ? Object.assign({ id: row.device_id }, device)
        : { id: row.device_id, device_no: snapshot.device_no || row.device_no, device_type: '' };
    const gbKind = classifyGbAlarm(deviceForEvent, alarm);
    if (gbKind.kind === 'sos') {
        try {
            linked = await deviceAlarmEvents.handle(db, { alarm: saved, device: deviceForEvent });
        } catch (err) {
            console.warn('[gb28181] 执法记录仪报警联动失败', err && err.message ? err.message : err);
        }
        if (!linked || !linked.event_id) {
            notifyAlarm(db, saved, device || { name: snapshot.device_no || row.device_no, device_no: snapshot.device_no || row.device_no }).catch(() => {});
        }
    } else {
        try {
            const deviceAlarms = require('./deviceAlarms');
            const devInfo = {
                id: row.device_id,
                device_no: deviceForEvent.device_no || snapshot.device_no || row.device_no,
                name: deviceForEvent.name || snapshot.device_name || deviceForEvent.device_no,
                device_type: deviceForEvent.device_type || '',
                branch_id: snapshot.branch_id,
                site_id: snapshot.site_id,
                agency_id: snapshot.agency_id,
                is_shared: snapshot.is_shared
            };
            if (deviceAlarms.isRecoveryValue(alarm.alarm_status)) {
                await deviceAlarms.recover(db, devInfo, [gbKind.type], { reason: 'gb28181_alarm_recovered' });
            } else {
                await deviceAlarms.raise(db, {
                    device: devInfo,
                    alarm_type: gbKind.type,
                    source: 'gb28181',
                    title: (devInfo.name || devInfo.device_no) + ' · ' + deviceAlarms.typeLabel(gbKind.type),
                    summary: String(alarm.description || alarm.alarm_type || '视频设备报警').slice(0, 500),
                    detail: {
                        gb_alarm_id: saved.id, channel_id: channelId, alarm_level: alarmLevel,
                        alarm_type: alarm.alarm_type || null, alarm_method: alarm.alarm_method || null,
                        description: alarm.description || null, alarm_status: alarm.alarm_status || null,
                        alarm_time: alarmTime
                    },
                    raw_text: raw,
                    occurred_at: alarmTime,
                    gb_alarm_id: saved.id
                });
            }
        } catch (err) {
            if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
                console.warn('[gb28181] 设备告警写入失败', err && err.message ? err.message : err);
            }
            notifyAlarm(db, saved, device || { name: snapshot.device_no || row.device_no, device_no: snapshot.device_no || row.device_no }).catch(() => {});
        }
    }
    const result = { allowed: true, duplicate: false, alarm_id: saved.id, alarm_level: alarmLevel };
    if (linked && linked.event_id) {
        result.event_id = linked.event_id;
        if (linked.emergency && linked.emergency.userId) result.emergency_user_id = linked.emergency.userId;
    }
    return result;
}

function visibilityWhere(user) {
    const sc = scope.scopeClause(permissions.allowedScopes(user, 'device.view'), 'd', {
        branch: 'COALESCE(d.branch_id, a.branch_id_snapshot)',
        site: 'COALESCE(d.site_id, a.site_id_snapshot)',
        agency: 'COALESCE(d.agency_id, a.agency_id_snapshot)',
        shared: 'COALESCE(d.is_shared, a.is_shared_snapshot, 0)'
    });
    return sc;
}

async function list(db, user, q) {
    const query = q || {};
    const sc = visibilityWhere(user);
    const where = [sc.sql];
    const params = sc.params.slice();
    const status = String(query.status || '').trim();
    if (status) {
        if (status === 'linked') {
            where.push('a.event_id IS NOT NULL');
        } else if (status === 'new') {
            where.push("a.handled_status='new' AND a.event_id IS NULL");
        } else {
            where.push('a.handled_status=?');
            params.push(status.slice(0, 16));
        }
    }
    const keyword = String(query.keyword || '').trim();
    if (keyword) {
        where.push('(COALESCE(d.device_no, a.device_no_snapshot) LIKE ? OR COALESCE(d.name, a.device_name_snapshot) LIKE ? OR a.channel_id LIKE ? OR a.description LIKE ?)');
        const like = '%' + keyword.slice(0, 64) + '%';
        params.push(like, like, like, like);
    }
    const size = Math.max(1, Math.min(100, parseInt(query.size, 10) || 20));
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const [[count]] = await db.query(
        `SELECT COUNT(*) total FROM device_gb28181_alarms a LEFT JOIN devices d ON d.id=a.device_id
          WHERE ${where.join(' AND ')}`,
        params
    );
    const [rows] = await db.query(
        `SELECT a.*, COALESCE(d.device_no, a.device_no_snapshot) AS device_no,
                COALESCE(d.name, a.device_name_snapshot) AS device_name
           FROM device_gb28181_alarms a LEFT JOIN devices d ON d.id=a.device_id
          WHERE ${where.join(' AND ')}
          ORDER BY a.alarm_time DESC, a.id DESC
          LIMIT ? OFFSET ?`,
        params.concat([size, (page - 1) * size])
    );
    return { items: rows, total: Number(count.total) || 0, page, size };
}

async function getOne(db, id) {
    const [rows] = await db.query(
        `SELECT a.*, COALESCE(d.device_no, a.device_no_snapshot) AS device_no,
                COALESCE(d.name, a.device_name_snapshot) AS device_name,
                COALESCE(d.branch_id, a.branch_id_snapshot) AS branch_id,
                COALESCE(d.site_id, a.site_id_snapshot) AS site_id,
                COALESCE(d.agency_id, a.agency_id_snapshot) AS agency_id,
                COALESCE(d.is_shared, a.is_shared_snapshot, 0) AS is_shared
           FROM device_gb28181_alarms a LEFT JOIN devices d ON d.id=a.device_id
          WHERE a.id=? LIMIT 1`,
        [Number(id) || 0]
    );
    if (!rows.length) throw httpError(404, '报警记录不存在');
    return rows[0];
}

async function markHandled(db, id, status, actor, ctx) {
    const row = await getOne(db, id);
    const value = ['new', 'ignored'].indexOf(String(status || '')) !== -1 ? String(status) : '';
    if (!value) throw httpError(400, '处理状态必须是 new 或 ignored');
    if (row.event_id != null) {
        throw httpError(409, '该报警已关联事件，请先解除关联后再修改处理状态');
    }
    await db.query(
        `UPDATE device_gb28181_alarms
            SET handled_status=?, handled_by=?, handled_at=NOW()
          WHERE id=?`,
        [value, actor && actor.username ? String(actor.username).slice(0, 64) : null, row.id]
    );
    await audit.writeAudit(db, {
        deviceNo: row.device_no, action: 'gb28181.alarm.handle', actor,
        before: { handled_status: row.handled_status },
        after: { handled_status: value, alarm_id: row.id }, ctx
    });
    return Object.assign({}, row, { handled_status: value });
}

module.exports = { record, list, getOne, markHandled, dbTime, getNotifier, setIo, classifyGbAlarm };
