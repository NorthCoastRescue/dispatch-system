'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');
const DOCS = path.join(ROOT, 'docs');
function read(rel) {
    const base = rel.endsWith('.md') ? DOCS : ROOT;
    return fs.readFileSync(path.join(base, rel), 'utf8');
}

test('正式技术规范文件存在并互相引用', () => {
    const names = [
        'AREON_API技术规范.md',
        'AREON_权限体系技术规范.md',
        'AREON_认证与安全技术规范.md'
    ];
    names.forEach((name) => assert.ok(fs.statSync(path.join(DOCS, name)).size > 5000, name));
    assert.match(read(names[0]), /AREON_权限体系技术规范\.md/);
    assert.match(read(names[0]), /AREON_认证与安全技术规范\.md/);
    assert.match(read(names[1]), /AREON_API技术规范\.md/);
    assert.match(read(names[1]), /AREON_认证与安全技术规范\.md/);
    assert.match(read(names[2]), /AREON_API技术规范\.md/);
    assert.match(read(names[2]), /AREON_权限体系技术规范\.md/);
});

test('三份正式规范与最终 Dispatch 认证/权限实现一致', () => {
    const names = [
        'AREON_API技术规范.md',
        'AREON_权限体系技术规范.md',
        'AREON_认证与安全技术规范.md'
    ];
    names.forEach((name) => {
        const text = read(name);
        assert.doesNotMatch(text, new RegExp('bei' + 'an', 'i'), name + ' 仍含旧产品标识');
        assert.doesNotMatch(text, /待整改/, name + ' 仍描述未收口整改项');
    });
    const api = read(names[0]);
    const auth = read(names[2]);
    const permission = read(names[1]);
    assert.match(api, /dispatch\.sid/);
    assert.match(auth, /__Host-dispatch\.sid/);
    assert.match(auth, /JWT_ISSUER/);
    assert.match(auth, /JWT_AUDIENCE/);
    assert.match(permission, /权限目录当前共 51 个权限码/);
    assert.match(permission, /原 `rtls\.device\.manage`（GPS 设备管理）已从目录移除/);
    assert.ok(api.includes('REST 直接响应') && api.includes('`dispatch.event.assign`'));
});

test('前端使用的 Socket 写事件均有后端处理器', () => {
    const rms = read('apps/rms/index.js');
    const events = [
        'change_status', 'stop_responding', 'accept_assign', 'reject_assign',
        'trigger_emergency', 'cancel_emergency', 'add_event', 'update_event',
        'complete_event', 'reopen_event', 'assign_event', 'batch_assign_event',
        'unassign_event', 'unicast_message', 'broadcast_message', 'set_commanders'
    ];
    events.forEach((event) => {
        const escaped = event.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        assert.match(rms, new RegExp("socket\\.on\\('" + escaped + "'"), event);
    });
});

test('根级认证、运行配置和全设备登出入口已注册', () => {
    const src = read('server.js');
    [
        '/api/runtime-config',
        '/api/auth/refresh',
        '/api/auth/logout',
        '/api/auth/logout-all',
        '/api/system-settings'
    ].forEach((route) => assert.ok(src.includes(route), route));
});

test('废弃任务接口没有重新注册', () => {
    const rms = read('apps/rms/index.js');
    assert.doesNotMatch(rms, /app\.(get|post|put|patch|delete)\(\s*['"]\/api\/(?:events\/:id\/)?tasks/);
});

test('API 规范包含所有已注册模块路由', () => {
    const doc = read('AREON_API技术规范.md');
    const modules = [
        ['apps/portal/app.js', ''],
        ['apps/rms/index.js', '/rms'],
        ['apps/rtls/app.core.js', '/rtls'],
        ['apps/wbgt/index.js', '/wbgt'],
        ['apps/inventory/index.js', '/inventory'],
        ['apps/forms/index.js', '/forms']
    ];
    const missing = [];
    for (const [file, prefix] of modules) {
        const src = read(file);
        const re = /app\.(get|post|put|patch|delete|all)\(\s*(?:\['([^']+)'(?:\s*,\s*'([^']+)')?\]|'([^']+)'|"([^"]+)"|`([^`]+)`)/g;
        let match;
        while ((match = re.exec(src))) {
            const paths = (match[4] || match[5] || match[6])
                ? [match[4] || match[5] || match[6]]
                : [match[2], match[3]].filter(Boolean);
            paths.forEach((route) => {
                const line = match[1].toUpperCase().padEnd(6) + ' ' + prefix + route;
                if (!doc.includes(line)) missing.push(line);
            });
        }
    }
    assert.deepStrictEqual(missing, []);
});
