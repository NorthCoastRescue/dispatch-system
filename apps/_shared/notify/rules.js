/**
 * 通知规则匹配。
 * 关键约束：
 * - 外部渠道只有在命中显式启用（enabled=1 且 external_enabled=1）的规则时才投递。
 * - 未命中任何规则时，仅允许平台内通知的安全默认集；不允许默认外发。
 */
'use strict';

const { SEVERITY_RANK } = require('./event');

function wildcardMatch(pattern, key) {
    const p = String(pattern || '').trim();
    const k = String(key || '');
    if (!p) return false;
    if (p === '*') return true;
    if (p.indexOf('*') === -1) return p === k;
    const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp('^' + escaped + '$').test(k);
}

function pickRule(rules, event) {
    const list = Array.isArray(rules) ? rules : [];
    const rank = SEVERITY_RANK[event.severity] || 1;
    return list
        .filter((r) => r && Number(r.enabled) === 1)
        .filter((r) => String(r.module) === event.module)
        .filter((r) => wildcardMatch(r.event_key, event.eventKey))
        .filter((r) => rank >= (SEVERITY_RANK[r.severity_min] || 1))
        .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0) || (Number(a.id) || 0) - (Number(b.id) || 0))[0] || null;
}

function parseChannels(rule) {
    let codes = rule && rule.channel_codes;
    if (typeof codes === 'string') {
        try { codes = JSON.parse(codes); } catch { codes = null; }
    }
    if (!Array.isArray(codes)) return [];
    return codes.map((c) => String(c || '').trim()).filter(Boolean);
}

/**
 * 生成渠道计划。
 * - matched：命中规则，按规则开关与渠道列表执行。
 * - unmatched：未命中任何规则，仅站内安全默认集，外部一律不发。
 */
function planFor(event, rule) {
    if (!rule) {
        return {
            status: 'unmatched',
            ruleId: null,
            internal: true,
            external: false,
            channels: [],
            quietHoursRespect: true
        };
    }
    const channels = parseChannels(rule);
    return {
        status: 'matched',
        ruleId: Number(rule.id) || null,
        internal: Number(rule.internal_enabled) === 1,
        external: Number(rule.external_enabled) === 1 && channels.length > 0,
        channels,
        quietHoursRespect: Number(rule.quiet_hours_respect) === 1,
        templateCode: rule.template_code ? String(rule.template_code) : '',
        recipientRule: rule.recipient_rule || null
    };
}

module.exports = { wildcardMatch, pickRule, planFor, parseChannels };
