/**
 * WBGT 环境监测数据：从统一标准化库 device_data_points 读取 RS232/设备 WBGT 指标，
 * 复用现有 WBGT 页面与通知/权限体系，不新建第二套环境监测或报警中心。
 */
'use strict';

const { getCorePool } = require('../../_shared/db');
const permissions = require('../../_shared/permissions');
const wbgtRisk = require('../../device/lib/wbgtRisk');
const audit = require('../../device/lib/audit');

const METRIC_CODES = [
    'wbgt', 'temperature', 'humidity', 'pressure',
    'black_globe_temperature', 'natural_wet_bulb_temperature', 'dry_bulb_temperature',
    'wind_speed', 'wind_direction', 'rainfall', 'illumination', 'air_quality',
    'heat_stress_level', 'sensor_status', 'measurement_timestamp',
    'latitude', 'longitude', 'altitude'
];
const KEY_MAP = {
    wbgt: 'wbgt',
    temperature: 'ta',
    humidity: 'rh',
    pressure: 'pressure',
    black_globe_temperature: 'tg',
    natural_wet_bulb_temperature: 'tnw',
    dry_bulb_temperature: 'tdb',
    wind_speed: 'ws',
    wind_direction: 'wd',
    rainfall: 'rainfall',
    illumination: 'illumination',
    air_quality: 'air_quality',
    heat_stress_level: 'heat_stress_level',
    sensor_status: 'sensor_status',
    measurement_timestamp: 'measurement_timestamp'
};

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

function trimStr(v, max) {
    const s = String(v == null ? '' : v).trim();
    return s ? s.slice(0, max) : '';
}

function placeholders(n) {
    return new Array(n).fill('?').join(',');
}

function deviceAllowed(user, device) {
    if (!user || !device) return false;
    const sc = permissions.allowedScopes(user, 'wbgt.view');
    if (sc && sc.all) return true;
    if (device.branch_id == null) return false;
    return permissions.hasPermissionIn(
        user, 'wbgt.view',
        Number(device.branch_id) || 0,
        Number(device.agency_id) || 0,
        Number(device.site_id) || 0
    );
}

function mapPoint(r) {
    return {
        metric_code: r.metric_code,
        value_num: r.value_num == null ? null : Number(r.value_num),
        value_text: r.value_text == null ? null : String(r.value_text),
        unit: r.unit || null,
        captured_at: r.captured_at,
        captured_at_source: r.captured_at_source || 'received',
        source: r.source || ''
    };
}

function latestOf(rows) {
    const out = {};
    const raw = {};
    rows.forEach((r) => {
        if (out[r.metric_code] !== undefined) return;
        const pt = mapPoint(r);
        out[r.metric_code] = pt;
        raw[r.metric_code] = pt.value_num != null ? pt.value_num : pt.value_text;
    });
    return { metrics: out, raw };
}

async function riskForDevice(device, raw) {
    if (raw.sensor_status != null && /error|fault|invalid|fail|异常|故障|错误|失效/i.test(String(raw.sensor_status))) {
        return null;
    }
    const wbgtVal = raw.wbgt != null ? Number(raw.wbgt) : null;
    if (wbgtVal == null || !Number.isFinite(wbgtVal)) return null;
    const rule = await wbgtRisk.findRule(getCorePool(), device, {});
    if (!rule) return null;
    const level = wbgtRisk.riskLevelOf(wbgtVal, rule);
    return {
        level,
        label: wbgtRisk.LABELS[level],
        rule_id: rule.id,
        rule_source: rule.source,
        thresholds: {
            low_max: rule.low_max, medium_max: rule.medium_max,
            high_max: rule.high_max, very_high_max: rule.very_high_max
        }
    };
}

async function listDevices(user) {
    const db = getCorePool();
    const [devices] = await db.query(
        `SELECT d.id, d.device_no, d.name, d.device_type, d.status, d.access_protocol,
                d.branch_id, d.site_id, d.agency_id
           FROM devices d
          WHERE d.status<>'retired'
            AND EXISTS (
              SELECT 1 FROM device_data_points dp
               WHERE dp.device_no=d.device_no AND dp.metric_code IN (${placeholders(METRIC_CODES.length)})
            )
          ORDER BY d.device_no`,
        METRIC_CODES
    );
    const items = [];
    for (const dev of devices) {
        if (!deviceAllowed(user, dev)) continue;
        const [points] = await db.query(
            `SELECT metric_code, value_num, value_text, unit, captured_at, captured_at_source, source
               FROM device_data_points
              WHERE device_no=? AND metric_code IN (${placeholders(METRIC_CODES.length)})
              ORDER BY captured_at DESC, id DESC LIMIT 60`,
            [dev.device_no].concat(METRIC_CODES)
        );
        const latest = latestOf(points);
        const risk = await riskForDevice(dev, latest.raw);
        const wbgtPt = latest.metrics.wbgt || latest.metrics.temperature || null;
        items.push({
            device_no: dev.device_no,
            name: dev.name || dev.device_no,
            device_type: dev.device_type || '',
            access_protocol: dev.access_protocol || '',
            device_status: dev.status || '',
            branch_id: dev.branch_id == null ? null : Number(dev.branch_id),
            site_id: dev.site_id == null ? null : Number(dev.site_id),
            agency_id: dev.agency_id == null ? null : Number(dev.agency_id),
            last_captured_at: wbgtPt ? wbgtPt.captured_at : null,
            latest: latest.metrics,
            risk
        });
    }
    return { items };
}

async function findDevice(db, deviceNo) {
    const [rows] = await db.query(
        `SELECT id, device_no, name, device_type, status, access_protocol, branch_id, site_id, agency_id
           FROM devices WHERE device_no=? LIMIT 1`,
        [trimStr(deviceNo, 100)]
    );
    return rows[0] || null;
}

async function deviceLatest(user, deviceNo) {
    const db = getCorePool();
    const device = await findDevice(db, deviceNo);
    if (!device) throw httpError(404, '设备不存在');
    if (!deviceAllowed(user, device)) throw httpError(403, '无权查看该设备环境监测数据');
    const [points] = await db.query(
        `SELECT metric_code, value_num, value_text, unit, captured_at, captured_at_source, source
           FROM device_data_points
          WHERE device_no=? AND metric_code IN (${placeholders(METRIC_CODES.length)})
          ORDER BY captured_at DESC, id DESC LIMIT 80`,
        [device.device_no].concat(METRIC_CODES)
    );
    const latest = latestOf(points);
    const risk = await riskForDevice(device, latest.raw);
    const wbgtPt = latest.metrics.wbgt || null;
    return {
        device_no: device.device_no,
        name: device.name || device.device_no,
        device_status: device.status || '',
        last_captured_at: wbgtPt ? wbgtPt.captured_at : null,
        latest: latest.metrics,
        risk
    };
}

async function deviceHistory(user, deviceNo, query) {
    const db = getCorePool();
    const device = await findDevice(db, deviceNo);
    if (!device) throw httpError(404, '设备不存在');
    if (!deviceAllowed(user, device)) throw httpError(403, '无权查看该设备环境监测数据');
    const q = query || {};
    const hoursRaw = Number(q.hours || 12);
    const hours = Number.isFinite(hoursRaw) ? Math.min(Math.max(Math.trunc(hoursRaw), 1), 168) : 12;
    const limit = Math.min(Math.max(Number(q.limit) || 2000, 1), 5000);
    const codes = METRIC_CODES;
    const [rows] = await db.query(
        `SELECT metric_code, value_num, value_text, unit, captured_at, captured_at_source, source
           FROM device_data_points
          WHERE device_no=? AND metric_code IN (${placeholders(codes.length)})
            AND captured_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
          ORDER BY captured_at ASC, id ASC
          LIMIT ?`,
        [device.device_no].concat(codes, [hours, limit])
    );
    const groups = new Map();
    rows.forEach((r) => {
        const key = String(r.captured_at);
        if (!groups.has(key)) {
            groups.set(key, { created_at: r.captured_at, captured_at: r.captured_at, metrics: {}, values: {} });
        }
        const g = groups.get(key);
        if (g.metrics[r.metric_code] !== undefined) return;
        const pt = mapPoint(r);
        g.metrics[r.metric_code] = pt;
        const alias = KEY_MAP[r.metric_code] || r.metric_code;
        g[alias] = pt.value_num != null ? pt.value_num : pt.value_text;
        g.values[r.metric_code] = pt.value_num != null ? pt.value_num : pt.value_text;
    });
    return {
        device_no: device.device_no,
        name: device.name || device.device_no,
        hours,
        items: Array.from(groups.values())
    };
}

/* ---------------- 热应激风险规则 ---------------- */

function mapRule(r) {
    return {
        id: Number(r.id),
        branch_id: Number(r.branch_id) || 0,
        site_id: Number(r.site_id) || 0,
        agency_id: Number(r.agency_id) || 0,
        scene: r.scene || '',
        job_type: r.job_type || '',
        low_max: Number(r.low_max),
        medium_max: Number(r.medium_max),
        high_max: Number(r.high_max),
        very_high_max: Number(r.very_high_max),
        enabled: Number(r.enabled) === 1,
        note: r.note || '',
        created_by: r.created_by || '',
        updated_by: r.updated_by || '',
        created_at: r.created_at || null,
        updated_at: r.updated_at || null
    };
}

function ruleInScope(user, rule) {
    if (!rule) return false;
    if (permissions.isSuperAdmin(user)) return true;
    const sc = permissions.allowedScopes(user, 'wbgt.view');
    if (sc && sc.all) return true;
    if (!Number(rule.branch_id)) return true; // 全局规则可见
    return permissions.hasPermissionIn(
        user, 'wbgt.view', Number(rule.branch_id) || 0,
        Number(rule.agency_id) || 0, Number(rule.site_id) || 0
    );
}

async function listRules(user) {
    const db = getCorePool();
    let rows = [];
    try {
        const [list] = await db.query('SELECT * FROM wbgt_risk_rules ORDER BY branch_id, site_id, agency_id, id');
        rows = list || [];
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') throw httpError(503, '热应激规则表尚未迁移，请先执行迁移 82');
        throw err;
    }
    return rows.filter((r) => ruleInScope(user, r)).map(mapRule);
}

async function validateRuleInput(db, body, existing) {
    const b = body || {};
    const pick = (k, d) => (Object.prototype.hasOwnProperty.call(b, k) && b[k] !== undefined ? b[k] : d);
    const branchId = Math.trunc(Number(pick('branch_id', existing ? existing.branch_id : 0)) || 0);
    const siteId = Math.trunc(Number(pick('site_id', existing ? existing.site_id : 0)) || 0);
    const agencyId = Math.trunc(Number(pick('agency_id', existing ? existing.agency_id : 0)) || 0);
    if (branchId < 0 || siteId < 0 || agencyId < 0) throw httpError(400, '组织范围无效');
    if ((siteId || agencyId) && !branchId) throw httpError(400, '选择站点或单位时必须选择分局');
    if (agencyId && !siteId) throw httpError(400, '选择单位时必须选择站点');
    if (branchId) {
        const [br] = await db.query('SELECT id FROM branches WHERE id=? LIMIT 1', [branchId]);
        if (!br.length) throw httpError(400, '分局不存在');
        if (siteId) {
            const [si] = await db.query('SELECT id FROM sites WHERE id=? AND branch_id=? LIMIT 1', [siteId, branchId]);
            if (!si.length) throw httpError(400, '站点不属于该分局');
        }
        if (agencyId) {
            const [ag] = await db.query('SELECT id FROM agencies WHERE id=? AND site_id=? LIMIT 1', [agencyId, siteId]);
            if (!ag.length) throw httpError(400, '单位不属于该站点');
        }
    }
    const thresholds = ['low_max', 'medium_max', 'high_max', 'very_high_max'].map((k) => Number(pick(k, existing ? existing[k] : 0)));
    if (thresholds.some((v) => !Number.isFinite(v) || v < -50 || v > 100)) {
        throw httpError(400, 'WBGT 阈值必须是 -50~100 的有限数值');
    }
    if (!(thresholds[0] < thresholds[1] && thresholds[1] < thresholds[2] && thresholds[2] < thresholds[3])) {
        throw httpError(400, 'WBGT 阈值必须严格递增（低<中<高<极高）');
    }
    const scene = trimStr(pick('scene', existing ? existing.scene : ''), 64);
    const jobType = trimStr(pick('job_type', existing ? existing.job_type : ''), 64);
    const note = trimStr(pick('note', existing ? existing.note : ''), 255);
    const enabledRaw = pick('enabled', existing ? (Number(existing.enabled) === 1) : true);
    const enabled = enabledRaw === true || enabledRaw === 1 || enabledRaw === '1' || enabledRaw === 'true';
    return {
        branch_id: branchId, site_id: siteId, agency_id: agencyId,
        scene, job_type: jobType,
        low_max: thresholds[0], medium_max: thresholds[1],
        high_max: thresholds[2], very_high_max: thresholds[3],
        enabled: enabled ? 1 : 0, note: note || null
    };
}

async function writeRuleAudit(db, action, user, before, after, ctx) {
    try {
        await audit.writeAudit(db, {
            deviceNo: 'wbgt:risk-rule',
            action,
            actor: user || null,
            before,
            after,
            ctx: ctx || null
        });
    } catch (_) { /* ignore */ }
}

async function createRule(user, body, ctx) {
    const db = getCorePool();
    const data = await validateRuleInput(db, body, null);
    const actor = user && user.username ? String(user.username).slice(0, 64) : null;
    const [res] = await db.query(
        `INSERT INTO wbgt_risk_rules
            (branch_id, site_id, agency_id, scene, job_type,
             low_max, medium_max, high_max, very_high_max, enabled, note, created_by, updated_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [data.branch_id, data.site_id, data.agency_id, data.scene, data.job_type,
            data.low_max, data.medium_max, data.high_max, data.very_high_max,
            data.enabled, data.note, actor, actor]
    );
    await writeRuleAudit(db, 'wbgt.risk_rule.create', user, null, Object.assign({ id: Number(res.insertId) }, data), ctx);
    const [rows] = await db.query('SELECT * FROM wbgt_risk_rules WHERE id=? LIMIT 1', [Number(res.insertId)]);
    return mapRule(rows[0]);
}

async function updateRule(user, id, body, ctx) {
    const db = getCorePool();
    const [rows] = await db.query('SELECT * FROM wbgt_risk_rules WHERE id=? LIMIT 1', [Number(id) || 0]);
    if (!rows.length) throw httpError(404, '热应激规则不存在');
    const existing = rows[0];
    const data = await validateRuleInput(db, body, existing);
    const actor = user && user.username ? String(user.username).slice(0, 64) : null;
    await db.query(
        `UPDATE wbgt_risk_rules
            SET branch_id=?, site_id=?, agency_id=?, scene=?, job_type=?,
                low_max=?, medium_max=?, high_max=?, very_high_max=?,
                enabled=?, note=?, updated_by=?
          WHERE id=?`,
        [data.branch_id, data.site_id, data.agency_id, data.scene, data.job_type,
            data.low_max, data.medium_max, data.high_max, data.very_high_max,
            data.enabled, data.note, actor, Number(existing.id)]
    );
    await writeRuleAudit(db, 'wbgt.risk_rule.update', user, mapRule(existing), Object.assign({ id: Number(existing.id) }, data), ctx);
    const [newRows] = await db.query('SELECT * FROM wbgt_risk_rules WHERE id=? LIMIT 1', [Number(existing.id)]);
    return mapRule(newRows[0]);
}

async function deleteRule(user, id, ctx) {
    const db = getCorePool();
    const [rows] = await db.query('SELECT * FROM wbgt_risk_rules WHERE id=? LIMIT 1', [Number(id) || 0]);
    if (!rows.length) throw httpError(404, '热应激规则不存在');
    await db.query('DELETE FROM wbgt_risk_rules WHERE id=?', [Number(id)]);
    await writeRuleAudit(db, 'wbgt.risk_rule.delete', user, mapRule(rows[0]), null, ctx);
    return { id: Number(id), deleted: true };
}

module.exports = {
    METRIC_CODES,
    KEY_MAP,
    deviceAllowed,
    listDevices,
    deviceLatest,
    deviceHistory,
    listRules,
    createRule,
    updateRule,
    deleteRule,
    riskForDevice
};
