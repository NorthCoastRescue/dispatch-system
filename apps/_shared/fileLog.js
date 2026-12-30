/**
 * 运行日志落盘（按天一个文件）
 * - 捕获 console.log / warn / error，方便通过共享目录远程排障
 * - 提供轻量 HTTP 访问日志（仅记录路径，不记录查询串，避免 token 落到磁盘）
 */
'use strict';

const fs = require('fs');
const path = require('path');

let logDir = null;
let installed = false;

function pad(n) {
    return String(n).padStart(2, '0');
}

function currentFile() {
    const d = new Date();
    return 'app-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.log';
}

function write(level, args) {
    if (!logDir) return;
    const parts = args.map((a) => {
        if (typeof a === 'string') return a;
        try { return JSON.stringify(a); } catch (_) { return String(a); }
    });
    const line = new Date().toISOString() + ' [' + level + '] ' + parts.join(' ') + '\n';
    try {
        fs.appendFile(path.join(logDir, currentFile()), line, () => {});
    } catch (_) { /* 写日志失败不影响业务 */ }
}

function install(dir) {
    if (installed) return;
    installed = true;
    logDir = dir;
    try { fs.mkdirSync(logDir, { recursive: true }); } catch (_) { /* ignore */ }
    ['log', 'warn', 'error'].forEach((level) => {
        const orig = console[level] ? console[level].bind(console) : function () {};
        console[level] = function () {
            const args = Array.prototype.slice.call(arguments);
            write(level, args);
            orig.apply(null, args);
        };
    });
}

/** 只记录动态请求，静态资源不落盘 */
function httpLogger() {
    const interesting = /^\/(api\/|rms\/api\/|rtls\/api\/|login\.php$|rms\/report\.html$|rms\/dispatch\.html$|rtls\/setup\.html$)/;
    // 上报相关请求额外记录 Host / UA，便于判断「手机扫码为什么没传上来」
    const reportRelated = /^\/rms\/(report\.html$|api\/(qr\/|public-report))/;
    return function (req, res, next) {
        const p = req.path || '';
        if (!interesting.test(p)) return next();
        const t0 = Date.now();
        res.on('finish', () => {
            const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
            const ip = xf || (req.socket && req.socket.remoteAddress) || '';
            const parts = [req.method, p, res.statusCode, (Date.now() - t0) + 'ms', 'ip=' + ip];
            if (reportRelated.test(p)) {
                parts.push('host=' + String(req.headers.host || '-'));
                const xfh = String(req.headers['x-forwarded-host'] || '').trim();
                if (xfh) parts.push('xfh=' + xfh);
                parts.push('proto=' + req.protocol);
                parts.push('ua=' + String(req.headers['user-agent'] || '-').slice(0, 80).replace(/\s+/g, ' '));
            }
            write('http', parts);
        });
        next();
    };
}

module.exports = { install, httpLogger };
