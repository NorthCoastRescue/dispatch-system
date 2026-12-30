#!/usr/bin/env node
/**
 * GB28181 协议服务启停脚本（不依赖 pm2/systemd）。
 *
 * 用法：
 *   node scripts/gb28181/service.js start [sip|media|all] [--env-file=<path>]
 *   node scripts/gb28181/service.js stop  [sip|media|all]
 *   node scripts/gb28181/service.js restart [sip|media|all]
 *   node scripts/gb28181/service.js status [sip|media|all]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const dotenv = require('dotenv');

const ROOT = path.resolve(__dirname, '..', '..');
const RUN_DIR = path.join(ROOT, 'services', 'gb28181', 'run');
const LOG_DIR = path.join(ROOT, 'services', 'gb28181', 'logs');

const TARGETS = {
    sip: path.join(ROOT, 'services', 'gb28181', 'sip', 'index.js'),
    media: path.join(ROOT, 'services', 'gb28181', 'media', 'index.js')
};

function parseArgs(argv) {
    const flags = {};
    const positional = [];
    for (const item of argv) {
        if (item.startsWith('--')) {
            const idx = item.indexOf('=');
            if (idx > 0) flags[item.slice(2, idx)] = item.slice(idx + 1);
            else flags[item.slice(2)] = true;
        } else {
            positional.push(item);
        }
    }
    return { action: positional[0] || 'status', target: positional[1] || 'all', flags };
}

function envFilePath(flags) {
    if (flags['env-file']) return path.resolve(String(flags['env-file']));
    if (process.env.GB28181_ENV_FILE) return path.resolve(process.env.GB28181_ENV_FILE);
    return path.join(ROOT, '.env');
}

function readEnv(file) {
    if (!fs.existsSync(file)) return {};
    return dotenv.parse(fs.readFileSync(file));
}

function pick(env, key, fallback = '') {
    if (process.env[key] !== undefined && process.env[key] !== '') return String(process.env[key]);
    if (env[key] !== undefined && env[key] !== '') return String(env[key]);
    return String(fallback);
}

function ensureDirs() {
    for (const dir of [RUN_DIR, LOG_DIR]) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

function pidFile(target) {
    return path.join(RUN_DIR, target + '.pid');
}

function logFile(target) {
    return path.join(LOG_DIR, target + '.log');
}

function readPid(target) {
    try {
        const pid = Number(fs.readFileSync(pidFile(target), 'utf8').trim());
        return Number.isFinite(pid) && pid > 0 ? pid : 0;
    } catch (_) {
        return 0;
    }
}

function alive(pid) {
    if (!pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (_) {
        return false;
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function healthPort(env, target) {
    return target === 'sip'
        ? Number(pick(env, 'GB28181_SIP_HEALTH_PORT', '5970'))
        : Number(pick(env, 'GB28181_MEDIA_HEALTH_PORT', '5971'));
}

function probe(port) {
    return new Promise((resolve) => {
        const req = http.get({
            host: '127.0.0.1',
            port,
            path: '/health',
            timeout: 1200
        }, (res) => {
            let text = '';
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => {
                try {
                    resolve({ running: true, status: res.statusCode, body: JSON.parse(text) });
                } catch (_) {
                    resolve({ running: true, status: res.statusCode, body: null });
                }
            });
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', (err) => resolve({ running: false, error: err.message }));
    });
}

function tail(file, lines = 20) {
    try {
        const all = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
        return all.slice(-lines).join('\n');
    } catch (_) {
        return '';
    }
}

async function start(target, env, envFile) {
    if (alive(readPid(target))) {
        console.log(target + ': 已在运行 pid=' + readPid(target));
        return true;
    }
    const out = fs.openSync(logFile(target), 'a');
    const baseUrl = pick(env, 'AREON_BASE_URL', 'http://127.0.0.1:' + pick(env, 'PORT', '3000'));
    const child = spawn(process.execPath, [TARGETS[target]], {
        cwd: ROOT,
        detached: true,
        stdio: ['ignore', out, out],
        env: Object.assign({}, process.env, {
            GB28181_ENV_FILE: envFile,
            AREON_BASE_URL: baseUrl
        })
    });
    child.unref();
    fs.writeFileSync(pidFile(target), String(child.pid));

    await sleep(900);
    if (!alive(child.pid)) {
        console.error(target + ': 启动失败，日志如下');
        console.error(tail(logFile(target)));
        try { fs.unlinkSync(pidFile(target)); } catch (_) {}
        return false;
    }
    console.log(target + ': 已启动 pid=' + child.pid + ' log=' + logFile(target));
    return true;
}

async function stop(target) {
    const pid = readPid(target);
    if (!alive(pid)) {
        try { fs.unlinkSync(pidFile(target)); } catch (_) {}
        console.log(target + ': 未在运行');
        return true;
    }
    try {
        process.kill(pid, 'SIGTERM');
    } catch (_) {}
    for (let i = 0; i < 25; i++) {
        if (!alive(pid)) break;
        await sleep(200);
    }
    if (alive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch (_) {}
        await sleep(200);
    }
    try { fs.unlinkSync(pidFile(target)); } catch (_) {}
    console.log(target + ': 已停止');
    return true;
}

async function status(target, env) {
    const pid = readPid(target);
    const running = alive(pid);
    const probeResult = await probe(healthPort(env, target));
    console.log(JSON.stringify({
        target,
        pid: pid || null,
        process_alive: running,
        health: probeResult
    }));
    return running && probeResult.running;
}

async function main() {
    const { action, target, flags } = parseArgs(process.argv.slice(2));
    if (target !== 'all' && !TARGETS[target]) {
        console.error('未知目标：' + target + '（可选 sip|media|all）');
        process.exit(1);
    }
    ensureDirs();
    const envFile = envFilePath(flags);
    const env = readEnv(envFile);
    const list = target === 'all' ? Object.keys(TARGETS) : [target];

    if (action === 'start') {
        let ok = true;
        for (const item of list) ok = (await start(item, env, envFile)) && ok;
        process.exit(ok ? 0 : 1);
    }
    if (action === 'stop') {
        for (const item of list) await stop(item);
        return;
    }
    if (action === 'restart') {
        for (const item of list) await stop(item);
        let ok = true;
        for (const item of list) ok = (await start(item, env, envFile)) && ok;
        process.exit(ok ? 0 : 1);
    }
    if (action === 'status') {
        let ok = true;
        for (const item of list) ok = (await status(item, env)) && ok;
        process.exit(ok ? 0 : 1);
    }
    console.error('未知动作：' + action);
    process.exit(1);
}

main().catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
});
