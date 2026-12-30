/**
 * 设备管理阶段三：解析模板 / 设备绑定 / 标准化入库 / 组织隔离的真实 HTTP + MySQL 集成测试。
 *
 * 仅在隔离测试环境运行时执行（默认 skip）：
 *   1) 先启动测试环境：node .test-env/start-test.js（12001 / areon_test）
 *   2) 设置 AREON_DEVICE_PARSER_IT=1 后运行：
 *      node --test scripts/migrate/test/device_parser_integration.test.js
 *
 * 严格保护：只读取 .test-env/app/.env，拒绝连接非 areon_test 数据库。
 * 测试数据统一使用 IT_PARSER_ / TEST-PARSER-IT- / IT-PARSER- 前缀，结束后清理。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');

const RUN_IT = process.env.AREON_DEVICE_PARSER_IT === '1';
const ROOT = path.join(__dirname, '..', '..', '..');
const TEST_DIR = path.join(ROOT, '_dev', '.test-env');
const BASE = process.env.AREON_TEST_BASE || 'http://127.0.0.1:12001';

const DEVICE_A = 'TEST-PARSER-IT-A';
const DEVICE_B = 'TEST-PARSER-IT-B';
const KEY_A = 'IT_PARSER_A';
const KEY_B = 'IT_PARSER_B';
const KEY_GLOBAL = 'IT_PARSER_GLOBAL';
const KEY_DRAFT = 'IT_PARSER_DRAFT';
const KEY_BAD = 'IT_PARSER_BAD';
const KEY_A_SCOPED = 'IT_PARSER_A_SCOPED';
const USER_A = 'it_parser_a';
const USER_B = 'it_parser_b';
const USER_PASSWORD = 'Areon@Test2026';
const ROLE_A_NAME = 'IT-PARSER-A';
const ROLE_B_NAME = 'IT-PARSER-B';

const SCHEMA_A = {
    root: 'object',
    required: ['ts', 'env.temp'],
    required_metrics: ['temperature'],
    fields: {
        ts: { type: 'string', required: true },
        'env.temp': { type: 'number', min: -50, max: 300 },
        'env.humi': { type: 'number' },
        'env.meta.status': { type: 'string' }
    }
};
const MAPPING_A = {
    time: { source: 'ts', type: 'datetime', time_format: 'auto' },
    fields: [
        { metric: 'temperature', source: 'env.temp', type: 'number', required: true, unit: 'C', unit_from: 'F' },
        { metric: 'humidity', source: 'env.humi', type: 'number', default: 55, unit: '%' },
        { metric: 'device_status', source: 'env.meta.status', type: 'string', required: false }
    ]
};
const MAPPING_A_V2 = {
    time: { source: 'ts', type: 'datetime', time_format: 'auto' },
    fields: [
        { metric: 'temperature', source: 'env.temp', type: 'number', required: true, unit: 'C', unit_from: 'F' },
        { metric: 'humidity', source: 'env.humi', type: 'number', default: 60, unit: '%' },
        { metric: 'device_status', source: 'env.meta.status', type: 'string', required: false }
    ]
};
const SCHEMA_B = {
    root: 'array',
    fields: {
        '[].t': { type: 'number' },
        '[].h': { type: 'number' }
    }
};
const MAPPING_B = {
    fields: [
        { metric: 'temperature', source: '[].t', type: 'number', required: true, unit: 'C', unit_from: 'F' },
        { metric: 'humidity', source: '[].h', type: 'number', default: 40, unit: '%' }
    ]
};

function readAdminCreds() {
    const out = {};
    const text = fs.readFileSync(path.join(TEST_DIR, 'test-admin.txt'), 'utf8');
    text.split(/\r?\n/).forEach((line) => {
        const i = line.indexOf('=');
        if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
    });
    return out;
}

function readPermCreds() {
    try {
        return JSON.parse(fs.readFileSync(path.join(TEST_DIR, 'perm-users.json'), 'utf8'));
    } catch (_) {
        return {};
    }
}

function createClient(base) {
    const jar = new Map();
    function absorb(res) {
        const list = typeof res.headers.getSetCookie === 'function'
            ? res.headers.getSetCookie()
            : [res.headers.get('set-cookie')].filter(Boolean);
        list.forEach((c) => {
            const pair = String(c).split(';')[0];
            const i = pair.indexOf('=');
            if (i > 0) jar.set(pair.slice(0, i), pair);
        });
    }
    function cookieHeader() {
        return Array.from(jar.values()).join('; ');
    }
    async function raw(method, url, options) {
        const opts = options && Object.prototype.hasOwnProperty.call(options, 'body')
            ? options
            : { body: options };
        const headers = Object.assign({ Accept: 'application/json', Cookie: cookieHeader() }, opts.headers || {});
        let body;
        if (opts.body !== undefined) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(opts.body);
        }
        const res = await fetch(base + url, { method, headers, body, redirect: 'manual' });
        absorb(res);
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* html */ }
        return { status: res.status, headers: res.headers, json, text };
    }
    async function login(username, password) {
        const page = await fetch(base + '/login.php');
        absorb(page);
        const html = await page.text();
        const m = html.match(/name="csrf_token" value="([^"]+)"/);
        if (!m) throw new Error('登录页未找到 csrf_token');
        const res = await fetch(base + '/login.php', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader() },
            body: new URLSearchParams({ csrf_token: m[1], username, password }).toString(),
            redirect: 'manual'
        });
        absorb(res);
        if (res.status !== 302) throw new Error('登录失败: ' + username + ' status=' + res.status);
        await new Promise((resolve) => setTimeout(resolve, 600));
        const dash = await fetch(base + '/dashboard.php', { headers: { Cookie: cookieHeader() }, redirect: 'manual' });
        absorb(dash);
        if (dash.status !== 200) throw new Error('登录态未建立: ' + username + ' status=' + dash.status);
    }
    async function csrfMeta() {
        const res = await fetch(base + '/permissions.php', { headers: { Cookie: cookieHeader() }, redirect: 'manual' });
        absorb(res);
        const html = await res.text();
        if (res.status !== 200) throw new Error('读取 csrf meta 失败: status=' + res.status);
        const m = html.match(/<meta name="csrf-token" content="([^"]+)">/);
        if (!m) throw new Error('页面未包含 csrf meta');
        return m[1];
    }
    return { raw, login, csrfMeta, cookieHeader };
}

function expectStatus(res, status, label) {
    assert.strictEqual(
        res.status, status,
        label + ' 期望 HTTP ' + status + '，实际 ' + res.status + ' body=' + String(res.text || '').slice(0, 400)
    );
    return res.json;
}

async function openDb() {
    const env = dotenv.parse(fs.readFileSync(path.join(TEST_DIR, 'app', '.env')));
    if (env.DB_NAME !== 'areon_test') throw new Error('拒绝连接非测试库: ' + env.DB_NAME);
    return mysql.createConnection({
        host: env.DB_HOST,
        port: Number(env.DB_PORT || 3306),
        user: env.DB_USER,
        password: env.DB_PASSWORD,
        database: env.DB_NAME
    });
}

test('阶段三：解析模板、标准化数据与组织隔离（真实 HTTP + areon_test）', {
    skip: RUN_IT ? false : '设置 AREON_DEVICE_PARSER_IT=1 并启动 .test-env 测试服务后执行',
    timeout: 180000
}, async () => {
    const db = await openDb();
    const adminCreds = readAdminCreds();
    const permCreds = readPermCreds();
    const admin = createClient(BASE);
    const scopedA = createClient(BASE);
    const scopedB = createClient(BASE);
    const viewOnly = createClient(BASE);
    const anon = createClient(BASE);
    let roleAId = 0;
    let roleBId = 0;
    let adminCsrf = '';

    async function cleanupDevices() {
        for (const no of [DEVICE_A, DEVICE_B]) {
            const res = await admin.raw('DELETE', '/device/api/devices/' + encodeURIComponent(no), {
                body: { confirm_no: no, reason: 'IT 预清理' }
            });
            if (![200, 404].includes(res.status)) {
                // 若设备不存在或已被删除，继续执行数据库清理
            }
        }
    }

    async function cleanupDb() {
        await db.query(
            `DELETE FROM device_data_points
              WHERE device_no IN (?, ?)
                 OR parser_id IN (SELECT id FROM device_parsers WHERE parser_key LIKE 'IT_PARSER_%')`,
            [DEVICE_A, DEVICE_B]
        );
        await db.query(
            `DELETE FROM device_parser_bindings
              WHERE parser_id IN (SELECT id FROM device_parsers WHERE parser_key LIKE 'IT_PARSER_%')`
        );
        await db.query(
            `DELETE FROM device_admin_logs
              WHERE device_id IN (?, ?) OR device_id LIKE 'parser:IT_PARSER_%'`,
            [DEVICE_A, DEVICE_B]
        );
        await db.query('DELETE FROM device_tombstones WHERE device_no IN (?, ?)', [DEVICE_A, DEVICE_B]);
        await db.query("DELETE FROM device_parsers WHERE parser_key LIKE 'IT_PARSER_%'");
        await db.query(
            `DELETE FROM perm_role_grants WHERE role_id IN
                (SELECT id FROM perm_roles WHERE name IN (?, ?))`, [ROLE_A_NAME, ROLE_B_NAME]
        );
        await db.query(
            `DELETE FROM perm_user_roles WHERE user_id IN
                (SELECT id FROM users WHERE username IN (?, ?)) OR role_id IN
                (SELECT id FROM perm_roles WHERE name IN (?, ?))`,
            [USER_A, USER_B, ROLE_A_NAME, ROLE_B_NAME]
        );
        await db.query('DELETE FROM perm_roles WHERE name IN (?, ?)', [ROLE_A_NAME, ROLE_B_NAME]);
    }

    async function ensureTestUser(username) {
        const [rows] = await db.query('SELECT id FROM users WHERE username=? LIMIT 1', [username]);
        const hash = bcrypt.hashSync(USER_PASSWORD, 10);
        if (rows.length) {
            await db.query(
                `UPDATE users SET password_hash=?, role='member', disabled=0, password_pending=0,
                        totp_enabled=0 WHERE id=?`, [hash, rows[0].id]
            );
            return Number(rows[0].id);
        }
        const [res] = await db.query(
            `INSERT INTO users (username, password_hash, role, status, member_id, disabled, password_pending, totp_enabled, is_owner)
             VALUES (?, ?, 'member', 6, NULL, 0, 0, 0, 0)`, [username, hash]
        );
        return Number(res.insertId);
    }

    try {
        /* ---------- 1. 准备隔离账号（真实 DB 用户 + 真实权限角色 API） ---------- */
        await admin.login(adminCreds.username, adminCreds.password);
        await cleanupDevices();
        await cleanupDb();

        const userAId = await ensureTestUser(USER_A);
        const userBId = await ensureTestUser(USER_B);

        adminCsrf = await admin.csrfMeta();
        const grantsOf = (branchId) => [
            { branch_id: branchId, site_id: 0, agency_id: 0, permission_code: 'device.parser.manage' },
            { branch_id: branchId, site_id: 0, agency_id: 0, permission_code: 'device.data.view' },
            { branch_id: branchId, site_id: 0, agency_id: 0, permission_code: 'device.manage' },
            { branch_id: branchId, site_id: 0, agency_id: 0, permission_code: 'device.view' }
        ];
        const createRole = async (name, desc, branchId) => {
            const res = expectStatus(await admin.raw('POST', '/api/access/roles', {
                name, description: desc, csrf_token: adminCsrf
            }), 200, '创建测试角色 ' + name);
            const id = Number(res.role.id);
            expectStatus(await admin.raw('PUT', '/api/access/roles/' + id + '/grants', {
                csrf_token: adminCsrf, grants: grantsOf(branchId)
            }), 200, '写入测试角色授权 ' + name);
            return id;
        };
        roleAId = await createRole(ROLE_A_NAME, '阶段三集成测试-组织A', 1);
        roleBId = await createRole(ROLE_B_NAME, '阶段三集成测试-组织B', 13);
        expectStatus(await admin.raw('PUT', '/api/access/members/' + userAId + '/roles', {
            csrf_token: adminCsrf, role_ids: [roleAId]
        }), 200, '分配角色A');
        expectStatus(await admin.raw('PUT', '/api/access/members/' + userBId + '/roles', {
            csrf_token: adminCsrf, role_ids: [roleBId]
        }), 200, '分配角色B');

        await scopedA.login(USER_A, USER_PASSWORD);
        await scopedB.login(USER_B, USER_PASSWORD);
        const viewCred = permCreds.perm_view_nomap_a;
        if (viewCred && viewCred.password) await viewOnly.login('perm_view_nomap_a', viewCred.password);

        /* ---------- 2. 未授权访问与页面守卫 ---------- */
        let r = await anon.raw('GET', '/device/parsers.html');
        assert.strictEqual(r.status, 302, '未登录访问模板页应跳转登录');
        assert.ok(String(r.headers.get('location') || '').includes('login.php'));
        expectStatus(await anon.raw('GET', '/device/api/parsers'), 401, '未登录调用模板 API');
        if (viewCred && viewCred.password) {
            expectStatus(await viewOnly.raw('GET', '/device/parsers.html'), 403, '无解析模板权限访问页面');
            expectStatus(await viewOnly.raw('GET', '/device/api/parsers'), 403, '无解析模板权限调用 API');
        }
        expectStatus(await scopedA.raw('GET', '/device/parsers.html'), 200, '组织A管理员访问模板页');

        /* ---------- 3. 登记测试设备 ---------- */
        expectStatus(await admin.raw('POST', '/device/api/devices', {
            device_no: DEVICE_A, name: '解析集成设备A', device_type: 'sensor', branch_id: 1
        }), 201, '创建设备 A');
        expectStatus(await admin.raw('POST', '/device/api/devices', {
            device_no: DEVICE_B, name: '解析集成设备B', device_type: 'sensor', branch_id: 13
        }), 201, '创建设备 B');

        /* ---------- 4. 模板创建、校验、编辑、发布、版本 ---------- */
        const createA = expectStatus(await admin.raw('POST', '/device/api/parsers', {
            parser_key: KEY_A, name: 'IT 模板A v1', description: '阶段三集成测试',
            branch_id: 1, site_id: 0, agency_id: 0,
            schema_json: SCHEMA_A, mapping_json: MAPPING_A
        }), 201, '创建模板 A');
        const parserA1 = createA.data;
        assert.strictEqual(parserA1.status, 'draft');
        assert.strictEqual(parserA1.version, 1);
        assert.strictEqual(parserA1.format, 'json');
        assert.match(parserA1.checksum, /^[0-9a-f]{64}$/);
        assert.deepStrictEqual(parserA1.schema_json, SCHEMA_A);

        expectStatus(await admin.raw('POST', '/device/api/parsers', {
            parser_key: KEY_A, name: '重复', branch_id: 1, schema_json: SCHEMA_A, mapping_json: MAPPING_A
        }), 409, '同组织重复模板标识');

        expectStatus(await admin.raw('POST', '/device/api/parsers', {
            parser_key: KEY_BAD, name: '非法单位模板', branch_id: 1,
            schema_json: SCHEMA_A,
            mapping_json: {
                time: { source: 'ts', type: 'datetime' },
                fields: [{ metric: 'temperature', source: 'env.temp', type: 'number', unit: 'C', unit_from: 'kg' }]
            }
        }), 400, '非法单位转换模板');

        const edited = expectStatus(await admin.raw('PUT', '/device/api/parsers/' + parserA1.id, {
            name: 'IT 模板A v1（已编辑）', description: '编辑草稿'
        }), 200, '编辑草稿模板');
        assert.strictEqual(edited.data.name, 'IT 模板A v1（已编辑）');
        assert.strictEqual(edited.data.status, 'draft');

        const published = expectStatus(await admin.raw('POST', '/device/api/parsers/' + parserA1.id + '/publish', {}), 200, '发布模板 A v1');
        assert.strictEqual(published.data.status, 'active');
        assert.ok(published.data.published_at);

        expectStatus(await admin.raw('PUT', '/device/api/parsers/' + parserA1.id, { name: '不应允许' }), 409, '已发布版本不可原地修改');

        const createB = expectStatus(await admin.raw('POST', '/device/api/parsers', {
            parser_key: KEY_B, name: 'IT 模板B 数组', branch_id: 13, site_id: 0, agency_id: 0,
            schema_json: SCHEMA_B, mapping_json: MAPPING_B
        }), 201, '创建组织B模板');
        const parserB = createB.data;
        expectStatus(await admin.raw('POST', '/device/api/parsers/' + parserB.id + '/publish', {}), 200, '发布组织B模板');

        const createGlobal = expectStatus(await admin.raw('POST', '/device/api/parsers', {
            parser_key: KEY_GLOBAL, name: 'IT 全局模板', branch_id: 0, site_id: 0, agency_id: 0,
            schema_json: SCHEMA_A, mapping_json: MAPPING_A
        }), 201, '创建全局模板');
        const parserGlobal = createGlobal.data;
        expectStatus(await admin.raw('POST', '/device/api/parsers/' + parserGlobal.id + '/publish', {}), 200, '发布全局模板');

        /* ---------- 5. 组织隔离 ---------- */
        const listA = expectStatus(await scopedA.raw('GET', '/device/api/parsers?size=100'), 200, '组织A读取模板列表');
        const keysA = listA.data.items.map((p) => p.parser_key);
        assert.ok(keysA.includes(KEY_A), '组织A应看到本组织模板');
        assert.ok(keysA.includes(KEY_GLOBAL), '组织A应看到全局模板');
        assert.ok(!keysA.includes(KEY_B), '组织A不应看到组织B模板');
        const listB = expectStatus(await scopedB.raw('GET', '/device/api/parsers?size=100'), 200, '组织B读取模板列表');
        const keysB = listB.data.items.map((p) => p.parser_key);
        assert.ok(keysB.includes(KEY_B), '组织B应看到本组织模板');
        assert.ok(!keysB.includes(KEY_A), '组织B不应看到组织A模板');

        expectStatus(await scopedA.raw('GET', '/device/api/parsers/' + parserB.id), 403, '组织A读取组织B模板详情');
        expectStatus(await scopedB.raw('GET', '/device/api/parsers/' + parserA1.id), 403, '组织B读取组织A模板详情');
        expectStatus(await scopedA.raw('POST', '/device/api/parsers', {
            parser_key: KEY_A_SCOPED, name: '越权组织模板', branch_id: 13,
            schema_json: SCHEMA_A, mapping_json: MAPPING_A
        }), 403, '组织A在组织B创建模板');

        const scopedCreated = expectStatus(await scopedA.raw('POST', '/device/api/parsers', {
            parser_key: KEY_A_SCOPED, name: '组织A自建模板', branch_id: 1,
            schema_json: SCHEMA_A, mapping_json: MAPPING_A
        }), 201, '组织A在自身范围创建模板');
        assert.strictEqual(scopedCreated.data.branch_id, 1);
        expectStatus(await admin.raw('DELETE', '/device/api/parsers/' + scopedCreated.data.id), 200, '删除未引用草稿模板');

        expectStatus(await scopedA.raw('PUT', '/device/api/parsers/' + parserGlobal.id, { name: '越权修改' }), 403, '组织A修改全局模板');
        expectStatus(await scopedA.raw('POST', '/device/api/parsers/' + parserGlobal.id + '/disable', {}), 403, '组织A停用全局模板');
        expectStatus(await scopedA.raw('DELETE', '/device/api/parsers/' + parserGlobal.id), 403, '组织A删除全局模板');

        expectStatus(await admin.raw('PUT', '/device/api/devices/' + DEVICE_B + '/parser', {
            parser_id: parserA1.id
        }), 400, '组织1模板绑定到组织B设备应被拒绝');

        /* ---------- 6. 绑定、试解析、标准化入库与解析失败保护 ---------- */
        const bindDraft = expectStatus(await scopedA.raw('POST', '/device/api/parsers', {
            parser_key: KEY_DRAFT, name: '草稿模板', branch_id: 1,
            schema_json: SCHEMA_A, mapping_json: MAPPING_A
        }), 201, '创建草稿模板');
        expectStatus(await scopedA.raw('PUT', '/device/api/devices/' + DEVICE_A + '/parser', {
            parser_id: bindDraft.data.id
        }), 400, '设备绑定草稿模板应被拒绝');
        expectStatus(await scopedA.raw('DELETE', '/device/api/parsers/' + bindDraft.data.id), 200, '从生命周期删除草稿模板');

        const bindA = expectStatus(await scopedA.raw('PUT', '/device/api/devices/' + DEVICE_A + '/parser', {
            parser_id: parserA1.id
        }), 200, '组织A绑定设备A到模板A v1');
        assert.strictEqual(bindA.data.binding.parser_key, KEY_A);
        assert.strictEqual(bindA.data.binding.version, 1);
        assert.strictEqual(bindA.data.binding.binding_enabled, true);

        const gotBind = expectStatus(await scopedA.raw('GET', '/device/api/devices/' + DEVICE_A + '/parser'), 200, '读取设备A绑定');
        assert.strictEqual(gotBind.data.binding.id, parserA1.id);

        const msg1 = JSON.stringify({ ts: '2026-12-20T08:30:00', env: { temp: 77, meta: { status: 'ok' } } });
        const previewOk = expectStatus(await scopedA.raw('POST', '/device/api/parsers/' + parserA1.id + '/preview', {
            raw: msg1
        }), 200, '模板试解析成功');
        assert.strictEqual(previewOk.data.ok, true);
        assert.strictEqual(previewOk.data.points.length, 3);
        assert.strictEqual(previewOk.data.captured_at, '2026-12-20 08:30:00');
        assert.strictEqual(previewOk.data.captured_at_source, 'device');
        const previewBad = expectStatus(await scopedA.raw('POST', '/device/api/parsers/' + parserA1.id + '/preview', {
            raw: '{bad'
        }), 200, '模板试解析非法 JSON');
        assert.strictEqual(previewBad.data.ok, false);
        assert.strictEqual(previewBad.data.error.code, 'invalid_json');

        const ingest1 = expectStatus(await scopedA.raw('POST', '/device/api/devices/' + DEVICE_A + '/parser/ingest', {
            raw: msg1, source: 'mqtt'
        }), 201, '设备A入库成功消息');
        assert.strictEqual(ingest1.data.allowed, true);
        assert.strictEqual(ingest1.data.points_inserted, 3);
        assert.strictEqual(ingest1.data.parser_version, 1);

        expectStatus(await scopedA.raw('POST', '/device/api/devices/' + DEVICE_A + '/parser/ingest', {
            raw: '{bad', source: 'mqtt'
        }), 400, '设备A入库非法 JSON');
        const huge = '{"ts":"2026-12-20T08:30:00","env":{"temp":70},"pad":"' + 'x'.repeat(70000) + '"}';
        expectStatus(await scopedA.raw('POST', '/device/api/devices/' + DEVICE_A + '/parser/ingest', {
            raw: huge, source: 'mqtt'
        }), 400, '设备A入库超大消息');

        const pointsAfterFail = expectStatus(await scopedA.raw('GET', '/device/api/devices/' + DEVICE_A + '/data-points?size=100'), 200, '读取设备A标准化数据');
        assert.strictEqual(pointsAfterFail.data.total, 3, '解析失败不得污染设备正常数据');
        const tempPoint = pointsAfterFail.data.items.find((p) => p.metric_code === 'temperature');
        assert.strictEqual(tempPoint.value_num, 25);
        assert.strictEqual(tempPoint.unit, 'C');
        assert.strictEqual(tempPoint.device_no, DEVICE_A);
        assert.strictEqual(tempPoint.source, 'mqtt');
        assert.strictEqual(tempPoint.captured_at_source, 'device');
        assert.strictEqual(tempPoint.parser_key, KEY_A);
        assert.strictEqual(tempPoint.parser_version, 1);
        assert.strictEqual(tempPoint.raw_json, msg1, '标准化数据应保留原始消息用于追溯');
        const humiPoint = pointsAfterFail.data.items.find((p) => p.metric_code === 'humidity');
        assert.strictEqual(humiPoint.value_num, 55, '缺失字段应使用模板默认值');

        /* ---------- 7. 停用模板不影响历史数据与审计；新版本替代 ---------- */
        const disabled = expectStatus(await scopedA.raw('POST', '/device/api/parsers/' + parserA1.id + '/disable', {}), 200, '停用模板 A v1');
        assert.strictEqual(disabled.data.status, 'disabled');
        expectStatus(await scopedA.raw('POST', '/device/api/parsers/' + parserA1.id + '/disable', {}), 409, '重复停用模板');

        expectStatus(await scopedA.raw('POST', '/device/api/devices/' + DEVICE_A + '/parser/ingest', {
            raw: msg1, source: 'mqtt'
        }), 409, '停用模板后拒绝新数据');
        const pointsAfterDisable = expectStatus(await scopedA.raw('GET', '/device/api/devices/' + DEVICE_A + '/data-points?size=100'), 200, '停用后读取历史数据');
        assert.strictEqual(pointsAfterDisable.data.total, 3, '停用模板不得影响历史数据');

        expectStatus(await scopedA.raw('PUT', '/device/api/devices/' + DEVICE_A + '/parser', {
            parser_id: parserA1.id
        }), 400, '停用模板不可再绑定');

        const v2 = expectStatus(await scopedA.raw('POST', '/device/api/parsers/' + parserA1.id + '/versions', {
            name: 'IT 模板A v2', schema_json: SCHEMA_A, mapping_json: MAPPING_A_V2
        }), 201, '创建模板 A v2');
        const parserA2 = v2.data;
        assert.strictEqual(parserA2.version, 2);
        assert.strictEqual(parserA2.status, 'draft');
        expectStatus(await scopedA.raw('POST', '/device/api/parsers/' + parserA2.id + '/publish', {}), 200, '发布模板 A v2');
        expectStatus(await scopedA.raw('PUT', '/device/api/devices/' + DEVICE_A + '/parser', {
            parser_id: parserA2.id
        }), 200, '设备A改绑模板A v2');

        const msg2 = JSON.stringify({ ts: '2026-12-20T09:00:00', env: { temp: 68, humi: 80 } });
        const ingest2 = expectStatus(await scopedA.raw('POST', '/device/api/devices/' + DEVICE_A + '/parser/ingest', {
            raw: msg2, source: 'mqtt'
        }), 201, '设备A入库 v2 消息');
        assert.strictEqual(ingest2.data.points_inserted, 2);
        assert.strictEqual(ingest2.data.parser_version, 2);
        const pointsV2 = expectStatus(await scopedA.raw('GET', '/device/api/devices/' + DEVICE_A + '/data-points?size=100'), 200, '读取 v2 数据');
        assert.strictEqual(pointsV2.data.total, 5);
        const v2temp = pointsV2.data.items.find((p) => p.parser_version === 2 && p.metric_code === 'temperature');
        assert.strictEqual(v2temp.value_num, 20);

        expectStatus(await scopedA.raw('DELETE', '/device/api/devices/' + DEVICE_A + '/parser'), 200, '解绑设备A');
        expectStatus(await scopedA.raw('POST', '/device/api/devices/' + DEVICE_A + '/parser/ingest', {
            raw: msg2, source: 'mqtt'
        }), 409, '解绑后拒绝新数据');
        expectStatus(await scopedA.raw('DELETE', '/device/api/parsers/' + parserA1.id), 409, '有历史数据模板不可删除');
        expectStatus(await scopedA.raw('DELETE', '/device/api/parsers/' + parserA2.id), 409, '被历史数据引用模板不可删除');

        /* ---------- 8. 组织B：数组 JSON 解析与隔离边界 ---------- */
        expectStatus(await scopedA.raw('PUT', '/device/api/devices/' + DEVICE_B + '/parser', {
            parser_id: parserA1.id
        }), 403, '组织A不可绑定组织B设备');
        expectStatus(await scopedB.raw('PUT', '/device/api/devices/' + DEVICE_B + '/parser', {
            parser_id: parserA1.id
        }), 403, '组织B不可使用组织A模板');

        const bindB = expectStatus(await scopedB.raw('PUT', '/device/api/devices/' + DEVICE_B + '/parser', {
            parser_id: parserB.id
        }), 200, '组织B绑定设备B到模板B');
        assert.strictEqual(bindB.data.binding.parser_key, KEY_B);

        const arrayRaw = JSON.stringify([{ t: 68, h: 70 }, { t: 77 }]);
        const ingestB = expectStatus(await scopedB.raw('POST', '/device/api/devices/' + DEVICE_B + '/parser/ingest', {
            raw: arrayRaw, source: 'rs232'
        }), 201, '组织B数组消息入库');
        assert.strictEqual(ingestB.data.points_inserted, 3);
        assert.strictEqual(ingestB.data.captured_at_source, 'received');
        const pointsB = expectStatus(await scopedB.raw('GET', '/device/api/devices/' + DEVICE_B + '/data-points?size=100'), 200, '读取设备B数据');
        assert.strictEqual(pointsB.data.total, 3);
        const tempsB = pointsB.data.items.filter((p) => p.metric_code === 'temperature').map((p) => p.value_num).sort((a, b) => a - b);
        assert.deepStrictEqual(tempsB, [20, 25]);
        const humisB = pointsB.data.items.filter((p) => p.metric_code === 'humidity').map((p) => p.value_num);
        assert.deepStrictEqual(humisB, [70]);
        assert.strictEqual(pointsB.data.items[0].source, 'rs232');
        assert.strictEqual(pointsB.data.items[0].raw_json, arrayRaw);

        expectStatus(await scopedA.raw('GET', '/device/api/devices/' + DEVICE_B + '/data-points'), 403, '组织A读取组织B设备数据');
        expectStatus(await scopedB.raw('GET', '/device/api/devices/' + DEVICE_A + '/data-points'), 403, '组织B读取组织A设备数据');
        if (viewCred && viewCred.password) {
            expectStatus(await viewOnly.raw('GET', '/device/api/devices/' + DEVICE_A + '/data-points'), 403, '无标准化数据权限读取数据');
        }

        /* ---------- 9. 审计记录 ---------- */
        const [parserAudit] = await db.query(
            `SELECT action, device_id, before_json, after_json FROM device_admin_logs
              WHERE device_id=? ORDER BY id ASC`,
            ['parser:' + KEY_A]
        );
        const parserActions = new Set(parserAudit.map((r) => r.action));
        ['parser.create', 'parser.update', 'parser.publish', 'parser.disable'].forEach((a) => {
            assert.ok(parserActions.has(a), '缺少模板审计动作: ' + a);
        });
        const [deviceAudit] = await db.query(
            `SELECT action FROM device_admin_logs WHERE device_id=? ORDER BY id ASC`, [DEVICE_A]
        );
        const deviceActions = deviceAudit.map((r) => r.action);
        assert.ok(deviceActions.includes('parser.bind'), '缺少设备绑定审计');
        assert.ok(deviceActions.includes('parser.unbind'), '缺少设备解绑审计');

        /* ---------- 10. 设备删除后历史数据与原始消息仍可追溯 ---------- */
        expectStatus(await admin.raw('DELETE', '/device/api/devices/' + DEVICE_A, {
            confirm_no: DEVICE_A, reason: '阶段三集成测试：验证历史保留'
        }), 200, '删除设备A');
        const [[nullCount]] = await db.query(
            `SELECT COUNT(*) AS c FROM device_data_points WHERE device_no=? AND device_id IS NULL`, [DEVICE_A]
        );
        assert.strictEqual(Number(nullCount.c), 5, '设备删除后历史数据 device_id 应置空并保留');
        const [[tomb]] = await db.query(
            'SELECT COUNT(*) AS c FROM device_tombstones WHERE device_no=?', [DEVICE_A]
        );
        assert.strictEqual(Number(tomb.c), 1, '设备删除应保留 tombstone');

        const historyAdmin = expectStatus(await admin.raw('GET', '/device/api/devices/' + DEVICE_A + '/data-points?size=100'), 200, '管理员读取已删除设备历史数据');
        assert.strictEqual(historyAdmin.data.total, 5);
        assert.ok(historyAdmin.data.items.every((p) => p.raw_json && p.device_no === DEVICE_A));
        const historyA = expectStatus(await scopedA.raw('GET', '/device/api/devices/' + DEVICE_A + '/data-points?size=100'), 200, '组织A读取历史组织设备数据');
        assert.strictEqual(historyA.data.total, 5);
        if (viewCred && viewCred.password) {
            expectStatus(await viewOnly.raw('GET', '/device/api/devices/' + DEVICE_A + '/data-points'), 403, '无权限读取已删除设备历史数据');
        }
        expectStatus(await scopedA.raw('GET', '/device/api/parsers/' + parserA1.id), 200, '停用且设备已删除的模板仍可读');
        const [auditAfterDelete] = await db.query(
            `SELECT action FROM device_admin_logs WHERE device_id=?`, [DEVICE_A]
        );
        assert.ok(auditAfterDelete.some((r) => r.action === 'parser.bind'), '设备删除后审计仍保留');

        expectStatus(await admin.raw('DELETE', '/device/api/devices/' + DEVICE_B, {
            confirm_no: DEVICE_B, reason: '阶段三集成测试：清理设备B'
        }), 200, '删除设备B');
        const [[bindLeft]] = await db.query(
            'SELECT COUNT(*) AS c FROM device_parser_bindings WHERE parser_id=?', [parserB.id]
        );
        assert.strictEqual(Number(bindLeft.c), 0, '设备删除后绑定关系应清理');
        const historyB = expectStatus(await scopedB.raw('GET', '/device/api/devices/' + DEVICE_B + '/data-points?size=100'), 200, '组织B读取已删除设备B历史数据');
        assert.strictEqual(historyB.data.total, 3);
    } finally {
        try {
            if (roleAId || roleBId) {
                if (adminCsrf) {
                    for (const id of [roleAId, roleBId]) {
                        if (!id) continue;
                        try {
                            await admin.raw('DELETE', '/api/access/roles/' + id, { csrf_token: adminCsrf });
                        } catch (_) { /* fallback to db cleanup */ }
                    }
                }
            }
        } catch (_) { /* ignore */ }
        try { await cleanupDevices(); } catch (_) { /* ignore */ }
        try { await cleanupDb(); } catch (_) { /* ignore */ }
        try { await db.end(); } catch (_) { /* ignore */ }
    }
});
