/**
 * 设备告警统一业务对象（设备管理模块内）。
 *
 * - 设备告警 ≠ 调度事件：低电量、设备故障、离线、定位异常、视频运行异常进入本表；
 *   SOS（MQTT 紧急按钮 / GB28181 bodycam SOS）交给既有调度事件链路，不写入本表。
 * - 活动告警由 active_dedupe 唯一约束去重，持续触发只更新最近时间与次数；恢复/关闭后释放键，
 *   再次触发形成新的告警历史。
 * - 阈值/心跳/离线容忍/定位超时/精度上限按「设备规则 > 组织规则 > 全局规则 > 代码默认」解析。
 * - 通知复用既有统一通知引擎（device.alarm.triggered / device.alarm.recovered，视频复用 video.alarm.triggered），
 *   通知失败不影响业务告警落库。
 */
'use strict';

const audit = require('./audit');
const scope = require('./scope');
const permissions = require('../../_shared/permissions');
const notifyPrefs = require('./deviceNotifyPrefs');

const ALARM_TYPES = {
    low_battery: { label: '低电量', level: 'warning' },
    device_fault: { label: '设备故障', level: 'warning' },
    offline: { label: '设备离线', level: 'warning' },
    position_invalid: { label: '定位异常', level: 'warning' },
    position_stale: { label: '定位超时', level: 'warning' },
    position_accuracy: { label: '定位精度异常', level: 'info' },
    video_offline: { label: '视频设备离线', level: 'warning' },
    video_occlusion: { label: '视频画面遮挡', level: 'warning' },
    video_shock: { label: '视频冲击异常', level: 'warning' },
    video_storage_low: { label: '视频存储空间不足', level: 'warning' },
    video_storage_full: { label: '视频存储空间已满', level: 'critical' },
    video_alarm: { label: '视频设备报警', level: 'warning' }
};
const LEVEL_LABELS = { critical: '严重', warning: '警告', info: '提示' };
const STATUS_LABELS = {
    active: '活动', acknowledged: '已确认', recovered: '已恢复', closed: '已关闭'
};

/** 代码兜底默认（与迁移 83 播种的全局规则一致；作为最后来源并标明来源） */
const DEFAULT_PARAMS = {
    battery_low_pct: 20,
    heartbeat_interval_sec: 60,
    offline_tolerance_sec: 240,
    position_timeout_sec: 300,
    max_position_accuracy_m: 100
};
const RULE_TTL_MS = 30 * 1000;
const ruleCache = new Map();

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

function txt(v, max) {
    return String(v == null ? '' : v).trim().slice(0, max || 255);
}

function numOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function parseJson(v) {
    if (v == null) return null;
    if (typeof v === 'object') return v;
    try { return JSON.parse(v); } catch (_) { return null; }
}

function clampInt(v, min, max) {
    const n = Math.trunc(Number(v));
    if (!Number.isFinite(n)) return null;
    return Math.max(min, Math.min(max, n));
}

function normalizeDevice(device) {
    const d = device || {};
    const no = txt(d.device_no || d.device_id, 100);
    if (!no) return null;
    return {
        id: d.id == null ? null : Number(d.id),
        device_no: no,
        name: txt(d.name || d.nickname || no, 255),
        device_type: txt(d.device_type, 32),
        access_protocol: txt(d.access_protocol, 16),
        branch_id: d.branch_id == null ? null : Number(d.branch_id) || 0,
        site_id: d.site_id == null ? null : Number(d.site_id) || 0,
        agency_id: d.agency_id == null ? null : Number(d.agency_id) || 0,
        is_shared: Number(d.is_shared) === 1 ? 1 : 0
    };
}

function typeLabel(type) {
    return (ALARM_TYPES[type] && ALARM_TYPES[type].label) || type || '';
}

/* ---------------- 阈值规则 ---------------- */

function specificity(r) {
    let s = 0;
    if (Number(r.branch_id) > 0) s += 1;
    if (Number(r.site_id) > 0) s += 2;
    if (Number(r.agency_id) > 0) s += 4;
    return s;
}

function mergeRule(base, row, source) {
    const out = Object.assign({}, base);
    if (row) {
        ['battery_low_pct', 'max_position_accuracy_m'].forEach((k) => {
            const v = numOrNull(row[k]);
            if (v != null) out[k] = v;
        });
        ['heartbeat_interval_sec', 'offline_tolerance_sec', 'position_timeout_sec'].forEach((k) => {
            const v = numOrNull(row[k]);
            if (v != null && v > 0) out[k] = Math.trunc(v);
        });
        out.rule_id = row.id == null ? null : Number(row.id);
        out.note = row.note || '';
    } else {
        out.rule_id = null;
    }
    out.source = source;
    return out;
}

async function effectiveRule(db, device) {
    const dev = normalizeDevice(device) || {};
    const cacheKey = [dev.device_no, dev.branch_id, dev.site_id, dev.agency_id].join('|');
    const cached = ruleCache.get(cacheKey);
    if (cached && Date.now() - cached.at < RULE_TTL_MS) return cached.value;
    let rows = [];
    try {
        const [list] = await db.query('SELECT * FROM device_alarm_rules WHERE enabled=1 ORDER BY id ASC');
        rows = list || [];
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
    const devRows = rows.filter((r) => txt(r.device_no, 100) === dev.device_no);
    let picked = null;
    let source = 'defaults';
    if (devRows.length) {
        picked = devRows.sort((a, b) => specificity(b) - specificity(a))[0];
        source = 'device_rule';
    } else {
        // 组织规则：分局必填，站点/单位可选；未填写的层级匹配该分局/站点下全部设备
        const orgRows = rows.filter((r) => !txt(r.device_no, 100)
            && Number(r.branch_id) > 0
            && Number(r.branch_id) === Number(dev.branch_id || 0)
            && (!Number(r.site_id) || Number(r.site_id) === Number(dev.site_id || 0))
            && (!Number(r.agency_id) || Number(r.agency_id) === Number(dev.agency_id || 0)));
        if (orgRows.length) {
            const score = (r) => (Number(r.site_id) ? 1 : 0) + (Number(r.agency_id) ? 2 : 0);
            picked = orgRows.sort((a, b) => score(b) - score(a))[0];
            source = 'org_rule';
        } else {
            const global = rows.find((r) => !txt(r.device_no, 100)
                && !Number(r.branch_id) && !Number(r.site_id) && !Number(r.agency_id));
            if (global) { picked = global; source = 'global_rule'; }
        }
    }
    const merged = mergeRule(DEFAULT_PARAMS, picked, source);
    ruleCache.set(cacheKey, { at: Date.now(), value: merged });
    if (ruleCache.size > 2000) {
        const cutoff = Date.now() - RULE_TTL_MS;
        for (const [k, v] of ruleCache) if (v.at < cutoff) ruleCache.delete(k);
    }
    return merged;
}

function clearRuleCache() {
    ruleCache.clear();
}

function mapRuleRow(r) {
    return {
        id: Number(r.id),
        branch_id: Number(r.branch_id) || 0,
        site_id: Number(r.site_id) || 0,
        agency_id: Number(r.agency_id) || 0,
        device_no: r.device_no || '',
        battery_low_pct: numOrNull(r.battery_low_pct),
        heartbeat_interval_sec: numOrNull(r.heartbeat_interval_sec),
        offline_tolerance_sec: numOrNull(r.offline_tolerance_sec),
        position_timeout_sec: numOrNull(r.position_timeout_sec),
        max_position_accuracy_m: numOrNull(r.max_position_accuracy_m),
        enabled: Number(r.enabled) === 1,
        note: r.note || '',
        updated_by: r.updated_by || '',
        updated_at: r.updated_at || null
    };
}

async function listRules(db, user) {
    const sc = permissions.allowedScopes(user, 'device.manage');
    const [rows] = await db.query('SELECT * FROM device_alarm_rules ORDER BY branch_id, site_id, agency_id, device_no');
    const visible = (rows || []).filter((r) => {
        if (sc && sc.all) return true;
        if (!Number(r.branch_id)) return false;
        return permissions.scopeAllows(sc, Number(r.branch_id), Number(r.site_id) || 0, Number(r.agency_id) || 0);
    }).map(mapRuleRow);
    const globalRow = (rows || []).find((r) => !Number(r.branch_id) && !Number(r.site_id) && !Number(r.agency_id) && !r.device_no);
    return {
        defaults: Object.assign({}, DEFAULT_PARAMS, { source: 'defaults' }),
        global: globalRow ? mapRuleRow(globalRow) : null,
        rules: visible,
        can_manage_all: !!(sc && sc.all)
    };
}

async function saveRule(db, user, body, actor, ctx) {
    const b = body || {};
    const branchId = Math.max(0, Math.trunc(Number(b.branch_id) || 0));
    const siteId = Math.max(0, Math.trunc(Number(b.site_id) || 0));
    const agencyId = Math.max(0, Math.trunc(Number(b.agency_id) || 0));
    const deviceNo = txt(b.device_no, 100);
    if ((siteId || agencyId) && !branchId) throw httpError(400, '选择站点或单位时必须选择分局');
    if (agencyId && !siteId) throw httpError(400, '选择单位时必须选择站点');
    if (!branchId && (siteId || agencyId)) throw httpError(400, '无效组织范围');
    if (deviceNo && !branchId) {
        // 设备级覆盖按设备所属组织归属；未指定组织时按设备档案补全
        const [dev] = await db.query('SELECT branch_id, site_id, agency_id FROM devices WHERE device_no=? LIMIT 1', [deviceNo]);
        if (!dev.length) throw httpError(404, '设备不存在');
        if (!branchId && dev[0].branch_id != null) {
            // 仅系统级管理员可配置归属不明的设备
            if (!scope.isSystemScope(permissions.allowedScopes(user, 'device.manage'))) {
                throw httpError(403, '仅系统级设备管理员可为该设备配置阈值');
            }
        }
    }
    const sc = permissions.allowedScopes(user, 'device.manage');
    const allowed = branchId
        ? permissions.hasPermissionIn(user, 'device.manage', branchId, agencyId, siteId)
        : scope.isSystemScope(sc);
    if (!allowed) throw httpError(403, '超出告警阈值配置组织范围');
    if (deviceNo && branchId) {
        const [dev] = await db.query(
            'SELECT device_no FROM devices WHERE device_no=? AND COALESCE(branch_id,0)=? AND COALESCE(site_id,0)=? AND COALESCE(agency_id,0)=? LIMIT 1',
            [deviceNo, branchId, siteId, agencyId]
        );
        if (!dev.length) throw httpError(400, '设备不属于所选组织范围');
    }
    const vals = {
        battery_low_pct: numOrNull(b.battery_low_pct),
        heartbeat_interval_sec: b.heartbeat_interval_sec == null || b.heartbeat_interval_sec === '' ? null : clampInt(b.heartbeat_interval_sec, 1, 86400),
        offline_tolerance_sec: b.offline_tolerance_sec == null || b.offline_tolerance_sec === '' ? null : clampInt(b.offline_tolerance_sec, 0, 86400),
        position_timeout_sec: b.position_timeout_sec == null || b.position_timeout_sec === '' ? null : clampInt(b.position_timeout_sec, 1, 86400),
        max_position_accuracy_m: numOrNull(b.max_position_accuracy_m)
    };
    if (vals.battery_low_pct != null && (vals.battery_low_pct < 0 || vals.battery_low_pct > 100)) throw httpError(400, '低电量阈值需在 0–100 之间');
    if (vals.max_position_accuracy_m != null && (vals.max_position_accuracy_m <= 0 || vals.max_position_accuracy_m > 100000)) throw httpError(400, '定位精度上限无效');
    if (b.heartbeat_interval_sec !== undefined && b.heartbeat_interval_sec !== '' && vals.heartbeat_interval_sec == null) throw httpError(400, '心跳周期无效');
    if (b.offline_tolerance_sec !== undefined && b.offline_tolerance_sec !== '' && vals.offline_tolerance_sec == null) throw httpError(400, '离线容忍时间无效');
    if (b.position_timeout_sec !== undefined && b.position_timeout_sec !== '' && vals.position_timeout_sec == null) throw httpError(400, '定位超时无效');
    const actorName = actor && actor.username ? txt(actor.username, 64) : null;
    const [beforeRows] = await db.query(
        'SELECT * FROM device_alarm_rules WHERE branch_id=? AND site_id=? AND agency_id=? AND device_no=? LIMIT 1',
        [branchId, siteId, agencyId, deviceNo]
    );
    const before = beforeRows[0] || null;
    if (b.enabled === false) {
        if (before) {
            await db.query('DELETE FROM device_alarm_rules WHERE id=?', [before.id]);
            await audit.writeAudit(db, {
                deviceNo: deviceNo || null, action: 'device.alarm_rule.deleted', actor,
                before: mapRuleRow(before), after: null, ctx
            });
        }
        clearRuleCache();
        return { deleted: !!before };
    }
    if (before) {
        await db.query(
            `UPDATE device_alarm_rules
                SET battery_low_pct=?, heartbeat_interval_sec=?, offline_tolerance_sec=?,
                    position_timeout_sec=?, max_position_accuracy_m=?, note=?, updated_by=?
              WHERE id=?`,
            [vals.battery_low_pct, vals.heartbeat_interval_sec, vals.offline_tolerance_sec,
                vals.position_timeout_sec, vals.max_position_accuracy_m, txt(b.note, 255) || before.note || null,
                actorName, before.id]
        );
    } else {
        await db.query(
            `INSERT INTO device_alarm_rules
                (branch_id, site_id, agency_id, device_no, battery_low_pct, heartbeat_interval_sec,
                 offline_tolerance_sec, position_timeout_sec, max_position_accuracy_m, enabled, note, updated_by)
             VALUES (?,?,?,?,?,?,?,?,?,1,?,?)`,
            [branchId, siteId, agencyId, deviceNo, vals.battery_low_pct, vals.heartbeat_interval_sec,
                vals.offline_tolerance_sec, vals.position_timeout_sec, vals.max_position_accuracy_m,
                txt(b.note, 255) || null, actorName]
        );
    }
    const [afterRows] = await db.query(
        'SELECT * FROM device_alarm_rules WHERE branch_id=? AND site_id=? AND agency_id=? AND device_no=? LIMIT 1',
        [branchId, siteId, agencyId, deviceNo]
    );
    await audit.writeAudit(db, {
        deviceNo: deviceNo || null, action: 'device.alarm_rule.saved', actor,
        before: before ? mapRuleRow(before) : null,
        after: afterRows[0] ? mapRuleRow(afterRows[0]) : null, ctx
    });
    clearRuleCache();
    return { rule: afterRows[0] ? mapRuleRow(afterRows[0]) : null };
}

/* ---------------- 告警业务对象 ---------------- */

function activeKeyOf(deviceNo, type) {
    return (String(type) + ':' + String(deviceNo)).slice(0, 191);
}

function mapAlarmRow(r) {
    if (!r) return null;
    return {
        id: Number(r.id),
        device_id: r.device_id == null ? null : Number(r.device_id),
        device_no: r.device_no,
        device_name: r.device_name || r.device_no,
        branch_id: r.branch_id == null ? null : Number(r.branch_id),
        site_id: r.site_id == null ? null : Number(r.site_id),
        agency_id: r.agency_id == null ? null : Number(r.agency_id),
        alarm_type: r.alarm_type,
        alarm_type_label: typeLabel(r.alarm_type),
        alarm_level: r.alarm_level,
        alarm_level_label: LEVEL_LABELS[r.alarm_level] || r.alarm_level,
        source: r.source,
        title: r.title,
        summary: r.summary || '',
        detail: parseJson(r.detail_json),
        raw_text: r.raw_text || '',
        status: r.status,
        status_label: STATUS_LABELS[r.status] || r.status,
        repeat_count: Number(r.repeat_count) || 1,
        first_at: r.first_at || null,
        last_at: r.last_at || null,
        recovered_at: r.recovered_at || null,
        acknowledged_at: r.acknowledged_at || null,
        acknowledged_by: r.acknowledged_by || null,
        closed_at: r.closed_at || null,
        closed_by: r.closed_by || null,
        close_note: r.close_note || null,
        event_id: r.event_id == null ? null : Number(r.event_id),
        gb_alarm_id: r.gb_alarm_id == null ? null : Number(r.gb_alarm_id),
        person_label: r.person_label || '',
        branch_name: r.branch_name || '',
        site_name: r.site_name || '',
        agency_name: r.agency_name || ''
    };
}

function getNotifier(db) {
    return require('./alarms').getNotifier(db);
}

async function notifyAlarm(db, alarm, device, action, extra) {
    try {
        const prefs = await notifyPrefs.get(db, device.device_no).catch(() => notifyPrefs.DEFAULTS);
        if (!notifyPrefs.allowed(prefs, alarm.alarm_type)) return;
        const notifier = getNotifier(db);
        const eventKey = action === 'recovered'
            ? 'device.alarm.recovered'
            : (String(alarm.alarm_type || '').indexOf('video_') === 0 || alarm.source === 'gb28181'
                ? 'video.alarm.triggered' : 'device.alarm.triggered');
        const title = action === 'recovered'
            ? ((device.name || device.device_no) + ' ' + typeLabel(alarm.alarm_type) + '已恢复')
            : alarm.title;
        const summary = action === 'recovered'
            ? ((device.name || device.device_no) + ' ' + typeLabel(alarm.alarm_type) + '已恢复')
            : alarm.title + '：' + (alarm.summary || '');
        // 接收人：系统管理员 + 在设备组织范围内具备 device.view 的账号（与既有设备报警通知口径一致）
        const [users] = await db.query('SELECT id, username, role FROM users WHERE disabled=0 LIMIT 1000');
        const targets = (users || []).filter((u) => (permissions.isSuperAdmin(u)
            || (device.branch_id && permissions.hasPermissionIn(
                u, 'device.view', Number(device.branch_id) || 0,
                Number(device.agency_id) || 0, Number(device.site_id) || 0
            )))).map((u) => Number(u.id));
        if (!targets.length) return;
        const severity = alarm.alarm_level === 'critical' ? 'critical' : 'warning';
        await notifier.publish({
            eventKey,
            module: eventKey === 'video.alarm.triggered' ? 'video' : 'device',
            summary,
            severity,
            level: alarm.alarm_level === 'critical' ? 'error' : 'warning',
            dedupeKey: 'device-alarm:' + alarm.id + ':' + (action === 'recovered' ? 'recovered' : 'triggered'),
            subjectType: 'device_alarm',
            subjectId: Number(alarm.id),
            org: device.branch_id ? {
                branchId: Number(device.branch_id) || 0,
                siteId: Number(device.site_id) || 0,
                agencyId: Number(device.agency_id) || 0
            } : undefined,
            targetUserIds: targets,
            skipScope: true,
            occurredAt: new Date(action === 'recovered' ? (alarm.recovered_at || Date.now()) : (alarm.last_at || Date.now())),
            permissionCode: 'device.view',
            payload: {
                message: summary,
                deviceNo: device.device_no,
                deviceName: device.name || device.device_no,
                alarmType: alarm.alarm_type,
                alarmTypeLabel: typeLabel(alarm.alarm_type),
                alarmLevel: alarm.alarm_level,
                status: action === 'recovered' ? 'recovered' : alarm.status,
                title: action === 'recovered' ? '设备告警已恢复' : '设备告警',
                triggerTime: alarm.first_at || alarm.last_at || null,
                recoveredAt: action === 'recovered' ? alarm.recovered_at || null : null,
                extra: extra || null
            }
        }, {});
    } catch (err) {
        console.warn('[device-alarm] notify:', err && err.message ? err.message : err);
    }
}

/**
 * 触发/更新活动告警。持续触发同一设备同一类型只更新原告警并累加次数。
 * 返回 { created, alarm }。
 */
async function raise(db, input) {
    const o = input || {};
    const device = normalizeDevice(o.device || o);
    if (!device) throw httpError(400, '缺少设备信息');
    const type = txt(o.alarm_type, 64);
    if (!ALARM_TYPES[type]) throw httpError(400, '未知告警类型');
    const level = LEVEL_LABELS[o.alarm_level] ? o.alarm_level : ALARM_TYPES[type].level;
    const source = txt(o.source || device.access_protocol || 'system', 16) || 'system';
    const label = typeLabel(type);
    const title = txt(o.title || ((device.name || device.device_no) + ' · ' + label), 255);
    const summary = txt(o.summary || label, 500);
    const detailJson = o.detail == null ? null : JSON.stringify(o.detail).slice(0, 65535);
    const rawText = txt(o.raw_text || o.rawText, 65535) || null;
    const activeKey = activeKeyOf(device.device_no, type);
    const occurredAt = o.occurred_at || o.occurredAt || null;
    const detail = detailJson ? parseJson(detailJson) : null;

    const [existing] = await db.query(
        'SELECT * FROM device_alarms WHERE active_dedupe=? LIMIT 1', [activeKey]
    );
    let alarmId = 0;
    let created = false;
    if (existing.length && ['active', 'acknowledged'].indexOf(existing[0].status) !== -1) {
        alarmId = Number(existing[0].id);
        await db.query(
            `UPDATE device_alarms
                SET device_name=?, branch_id=?, site_id=?, agency_id=?, alarm_level=?, source=?,
                    title=?, summary=?, detail_json=COALESCE(?, detail_json), raw_text=COALESCE(?, raw_text),
                    last_at=NOW(), repeat_count=repeat_count+1, updated_at=NOW()
              WHERE id=? AND status IN ('active','acknowledged')`,
            [device.name, device.branch_id, device.site_id, device.agency_id, level, source,
                title, summary, detailJson, rawText, alarmId]
        );
    } else {
        try {
            const [res] = await db.query(
                `INSERT INTO device_alarms
                    (device_id, device_no, device_name, branch_id, site_id, agency_id,
                     alarm_type, alarm_level, source, title, summary, detail_json, raw_text,
                     status, active_dedupe, repeat_count, first_at, last_at, event_id, gb_alarm_id)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,1,COALESCE(?,NOW()),COALESCE(?,NOW()),?,?)`,
                [device.id, device.device_no, device.name, device.branch_id, device.site_id, device.agency_id,
                    type, level, source, title, summary, detailJson, rawText,
                    activeKey, occurredAt, occurredAt, o.event_id == null ? null : Number(o.event_id),
                    o.gb_alarm_id == null ? null : Number(o.gb_alarm_id)]
            );
            alarmId = Number(res.insertId) || 0;
            created = alarmId > 0;
        } catch (err) {
            if (err && err.code === 'ER_DUP_ENTRY') {
                const [again] = await db.query('SELECT * FROM device_alarms WHERE active_dedupe=? LIMIT 1', [activeKey]);
                if (again.length) {
                    alarmId = Number(again[0].id);
                    await db.query(
                        `UPDATE device_alarms
                            SET last_at=NOW(), repeat_count=repeat_count+1, updated_at=NOW()
                          WHERE id=? AND status IN ('active','acknowledged')`, [alarmId]
                    );
                }
            } else {
                throw err;
            }
        }
    }
    const [rows] = await db.query('SELECT * FROM device_alarms WHERE id=? LIMIT 1', [alarmId]);
    const alarm = mapAlarmRow(rows[0] || { id: alarmId, device_no: device.device_no, device_name: device.name, alarm_type: type, alarm_level: level, source, title, summary, status: 'active' });
    if (created) {
        await audit.writeAudit(db, {
            deviceNo: device.device_no,
            action: 'device.alarm.triggered',
            actor: o.actor || null,
            before: null,
            after: {
                alarm_id: alarm.id, alarm_type: type, alarm_level: level, source,
                title, summary, gb_alarm_id: o.gb_alarm_id == null ? null : Number(o.gb_alarm_id),
                detail: o.detail || null
            },
            ctx: o.ctx || null
        }).catch(() => {});
        if (o.notify !== false) await notifyAlarm(db, alarm, device, 'triggered');
    }
    return { created, alarm };
}

/** 恢复指定设备的活动告警（支持单个或多个类型）；写入恢复时间/审计并发送恢复通知。 */
async function recover(db, deviceOrNo, types, options) {
    const opts = options || {};
    const device = normalizeDevice(typeof deviceOrNo === 'string' ? { device_no: deviceOrNo } : (deviceOrNo || { device_no: '' }));
    if (!device) return [];
    const list = Array.isArray(types) ? types : [types];
    const out = [];
    for (const rawType of list) {
        const type = txt(rawType, 64);
        if (!type) continue;
        const key = activeKeyOf(device.device_no, type);
        const [rows] = await db.query(
            "SELECT * FROM device_alarms WHERE active_dedupe=? AND status IN ('active','acknowledged') LIMIT 1", [key]
        );
        if (!rows.length) continue;
        const row = rows[0];
        await db.query(
            `UPDATE device_alarms
                SET status='recovered', recovered_at=NOW(), active_dedupe=NULL, updated_at=NOW()
              WHERE id=? AND status IN ('active','acknowledged')`,
            [row.id]
        );
        const [after] = await db.query('SELECT * FROM device_alarms WHERE id=? LIMIT 1', [row.id]);
        const alarm = mapAlarmRow(after[0] || row);
        await audit.writeAudit(db, {
            deviceNo: device.device_no,
            action: 'device.alarm.recovered',
            actor: opts.actor || null,
            before: { status: row.status, alarm_id: alarm.id, alarm_type: type },
            after: { status: 'recovered', alarm_id: alarm.id, reason: opts.reason || null, recovered_at: alarm.recovered_at },
            ctx: opts.ctx || null
        }).catch(() => {});
        const fullDevice = Object.assign({}, device, {
            name: alarm.device_name || device.name || device.device_no,
            branch_id: alarm.branch_id != null ? alarm.branch_id : device.branch_id,
            site_id: alarm.site_id != null ? alarm.site_id : device.site_id,
            agency_id: alarm.agency_id != null ? alarm.agency_id : device.agency_id
        });
        if (opts.notify !== false) await notifyAlarm(db, alarm, fullDevice, 'recovered', { reason: opts.reason || null });
        out.push(alarm);
    }
    return out;
}

async function ack(db, id, actor, ctx) {
    const [rows] = await db.query('SELECT * FROM device_alarms WHERE id=? LIMIT 1', [Number(id) || 0]);
    if (!rows.length) throw httpError(404, '告警不存在');
    const row = rows[0];
    if (row.status !== 'active') throw httpError(409, '仅活动告警可以确认');
    const who = actor && actor.username ? txt(actor.username, 64) : null;
    await db.query(
        "UPDATE device_alarms SET status='acknowledged', acknowledged_at=NOW(), acknowledged_by=?, updated_at=NOW() WHERE id=? AND status='active'",
        [who, row.id]
    );
    await audit.writeAudit(db, {
        deviceNo: row.device_no, action: 'device.alarm.acknowledged', actor,
        before: { status: row.status, alarm_id: row.id }, after: { status: 'acknowledged', alarm_id: row.id }, ctx
    });
    const [after] = await db.query('SELECT * FROM device_alarms WHERE id=?', [row.id]);
    return mapAlarmRow(after[0]);
}

async function close(db, id, actor, note, ctx) {
    const [rows] = await db.query('SELECT * FROM device_alarms WHERE id=? LIMIT 1', [Number(id) || 0]);
    if (!rows.length) throw httpError(404, '告警不存在');
    const row = rows[0];
    if (['active', 'acknowledged', 'recovered'].indexOf(row.status) === -1) throw httpError(409, '告警已关闭');
    const who = actor && actor.username ? txt(actor.username, 64) : null;
    await db.query(
        `UPDATE device_alarms
            SET status='closed', closed_at=NOW(), closed_by=?, close_note=?, active_dedupe=NULL, updated_at=NOW()
          WHERE id=? AND status IN ('active','acknowledged','recovered')`,
        [who, txt(note, 255) || null, row.id]
    );
    await audit.writeAudit(db, {
        deviceNo: row.device_no, action: 'device.alarm.closed', actor,
        before: { status: row.status, alarm_id: row.id, active_dedupe: row.active_dedupe },
        after: { status: 'closed', alarm_id: row.id, close_note: txt(note, 255) || null, closed_by: who }, ctx
    });
    const [after] = await db.query('SELECT * FROM device_alarms WHERE id=?', [row.id]);
    return mapAlarmRow(after[0]);
}

/* ---------------- 查询 ---------------- */

function visibilityClause(user) {
    const sc = permissions.allowedScopes(user, 'device.view');
    return scope.scopeClause(sc, 'a', {
        branch: 'COALESCE(a.branch_id, d.branch_id)',
        site: 'COALESCE(a.site_id, d.site_id)',
        agency: 'COALESCE(a.agency_id, d.agency_id)',
        shared: 'COALESCE(d.is_shared, 0)'
    });
}

const BASE_SELECT = `
    SELECT a.*,
           COALESCE(a.device_name, d.name, a.device_no) AS device_name,
           COALESCE(br.name, '') AS branch_name,
           COALESCE(si.name, '') AS site_name,
           COALESCE(ag.name, '') AS agency_name,
           COALESCE((SELECT b.subject_label FROM device_bindings b
                      WHERE b.device_id=a.device_no AND b.is_active=1 AND b.valid_to IS NULL
                        AND (b.valid_from IS NULL OR b.valid_from <= NOW())
                      ORDER BY b.id DESC LIMIT 1), '') AS person_label
      FROM device_alarms a
      LEFT JOIN devices d ON d.device_no=a.device_no
      LEFT JOIN branches br ON br.id=COALESCE(a.branch_id, d.branch_id)
      LEFT JOIN sites si ON si.id=COALESCE(a.site_id, d.site_id)
      LEFT JOIN agencies ag ON ag.id=COALESCE(a.agency_id, d.agency_id)
`;

function buildWhere(user, query) {
    const q = query || {};
    const sc = visibilityClause(user);
    const where = [sc.sql];
    const params = sc.params.slice();
    const status = txt(q.status, 16);
    if (status) {
        where.push('a.status=?');
        params.push(status);
    }
    const type = txt(q.alarm_type, 64);
    if (type) {
        where.push('a.alarm_type=?');
        params.push(type);
    }
    const level = txt(q.alarm_level || q.level, 16);
    if (level) {
        where.push('a.alarm_level=?');
        params.push(level);
    }
    const deviceNo = txt(q.device_no, 100);
    if (deviceNo) {
        where.push('a.device_no=?');
        params.push(deviceNo);
    }
    const branchId = Math.trunc(Number(q.branch_id) || 0);
    if (branchId) {
        where.push('COALESCE(a.branch_id, d.branch_id)=?');
        params.push(branchId);
    }
    const siteId = Math.trunc(Number(q.site_id) || 0);
    if (siteId) {
        where.push('COALESCE(a.site_id, d.site_id)=?');
        params.push(siteId);
    }
    const agencyId = Math.trunc(Number(q.agency_id) || 0);
    if (agencyId) {
        where.push('COALESCE(a.agency_id, d.agency_id)=?');
        params.push(agencyId);
    }
    const keyword = txt(q.keyword, 64);
    if (keyword) {
        where.push('(a.device_no LIKE ? OR a.device_name LIKE ? OR a.title LIKE ? OR a.summary LIKE ?)');
        const like = '%' + keyword + '%';
        params.push(like, like, like, like);
    }
    const from = txt(q.from, 32);
    if (from) { where.push('a.last_at >= ?'); params.push(from); }
    const to = txt(q.to, 32);
    if (to) { where.push('a.last_at <= ?'); params.push(to); }
    return { sql: where.join(' AND '), params, scopeSql: sc.sql, scopeParams: sc.params };
}

async function list(db, user, query) {
    const q = query || {};
    const w = buildWhere(user, q);
    const size = Math.max(1, Math.min(100, parseInt(q.size, 10) || 20));
    const page = Math.max(1, parseInt(q.page, 10) || 1);
    const [[count]] = await db.query(
        `SELECT COUNT(*) total FROM device_alarms a LEFT JOIN devices d ON d.device_no=a.device_no WHERE ${w.sql}`,
        w.params
    );
    const [rows] = await db.query(
        `${BASE_SELECT} WHERE ${w.sql} ORDER BY (a.status IN ('active','acknowledged')) DESC, a.last_at DESC, a.id DESC LIMIT ? OFFSET ?`,
        w.params.concat([size, (page - 1) * size])
    );
    const [statRows] = await db.query(
        `SELECT a.status, COUNT(*) n FROM device_alarms a LEFT JOIN devices d ON d.device_no=a.device_no
          WHERE ${w.scopeSql} GROUP BY a.status`,
        w.scopeParams
    );
    const summary = { active: 0, acknowledged: 0, recovered: 0, closed: 0 };
    (statRows || []).forEach((r) => {
        if (Object.prototype.hasOwnProperty.call(summary, r.status)) summary[r.status] = Number(r.n) || 0;
    });
    return { items: rows.map(mapAlarmRow), total: Number(count.total) || 0, page, size, summary };
}

async function getOne(db, user, id) {
    const sc = visibilityClause(user);
    const [rows] = await db.query(
        `${BASE_SELECT} WHERE a.id=? AND ${sc.sql} LIMIT 1`,
        [Number(id) || 0].concat(sc.params)
    );
    if (!rows.length) throw httpError(404, '告警不存在或不在可见范围内');
    const alarm = mapAlarmRow(rows[0]);
    alarm.audit = await alarmAudit(db, alarm.device_no, alarm.id);
    return alarm;
}

async function alarmAudit(db, deviceNo, alarmId) {
    try {
        const [rows] = await db.query(
            `SELECT id, action, actor_username, before_json, after_json, created_at
               FROM device_admin_logs
              WHERE device_id=? AND action LIKE 'device.alarm.%'
              ORDER BY id DESC LIMIT 80`,
            [deviceNo]
        );
        return (rows || []).map((r) => {
            const after = parseJson(r.after_json) || {};
            const before = parseJson(r.before_json) || {};
            return {
                id: Number(r.id), action: r.action, actor: r.actor_username || '',
                before, after, at: r.created_at,
                alarm_id: after.alarm_id != null ? Number(after.alarm_id) : (before.alarm_id != null ? Number(before.alarm_id) : null)
            };
        }).filter((x) => x.alarm_id == null || Number(alarmId) === x.alarm_id);
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return [];
        return [];
    }
}

/* ---------------- 消息语义分类与入库评估 ---------------- */

const RECOVERY_WORDS = /^(?:normal|ok|online|clear|cleared|resolved|recovered|recover|restored|restore|none|idle|false|0|正常|恢复|清除|解除|在线|已恢复)$/i;
const ALARM_WORDS = /^(?:alarm|alarming|alert|active|firing|triggered|trigger|fault|error|true|1|on|异常|报警|触发|故障)$/i;
const NEUTRAL_WORDS = /^(?:|none|null|na|n\/a|normal|ok|online|clear|cleared|resolved|recovered|idle|正常|无|在线)$/i;

function isRecoveryValue(v) {
    return RECOVERY_WORDS.test(String(v == null ? '' : v).trim());
}
function isAlarmValue(v) {
    return ALARM_WORDS.test(String(v == null ? '' : v).trim());
}
function isNeutralValue(v) {
    return NEUTRAL_WORDS.test(String(v == null ? '' : v).trim());
}

/** 复合值里的恢复语义（如 fault_recovered / alarm_cleared / 故障恢复） */
function isRecoverySemantic(v) {
    if (isRecoveryValue(v)) return true;
    const s = String(v == null ? '' : v).trim();
    return /(?:^|[_\-\s])(?:recover(?:ed|y)?|clear(?:ed)?|resolved|restored?)(?:$|[_\-\s])/i.test(s)
        || /(?:恢复|解除|清除|已消除)/.test(s);
}

/** 事件类型语义（厂商字段由模板映射为 event_type，不再在客户端硬编码） */
function eventTypeKey(v) {
    const s = String(v == null ? '' : v).trim().toLowerCase();
    if (!s) return '';
    if (/sos|emergency|panic|mayday|紧急|求救|一键报警/.test(s)) return 'sos';
    if (isRecoverySemantic(s) || /^(?:normal|ok|online|heartbeat|status|none|正常|在线)$/.test(s)) return 'normal';
    if (/battery|low_batt|lowpower|low_power|低电/.test(s)) return 'low_battery';
    if (/fault|error|malfunction|failure|故障|异常/.test(s)) return 'fault';
    return 'unknown';
}

function valuesOf(points) {
    const out = {};
    (Array.isArray(points) ? points : []).forEach((p) => {
        if (!p || !p.metric_code) return;
        if (out[p.metric_code] === undefined) {
            out[p.metric_code] = p.value_num != null ? p.value_num : p.value_text;
        }
    });
    return out;
}

async function recordUnmapped(db, device, values, capturedAt, rawText) {
    try {
        await audit.writeAudit(db, {
            deviceNo: device.device_no,
            action: 'device.alarm.unmapped',
            actor: null,
            before: null,
            after: {
                event_type: values.event_type == null ? null : String(values.event_type).slice(0, 64),
                alarm_status: values.alarm_status == null ? null : String(values.alarm_status).slice(0, 32),
                fault_code: values.fault_code == null ? null : String(values.fault_code).slice(0, 64),
                captured_at: capturedAt || null,
                note: '未识别的告警语义，仅记录待映射'
            },
            ctx: null
        });
    } catch (_) { /* 审计失败不阻断数据入库 */ }
}

async function triggerSos(db, device, values, capturedAt, opts, rule) {
    const o = opts || {};
    const eventApi = require('../../rms/lib/deviceAlarmEvents');
    const alarmPayload = {
        description: 'SOS 紧急报警',
        event_type: values.event_type == null ? 'sos' : String(values.event_type).slice(0, 64),
        alarm_status: values.alarm_status == null ? 'alarm' : String(values.alarm_status).slice(0, 32),
        alarm_time: capturedAt || null,
        latitude: o.latitude != null ? o.latitude : null,
        longitude: o.longitude != null ? o.longitude : null,
        battery_level: values.battery_level == null ? null : Number(values.battery_level),
        raw_text: o.rawText ? String(o.rawText).slice(0, 4096) : null
    };
    let result = null;
    try {
        result = await eventApi.handle(db, { trigger: 'mqtt_sos', device, alarm: alarmPayload });
    } catch (err) {
        console.warn('[device-alarm] SOS 调度事件创建失败:', err && err.message ? err.message : err);
    }
    try {
        await audit.writeAudit(db, {
            deviceNo: device.device_no,
            action: 'device.sos.received',
            actor: null,
            before: null,
            after: {
                source: o.source || 'mqtt',
                event_id: result && result.event_id ? Number(result.event_id) : null,
                duplicate: !!(result && result.duplicate),
                event_type: alarmPayload.event_type,
                captured_at: capturedAt || null,
                rule_source: rule ? rule.source : null
            },
            ctx: null
        });
    } catch (_) { /* ignore */ }
    return result;
}

/**
 * 标准化数据入库后的告警评估：
 *  - 任意有效消息恢复该设备的「离线」告警；
 *  - SOS → 调度事件（不写设备告警、不按低电量/故障处理）；
 *  - 低电量、普通设备故障、未识别待映射；
 *  - 定位异常（无效坐标/精度）由 evaluatePositions 处理。
 */
async function evaluateIngest(db, deviceRow, points, capturedAt, options) {
    const device = normalizeDevice(deviceRow);
    if (!db || !device || !Array.isArray(points) || !points.length) return;
    const opts = options || {};
    const source = txt(opts.source || 'mqtt', 16);
    const values = valuesOf(points);
    const rule = await effectiveRule(db, device);

    // 已收到有效消息 → 恢复离线告警（不重复通知：仅存在活动离线告警时动作）
    await recover(db, device, ['offline'], { reason: 'message_received', notify: true }).catch(() => {});

    const eventType = values.event_type == null ? '' : String(values.event_type);
    const alarmStatus = values.alarm_status == null ? '' : String(values.alarm_status);
    const deviceStatus = values.device_status == null ? '' : String(values.device_status);
    const faultCode = values.fault_code == null ? '' : String(values.fault_code);
    const kind = eventTypeKey(eventType);
    const eventRecovery = isRecoverySemantic(eventType);
    const recoverySignal = isRecoveryValue(alarmStatus) || isRecoveryValue(deviceStatus) || eventRecovery;
    const activeSignal = isAlarmValue(alarmStatus) || isAlarmValue(deviceStatus);

    if (kind === 'sos') {
        if (isRecoveryValue(alarmStatus) || eventRecovery) return;
        await triggerSos(db, device, values, capturedAt, Object.assign({}, opts, { rawText: opts.rawText }), rule);
        return;
    }

    const rawText = opts.rawText ? String(opts.rawText).slice(0, 4096) : null;
    const occurredAt = capturedAt || null;

    // 低电量
    const battery = numOrNull(values.battery_level);
    if (battery != null) {
        if (battery <= Number(rule.battery_low_pct)) {
            await raise(db, {
                device, alarm_type: 'low_battery', source,
                title: (device.name || device.device_no) + ' 低电量（' + battery + '%）',
                summary: '电量 ' + battery + '% 低于阈值 ' + Number(rule.battery_low_pct) + '%（规则来源：' + rule.source + '）',
                detail: {
                    battery, threshold: Number(rule.battery_low_pct), rule_source: rule.source,
                    rule_id: rule.rule_id, received_at: new Date().toISOString(), captured_at: occurredAt
                },
                raw_text: rawText, occurred_at: occurredAt
            }).catch((err) => console.warn('[device-alarm] low_battery:', err && err.message ? err.message : err));
        } else {
            await recover(db, device, ['low_battery'], { reason: 'battery_recovered' }).catch(() => {});
        }
    } else if (kind === 'low_battery') {
        if (recoverySignal) await recover(db, device, ['low_battery'], { reason: 'signal_recovered' }).catch(() => {});
        else if (activeSignal || isAlarmValue(eventType)) {
            await raise(db, {
                device, alarm_type: 'low_battery', source,
                title: (device.name || device.device_no) + ' 低电量',
                summary: '设备上报低电量事件（阈值 ' + Number(rule.battery_low_pct) + '%，来源 ' + rule.source + '）',
                detail: { threshold: Number(rule.battery_low_pct), rule_source: rule.source, rule_id: rule.rule_id, event_type: eventType },
                raw_text: rawText, occurred_at: occurredAt
            }).catch(() => {});
        }
    } else if (recoverySignal && /battery|电源|电量/i.test(eventType)) {
        await recover(db, device, ['low_battery'], { reason: 'battery_recovered' }).catch(() => {});
    }

    // 普通设备故障（故障码 / 设备状态 / event_type=fault）
    const faultEvidence = (faultCode && !isNeutralValue(faultCode))
        || eventTypeKey(deviceStatus) === 'fault'
        || (kind === 'fault' && !recoverySignal);
    const hasFaultContext = values.fault_code !== undefined || values.device_status !== undefined
        || values.event_type !== undefined || values.alarm_status !== undefined;
    if (faultEvidence) {
        await raise(db, {
            device, alarm_type: 'device_fault', source,
            title: (device.name || device.device_no) + ' 设备故障',
            summary: '故障代码 ' + (faultCode || eventType || deviceStatus || '未知') + '（事件类型 ' + (eventType || '—') + '）',
            detail: {
                fault_code: faultCode || null, event_type: eventType || null,
                alarm_status: alarmStatus || null, device_status: deviceStatus || null,
                captured_at: occurredAt
            },
            raw_text: rawText, occurred_at: occurredAt
        }).catch((err) => console.warn('[device-alarm] device_fault:', err && err.message ? err.message : err));
    } else if (hasFaultContext && (recoverySignal || (kind === 'normal' && !activeSignal) || isRecoveryValue(faultCode) || isNeutralValue(faultCode))) {
        await recover(db, device, ['device_fault'], { reason: 'fault_recovered' }).catch(() => {});
    }

    // 未识别告警语义：仅安全记录，待映射，不猜测业务类型
    if (kind === 'unknown' && alarmStatus && !isRecoveryValue(alarmStatus)) {
        await recordUnmapped(db, device, values, occurredAt, rawText);
    }
}

/** 定位异常评估（由 ingestMessage 在位置入库后调用） */
async function evaluatePositions(db, deviceRow, points, positionResults, options) {
    const device = normalizeDevice(deviceRow);
    if (!db || !device || !Array.isArray(points)) return;
    const positionCapable = device.device_type === 'gps' || device.device_type === 'bodycam';
    if (!positionCapable) return;
    const opts = options || {};
    const source = txt(opts.source || 'mqtt', 16);
    const values = valuesOf(points);
    const hasCoordAttempt = values.latitude !== undefined || values.longitude !== undefined;
    if (!hasCoordAttempt) return;
    const rule = await effectiveRule(db, device);
    const results = Array.isArray(positionResults) ? positionResults : [];
    const invalid = results.find((r) => r && r.saved === false && (r.invalidated === true || r.valid === false));
    const saved = results.find((r) => r && r.saved === true);
    const occurredAt = opts.capturedAt || null;
    const rawText = opts.rawText ? String(opts.rawText).slice(0, 4096) : null;
    const lat = numOrNull(values.latitude);
    const lon = numOrNull(values.longitude);
    if (invalid) {
        await raise(db, {
            device, alarm_type: 'position_invalid', source,
            title: (device.name || device.device_no) + ' 定位异常',
            summary: '上报坐标无效（' + (lat == null ? '—' : lat) + ', ' + (lon == null ? '—' : lon) + '），原因 ' + (invalid.reason || 'invalid'),
            detail: { latitude: lat, longitude: lon, reason: invalid.reason || 'invalid', captured_at: occurredAt },
            raw_text: rawText, occurred_at: occurredAt
        }).catch(() => {});
    }
    if (saved) {
        await recover(db, device, ['position_invalid'], { reason: 'valid_position' }).catch(() => {});
        const accuracy = numOrNull(values.accuracy);
        if (accuracy != null) {
            if (accuracy > Number(rule.max_position_accuracy_m)) {
                await raise(db, {
                    device, alarm_type: 'position_accuracy', source,
                    title: (device.name || device.device_no) + ' 定位精度异常',
                    summary: '定位精度 ±' + accuracy + 'm 超过上限 ' + Number(rule.max_position_accuracy_m) + 'm（来源 ' + rule.source + '）',
                    detail: { accuracy, max_position_accuracy_m: Number(rule.max_position_accuracy_m), rule_source: rule.source, captured_at: occurredAt },
                    raw_text: rawText, occurred_at: occurredAt
                }).catch(() => {});
            } else {
                await recover(db, device, ['position_accuracy'], { reason: 'accuracy_recovered' }).catch(() => {});
            }
        }
        // 有效位置到达即恢复定位超时
        await recover(db, device, ['position_stale'], { reason: 'valid_position' }).catch(() => {});
    }
}

/** 供离线/定位超时巡检调用：设备仍在线/未离线时评估定位超时，离线时跳过并恢复定位超时 */
async function evaluatePositionTimeout(db, device, lastValidPositionAt, online, rule) {
    if (!device) return;
    const positionCapable = device.device_type === 'gps' || device.device_type === 'bodycam';
    if (!positionCapable) return;
    if (!online) {
        // 设备离线期间由离线告警承载，不重复产生定位超时
        await recover(db, device, ['position_stale'], { reason: 'device_offline' }).catch(() => {});
        return;
    }
    let ts = NaN;
    if (lastValidPositionAt instanceof Date) ts = lastValidPositionAt.getTime();
    else if (lastValidPositionAt != null && lastValidPositionAt !== '') ts = Date.parse(String(lastValidPositionAt).replace(' ', 'T'));
    if (!Number.isFinite(ts)) return;
    const timeoutMs = Number(rule.position_timeout_sec) * 1000;
    if (Date.now() - ts > timeoutMs) {
        await raise(db, {
            device, alarm_type: 'position_stale', source: device.access_protocol || 'system',
            title: (device.name || device.device_no) + ' 定位超时',
            summary: '超过 ' + Number(rule.position_timeout_sec) + ' 秒未收到有效定位（规则来源：' + rule.source + '）',
            detail: {
                last_valid_position_at: lastValidPositionAt,
                position_timeout_sec: Number(rule.position_timeout_sec),
                rule_source: rule.source, rule_id: rule.rule_id
            }
        }).catch(() => {});
    } else {
        await recover(db, device, ['position_stale'], { reason: 'position_fresh' }).catch(() => {});
    }
}

async function orgOptions(db, user) {
    const sc = permissions.allowedScopes(user, 'device.view');
    const [brs] = await db.query('SELECT id, name FROM branches ORDER BY sort_order, id');
    const [sites] = await db.query('SELECT id, name, branch_id FROM sites ORDER BY id');
    const [agencies] = await db.query(
        `SELECT a.id, a.name, a.site_id, s.branch_id
           FROM agencies a LEFT JOIN sites s ON s.id=a.site_id
          ORDER BY a.id`);
    const branches = (brs || []).filter((b) => sc && sc.all ? true : sc.branches.has(Number(b.id)));
    const visibleBranches = new Set(branches.map((b) => Number(b.id)));
    const siteList = [];
    const agencyList = [];
    (sites || []).forEach((s) => {
        const b = sc && sc.branches.get(Number(s.branch_id));
        if (!b) return;
        if (!b.all && !b.sites.has(Number(s.id))) return;
        siteList.push({ id: Number(s.id), name: s.name, branch_id: Number(s.branch_id) });
    });
    (agencies || []).forEach((a) => {
        const b = sc && sc.branches.get(Number(a.branch_id));
        if (!b) return;
        let allowed = !!b.all || b.agencies.has(Number(a.id));
        if (!allowed) {
            const s = b.sites.get(Number(a.site_id));
            if (s && (s.all || s.agencies.has(Number(a.id)))) allowed = true;
        }
        if (allowed) agencyList.push({ id: Number(a.id), name: a.name, site_id: Number(a.site_id), branch_id: Number(a.branch_id) });
    });
    return {
        branches, sites: siteList, agencies: agencyList,
        all: !!(sc && sc.all), visible_branches: Array.from(visibleBranches)
    };
}

module.exports = {
    ALARM_TYPES,
    LEVEL_LABELS,
    STATUS_LABELS,
    DEFAULT_PARAMS,
    eventTypeKey,
    isRecoveryValue,
    isAlarmValue,
    isNeutralValue,
    effectiveRule,
    clearRuleCache,
    listRules,
    saveRule,
    raise,
    recover,
    ack,
    close,
    list,
    getOne,
    orgOptions,
    evaluateIngest,
    evaluatePositions,
    evaluatePositionTimeout,
    notifyAlarm,
    typeLabel,
    activeKeyOf
};
