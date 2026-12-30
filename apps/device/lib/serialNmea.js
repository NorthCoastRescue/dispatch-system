/**
 * NMEA 0183 常用语句解析（GGA / RMC / GSA / GSV）。
 *
 * - 强制校验 NMEA XOR 校验和；缺失/错误校验不产出可信数据；
 * - 仅输出标准指标，不猜测坐标体系（NMEA 坐标为 WGS84）；
 * - GGA 只有 UTC 时间没有日期：优先使用同连接最近 RMC 日期（调用方可传 options.date），
 *   否则用接收时间的 UTC 日期补齐（shortcut: GGA 跨午夜且无 RMC 时日期可能偏差一天，需 RMC 校正）。
 */
'use strict';

const ALLOWED_TYPES = ['GGA', 'RMC', 'GSA', 'GSV'];
const MAX_SENTENCE_CHARS = 1024;

function fail(code, message) {
    return { ok: false, error: { code, message }, points: [] };
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

function formatLocalDateTime(date) {
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
        + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
}

function cleanText(raw) {
    if (Buffer.isBuffer(raw)) return raw.toString('utf8');
    if (raw == null) return '';
    return String(raw);
}

function verifyChecksum(sentence) {
    const text = sentence.trim();
    if (!text.startsWith('$')) return { ok: false, message: 'NMEA 语句必须以 $ 开头' };
    const star = text.lastIndexOf('*');
    if (star === -1) return { ok: false, message: 'NMEA 语句缺少校验和' };
    const body = text.slice(1, star);
    const provided = text.slice(star + 1).trim();
    if (!/^[0-9a-fA-F]{2}$/.test(provided)) return { ok: false, message: 'NMEA 校验和格式无效' };
    let xor = 0;
    for (let i = 0; i < body.length; i += 1) xor ^= body.charCodeAt(i) & 0xFF;
    const expected = xor.toString(16).toUpperCase().padStart(2, '0');
    if (expected !== provided.toUpperCase()) {
        return { ok: false, message: 'NMEA 校验和不匹配（期望 ' + expected + '，实际 ' + provided.toUpperCase() + '）' };
    }
    return { ok: true, body };
}

function parseCoord(value, hemi, isLat) {
    const text = String(value || '').trim();
    const h = String(hemi || '').trim().toUpperCase();
    if (!text || !/^\d+(?:\.\d+)?$/.test(text)) return null;
    const dot = text.indexOf('.');
    const intPart = dot === -1 ? text : text.slice(0, dot);
    const decPart = dot === -1 ? '' : text.slice(dot + 1);
    const degDigits = isLat ? 2 : 3;
    if (intPart.length < degDigits + 1) return null;
    const deg = Number(intPart.slice(0, degDigits));
    const minutes = Number(intPart.slice(degDigits) + (decPart ? '.' + decPart : ''));
    if (!Number.isFinite(deg) || !Number.isFinite(minutes) || minutes >= 60) return null;
    let out = deg + minutes / 60;
    if (isLat) {
        if (h !== 'N' && h !== 'S') return null;
        if (h === 'S') out = -out;
        if (Math.abs(out) > 90) return null;
    } else {
        if (h !== 'E' && h !== 'W') return null;
        if (h === 'W') out = -out;
        if (Math.abs(out) > 180) return null;
    }
    return Math.round(out * 1e7) / 1e7;
}

function parseUtcTime(raw) {
    const m = /^(\d{2})(\d{2})(\d{2})(?:\.(\d+))?$/.exec(String(raw || '').trim());
    if (!m) return null;
    const h = Number(m[1]);
    const mi = Number(m[2]);
    const s = Number(m[3]);
    const ms = m[4] ? Math.round(Number('0.' + m[4]) * 1000) : 0;
    if (h > 23 || mi > 59 || s > 60) return null;
    return { h, mi, s, ms };
}

function parseUtcDate(raw) {
    const m = /^(\d{2})(\d{2})(\d{2})$/.exec(String(raw || '').trim());
    if (!m) return null;
    const day = Number(m[1]);
    const month = Number(m[2]);
    const yy = Number(m[3]);
    const year = yy >= 80 ? 1900 + yy : 2000 + yy;
    const d = new Date(Date.UTC(year, month - 1, day));
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
    return { year, month, day };
}

function buildUtcDate(time, datePart, fallbackDate) {
    if (!time) return null;
    let year;
    let month;
    let day;
    if (datePart) {
        year = datePart.year;
        month = datePart.month;
        day = datePart.day;
    } else {
        const base = fallbackDate instanceof Date && Number.isFinite(fallbackDate.getTime())
            ? fallbackDate : new Date();
        year = base.getUTCFullYear();
        month = base.getUTCMonth() + 1;
        day = base.getUTCDate();
    }
    const d = new Date(Date.UTC(year, month - 1, day, time.h, time.mi, Math.min(time.s, 59), time.ms));
    return Number.isFinite(d.getTime()) ? d : null;
}

function numOrNull(v) {
    const s = String(v == null ? '' : v).trim();
    if (s === '') return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
}

function point(metric, valueNum, valueText, unit) {
    return {
        metric_code: metric,
        value_num: valueNum == null ? null : valueNum,
        value_text: valueText == null ? null : String(valueText).slice(0, 512),
        unit: unit == null ? null : unit
    };
}

function parseSentence(sentence, opts) {
    const checked = verifyChecksum(sentence);
    if (!checked.ok) return fail('nmea_checksum_failed', checked.message);
    const parts = checked.body.split(',');
    const head = String(parts[0] || '').trim().toUpperCase();
    const m = /^([A-Z]{2})(GGA|RMC|GSA|GSV)$/.exec(head);
    if (!m) return fail('nmea_unsupported', '不支持的 NMEA 语句: ' + head.slice(0, 16));
    if (ALLOWED_TYPES.indexOf(m[2]) === -1) return fail('nmea_unsupported', '不支持的 NMEA 语句: ' + head);
    const type = m[2];
    const allowed = opts && Array.isArray(opts.sentence_types) && opts.sentence_types.length
        ? opts.sentence_types.map((x) => String(x).toUpperCase())
        : ALLOWED_TYPES;
    if (allowed.indexOf(type) === -1) return fail('nmea_sentence_disabled', '模板未启用 NMEA 语句: ' + type);

    const received = opts && opts.receivedAt != null ? new Date(opts.receivedAt) : new Date();
    const fallbackDate = opts && opts.date instanceof Date ? opts.date : received;
    const points = [];
    let deviceAt = null;

    if (type === 'GGA') {
        // $--GGA,time,lat,N,lon,E,quality,sats,hdop,alt,M,...
        const time = parseUtcTime(parts[1]);
        const quality = numOrNull(parts[6]);
        const sats = numOrNull(parts[7]);
        const hdop = numOrNull(parts[8]);
        const alt = numOrNull(parts[9]);
        if (time) deviceAt = buildUtcDate(time, null, fallbackDate);
        if (quality == null) return fail('nmea_invalid_field', 'GGA 缺少定位质量字段');
        points.push(point('fix_quality', quality, String(quality), null));
        if (sats != null) points.push(point('satellite_count', sats, String(sats), 'count'));
        if (hdop != null) points.push(point('hdop', hdop, String(hdop), null));
        if (quality > 0) {
            const lat = parseCoord(parts[2], parts[3], true);
            const lon = parseCoord(parts[4], parts[5], false);
            if (lat == null || lon == null) return fail('nmea_invalid_coord', 'GGA 经纬度无效');
            points.push(point('latitude', lat, String(lat), 'deg'));
            points.push(point('longitude', lon, String(lon), 'deg'));
            if (alt != null) points.push(point('altitude', alt, String(alt), 'm'));
        }
    } else if (type === 'RMC') {
        // $--RMC,time,status,lat,N,lon,E,speed_knots,track,date,...
        const time = parseUtcTime(parts[1]);
        const status = String(parts[2] || '').trim().toUpperCase();
        const datePart = parseUtcDate(parts[9]);
        if (time) deviceAt = buildUtcDate(time, datePart, fallbackDate);
        const speedKnots = numOrNull(parts[7]);
        const heading = numOrNull(parts[8]);
        points.push(point('fix_quality', status === 'A' ? 1 : 0, status === 'A' ? '1' : '0', null));
        if (status === 'A') {
            const lat = parseCoord(parts[3], parts[4], true);
            const lon = parseCoord(parts[5], parts[6], false);
            if (lat == null || lon == null) return fail('nmea_invalid_coord', 'RMC 经纬度无效');
            points.push(point('latitude', lat, String(lat), 'deg'));
            points.push(point('longitude', lon, String(lon), 'deg'));
            if (speedKnots != null) {
                const mps = Math.round(speedKnots * 0.514444 * 1e6) / 1e6;
                points.push(point('speed', mps, String(mps), 'm/s'));
            }
            if (heading != null) points.push(point('heading', heading, String(heading), 'deg'));
        }
    } else if (type === 'GSA') {
        // $--GSA,mode,fixType,prn1..prn12,pdop,hdop,vdop
        const fixType = numOrNull(parts[2]);
        if (fixType == null) return fail('nmea_invalid_field', 'GSA 缺少定位类型');
        const prns = parts.slice(3, 15).filter((x) => String(x || '').trim() !== '');
        const pdop = numOrNull(parts[15]);
        const hdop = numOrNull(parts[16]);
        const vdop = numOrNull(parts[17]);
        points.push(point('gps_fix_type', fixType, String(fixType), null));
        points.push(point('satellite_count', prns.length, String(prns.length), 'count'));
        if (pdop != null) points.push(point('pdop', pdop, String(pdop), null));
        if (hdop != null) points.push(point('hdop', hdop, String(hdop), null));
        if (vdop != null) points.push(point('vdop', vdop, String(vdop), null));
    } else if (type === 'GSV') {
        // $--GSV,totalMsgs,msgNum,satsInView,...
        const sats = numOrNull(parts[3]);
        if (sats == null) return fail('nmea_invalid_field', 'GSV 缺少卫星数量');
        points.push(point('satellite_count', sats, String(sats), 'count'));
    }

    if (!points.length) return fail('nmea_empty', 'NMEA 语句未产出任何指标');
    let capturedAt = formatLocalDateTime(Number.isFinite(received.getTime()) ? received : new Date());
    let capturedAtSource = 'received';
    if (deviceAt) {
        capturedAt = formatLocalDateTime(deviceAt);
        capturedAtSource = 'device';
        points.push(point('measurement_timestamp', null, capturedAt, null));
    }
    return {
        ok: true,
        points,
        captured_at: capturedAt,
        captured_at_source: capturedAtSource,
        raw_text: String(sentence).trim(),
        sentence_type: type,
        talker: m[1],
        utc_date: deviceAt ? deviceAt.toISOString().slice(0, 10) : null
    };
}

function parse(rawInput, options) {
    const text = cleanText(rawInput).replace(/\r/g, '').trim();
    if (!text) return fail('empty_payload', 'NMEA 语句为空');
    if (text.length > MAX_SENTENCE_CHARS) return fail('message_too_large', 'NMEA 语句超过长度限制');
    const firstLine = text.split('\n').map((s) => s.trim()).find(Boolean);
    if (!firstLine) return fail('empty_payload', 'NMEA 语句为空');
    return parseSentence(firstLine, options || {});
}

module.exports = {
    ALLOWED_TYPES,
    verifyChecksum,
    parseCoord,
    parseSentence,
    parse
};
