/**
 * 本地健康检查服务：只绑定回环地址，供 AREON 运维接口与启动脚本探测。
 */
'use strict';

const http = require('http');

function matchRoute(routes, method, pathname) {
    const exact = routes[method + ' ' + pathname];
    if (exact) return exact;
    for (const key of Object.keys(routes)) {
        const sp = key.indexOf(' ');
        if (sp < 0) continue;
        const m = key.slice(0, sp);
        const p = key.slice(sp + 1);
        if (m !== '*' && m !== method) continue;
        if (p.endsWith('*') ? pathname.startsWith(p.slice(0, -1)) : p === pathname) return routes[key];
    }
    return null;
}

function start(role, port, bind, snapshot, routes = {}) {
    const server = http.createServer((req, res) => {
        const pathname = String(req.url || '/').split('?')[0];
        const route = matchRoute(routes, req.method, pathname);
        if (route) {
            let body = '';
            let size = 0;
            req.on('data', (chunk) => {
                size += chunk.length;
                if (size > 65536) {
                    req.destroy();
                    return;
                }
                body += chunk;
            });
            req.on('end', () => {
                Promise.resolve(route(req, res, body)).catch((err) => {
                    if (!res.headersSent) {
                        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
                    }
                    res.end(JSON.stringify({ success: false, message: err.message || '内部错误' }));
                });
            });
            return;
        }
        if (req.method !== 'GET' || (req.url !== '/health' && req.url !== '/')) {
            res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, message: 'not found' }));
            return;
        }
        let body;
        try {
            body = Object.assign({
                ok: true,
                role,
                pid: process.pid,
                uptime_sec: Math.round(process.uptime())
            }, snapshot());
        } catch (err) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, message: err.message }));
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
    });
    server.on('error', (err) => {
        console.error('[gb28181:' + role + '] 健康检查端口启动失败', err.message);
    });
    server.listen(port, bind);
    return server;
}

module.exports = { start };
