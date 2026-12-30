'use strict';

const test = require('node:test');
const assert = require('node:assert');
const N = require('../normalize');

const COLS = [
    { name: 'id', type: 'int' },
    { name: 'name', type: 'varchar(64)' },
    { name: 'qty', type: 'int' },
    { name: 'price', type: 'decimal(10,2)' },
    { name: 'at', type: 'datetime' },
    { name: 'blob', type: 'varbinary(16)' }
];

test('NULL 与空字符串不同', () => {
    assert.notStrictEqual(N.canonicalValue(null, 'varchar(10)'), N.canonicalValue('', 'varchar(10)'));
});

test('行哈希与行顺序无关', () => {
    const a = { id: 1, name: 'a', qty: null, price: '1.20', at: '2026-01-01 00:00:00', blob: Buffer.from('x') };
    const b = { id: 2, name: '', qty: 0, price: '0.00', at: '2026-01-02 00:00:00', blob: null };
    assert.strictEqual(N.hashRows([a, b], COLS), N.hashRows([b, a], COLS));
});

test('内容变化会改变哈希', () => {
    const a = { id: 1, name: 'a', qty: 1, price: '1.00', at: null, blob: null };
    const b = Object.assign({}, a, { qty: 2 });
    assert.notStrictEqual(N.hashRows([a], COLS), N.hashRows([b], COLS));
});

test('Decimal 不做浮点转换', () => {
    assert.strictEqual(N.canonicalValue('1.20', 'decimal(10,2)'), 'N:1.20');
    assert.notStrictEqual(N.canonicalValue('1.2', 'decimal(10,2)'), 'N:1.20');
});

test('二进制使用小写 hex', () => {
    assert.strictEqual(N.canonicalValue(Buffer.from([0xAB, 0xCD]), 'varbinary(2)'), 'X:abcd');
});
