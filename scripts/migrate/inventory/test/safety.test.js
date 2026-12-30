'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const legacy = require('../../33_inventory_v3_simplify');
const cli = require('../cli');

test('原危险迁移入口拒绝 --apply/--force', () => {
    assert.throws(() => legacy.assertSafeArgs(['--apply']), /禁止/);
    assert.throws(() => legacy.assertSafeArgs(['--execute']), /禁止/);
    assert.throws(() => legacy.assertSafeArgs(['--force']), /禁止/);
});

test('只读预检参数不被拦截', () => {
    assert.doesNotThrow(() => legacy.assertSafeArgs(['preflight', '--confirm-db=dispatch']));
    assert.doesNotThrow(() => cli.assertSafeArgs([]));
});

test('33 脚本不再包含破坏性 SQL 或通配删除', () => {
    const file = path.join(__dirname, '..', '..', '33_inventory_v3_simplify.js');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!/DROP\s+TABLE|TRUNCATE|RENAME\s+TABLE/i.test(text));
    assert.ok(!/inv_%/.test(text));
    assert.ok(!/schema\.ensure/.test(text));
});

test('CLI 默认不包含写操作关键字', () => {
    const file = path.join(__dirname, '..', 'cli.js');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!/INSERT\s+INTO|UPDATE\s+`|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE/i.test(text));
});
