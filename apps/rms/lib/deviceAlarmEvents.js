/**
 * 执法记录仪报警 → 调度事件 + 绑定人员紧急状态（数据层）。
 *
 * - 仅 bodycam 设备的新报警自动创建事件并回写 alarm.event_id；
 * - 若设备存在有效人员绑定，则查找对应账号并更新为紧急报警状态；
 * - 事件广播、通知与 Socket 推送由 RMS 应用层注册的 handler 完成。
 */
'use strict';

const eventSchema = require('./eventSchema');
const wecom = require('./wecom');

let appHandler = null;

function register(fn) {
    appHandler = typeof fn === 'function' ? fn : null;
}

async function handle(db, payload) {
    if (appHandler) return appHandler(payload);
    return null;
}

function finiteNum(v) {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function validCoord(lat, lng) {
    if (lat == null || lng == null) return false;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return false;
    return !(Math.abs(lat) < 1e-9 && Math.abs(lng) < 1e-9);
}

function priorityOf(v) {
    const n = parseInt(v, 10);
    return n >= 1 && n <= 3 ? n : 1;
}

async function createForBodycamAlarm(db, payload) {
    const alarm = payload && payload.alarm;
    const device = payload && payload.device;
    if (!alarm || !alarm.id || !device || String(device.device_type || '') !== 'bodycam') return null;

    // 幂等：报警已关联事件时直接返回已有事件
    const [existing] = await db.query(
        'SELECT id, event_id FROM device_gb28181_alarms WHERE id=? LIMIT 1',
        [Number(alarm.id) || 0]
    );
    if (existing && existing.length && existing[0].event_id) {
        return { duplicate: true, event_id: Number(existing[0].event_id) };
    }

    // 当前有效人员绑定
    let binding = null;
    try {
        const [rows] = await db.query(
            `SELECT b.id, b.subject_type, b.subject_id, b.subject_label,
                    m.name AS member_name, m.phone AS member_phone,
                    COALESCE(m.branch_id, s.branch_id) AS branch_id,
                    COALESCE(m.site_id, a.site_id) AS site_id,
                    COALESCE(m.agency_id, 0) AS agency_id
               FROM device_bindings b
               LEFT JOIN members m ON b.subject_type='member' AND m.id=b.subject_id
               LEFT JOIN agencies a ON a.id=m.agency_id
               LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
              WHERE b.device_id=? AND b.is_active=1 AND b.valid_to IS NULL
                AND (b.valid_from IS NULL OR b.valid_from <= NOW())
              ORDER BY b.id DESC LIMIT 1`,
            [String(device.device_no || '')]
        );
        binding = rows[0] || null;
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }

    let user = null;
    if (binding && binding.subject_type === 'member' && binding.subject_id) {
        try {
            const [users] = await db.query(
                `SELECT u.id, u.username, u.status,
                        IFNULL(NULLIF(TRIM(v.name), ''), u.username) AS display_name
                   FROM users u LEFT JOIN members v ON v.id=u.member_id
                  WHERE u.member_id=? AND COALESCE(u.disabled,0)=0
                  ORDER BY (u.role<>'member') ASC, u.id ASC LIMIT 1`,
                [Number(binding.subject_id)]
            );
            user = users[0] || null;
        } catch (err) {
            if (!err || err.code !== 'ER_BAD_FIELD_ERROR') throw err;
        }
    }

    // 定位：优先报警自带坐标，其次设备最新有效定位
    let latitude = finiteNum(alarm.latitude);
    let longitude = finiteNum(alarm.longitude);
    if (!validCoord(latitude, longitude) && device.id) {
        try {
            const [pos] = await db.query(
                `SELECT latitude, longitude FROM device_positions
                  WHERE device_id=? AND is_valid=1
                  ORDER BY located_at DESC LIMIT 1`,
                [Number(device.id) || 0]
            );
            if (pos && pos.length) {
                latitude = finiteNum(pos[0].latitude);
                longitude = finiteNum(pos[0].longitude);
            }
        } catch (err) {
            if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
        }
    }
    const hasLocation = validCoord(latitude, longitude);
    if (!hasLocation) { latitude = null; longitude = null; }

    // 事件组织：设备组织优先，缺失时回落到绑定人员组织或首个分局
    let branchId = device.branch_id ? Number(device.branch_id) : null;
    let siteId = device.site_id ? Number(device.site_id) : 0;
    let agencyId = device.agency_id ? Number(device.agency_id) : 0;
    if (!branchId && binding && binding.branch_id) {
        branchId = Number(binding.branch_id) || null;
        siteId = Number(binding.site_id) || 0;
        agencyId = Number(binding.agency_id) || 0;
    }
    if (!branchId) {
        const [brs] = await db.query('SELECT id FROM branches ORDER BY sort_order, id LIMIT 1');
        branchId = brs && brs.length ? Number(brs[0].id) : null;
        siteId = 0;
        agencyId = 0;
    }

    const deviceNo = String(device.device_no || '').slice(0, 100);
    const deviceLabel = String(device.name || deviceNo || '执法记录仪').trim() || '执法记录仪';
    const alarmText = String(alarm.description || alarm.alarm_type || '设备报警').trim() || '设备报警';
    const memberName = binding ? String(binding.member_name || binding.subject_label || '').trim() : '';
    const displayName = user ? String(user.display_name || user.username || '').trim() : memberName;
    const title = (deviceLabel + ' ' + alarmText).slice(0, 80);
    const contact = displayName || deviceLabel;
    const detailParts = [
        alarmText,
        '设备：' + deviceLabel + '（' + deviceNo + '）',
        '报警时间：' + (alarm.alarm_time || '—'),
        binding ? ('绑定人员：' + (memberName || ('人员 #' + binding.subject_id))) : '绑定人员：未绑定'
    ];
    if (alarm.alarm_priority) detailParts.push('报警级别：' + alarm.alarm_priority);
    const details = detailParts.join('；').slice(0, 1000);
    const description = wecom.buildEventDescription(contact, details, null, '来源：执法记录仪报警');

    // 事件、报警关联与人员紧急状态必须同成败，避免事件与报警脱节
    const conn = typeof db.getConnection === 'function' ? await db.getConnection() : null;
    const q = conn || db;
    let eventId = 0;
    let eventNo = '';
    let emergency = null;
    try {
        if (conn) await conn.beginTransaction();
        const [result] = await q.query(
            `INSERT INTO events
                (title, description, priority, status, lifecycle, source, reported_at, confirmed_at, confirmed_by,
                 branch_id, site_id, agency_id, location_type, latitude, longitude, location_label, responder_id)
             VALUES (?, ?, ?, '未完成', 'accepted', 'device', NOW(), NOW(), 'device',
                     ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                title, description, priorityOf(alarm.alarm_priority),
                branchId, siteId || null, agencyId || null,
                hasLocation ? 'outdoor' : null,
                hasLocation ? latitude : null,
                hasLocation ? longitude : null,
                hasLocation ? deviceLabel.slice(0, 255) : null,
                user ? Number(user.id) : null
            ]
        );
        eventId = Number(result.insertId);
        eventNo = await eventSchema.assignEventNo(q, eventId);

        await q.query(
            `UPDATE device_gb28181_alarms
                SET event_id=?, handled_status='linked', handled_by='device_alarm', handled_at=NOW()
              WHERE id=?`,
            [eventId, Number(alarm.id) || 0]
        );

        if (user) {
            const fromStatus = user.status == null ? null : Number(user.status);
            await q.query(
                'UPDATE users SET status = 5, current_event_id = ? WHERE id = ?',
                [eventId, Number(user.id)]
            );
            emergency = {
                userId: Number(user.id),
                username: user.username || '',
                displayName: displayName || user.username || '',
                fromStatus,
                toStatus: 5
            };
        }
        if (conn) await conn.commit();
    } catch (err) {
        if (conn) await conn.rollback().catch(() => {});
        throw err;
    } finally {
        if (conn) conn.release();
    }

    return {
        duplicate: false,
        event_id: eventId,
        event_no: eventNo,
        title,
        description,
        contact,
        details,
        priority: priorityOf(alarm.alarm_priority),
        source: 'device',
        device_no: deviceNo,
        device_name: deviceLabel,
        alarm_id: Number(alarm.id) || 0,
        alarm_text: alarmText,
        branch_id: branchId,
        site_id: siteId || null,
        agency_id: agencyId || null,
        location: hasLocation ? {
            location_type: 'outdoor',
            latitude: Number(latitude),
            longitude: Number(longitude),
            location_label: deviceLabel.slice(0, 255)
        } : null,
        binding: binding ? {
            id: Number(binding.id),
            subject_type: binding.subject_type,
            subject_id: binding.subject_id == null ? null : Number(binding.subject_id),
            subject_label: binding.subject_label || ''
        } : null,
        user: emergency ? {
            id: emergency.userId,
            username: emergency.username,
            display_name: emergency.displayName
        } : null,
        emergency
    };
}

/**
 * MQTT 紧急按钮/SOS → 调度事件（不写入设备告警表）。
 * 幂等：同设备存在未完成 SOS 事件时返回已有事件；事件完成后再次 SOS 会创建新事件。
 */
async function createForDeviceSos(db, payload) {
    const alarm = (payload && payload.alarm) || {};
    const device = payload && payload.device;
    if (!device || !device.device_no) return null;
    const deviceNo = String(device.device_no || '').slice(0, 100);

    // 幂等：优先检查设备 SOS 链接指向的未完成事件
    let link = null;
    try {
        const [links] = await db.query(
            `SELECT l.event_id, e.status, e.event_no
               FROM device_event_links l LEFT JOIN events e ON e.id=l.event_id
              WHERE l.device_no=? AND l.trigger_type='sos' AND l.link_key='active' LIMIT 1`,
            [deviceNo]
        );
        link = (links && links[0]) || null;
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
    if (link && link.status === '未完成') {
        return { duplicate: true, event_id: Number(link.event_id), event_no: link.event_no || '' };
    }

    let binding = null;
    try {
        const [rows] = await db.query(
            `SELECT b.id, b.subject_type, b.subject_id, b.subject_label,
                    m.name AS member_name, m.phone AS member_phone,
                    COALESCE(m.branch_id, s.branch_id) AS branch_id,
                    COALESCE(m.site_id, a.site_id) AS site_id,
                    COALESCE(m.agency_id, 0) AS agency_id
               FROM device_bindings b
               LEFT JOIN members m ON b.subject_type='member' AND m.id=b.subject_id
               LEFT JOIN agencies a ON a.id=m.agency_id
               LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
              WHERE b.device_id=? AND b.is_active=1 AND b.valid_to IS NULL
                AND (b.valid_from IS NULL OR b.valid_from <= NOW())
              ORDER BY b.id DESC LIMIT 1`,
            [deviceNo]
        );
        binding = (rows && rows[0]) || null;
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }

    let user = null;
    if (binding && binding.subject_type === 'member' && binding.subject_id) {
        try {
            const [users] = await db.query(
                `SELECT u.id, u.username, u.status,
                        IFNULL(NULLIF(TRIM(v.name), ''), u.username) AS display_name
                   FROM users u LEFT JOIN members v ON v.id=u.member_id
                  WHERE u.member_id=? AND COALESCE(u.disabled,0)=0
                  ORDER BY (u.role<>'member') ASC, u.id ASC LIMIT 1`,
                [Number(binding.subject_id)]
            );
            user = (users && users[0]) || null;
        } catch (err) {
            if (!err || err.code !== 'ER_BAD_FIELD_ERROR') throw err;
        }
    }

    let latitude = finiteNum(alarm.latitude);
    let longitude = finiteNum(alarm.longitude);
    if (!validCoord(latitude, longitude) && device.id) {
        try {
            const [pos] = await db.query(
                `SELECT latitude, longitude FROM device_positions
                  WHERE device_id=? AND is_valid=1 ORDER BY located_at DESC LIMIT 1`,
                [Number(device.id) || 0]
            );
            if (pos && pos.length) {
                latitude = finiteNum(pos[0].latitude);
                longitude = finiteNum(pos[0].longitude);
            }
        } catch (err) {
            if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
        }
    }
    if (!validCoord(latitude, longitude)) {
        try {
            const [row] = await db.query(
                'SELECT lat, lon FROM positions_latest WHERE device_id=? AND is_valid=1 LIMIT 1',
                [deviceNo]
            );
            if (row && row.length) {
                latitude = finiteNum(row[0].lat);
                longitude = finiteNum(row[0].lon);
            }
        } catch (err) {
            if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
        }
    }
    const hasLocation = validCoord(latitude, longitude);
    if (!hasLocation) { latitude = null; longitude = null; }

    let branchId = device.branch_id ? Number(device.branch_id) : null;
    let siteId = device.site_id ? Number(device.site_id) : 0;
    let agencyId = device.agency_id ? Number(device.agency_id) : 0;
    if (!branchId && binding && binding.branch_id) {
        branchId = Number(binding.branch_id) || null;
        siteId = Number(binding.site_id) || 0;
        agencyId = Number(binding.agency_id) || 0;
    }
    if (!branchId) {
        const [brs] = await db.query('SELECT id FROM branches ORDER BY sort_order, id LIMIT 1');
        branchId = brs && brs.length ? Number(brs[0].id) : null;
        siteId = 0;
        agencyId = 0;
    }

    const deviceLabel = String(device.name || deviceNo || '设备').trim() || '设备';
    const alarmText = String(alarm.description || 'SOS 紧急报警').trim() || 'SOS 紧急报警';
    const memberName = binding ? String(binding.member_name || binding.subject_label || '').trim() : '';
    const displayName = user ? String(user.display_name || user.username || '').trim() : memberName;
    const title = (deviceLabel + ' ' + alarmText).slice(0, 80);
    const contact = displayName || deviceLabel;
    const detailParts = [
        alarmText,
        '设备：' + deviceLabel + '（' + deviceNo + '）',
        '报警时间：' + (alarm.alarm_time || '—'),
        binding ? ('绑定人员：' + (memberName || ('人员 #' + binding.subject_id))) : '绑定人员：未绑定',
        '来源：MQTT 紧急按钮/SOS'
    ];
    if (alarm.battery_level != null) detailParts.push('电量：' + alarm.battery_level + '%');
    const details = detailParts.join('；').slice(0, 1000);
    const description = wecom.buildEventDescription(contact, details, null, '来源：MQTT 紧急按钮/SOS');

    const conn = typeof db.getConnection === 'function' ? await db.getConnection() : null;
    const q = conn || db;
    let eventId = 0;
    let eventNo = '';
    let emergency = null;
    try {
        if (conn) await conn.beginTransaction();
        const [result] = await q.query(
            `INSERT INTO events
                (title, description, priority, status, lifecycle, source, reported_at, confirmed_at, confirmed_by,
                 branch_id, site_id, agency_id, location_type, latitude, longitude, location_label, responder_id)
             VALUES (?, ?, 1, '未完成', 'accepted', 'device', NOW(), NOW(), 'device',
                     ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                title, description, branchId, siteId || null, agencyId || null,
                hasLocation ? 'outdoor' : null,
                hasLocation ? latitude : null,
                hasLocation ? longitude : null,
                hasLocation ? deviceLabel.slice(0, 255) : null,
                user ? Number(user.id) : null
            ]
        );
        eventId = Number(result.insertId);
        eventNo = await eventSchema.assignEventNo(q, eventId);
        await q.query(
            `INSERT INTO device_event_links (device_no, trigger_type, link_key, event_id)
             VALUES (?, 'sos', 'active', ?)
             ON DUPLICATE KEY UPDATE event_id=VALUES(event_id), updated_at=NOW()`,
            [deviceNo, eventId]
        );
        if (user) {
            const fromStatus = user.status == null ? null : Number(user.status);
            await q.query('UPDATE users SET status = 5, current_event_id = ? WHERE id = ?', [eventId, Number(user.id)]);
            emergency = {
                userId: Number(user.id),
                username: user.username || '',
                displayName: displayName || user.username || '',
                fromStatus,
                toStatus: 5
            };
        }
        if (conn) await conn.commit();
    } catch (err) {
        if (conn) await conn.rollback().catch(() => {});
        throw err;
    } finally {
        if (conn) conn.release();
    }

    return {
        duplicate: false,
        event_id: eventId,
        event_no: eventNo,
        title,
        description,
        contact,
        details,
        priority: 1,
        source: 'device',
        trigger: 'mqtt_sos',
        device_no: deviceNo,
        device_name: deviceLabel,
        alarm_id: 0,
        alarm_text: alarmText,
        branch_id: branchId,
        site_id: siteId || null,
        agency_id: agencyId || null,
        location: hasLocation ? {
            location_type: 'outdoor', latitude: Number(latitude), longitude: Number(longitude),
            location_label: deviceLabel.slice(0, 255)
        } : null,
        binding: binding ? {
            id: Number(binding.id), subject_type: binding.subject_type,
            subject_id: binding.subject_id == null ? null : Number(binding.subject_id),
            subject_label: binding.subject_label || ''
        } : null,
        user: emergency ? {
            id: emergency.userId, username: emergency.username, display_name: emergency.displayName
        } : null,
        emergency
    };
}

module.exports = { register, handle, createForBodycamAlarm, createForDeviceSos };
