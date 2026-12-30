/**
 * RTP 头解析与 PS（Program Stream）识别。
 *
 * G4.1 只需识别 RTP/PS 与视频编码，不做完整 PES 重组与转封装。
 * shortcut: 仅识别 PSM 与 NAL 起始码，不缓存跨包 ES；播放/转封装升级时再扩展。
 */
'use strict';

const VIDEO_CODECS = {
    0x02: 'MPEG-2',
    0x10: 'MPEG-4',
    0x1b: 'H.264',
    0x24: 'H.265'
};
const AUDIO_CODECS = {
    0x90: 'G.711A'
};

/** 解析 RTP 头；非 RTP 或长度不足返回 null。 */
function parseRtp(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
    if ((buf[0] >> 6) !== 2) return null;
    const cc = buf[0] & 0x0f;
    let off = 12 + cc * 4;
    if (buf[0] & 0x10) {
        if (buf.length < off + 4) return null;
        off += 4 + buf.readUInt16BE(off + 2) * 4;
    }
    if (buf.length < off) return null;
    return {
        payloadType: buf[1] & 0x7f,
        marker: !!(buf[1] & 0x80),
        seq: buf.readUInt16BE(2),
        timestamp: buf.readUInt32BE(4),
        ssrc: buf.readUInt32BE(8),
        payload: buf.subarray(off)
    };
}

function startCode(buf, off, id) {
    return buf.length >= off + 4 && buf[off] === 0 && buf[off + 1] === 0
        && buf[off + 2] === 1 && buf[off + 3] === id;
}

function indexOfPs(buf, id) {
    for (let i = 0; i + 3 < buf.length; i++) {
        if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1 && buf[i + 3] === id) return i;
    }
    return -1;
}

/** 解析 PSM（0xBC），返回基础流列表；结构异常返回空数组。 */
function parsePsm(buf) {
    const at = indexOfPs(buf, 0xbc);
    if (at < 0 || buf.length < at + 10) return [];
    let pos = at + 8; // 起始码(4) + PSM 长度(2) + version/marker(2)
    const infoLen = buf.readUInt16BE(pos);
    pos += 2 + infoLen;
    if (buf.length < pos + 2) return [];
    const mapLen = buf.readUInt16BE(pos);
    pos += 2;
    const end = Math.min(buf.length, pos + mapLen);
    const streams = [];
    while (pos + 4 <= end) {
        const type = buf[pos];
        const esId = buf[pos + 1];
        const len = buf.readUInt16BE(pos + 2);
        streams.push({ stream_type: type, es_id: esId });
        pos += 4 + len;
    }
    return streams;
}

/** 从 PS 负载中识别视频/音频编码；未识别返回空字段。 */
function detectCodec(payload) {
    const result = { video: '', audio: '', streams: [] };
    const streams = parsePsm(payload);
    if (streams.length) {
        result.streams = streams;
        for (const s of streams) {
            if (!result.video && VIDEO_CODECS[s.stream_type]) result.video = VIDEO_CODECS[s.stream_type];
            if (!result.audio && AUDIO_CODECS[s.stream_type]) result.audio = AUDIO_CODECS[s.stream_type];
        }
    }
    if (!result.video) {
        for (let i = 0; i + 4 < payload.length; i++) {
            if (payload[i] !== 0 || payload[i + 1] !== 0 || payload[i + 2] !== 1) continue;
            if (payload[i + 3] === 0x67) { result.video = 'H.264'; break; }
            if (payload[i + 3] === 0x40 || payload[i + 3] === 0x42) { result.video = 'H.265'; break; }
        }
    }
    return result;
}

/**
 * 在一个 RTP 负载上累计 PS 统计。
 * @returns {{ps:boolean, newPack:boolean, codec?:string}}
 */
function scanPayload(payload, state) {
    const found = detectCodec(payload);
    const newPack = startCode(payload, 0, 0xba);
    if (newPack) {
        state.ps_packets++;
        state.ps_started = true;
    } else if (!state.ps_started) {
        state.ps_broken++;
    }
    if (found.video && !state.video_codec) state.video_codec = found.video;
    if (found.audio && !state.audio_codec) state.audio_codec = found.audio;
    return { ps: newPack || found.streams.length > 0, newPack, codec: found.video };
}

module.exports = { parseRtp, parsePsm, detectCodec, scanPayload };
