'use strict';

const test = require('node:test');
const assert = require('node:assert');

const ps = require('../../../services/gb28181/media/ps');
const sdp = require('../../../services/gb28181/sip/sdp');
const sip = require('../../../services/gb28181/sip/message');

function rtpPacket(seq, ssrc, payload) {
    const head = Buffer.alloc(12);
    head[0] = 0x80;
    head[1] = 0x60; // payload type 96
    head.writeUInt16BE(seq, 2);
    head.writeUInt32BE(0, 4);
    head.writeUInt32BE(ssrc, 8);
    return Buffer.concat([head, payload]);
}

function psmBuffer(streamType, esId) {
    return Buffer.from([0, 0, 1, 0xbc, 0, 10, 0x6e, 0xf0, 0, 0, 0, 4, streamType, esId, 0, 0]);
}

test('RTP 头解析：序列号/SSRC/负载类型', () => {
    const buf = rtpPacket(7, 0x01020304, Buffer.from([1, 2, 3]));
    const rtp = ps.parseRtp(buf);
    assert.equal(rtp.payloadType, 96);
    assert.equal(rtp.seq, 7);
    assert.equal(rtp.ssrc, 0x01020304);
    assert.deepEqual([...rtp.payload], [1, 2, 3]);
    assert.equal(ps.parseRtp(Buffer.alloc(4)), null);
});

test('PS PSM 识别 H.264 视频流', () => {
    const found = ps.detectCodec(Buffer.concat([Buffer.from([0, 0, 1, 0xba]), psmBuffer(0x1b, 0xe0)]));
    assert.equal(found.video, 'H.264');
    assert.equal(found.streams.length, 1);
    assert.equal(found.streams[0].es_id, 0xe0);
});

test('PS PSM 识别 H.265 视频流', () => {
    const found = ps.detectCodec(psmBuffer(0x24, 0xe0));
    assert.equal(found.video, 'H.265');
});

test('无 PSM 时按 H.264 NAL 起始码识别', () => {
    const payload = Buffer.from([0, 0, 1, 0xe0, 0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e]);
    const state = { ps_packets: 0, ps_broken: 0, ps_started: false, video_codec: '', audio_codec: '' };
    const found = ps.scanPayload(payload, state);
    assert.equal(found.codec, 'H.264');
    assert.equal(state.video_codec, 'H.264');
    assert.equal(state.ps_broken, 1);
});

test('PS 包统计：起始码与非 PS 负载', () => {
    const state = { ps_packets: 0, ps_broken: 0, ps_started: false, video_codec: '', audio_codec: '' };
    ps.scanPayload(Buffer.from([0, 0, 1, 0xba, 0, 0]), state);
    ps.scanPayload(Buffer.from([0, 0, 1, 0xe0, 1, 2]), state);
    assert.equal(state.ps_packets, 1);
    assert.equal(state.ps_broken, 0);
    assert.equal(state.ps_started, true);
});

test('SDP 生成包含 PS/90000 与 y= SSRC', () => {
    const text = sdp.buildOffer({ serverId: '34020000002000000001', ip: '192.168.1.9', port: 30000, ssrc: '0123456789' });
    assert.match(text, /m=video 30000 RTP\/AVP 96/);
    assert.match(text, /a=rtpmap:96 PS\/90000/);
    assert.match(text, /y=0123456789/);
});

test('SDP 应答解析：IP/端口/SSRC/编码', () => {
    const answer = [
        'v=0', 'o=34020000001320000001 0 0 IN IP4 192.168.1.39', 's=Play',
        'c=IN IP4 192.168.1.39', 't=0 0', 'm=video 0 RTP/AVP 96',
        'a=sendonly', 'a=rtpmap:96 PS/90000', 'y=0100000001', ''
    ].join('\r\n');
    const out = sdp.parseAnswer(answer);
    assert.equal(out.ip, '192.168.1.39');
    assert.equal(out.payload_type, 96);
    assert.equal(out.encoding, 'PS');
    assert.equal(out.ssrc, '0100000001');
});

test('Digest Authorization 与 RFC 2617 示例一致', () => {
    const header = sip.buildDigestAuthorization({
        username: 'Mufasa',
        realm: 'testrealm@host.com',
        nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093',
        uri: '/dir/index.html',
        ha1: '939e7578ed9e3c518a452acee763bce9',
        qop: 'auth',
        nc: '00000001',
        cnonce: '0a4f113b',
        method: 'GET'
    });
    assert.match(header, /response="6629fae49393a05397450978507c4ef1"/);
    assert.match(header, /qop=auth/);
});
