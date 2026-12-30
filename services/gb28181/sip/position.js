/**
 * GB28181 MobilePosition 通知解析（设备主动上报位置）。
 *
 * 只解析协议字段；设备身份核验、有效性判断与落库由 AREON 负责。
 */
'use strict';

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

function numOrNull(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

/** 解析 MobilePosition 通知；缺少设备/时间或经纬度无效返回 null。 */
function parseMobilePosition(xml) {
    const text = String(xml || '');
    const deviceId = tagText(text, 'DeviceID').slice(0, 64);
    const time = tagText(text, 'Time').slice(0, 32);
    const longitude = numOrNull(tagText(text, 'Longitude'));
    const latitude = numOrNull(tagText(text, 'Latitude'));
    if (!deviceId || !time) return null;
    if (longitude == null || latitude == null) return null;
    if (longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) return null;
    if (Math.abs(longitude) < 1e-9 && Math.abs(latitude) < 1e-9) return null;
    return {
        sn: tagText(text, 'SN').slice(0, 32),
        channel_id: deviceId,
        time,
        longitude,
        latitude,
        speed: numOrNull(tagText(text, 'Speed')),
        direction: numOrNull(tagText(text, 'Direction')),
        altitude: numOrNull(tagText(text, 'Altitude'))
    };
}

module.exports = { parseMobilePosition };
