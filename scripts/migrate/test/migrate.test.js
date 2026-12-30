'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizeDdl, topoSort, references } = require('../00_generate_schema');
const lib = require('../lib');

test('normalizeDdl 统一字符集并去掉自增当前值', () => {
    const src = "CREATE TABLE `t` (\n  `name` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT NULL\n) ENGINE=InnoDB AUTO_INCREMENT=518251 DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci";
    const out = normalizeDdl(src);
    assert.match(out, /CREATE TABLE IF NOT EXISTS `t`/);
    assert.match(out, /CHARSET=utf8mb4/);
    assert.match(out, /COLLATE=utf8mb4_0900_ai_ci/);
    assert.ok(!/utf8mb3|utf8mb4_unicode_ci|AUTO_INCREMENT=/.test(out));
});

test('references 提取外键目标', () => {
    const ddl = "CREATE TABLE `a` (id int, CONSTRAINT fk FOREIGN KEY (id) REFERENCES `b` (id))";
    assert.deepStrictEqual(references(ddl), ['b']);
});

test('topoSort 保证被引用表先创建', () => {
    const items = [
        { name: 'event_assignments', ddl: 'REFERENCES `events` (id)' },
        { name: 'events', ddl: 'REFERENCES `qr_codes` (id)' },
        { name: 'qr_codes', ddl: 'PRIMARY KEY (id)' }
    ];
    const order = topoSort(items).map((i) => i.name);
    assert.ok(order.indexOf('qr_codes') < order.indexOf('events'));
    assert.ok(order.indexOf('events') < order.indexOf('event_assignments'));
});

test('loadEnvFile 解析注释/引号/BOM', () => {
    const file = path.join(os.tmpdir(), 'migrate-test-' + Date.now() + '.env');
    fs.writeFileSync(file, '\uFEFF# c\nDB_HOST=127.0.0.1\nDB_PASSWORD="a=b"\nDB_NAME=dispatch\n', 'utf8');
    const env = lib.loadEnvFile(file);
    assert.strictEqual(env.DB_HOST, '127.0.0.1');
    assert.strictEqual(env.DB_PASSWORD, 'a=b');
    assert.strictEqual(env.DB_NAME, 'dispatch');
    fs.unlinkSync(file);
});

test('rowHash 对相同内容稳定、对差异敏感', () => {
    const cols = ['id', 'name', 'n'];
    const a = lib.rowHash({ id: 1, name: '张三', n: null }, cols);
    const b = lib.rowHash({ id: 1, name: '张三', n: null }, cols);
    const c = lib.rowHash({ id: 1, name: '张三', n: 0 }, cols);
    assert.strictEqual(a, b);
    assert.notStrictEqual(a, c);
});
