/**
 * WBGT 热应激风险阈值评估（RS232/其他接入的标准化指标触发）。
 *
 * - 规则按组织（分局/站点/单位）+ 场景 + 作业类型配置，未配置时回落系统设置 wbgt 全局阈值；
 * - 仅依据规则阈值把 WBGT 映射为环境热应激等级，不做个人医学结论；
 * - 传感器状态异常或测量条件不明时跳过，不伪造风险；
 * - 达到高风险及以上时通过既有通知引擎（device.wbgt.risk.triggered，站内规则由迁移 82 播种）发送，
 *   并写 device_admin_logs 审计；同一设备同等级 10 分钟内节流。
 */
'use strict';

const audit = require('./audit');

const LEVELS = ['low', 'medium', 'high', 'very_high', 'extreme'];
const LABELS = {
    low: '低风险', medium: '中等风险', high: '高风险', very_high: '极高风险', extreme: '极端风险'
};
const ALERT_FROM = new Set(['high', 'very_high', 'extreme']);
const THROTTLE_MS = 10 * 60 * 1000;
const alertMem = new Map();

function clampText(v, max) {
    return String(v == null ? '' : v).trim().slice(0, max);
}

function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function validThresholds(r) {
    const vals = [num(r.low_max), num(r.medium_max), num(r.high_max), num(r.very_high_max)];
    if (vals.some((v) => v == null)) return false;
    return vals[0] < vals[1] && vals[1] < vals[2] && vals[2] < vals[3];
}

function riskLevelOf(wbgt, rule) {
    if (wbgt < Number(rule.low_max)) return 'low';
    if (wbgt < Number(rule.medium_max)) return 'medium';
    if (wbgt < Number(rule.high_max)) return 'high';
    if (wbgt < Number(rule.very_high_max)) return 'very_high';
    return 'extreme';
}

function ruleSpecificity(rule) {
    let score = 0;
    if (Number(rule.branch_id) > 0) score += 1;
    if (Number(rule.site_id) > 0) score += 2;
    if (Number(rule.agency_id) > 0) score += 4;
    if (rule.scene) score += 8;
    if (rule.job_type) score += 16;
    return score;
}

function ruleMatches(rule, device, ctx) {
    const branch = Number(device && device.branch_id) || 0;
    const site = Number(device && device.site_id) || 0;
    const agency = Number(device && device.agency_id) || 0;
    const rb = Number(rule.branch_id) || 0;
    const rs = Number(rule.site_id) || 0;
    const ra = Number(rule.agency_id) || 0;
    if (rb && rb !== branch) return false;
    if (rs && rs !== site) return false;
    if (ra && ra !== agency) return false;
    if (rule.scene && String(rule.scene) !== String((ctx && ctx.scene) || '')) return false;
    if (rule.job_type && String(rule.job_type) !== String((ctx && ctx.jobType) || '')) return false;
    return true;
}

async function findRule(db, device, ctx) {
    let rows = [];
    try {
        const [list] = await db.query('SELECT * FROM wbgt_risk_rules WHERE enabled=1');
        rows = list || [];
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
    const matched = rows.filter((r) => validThresholds(r) && ruleMatches(r, device, ctx))
        .sort((a, b) => ruleSpecificity(b) - ruleSpecificity(a) || Number(a.id) - Number(b.id));
    if (matched.length) {
        const r = matched[0];
        return {
            id: Number(r.id),
            source: 'rule',
            branch_id: Number(r.branch_id) || 0,
            site_id: Number(r.site_id) || 0,
            agency_id: Number(r.agency_id) || 0,
            scene: r.scene || '',
            job_type: r.job_type || '',
            low_max: Number(r.low_max),
            medium_max: Number(r.medium_max),
            high_max: Number(r.high_max),
            very_high_max: Number(r.very_high_max),
            note: r.note || ''
        };
    }
    // 未配置组织规则时沿用现有系统设置全局阈值（明确来源）
    try {
        const systemSettings = require('../../_shared/systemSettings');
        const settings = await systemSettings.loadSettings();
        const w = (settings && settings.wbgt) || {};
        const globalRule = {
            low_max: Number(w.risk_low_max),
            medium_max: Number(w.risk_medium_max),
            high_max: Number(w.risk_high_max),
            very_high_max: Number(w.risk_very_high_max)
        };
        if (validThresholds(globalRule)) {
            return Object.assign({ id: null, source: 'system_settings', note: '系统设置 wbgt 全局阈值' }, globalRule);
        }
    } catch (_) { /* 保持 null */ }
    return null;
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

function sensorBad(values) {
    const status = values.sensor_status;
    if (status == null) return false;
    return /error|fault|invalid|fail|异常|故障|错误|失效/i.test(String(status));
}

async function evaluate(db, device, points, capturedAt, opts) {
    if (!db || !device || !Array.isArray(points) || !points.length) return null;
    const values = valuesOf(points);
    if (values.wbgt == null) return null;
    const wbgt = num(values.wbgt);
    if (wbgt == null) return null;
    if (sensorBad(values)) return null;
    const rule = await findRule(db, device, opts || {});
    if (!rule) return null;
    const level = riskLevelOf(wbgt, rule);
    const result = { rule, level, label: LABELS[level], wbgt, alert: false };
    if (!ALERT_FROM.has(level)) return result;

    const deviceNo = String(device.device_no || '');
    const key = deviceNo + '|' + level;
    const now = Date.now();
    const last = alertMem.get(key) || 0;
    if (now - last < THROTTLE_MS) return result;
    alertMem.set(key, now);
    if (alertMem.size > 5000) {
        for (const [k, t] of alertMem) if (now - t > THROTTLE_MS) alertMem.delete(k);
    }

    const measuredAt = capturedAt ? String(capturedAt) : '';
    const summary = (device.name || deviceNo) + ' WBGT ' + wbgt.toFixed(1) + '°C，'
        + LABELS[level] + '（规则 ' + (rule.id == null ? '系统设置' : '#' + rule.id) + '）';
    const payload = {
        message: summary + (measuredAt ? '，测量时间 ' + measuredAt : ''),
        deviceNo,
        wbgt,
        riskLevel: level,
        riskLabel: LABELS[level],
        ruleId: rule.id,
        ruleSource: rule.source,
        thresholds: {
            low_max: rule.low_max, medium_max: rule.medium_max,
            high_max: rule.high_max, very_high_max: rule.very_high_max
        },
        measurementAt: measuredAt,
        scene: (opts && opts.scene) || '',
        jobType: (opts && opts.jobType) || '',
        source: (opts && opts.source) || 'rs232'
    };
    const bucket = Math.floor(now / THROTTLE_MS);
    const severity = level === 'high' ? 'warning' : 'critical';
    try {
        const alarms = require('./alarms');
        const notifier = alarms.getNotifier(db);
        await notifier.publish({
            eventKey: 'device.wbgt.risk.triggered',
            module: 'device',
            summary,
            severity,
            level: level === 'high' ? 'warning' : 'error',
            dedupeKey: 'wbgt-risk:' + deviceNo + ':' + level + ':' + bucket,
            subjectType: 'wbgt',
            subjectId: Number(device.id) || null,
            org: device.branch_id ? {
                branchId: Number(device.branch_id) || 0,
                siteId: Number(device.site_id) || 0,
                agencyId: Number(device.agency_id) || 0
            } : undefined,
            permissionCode: 'device.view',
            occurredAt: capturedAt ? new Date(String(capturedAt).replace(' ', 'T')) : new Date(),
            payload
        }, {});
    } catch (err) {
        console.warn('[wbgt-risk] notify:', err && err.message ? err.message : err);
    }
    try {
        await audit.writeAudit(db, {
            deviceNo,
            action: 'wbgt.risk.triggered',
            actor: null,
            before: null,
            after: payload,
            ctx: { ip: null, device: null, userAgent: null }
        });
    } catch (_) { /* 审计失败不阻断数据入库 */ }
    result.alert = true;
    return result;
}

module.exports = {
    LEVELS,
    LABELS,
    riskLevelOf,
    findRule,
    evaluate,
    _private: { ruleMatches, ruleSpecificity, validThresholds, valuesOf, sensorBad, alertMem }
};
