/**
 * 二维码图片生成（本机算法，不调用在线接口）
 * - 复用门户内置的 qrcode 算法（仅取 core + svg renderer）
 * - 用 sharp 把 SVG 光栅化为 PNG，便于手机相册/打印使用
 * - 批量下载使用最小化 ZIP（store 模式，无压缩）
 */
'use strict';

const QRCode = require('../../portal/lib/vendor/qrcode/lib/core/qrcode');
const SvgTag = require('../../portal/lib/vendor/qrcode/lib/renderer/svg-tag');
const sharp = require('sharp');

function toSvg(text, width) {
    const qr = QRCode.create(String(text), { errorCorrectionLevel: 'M' });
    return SvgTag.render(qr, {
        margin: 2,
        width: Math.max(160, Math.min(2048, Number(width) || 600))
    });
}

async function toPng(text, width) {
    const w = Math.max(160, Math.min(2048, Number(width) || 600));
    const svg = toSvg(text, w);
    return sharp(Buffer.from(svg, 'utf8'))
        .resize(w, w, { fit: 'contain', background: '#ffffff' })
        .png({ compressionLevel: 9 })
        .toBuffer();
}

/* ---------------- 最小化 ZIP（无压缩） ---------------- */

const CRC_TABLE = (() => {
    const table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c;
    }
    return table;
})();

function crc32(buf) {
    let crc = -1;
    for (let i = 0; i < buf.length; i++) {
        crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xff];
    }
    return (crc ^ -1) >>> 0;
}

function dosDateTime(date) {
    const d = date || new Date();
    const year = Math.max(1980, d.getFullYear());
    const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() / 2) & 0x1f);
    const day = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
    return { time, day };
}

/** entries: [{ name, data: Buffer }] → Buffer(zip) */
function zipStore(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const { time, day } = dosDateTime(new Date());
    const locals = [];
    const centrals = [];
    let offset = 0;

    list.forEach((entry) => {
        const nameBuf = Buffer.from(String(entry.name || 'file'), 'utf8');
        const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
        const crc = crc32(data);

        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
        local.writeUInt16LE(0, 8); // store
        local.writeUInt16LE(time, 10);
        local.writeUInt16LE(day, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        nameBuf.copy(local, 30);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0x0800, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(time, 12);
        central.writeUInt16LE(day, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);

        locals.push(local, data);
        centrals.push(central);
        offset += local.length + data.length;
    });

    const centralBuf = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(list.length, 8);
    end.writeUInt16LE(list.length, 10);
    end.writeUInt32LE(centralBuf.length, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(0, 20);

    return Buffer.concat([...locals, centralBuf, end]);
}

module.exports = { toSvg, toPng, zipStore };
