'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const verify = require('../../03_verify_backup');

function sha(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('L1：manifest 行数/哈希校验', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-verify-'));
    const label = path.join(root, 'dispatch');
    fs.mkdirSync(path.join(label, 'schema'), { recursive: true });
    fs.mkdirSync(path.join(label, 'data'), { recursive: true });
    const data = path.join(label, 'data', 'inv_stock.ndjson');
    const ddl = path.join(label, 'schema', 'inv_stock.sql');
    fs.writeFileSync(data, '{"id":1}\n', 'utf8');
    fs.writeFileSync(ddl, 'CREATE TABLE `inv_stock` (`id` int);\n', 'utf8');
    const manifest = {
        db: 'dispatch', tables: [{
            table: 'inv_stock', file: 'inv_stock.ndjson', ddl_file: 'inv_stock.sql',
            rows: 1, sha256: sha(data), ddl_sha256: sha(ddl)
        }]
    };
    fs.writeFileSync(path.join(label, 'manifest.json'), JSON.stringify(manifest), 'utf8');
    const r = verify.verifyManifest(root, 'dispatch');
    assert.strictEqual(r.problems.length, 0);
    assert.strictEqual(r.rows, 1);
    fs.rmSync(root, { recursive: true, force: true });
});

test('L1：数据文件哈希不一致被识别', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-verify-'));
    const label = path.join(root, 'dispatch');
    fs.mkdirSync(path.join(label, 'schema'), { recursive: true });
    fs.mkdirSync(path.join(label, 'data'), { recursive: true });
    const data = path.join(label, 'data', 'inv_stock.ndjson');
    const ddl = path.join(label, 'schema', 'inv_stock.sql');
    fs.writeFileSync(data, '{"id":1}\n', 'utf8');
    fs.writeFileSync(ddl, 'CREATE TABLE `inv_stock` (`id` int);\n', 'utf8');
    const manifest = {
        db: 'dispatch', tables: [{
            table: 'inv_stock', file: 'inv_stock.ndjson', ddl_file: 'inv_stock.sql',
            rows: 1, sha256: 'bad', ddl_sha256: sha(ddl)
        }]
    };
    fs.writeFileSync(path.join(label, 'manifest.json'), JSON.stringify(manifest), 'utf8');
    const r = verify.verifyManifest(root, 'dispatch');
    assert.ok(r.problems.some((p) => p.includes('数据校验不一致')));
    fs.rmSync(root, { recursive: true, force: true });
});

test('备份 labels 从 backup-report.json 读取', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-verify-'));
    fs.writeFileSync(path.join(root, 'backup-report.json'), JSON.stringify({ sources: { dispatch: {} } }), 'utf8');
    assert.deepStrictEqual(verify.labelsFrom(root), ['dispatch']);
    fs.rmSync(root, { recursive: true, force: true });
});

test('附件文件 manifest 校验', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-verify-'));
    const dir = path.join(root, 'forms-files');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'a.jpg');
    fs.writeFileSync(f, 'abc', 'utf8');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
        files: [{ path: 'a.jpg', sha256: sha(f) }]
    }), 'utf8');
    const reports = {};
    verify.verifyFiles(root, 'forms-files', reports, 'forms_files');
    assert.strictEqual(reports.forms_files.status, 'PASS');
    fs.rmSync(root, { recursive: true, force: true });
});
