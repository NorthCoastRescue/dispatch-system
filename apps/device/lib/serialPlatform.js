/**
 * RS232 跨平台能力：Windows COM / Linux /dev/tty* 校验、参数校验、串口枚举与权限提示。
 * 仅依赖当前平台与 serialport；不可用时返回明确原因，不影响 AREON 启动。
 */
'use strict';

const os = require('os');
const fs = require('fs');

const BAUD_RATES = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
const DATA_BITS = [5, 6, 7, 8];
const STOP_BITS = [1, 1.5, 2];
const PARITY = ['none', 'even', 'odd', 'mark', 'space'];
const FLOW_CONTROL = ['none', 'hardware', 'software'];

const DEFAULT_PARAMS = {
    baud_rate: 9600,
    data_bits: 8,
    stop_bits: 1,
    parity: 'none',
    flow_control: 'none',
    receive_timeout_ms: 200,
    write_timeout_ms: 1000,
    buffer_limit_bytes: 65536,
    auto_reconnect: true,
    reconnect_interval_ms: 5000
};

let serialportCache = null;
let serialportLoaded = false;

function loadSerialPort() {
    if (serialportLoaded) return serialportCache;
    serialportLoaded = true;
    try {
        const mod = require('serialport');
        serialportCache = mod && mod.SerialPort ? mod : null;
    } catch (_) {
        serialportCache = null;
    }
    return serialportCache;
}

function platformInfo() {
    const platform = process.platform;
    const isWindows = platform === 'win32';
    const isLinux = platform === 'linux';
    const sp = loadSerialPort();
    return {
        platform,
        arch: process.arch,
        release: os.release(),
        hostname: os.hostname(),
        is_windows: isWindows,
        is_linux: isLinux,
        supported: (isWindows || isLinux) && !!sp,
        serial_library: 'serialport',
        serial_library_available: !!sp,
        reason: !sp ? 'serialport 依赖不可用'
            : (!isWindows && !isLinux ? '当前操作系统不受支持（仅支持 Windows / Linux）' : '')
    };
}

function validatePortName(raw, platform) {
    const pf = platform || process.platform;
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return { ok: false, message: '请填写串口端口名称' };
    if (pf === 'win32') {
        const m = text.match(/^(?:\\\\.\\)?(COM[1-9]\d{0,2})$/i);
        if (!m) return { ok: false, message: 'Windows 串口名称应类似 COM1、COM3' };
        return { ok: true, port_name: m[1].toUpperCase() };
    }
    if (pf === 'linux') {
        if (text.indexOf('..') !== -1) return { ok: false, message: '串口路径不合法' };
        const ok = /^\/dev\/(?:tty[A-Za-z0-9_.-]+|pts\/\d+|serial\/[A-Za-z0-9_./-]+)$/.test(text);
        if (!ok) return { ok: false, message: 'Linux 串口路径应类似 /dev/ttyS0、/dev/ttyUSB0、/dev/ttyACM0' };
        return { ok: true, port_name: text };
    }
    return { ok: false, message: '当前操作系统不支持串口' };
}

function normalizeBool(v, def) {
    if (v === undefined || v === null || v === '') return def;
    if (typeof v === 'boolean') return v;
    if (v === 1 || v === '1' || v === 'true' || v === 'on') return true;
    if (v === 0 || v === '0' || v === 'false' || v === 'off') return false;
    return null;
}

/** 校验并规范化通信参数；返回 { ok, params, errors }。 */
function validateParams(input, options) {
    const take = (key, defVal) => {
        if (input && Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined && input[key] !== null && input[key] !== '') {
            return input[key];
        }
        return defVal;
    };
    const base = options && options.base ? options.base : DEFAULT_PARAMS;
    const errors = [];
    const baud = Number(take('baud_rate', base.baud_rate));
    if (!Number.isInteger(baud) || BAUD_RATES.indexOf(baud) === -1) {
        errors.push('波特率无效，支持：' + BAUD_RATES.join('、'));
    }
    const dataBits = Number(take('data_bits', base.data_bits));
    if (DATA_BITS.indexOf(dataBits) === -1) errors.push('数据位仅支持 5、6、7、8');
    const stopBits = Number(take('stop_bits', base.stop_bits));
    if (STOP_BITS.indexOf(stopBits) === -1) errors.push('停止位仅支持 1、1.5、2');
    const parity = String(take('parity', base.parity)).toLowerCase();
    if (PARITY.indexOf(parity) === -1) errors.push('校验位仅支持 none、even、odd、mark、space');
    const flow = String(take('flow_control', base.flow_control)).toLowerCase();
    if (FLOW_CONTROL.indexOf(flow) === -1) errors.push('流控制仅支持 none、hardware、software');
    const timeout = Number(take('receive_timeout_ms', base.receive_timeout_ms));
    if (!Number.isInteger(timeout) || timeout < 10 || timeout > 60000) {
        errors.push('接收超时须为 10~60000 毫秒');
    }
    const writeTimeout = Number(take('write_timeout_ms', base.write_timeout_ms));
    if (!Number.isInteger(writeTimeout) || writeTimeout < 10 || writeTimeout > 60000) {
        errors.push('写入超时须为 10~60000 毫秒');
    }
    const bufferLimit = Number(take('buffer_limit_bytes', base.buffer_limit_bytes));
    if (!Number.isInteger(bufferLimit) || bufferLimit < 1024 || bufferLimit > 1048576) {
        errors.push('数据缓冲上限须为 1024~1048576 字节');
    }
    const autoReconnect = normalizeBool(take('auto_reconnect', base.auto_reconnect), true);
    if (autoReconnect === null) errors.push('自动重连必须为布尔值');
    const reconnectInterval = Number(take('reconnect_interval_ms', base.reconnect_interval_ms));
    if (!Number.isInteger(reconnectInterval) || reconnectInterval < 200 || reconnectInterval > 600000) {
        errors.push('自动重连间隔须为 200~600000 毫秒');
    }
    if (errors.length) return { ok: false, errors, params: null };
    return {
        ok: true,
        errors: [],
        params: {
            baud_rate: baud,
            data_bits: dataBits,
            stop_bits: stopBits,
            parity,
            flow_control: flow,
            receive_timeout_ms: timeout,
            write_timeout_ms: writeTimeout,
            buffer_limit_bytes: bufferLimit,
            auto_reconnect: autoReconnect,
            reconnect_interval_ms: reconnectInterval
        }
    };
}

function toSerialPortOptions(portName, params) {
    const p = params || DEFAULT_PARAMS;
    const flow = p.flow_control || 'none';
    return {
        path: portName,
        baudRate: Number(p.baud_rate) || 9600,
        dataBits: Number(p.data_bits) || 8,
        stopBits: Number(p.stop_bits) || 1,
        parity: p.parity || 'none',
        rtscts: flow === 'hardware',
        xon: flow === 'software',
        xoff: flow === 'software',
        autoOpen: false,
        lock: true
    };
}

function checkAccess(file, depsFs) {
    const f = depsFs || fs;
    if (!f || typeof f.accessSync !== 'function') return null;
    try {
        f.accessSync(file, (f.constants && (f.constants.R_OK | f.constants.W_OK)) || 6);
        return true;
    } catch (_) {
        return false;
    }
}

function linuxDevicePaths(depsFs) {
    const f = depsFs || fs;
    const out = [];
    if (!f || typeof f.readdirSync !== 'function') return out;
    try {
        const names = f.readdirSync('/dev');
        names.forEach((name) => {
            if (/^tty(S|USB|ACM|AMA)\d+[A-Za-z0-9]*$/.test(name)) out.push('/dev/' + name);
        });
    } catch (_) { /* 无 /dev 目录或不可读 */ }
    return out;
}

/** 枚举端口；options 可注入 platform / serialPort / fs 供单测。 */
async function enumeratePorts(options) {
    const opts = options || {};
    const platform = opts.platform || process.platform;
    const sp = opts.serialPort !== undefined ? opts.serialPort : loadSerialPort();
    const depsFs = opts.fs || fs;
    const info = platformInfo();
    if (!sp || typeof sp.SerialPort === 'undefined' || typeof sp.SerialPort.list !== 'function') {
        return {
            ok: false,
            platform,
            supported: false,
            reason: sp === null ? 'serialport 依赖不可用' : '当前运行环境不支持串口枚举',
            ports: []
        };
    }
    let list = [];
    try {
        list = await sp.SerialPort.list();
    } catch (err) {
        return { ok: false, platform, supported: false, reason: '枚举串口失败：' + (err.message || err), ports: [] };
    }
    const seen = new Set();
    const ports = [];
    (Array.isArray(list) ? list : []).forEach((p) => {
        const pathName = String(p && p.path || '').trim();
        if (!pathName || seen.has(pathName)) return;
        seen.add(pathName);
        ports.push({
            path: pathName,
            manufacturer: p.manufacturer || '',
            serial_number: p.serialNumber || '',
            pnp_id: p.pnpId || '',
            location: p.location || '',
            product_id: p.productId || '',
            vendor_id: p.vendorId || '',
            accessible: platform === 'linux' ? checkAccess(pathName, depsFs) : null
        });
    });
    if (platform === 'linux') {
        linuxDevicePaths(depsFs).forEach((pathName) => {
            if (seen.has(pathName)) return;
            seen.add(pathName);
            ports.push({
                path: pathName,
                manufacturer: '',
                serial_number: '',
                pnp_id: '',
                location: '',
                product_id: '',
                vendor_id: '',
                accessible: checkAccess(pathName, depsFs)
            });
        });
    }
    ports.sort((a, b) => a.path.localeCompare(b.path, 'en', { numeric: true }));
    return { ok: true, platform, supported: info.supported, reason: info.reason || '', ports };
}

function capabilities() {
    return {
        baud_rates: BAUD_RATES.slice(),
        data_bits: DATA_BITS.slice(),
        stop_bits: STOP_BITS.slice(),
        parity: PARITY.slice(),
        flow_control: FLOW_CONTROL.slice()
    };
}

function linuxPermissionHint() {
    return 'Linux 请勿使用 root 运行：将运行用户加入 dialout 组（sudo usermod -aG dialout <用户>，重新登录后生效），并确认串口设备对运行用户可读写。';
}

module.exports = {
    BAUD_RATES,
    DATA_BITS,
    STOP_BITS,
    PARITY,
    FLOW_CONTROL,
    DEFAULT_PARAMS,
    loadSerialPort,
    platformInfo,
    validatePortName,
    validateParams,
    toSerialPortOptions,
    enumeratePorts,
    capabilities,
    linuxPermissionHint,
    normalizeBool
};
