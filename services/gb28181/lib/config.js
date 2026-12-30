/**
 * GB28181 协议服务引导配置。
 *
 * 只读取进程级引导参数（密钥、AREON 地址、健康检查端口），业务参数
 * （SIP 端口/域/媒体端口）由 AREON 系统设置通过 /api/gb28181/config 下发。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

const ROOT = path.resolve(__dirname, '..', '..', '..');

function readEnvFile() {
    const file = process.env.GB28181_ENV_FILE
        ? path.resolve(process.env.GB28181_ENV_FILE)
        : path.join(ROOT, '.env');
    if (!fs.existsSync(file)) return {};
    return dotenv.parse(fs.readFileSync(file));
}

const fileEnv = readEnvFile();

function pick(key, fallback = '') {
    const cur = process.env[key];
    if (cur !== undefined && cur !== '') return String(cur);
    const fromFile = fileEnv[key];
    if (fromFile !== undefined && fromFile !== '') return String(fromFile);
    return String(fallback);
}

const serviceKey = pick('GB28181_SERVICE_KEY');
const baseUrl = pick('AREON_BASE_URL', `http://127.0.0.1:${pick('PORT', '3000')}`);

const config = {
    root: ROOT,
    serviceKey,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    healthBind: pick('GB28181_HEALTH_BIND', '127.0.0.1'),
    sipHealthPort: Number(pick('GB28181_SIP_HEALTH_PORT', '5970')),
    mediaHealthPort: Number(pick('GB28181_MEDIA_HEALTH_PORT', '5971')),
    logDir: path.join(ROOT, 'services', 'gb28181', 'logs'),
    runDir: path.join(ROOT, 'services', 'gb28181', 'run')
};

/** 缺少服务密钥时拒绝启动（失败关闭）。 */
function requireServiceKey() {
    if (!config.serviceKey) {
        console.error('[gb28181] 缺少 GB28181_SERVICE_KEY，协议服务拒绝启动');
        process.exit(1);
    }
    return config.serviceKey;
}

module.exports = Object.assign(config, { pick, requireServiceKey });
