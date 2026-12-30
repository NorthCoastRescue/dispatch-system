'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { PsPesParser, readNals, findPsStart } = require('../../../services/gb28181/media/pspes');

function packHeader() {
    return Buffer.from([0, 0, 1, 0xba, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
}

function encodePts(pts) {
    const b = Buffer.alloc(5);
    b[0] = 0x21 | (((pts / 1073741824) | 0) & 0x07) << 1;
    b[1] = (pts >>> 22) & 0xff;
    b[2] = (((pts >>> 15) & 0x7f) << 1) | 1;
    b[3] = (pts >>> 7) & 0xff;
    b[4] = ((pts & 0x7f) << 1) | 1;
    return b;
}

function pesPacket(es, pts) {
    const header = Buffer.alloc(9);
    header[0] = 0;
    header[1] = 0;
    header[2] = 1;
    header[3] = 0xe0;
    header[6] = 0x80;
    header[7] = pts == null ? 0 : 0x80;
    header[8] = pts == null ? 0 : 5;
    const body = pts == null ? header : Buffer.concat([header, encodePts(pts)]);
    const out = Buffer.concat([body, es]);
    out.writeUInt16BE(out.length - 6, 4);
    return out;
}

function psPack(es, pts, unbounded) {
    const pes = pesPacket(es, pts);
    if (unbounded) pes.writeUInt16BE(0, 4);
    return Buffer.concat([packHeader(), pes]);
}

const SPS = Buffer.from([0x67, 0x42, 0x00, 0x1e, 0xaa, 0xbb]);
const PPS = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
const IDR = Buffer.from([0x65, 0x88, 0x84, 0x00, 0x33]);

function annexB(nals) {
    const parts = [];
    for (const nal of nals) parts.push(Buffer.from([0, 0, 0, 1]), nal);
    return Buffer.concat(parts);
}

test('PS → PES → H.264：跨包重组并输出关键帧与 avcC', () => {
    const parser = new PsPesParser();
    const ps = psPack(annexB([SPS, PPS, IDR]), 90000);
    const split = 17;
    assert.equal(parser.push(ps.subarray(0, split)).length, 0);
    const samples = parser.push(ps.subarray(split));
    assert.equal(samples.length, 1);
    assert.equal(samples[0].key, true);
    assert.equal(samples[0].timestamp, 1000000);
    assert.ok(samples[0].data.length > IDR.length);
    assert.equal(samples[0].data.readUInt32BE(0), IDR.length);
    const init = parser.init;
    assert.equal(init.codec, 'avc1.42001E');
    assert.ok(init.description.length > 10);
    assert.equal(parser.stats.frames, 1);
    assert.equal(parser.stats.keyframes, 1);
});

test('无界 PES（length=0）按下一个 PS Pack 切分连续两帧', () => {
    const parser = new PsPesParser();
    const first = psPack(annexB([SPS, PPS, IDR]), 90000, true);
    const second = psPack(annexB([Buffer.from([0x41, 1, 2, 3])]), 93000, true);
    const third = psPack(annexB([Buffer.from([0x41, 4, 5, 6])]), 96000, true);
    parser.push(Buffer.concat([first, second, third]));
    // 无界 PES 需由下一个 PS 包定界：第三帧仍待定界
    assert.equal(parser.stats.frames, 2);
    assert.equal(parser.lastTs, 1033333);
    assert.equal(parser.stats.keyframes, 1);
});

test('音频 PES 不影响视频提取', () => {
    const parser = new PsPesParser();
    const audio = Buffer.concat([Buffer.from([0, 0, 1, 0xc0, 0, 8, 0, 0, 0, 0, 1, 2, 3, 4])]);
    parser.push(Buffer.concat([psPack(annexB([SPS, PPS, IDR]), 90000), audio]));
    assert.equal(parser.stats.frames, 1);
    assert.equal(parser.stats.pes_packets, 1);
});

test('垃圾前缀后恢复（丢包/错位）', () => {
    const parser = new PsPesParser();
    const garbage = Buffer.from([1, 2, 3, 4, 5]);
    parser.push(Buffer.concat([garbage, psPack(annexB([SPS, PPS, IDR]), 90000)]));
    assert.equal(parser.stats.frames, 1);
    assert.ok(parser.stats.resync >= 1);
});

test('findPsStart 不把 H.264 NAL 起始码当成 PES', () => {
    const buf = Buffer.from([0, 0, 1, 0x67, 0, 0, 1, 0xe0]);
    assert.equal(findPsStart(buf, 0), 4);
    assert.equal(readNals(Buffer.from([0, 0, 1, 0x67, 1, 2])).length, 1);
});

test('reset 丢弃不完整缓冲并计数', () => {
    const parser = new PsPesParser();
    parser.push(packHeader().subarray(0, 6));
    parser.reset();
    assert.equal(parser.buffer.length, 0);
    assert.equal(parser.stats.resync, 1);
});
