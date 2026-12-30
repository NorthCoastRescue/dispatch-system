/**
 * 90_regression_test.js —— 迁移后 HTTP 回归（无需浏览器）
 *
 * 生产 TRUST_PROXY=1 时 express-session 只在 HTTPS 下下发 session cookie；
 * 本脚本走内网 HTTP，因此用 SESSION_SECRET 现场签名同一条 session cookie，
 * 并与 Bearer token 一起发送（仅测试，不改变服务端配置）。
 *
 * 用法：
 *   BASE_URL=http://192.168.1.18:12000 MIG_ENV_ROOT="\\\\192.168.1.18\\统一平台" \
 *   MIG_TEST_USER=xxx MIG_TEST_PASS=xxx node scripts/migrate/90_regression_test.js
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const BASE = (process.env.BASE_URL || 'http://192.168.1.18:12000').replace(/\/+$/, '');
const results = [];
// 生产 TRUST_PROXY=1：通过内网 HTTP 访问时，用 X-Forwarded-Proto 模拟反代后的 HTTPS，
// 这样 express-session 才会下发 Secure 的 __Host- session cookie。
const PROXY_HEADERS = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '10.0.0.9' };

function record(name, ok, detail) {
    results.push({ name, ok, detail });
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : ''));
}

function request(pathname, opts = {}) {
    const url = new URL(BASE + pathname);
    const body = opts.body || null;
    const headers = Object.assign({ 'Accept': 'application/json' }, PROXY_HEADERS, opts.headers || {});
    if (body != null && headers['Content-Type'] == null) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    if (body != null) headers['Content-Length'] = Buffer.byteLength(body);
    return new Promise((resolve, reject) => {
        const r = http.request({
            hostname: url.hostname,
            port: url.port || 80,
            path: url.pathname + url.search,
            method: opts.method || 'GET',
            headers
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch (_) { /* not json */ }
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        r.on('error', reject);
        if (body != null) r.write(body);
        r.end();
    });
}

function cookieHeader(setCookie) {
    const list = setCookie || [];
    return list.map((c) => String(c).split(';')[0]).join('; ');
}

async function main() {
    const health = await request('/api/health');
    const db = health.json && health.json.database;
    record('/api/health 200', health.status === 200, 'status=' + health.status);
    record('core/telemetry 同库', !!(db && db.connected && db.core && db.telemetry && db.same_database), JSON.stringify(db || null));

    const login = await request('/login.php');
    record('/login.php 200', login.status === 200, 'status=' + login.status);

    const prs = await request('/api/public-report-status');
    record('/api/public-report-status 200', prs.status === 200 && !!prs.json, 'status=' + prs.status);

    const report = await request('/rms/report.html');
    record('/rms/report.html 200', report.status === 200, 'status=' + report.status);

    const sess = await request('/api/session');
    record('/api/session 未登录 success:false', sess.status === 200 && sess.json && sess.json.success === false, '');

    const qr = await request('/rms/api/qr/resolve?token=__invalid__');
    record('无效二维码被拒绝', qr.status === 403 || qr.status === 404 || qr.status === 410, 'status=' + qr.status);

    const user = process.env.MIG_TEST_USER;
    const pass = process.env.MIG_TEST_PASS;
    if (!user || !pass) {
        console.log('SKIP 认证链路（未提供 MIG_TEST_USER / MIG_TEST_PASS）');
    } else {
        const body = 'username=' + encodeURIComponent(user) + '&password=' + encodeURIComponent(pass);
        const r = await request('/rms/api/login', { method: 'POST', body });
        const rj = r.json;
        record('RMS 登录', r.status === 200 && rj && rj.success === true,
            'status=' + r.status + (rj && rj.message ? ' msg=' + rj.message : ''));

        const cookie = cookieHeader(r.headers['set-cookie']);
        record('会话 Cookie 已获取', /__Host-dispatch\.sid=/.test(cookie) || /dispatch\.sid=/.test(cookie), 'len=' + cookie.length);

        const H = { 'Accept': 'application/json', 'Cookie': cookie };

        const sessX = await request('/api/session', { headers: H });
        record('/api/session 登录态', sessX.status === 200 && sessX.json && sessX.json.success === true,
            'status=' + sessX.status + ' user=' + (sessX.json && sessX.json.user ? sessX.json.user.username : '-'));

        const ov = await request('/rms/api/overview', { headers: H });
        const events = (ov.json && ov.json.events) || [];
        record('调度总览 /rms/api/overview', ov.status === 200 && ov.json && ov.json.success === true,
            'status=' + ov.status + ' events=' + events.length + ' users=' + ((ov.json && ov.json.users) || []).length);

        if (events.length) {
            const evId = events[0].id;
            const det = await request('/rms/api/events/' + evId, { headers: H });
            record('事件详情 /rms/api/events/' + evId, det.status === 200 && det.json && det.json.success === true,
                'status=' + det.status + ' title=' + (det.json && det.json.event ? det.json.event.event_no : '-'));
            const tasks = await request('/rms/api/events/' + evId + '/tasks', { headers: H });
            record('已废弃任务接口不可访问', tasks.status === 404,
                'status=' + tasks.status);
        } else {
            record('事件详情/任务列表', true, 'SKIP 当前无事件');
        }

        const rtlsChecks = [
            ['RTLS 设备 /rtls/api/devices', '/rtls/api/devices', (x) => x.status === 200 && Array.isArray(x.json)],
            ['RTLS 建筑 /rtls/api/indoor/buildings', '/rtls/api/indoor/buildings', (x) => x.json && x.json.success === true],
            ['RTLS 当前位置 /rtls/api/positions/current', '/rtls/api/positions/current', (x) => x.json && x.json.success === true],
            ['RTLS 绑定 /rtls/api/bindings', '/rtls/api/bindings', (x) => x.json && x.json.success === true],
            ['RTLS 地图 bootstrap', '/rtls/api/map/bootstrap', (x) => x.json && x.json.success === true],
            ['RTLS KML 列表', '/rtls/api/kml/list', (x) => x.json && x.json.success === true],
            ['RTLS 设备统计', '/rtls/api/device-stats', (x) => x.status === 200 && x.json],
            ['RTLS 活动信息', '/rtls/api/event-info', (x) => x.status === 200 && x.json],
            ['二维码管理列表', '/rms/api/qr/list', (x) => x.json && x.json.success === true],
            ['运行配置读取', '/api/runtime-config', (x) => x.json && x.json.success === true],
            ['平面图文件可访问', '/rtls/uploads/floorplans/aad4c63109e1819c528ac67454cfc319.jpg', (x) => x.status === 200],
            ['MQTT/DB 运行状态', '/rtls/api/mqtt-status', (x) => x.status === 200 && !!x.json]
        ];
        for (const [name, p, check] of rtlsChecks) {
            const x = await request(p, { headers: H });
            let ok = false;
            try { ok = !!check(x); } catch (_) { ok = false; }
            record(name, ok, 'status=' + x.status + (x.json && x.json.message ? ' msg=' + x.json.message : ''));
        }
    }

    const failed = results.filter((x) => !x.ok).length;
    console.log('\n合计 ' + results.length + ' 项，失败 ' + failed + ' 项');
    process.exit(failed ? 1 : 0);
}

main().catch((err) => {
    console.error('ERR ' + (err && err.message ? err.message : err));
    process.exit(1);
});
