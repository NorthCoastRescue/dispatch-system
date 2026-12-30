/**
 * GB28181 Alarm 通知解析。
 *
 * 只解析协议字段；设备身份核验、组织归属、去重与落库由 AREON 负责。
 */
'use strict';

const crypto = require('crypto');

function decodeEntities(text) {
    return String(text || '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function tagText(xml, tag) {
    const re = new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i');
    const m = String(xml || '').match(re);
    return m ? decodeEntities(m[1]).trim() : '';
}

function numOrNull(v) {
    const raw = String(v == null ? '' : v).trim();
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

/** 报警身份键：同一设备/通道/时间/方式/类型/描述视为同一报警；状态变化由 AREON 更新原记录。 */
function alarmDedupeKey(a) {
    return crypto.createHash('sha256').update([
        a.sip_device_id, a.channel_id, a.alarm_time, a.alarm_method,
        a.alarm_type, a.description
    ].join('|'), 'utf8').digest('hex');
}

/** 解析 Alarm MESSAGE；返回 null 表示缺少必要字段。 */
function parseAlarm(xml) {
    const text = String(xml || '');
    const alarmTime = tagText(text, 'AlarmTime');
    if (!alarmTime) return null;
    const alarm = {
        sn: tagText(text, 'SN').slice(0, 32),
        channel_id: tagText(text, 'DeviceID').slice(0, 64),
        alarm_time: alarmTime.slice(0, 32),
        alarm_priority: tagText(text, 'AlarmPriority').slice(0, 8),
        alarm_method: tagText(text, 'AlarmMethod').slice(0, 16),
        alarm_type: tagText(text, 'AlarmType').slice(0, 64),
        description: tagText(text, 'AlarmDescription').slice(0, 500),
        alarm_status: tagText(text, 'AlarmStatus').slice(0, 16),
        longitude: numOrNull(tagText(text, 'Longitude')),
        latitude: numOrNull(tagText(text, 'Latitude'))
    };
    alarm.dedupe_key = alarmDedupeKey(alarm);
    return alarm;
}

module.exports = { parseAlarm, alarmDedupeKey };
