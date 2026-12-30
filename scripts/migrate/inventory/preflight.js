/**
 * Inventory 只读预检编排。
 * 只调用 SELECT / information_schema / 文件读取；不执行任何写操作。
 */
'use strict';

const fingerprint = require('./fingerprint');
const metadata = require('./metadata');

async function runPreflight(conn, opts) {
    const options = opts || {};
    const identity = await metadata.collectDbIdentity(conn);
    const issues = [];

    if (options.expectedDb && String(identity.db || '') !== String(options.expectedDb)) {
        issues.push({ code: 'DB_IDENTITY_MISMATCH', expected: options.expectedDb, actual: identity.db });
    }

    const meta = await metadata.collectDatabaseMeta(conn, (t) => t.startsWith('inv_'));
    const classification = fingerprint.classifyDatabase(meta);
    const diff = fingerprint.diffExpected(meta, classification);

    let forms = { status: 'SKIPPED', reason: 'forms tables missing' };
    const formsTables = ['forms_stock_items', 'forms_submissions', 'forms_submission_versions', 'forms_files'];
    let hasForms = true;
    for (const t of formsTables) {
        if (!(await metadata.tableExists(conn, t))) { hasForms = false; break; }
    }
    if (hasForms) {
        forms = await metadata.collectFormsAudit(conn, { uploadsDir: options.formsUploadsDir });
    }

    const blocked = [];
    if (issues.length) blocked.push(...issues.map((i) => i.code));
    if (classification.state === 'BLOCKED' || classification.state === 'MIXED') blocked.push(classification.blockCode || 'BLOCKED');
    if (diff.status === 'RECOVERY_REQUIRED') blocked.push('SCHEMA_DIFF');
    if (forms.status === 'FORMS_UNSAFE') blocked.push('FORMS_UNSAFE');

    return {
        generated_at: new Date().toISOString(),
        identity,
        expected_db: options.expectedDb || null,
        overall: blocked.length ? 'BLOCKED' : 'PRECHECK_OK',
        block_codes: Array.from(new Set(blocked)),
        classification,
        schema_diff: diff,
        forms,
        safety: {
            read_only: true,
            no_ddl: true,
            no_dml: true,
            no_rename: true,
            no_drop: true
        }
    };
}

module.exports = { runPreflight };
