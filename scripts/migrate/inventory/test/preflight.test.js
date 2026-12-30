'use strict';

const test = require('node:test');
const assert = require('node:assert');
const metadata = require('../metadata');
const { runPreflight } = require('../preflight');
const F = require('./fixtures');

function withStubs(stubs, fn) {
    const originals = {};
    Object.keys(stubs).forEach((k) => { originals[k] = metadata[k]; metadata[k] = stubs[k]; });
    return Promise.resolve().then(fn).finally(() => {
        Object.keys(originals).forEach((k) => { metadata[k] = originals[k]; });
    });
}

test('preflight：V2_ONLY 只读通过', async () => {
    await withStubs({
        collectDbIdentity: async () => ({ db: 'dispatch', version: '8.0.36' }),
        collectDatabaseMeta: async () => F.v2Database(true),
        tableExists: async () => false,
        collectFormsAudit: async () => ({ status: 'SKIPPED' })
    }, async () => {
        const r = await runPreflight({}, { expectedDb: 'dispatch' });
        assert.strictEqual(r.overall, 'PRECHECK_OK');
        assert.strictEqual(r.classification.state, 'V2_ONLY');
        assert.strictEqual(r.safety.read_only, true);
    });
});

test('preflight：库名不匹配阻断', async () => {
    await withStubs({
        collectDbIdentity: async () => ({ db: 'other' }),
        collectDatabaseMeta: async () => F.v3Runtime(),
        tableExists: async () => false,
        collectFormsAudit: async () => ({ status: 'SKIPPED' })
    }, async () => {
        const r = await runPreflight({}, { expectedDb: 'dispatch' });
        assert.strictEqual(r.overall, 'BLOCKED');
        assert.ok(r.block_codes.includes('DB_IDENTITY_MISMATCH'));
    });
});

test('preflight：Forms 不安全阻断', async () => {
    await withStubs({
        collectDbIdentity: async () => ({ db: 'dispatch' }),
        collectDatabaseMeta: async () => F.v3Runtime(),
        tableExists: async () => true,
        collectFormsAudit: async () => ({ status: 'FORMS_UNSAFE', result: { metrics: {} } })
    }, async () => {
        const r = await runPreflight({}, { expectedDb: 'dispatch' });
        assert.strictEqual(r.overall, 'BLOCKED');
        assert.ok(r.block_codes.includes('FORMS_UNSAFE'));
    });
});
