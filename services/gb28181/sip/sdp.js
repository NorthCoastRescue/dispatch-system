/** GB28181 点播/回放/下载所需的最小 SDP 生成与解析（PS/90000）。 */
'use strict';

function unixSeconds(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function buildOffer({ serverId, ip, port, ssrc, mode, startTime, endTime, channelId }) {
    const kind = mode === 'playback' ? 'Playback' : (mode === 'download' ? 'Download' : 'Play');
    const start = unixSeconds(startTime);
    const end = unixSeconds(endTime);
    const lines = [
        'v=0',
        'o=' + serverId + ' 0 0 IN IP4 ' + ip,
        's=' + kind
    ];
    // 回放/下载的 u=<通道>:<录像类型>，多数设备缺少该行会返回 415
    if (mode !== 'live' && channelId) lines.push('u=' + channelId + ':0');
    lines.push(
        'c=IN IP4 ' + ip,
        't=' + (start && end ? start + ' ' + end : '0 0'),
        'm=video ' + port + ' RTP/AVP 96',
        'a=recvonly',
        'a=rtpmap:96 PS/90000'
    );
    if (mode === 'download') lines.push('a=downloadspeed:1');
    lines.push('y=' + ssrc, '');
    return lines.join('\r\n');
}

function parseAnswer(text) {
    const sdp = String(text || '');
    const media = sdp.match(/m=video\s+(\d+)\s+\S+/i);
    const conn = sdp.match(/c=IN IP4\s+([^\s\r\n]+)/i);
    const rtpmap = sdp.match(/a=rtpmap:(\d+)\s+([^/\s]+)\/(\d+)/i);
    const y = sdp.match(/^y=(\d+)/m);
    return {
        ip: conn ? conn[1] : '',
        port: media ? Number(media[1]) : 0,
        payload_type: rtpmap ? Number(rtpmap[1]) : null,
        encoding: rtpmap ? rtpmap[2] : '',
        clock_rate: rtpmap ? Number(rtpmap[3]) : null,
        ssrc: y ? y[1] : '',
        raw: sdp
    };
}

module.exports = { buildOffer, parseAnswer };
