/**
 * 91_perf_check.js —— 迁移后关键接口响应时间（内网 HTTP）
 *
 * 仅记录当前值；迁移前未采集同口径基线，报告中按“无基线”说明。
 * 用法：BASE_URL=... MIG_TEST_USER=... MIG_TEST_PASS=... node scripts/migrate/91_perf_check.js
 */
'use strict';

const http = require('http');
const url = new URL(process.env.BASE_URL || 'http://192.168.1.18:12000');
const N = Number(process.env.PERF_ROUNDS || 5) || 5;

function req(p, o = {}) {
    const started = process.hrtime.bigint();
    return new Promise((resolve, reject) => {
        const r = http.request({
            hostname: url.hostname, port: url.port, path: p, method: o.method || 'GET',
            headers: Object.assign({ 'X-Forwarded-Proto': 'https', Accept: 'application/json' }, o.headers || {})
        }, (res) => {
            let t = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { t += c; });
            res.on('end', () => {
                const ms = Number(process.hrtime.bigint() - started) / 1e6;
                let json = null;
                try { json = JSON.parse(t); } catch (_) { /* ignore */ }
                resolve({ status: res.statusCode, json, ms, headers: res.headers });
            });
        });
        r.on('error', reject);
        if (o.body) r.write(o.body);
        r.end();
    });
}

function stats(list) {
    const s = list.slice().sort((a, b) => a - b);
    return {
        min: Number(s[0].toFixed(1)),
        p50: Number(s[Math.floor(s.length / 2)].toFixed(1)),
        max: Number(s[s.length - 1].toFixed(1))
    };
}

(async () => {
    const login = await req('/rms/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'username=' + encodeURIComponent(process.env.MIG_TEST_USER) + '&password=' + encodeURIComponent(process.env.MIG_TEST_PASS)
    });
    const cookie = (login.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
    const H = { Cookie: cookie };

    const ov = await req('/rms/api/overview', { headers: H });
    const evId = ov.json && ov.json.events && ov.json.events.length ? ov.json.events[0].id : null;
    const endpoints = [
        ['/api/health', '/api/health', {}],
        ['/rms/api/overview', '/rms/api/overview', H],
        ['/rtls/api/devices', '/rtls/api/devices', H],
        ['/rtls/api/indoor/buildings', '/rtls/api/indoor/buildings', H]
    ];
    if (evId) endpoints.push(['/rms/api/events/{id}', '/rms/api/events/' + evId, H]);

    const out = [];
    for (const [name, p, headers] of endpoints) {
        const times = [];
        let last = null;
        for (let i = 0; i < N; i += 1) {
            const x = await req(p, { headers });
            times.push(x.ms);
            last = x;
        }
        out.push({ endpoint: name, status: last.status, ms: stats(times) });
        console.log(name + ' status=' + last.status + ' min=' + stats(times).min + ' p50=' + stats(times).p50 + ' max=' + stats(times).max);
    }
    console.log(JSON.stringify({ rounds: N, results: out }));
})().catch((e) => { console.error('ERR ' + e.message); process.exit(1); });
