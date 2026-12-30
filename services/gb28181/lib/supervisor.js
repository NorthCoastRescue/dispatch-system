/**
 * GB28181 SIP/媒体服务随 AREON 启动的进程管理。
 *
 * - 仅在根目录 .env 配置了 GB28181_SERVICE_KEY 时启动；
 * - 健康检查已可达（例如由 service.js 手动启动）时不重复启动；
 * - 子进程 pid 写入 services/gb28181/run，兼容 service.js status/stop；
 * - AREON 退出时向子进程发送停止信号并清理 pid。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const config = require('./config');

const TARGETS = {
    sip: {
        script: path.join(config.root, 'services', 'gb28181', 'sip', 'index.js'),
        port: config.sipHealthPort
    },
    media: {
        script: path.join(config.root, 'services', 'gb28181', 'media', 'index.js'),
        port: config.mediaHealthPort
    }
};

const children = new Map();

function probe(port) {
    return new Promise((resolve) => {
        let done = false;
        const finish = (value) => {
            if (done) return;
            done = true;
            resolve(value);
        };
        const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 800 }, (res) => {
            res.resume();
            res.on('end', () => finish(true));
            res.on('error', () => finish(false));
        });
        req.on('timeout', () => { req.destroy(); finish(false); });
        req.on('error', () => finish(false));
    });
}

function pidFile(target) {
    return path.join(config.runDir, target + '.pid');
}

function logFile(target) {
    return path.join(config.logDir, target + '.log');
}

function removePid(target, pid) {
    try {
        const file = pidFile(target);
        if (fs.existsSync(file) && String(fs.readFileSync(file, 'utf8')).trim() === String(pid)) {
            fs.unlinkSync(file);
        }
    } catch (_) { /* ignore */ }
}

async function startOne(target) {
    const t = TARGETS[target];
    if (!fs.existsSync(t.script)) {
        console.warn('[gb28181] 缺少服务入口，跳过自动启动: ' + t.script);
        return;
    }
    if (await probe(t.port)) {
        console.log('[gb28181] ' + target + ' 服务已在运行，跳过自动启动');
        return;
    }
    fs.mkdirSync(config.logDir, { recursive: true });
    fs.mkdirSync(config.runDir, { recursive: true });
    const out = fs.openSync(logFile(target), 'a');
    let child;
    try {
        child = spawn(process.execPath, [t.script], {
            cwd: config.root,
            env: Object.assign({}, process.env, {
                GB28181_ENV_FILE: path.join(config.root, '.env'),
                AREON_BASE_URL: config.baseUrl
            }),
            stdio: ['ignore', out, out]
        });
    } finally {
        try { fs.closeSync(out); } catch (_) { /* ignore */ }
    }
    children.set(target, child);
    try { fs.writeFileSync(pidFile(target), String(child.pid)); } catch (_) { /* ignore */ }
    child.on('error', (err) => {
        children.delete(target);
        removePid(target, child.pid);
        console.warn('[gb28181] ' + target + ' 启动失败: ' + (err && err.message ? err.message : err));
    });
    child.on('exit', (code, signal) => {
        children.delete(target);
        removePid(target, child.pid);
        console.warn('[gb28181] ' + target + ' 服务已退出 (code=' + code + ', signal=' + (signal || '') + ')');
    });
    console.log('[gb28181] 已随 AREON 启动 ' + target + ' 服务 pid=' + child.pid);
}

async function start() {
    if (!config.serviceKey) {
        console.warn('[gb28181] 未配置 GB28181_SERVICE_KEY，跳过协议服务自动启动');
        return;
    }
    await Promise.all(Object.keys(TARGETS).map((target) => startOne(target).catch((err) => {
        console.warn('[gb28181] ' + target + ' 自动启动失败: ' + (err && err.message ? err.message : err));
    })));
}

function stop() {
    for (const [target, child] of children) {
        try { child.kill('SIGTERM'); } catch (_) { /* ignore */ }
        removePid(target, child.pid);
    }
    children.clear();
}

module.exports = { start, stop };
