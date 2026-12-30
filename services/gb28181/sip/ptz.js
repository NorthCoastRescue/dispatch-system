/**
 * GB28181 PTZCmd 编码（8 字节，十六进制字符串）。
 *
 * 字节：A5 / 0F / 地址低8位 / 指令码 / 数据1 / 数据2 / 数据3+地址高4位 / 校验码。
 * 校验码 = 前 7 字节之和 % 256。
 */
'use strict';

const DIRECTIONS = {
    right: 0x01,
    left: 0x02,
    down: 0x04,
    up: 0x08,
    'down-right': 0x05,
    'down-left': 0x06,
    'up-right': 0x09,
    'up-left': 0x0a
};

const ZOOM = { 'zoom-in': 0x10, 'zoom-out': 0x20 };
const FOCUS = { 'focus-far': 0x40, 'focus-near': 0x80 };
const PRESET = { 'preset-set': 0x81, 'preset-goto': 0x82, 'preset-delete': 0x83 };

function clamp(v, def) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.min(255, Math.floor(n)) : def;
}

/**
 * @param {object} p {command, speed, preset, address}
 * command: up/down/left/right/up-left/.../zoom-in/zoom-out/focus-far/focus-near/stop/preset-set/preset-goto/preset-delete
 * @returns {string|null} 8 字节大写十六进制；未知命令返回 null
 */
function buildPtzCmd(p) {
    const o = p || {};
    const command = String(o.command || '').trim();
    const speed = clamp(o.speed, 0x1f);
    const address = clamp(o.address, 0x01);
    const bytes = [0xa5, 0x0f, address & 0xff, 0x00, 0x00, 0x00, 0x00, 0x00];

    if (command === 'stop') {
        // 全 0 指令，速度清零
    } else if (DIRECTIONS[command] != null) {
        bytes[3] = DIRECTIONS[command];
        bytes[4] = /left|right/.test(command) ? speed : 0;
        bytes[5] = /up|down/.test(command) ? speed : 0;
    } else if (ZOOM[command] != null) {
        bytes[3] = ZOOM[command];
        bytes[6] = 0x10; // 高 4 位为变倍速度
    } else if (FOCUS[command] != null) {
        bytes[3] = FOCUS[command];
        bytes[6] = 0x10;
    } else if (PRESET[command] != null) {
        const preset = clamp(o.preset, 0);
        if (!preset) return null;
        bytes[3] = PRESET[command];
        bytes[5] = preset;
    } else {
        return null;
    }

    bytes[6] = (bytes[6] & 0xf0) | ((address >> 8) & 0x0f);
    let sum = 0;
    for (let i = 0; i < 7; i++) sum += bytes[i];
    bytes[7] = sum % 256;
    return Buffer.from(bytes).toString('hex').toUpperCase();
}

module.exports = { buildPtzCmd, DIRECTIONS, PRESET };
