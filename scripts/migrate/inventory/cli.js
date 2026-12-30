#!/usr/bin/env node
/**
 * Inventory B 阶段只读 CLI。
 *
 * 默认只读；任何 --apply/--execute/--force 都会被拒绝。
 * 不执行 DDL/DML/RENAME/DROP/TRUNCATE。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const { targetConfig, createConnection } = require('../lib');
const { runPreflight } = require('./preflight');
const ledger = require('./ledger');
const conflictApproval = require('./conflictApproval');
const recovery = require('./recoveryDiagnosis');
const metadata = require('./metadata');

const BLOCKED_FLAGS = ['--apply', '--execute', '--force', '--write', '--migrate'];

function assertSafeArgs(argv) {
    const bad = (argv || []).filter((a) => BLOCKED_FLAGS.includes(a));
    if (bad.length) {
        const err = new Error('B 阶段禁止执行破坏性参数：' + bad.join(', '));
        err.code = 'DESTRUCTIVE_FLAG_BLOCKED';
        throw err;
    }
}

function parseArgs(argv) {
    const out = { _: [], flags: {} };
    (argv || []).forEach((a) => {
        if (a.startsWith('--')) {
            const i = a.indexOf('=');
            if (i === -1) out.flags[a.slice(2)] = true;
            else out.flags[a.slice(2, i)] = a.slice(i + 1);
        } else out._.push(a);
    });
    return out;
}

function readJson(file) {
    const abs = path.resolve(file);
    if (!fs.existsSync(abs)) throw new Error('文件不存在：' + file);
    return JSON.parse(fs.readFileSync(abs, 'utf8'));
}

async function withDb(fn) {
    const cfg = targetConfig();
    const conn = await createConnection(cfg, 'inventory-preflight');
    try { return await fn(conn); } finally { await conn.end().catch(() => {}); }
}

async function main(argv) {
    assertSafeArgs(argv);
    const args = parseArgs(argv);
    const cmd = args._[0] || 'preflight';
    const confirmDb = args.flags['confirm-db'] || process.env.MIGRATE_CONFIRM_DB || '';

    if (['preflight', 'diff', 'forms-audit'].includes(cmd)) {
        if (!confirmDb) throw new Error('必须提供 --confirm-db=<库名> 进行数据库身份确认');
        const report = await withDb(async (conn) => {
            if (cmd === 'forms-audit') {
                return { forms: await metadata.collectFormsAudit(conn, { uploadsDir: args.flags['forms-uploads'] }) };
            }
            return runPreflight(conn, {
                expectedDb: confirmDb,
                formsUploadsDir: args.flags['forms-uploads']
            });
        });
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
        if (report.overall === 'BLOCKED' || (report.forms && report.forms.status === 'FORMS_UNSAFE')) process.exitCode = 2;
        return;
    }

    if (cmd === 'ledger-check') {
        const file = args._[1];
        const data = readJson(file);
        const rows = Array.isArray(data) ? data : data.rows;
        const result = {
            ledger: ledger.validateLedgerRows(rows),
            attempts: data.attempts ? ledger.validateAttempts(data.attempts) : { ok: true, issues: [] },
            batches: data.batches ? ledger.validateBatches(data.batches) : { ok: true, issues: [] },
            final_snapshots: data.final_snapshots ? ledger.validateFinalSnapshots(data.final_snapshots) : { ok: true, issues: [] },
            stock_lines: data.stock_lines ? ledger.validateStockLines(data.stock_lines, data.target_actual || {}) : { ok: true, issues: [] }
        };
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
        if (!result.ledger.ok || !result.attempts.ok || !result.batches.ok || !result.final_snapshots.ok || !result.stock_lines.ok) process.exitCode = 2;
        return;
    }

    if (cmd === 'conflict-check') {
        const doc = readJson(args._[1]);
        const current = readJson(args._[2]);
        const result = conflictApproval.validateResolutionFile(doc, current);
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
        if (!result.ok) process.exitCode = 2;
        return;
    }

    if (cmd === 'recover-diagnose') {
        const data = readJson(args._[1]);
        const result = recovery.diagnose(data);
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
        if (result.state === 'RECOVERY_REQUIRED' || result.state === 'BLOCKED') process.exitCode = 2;
        return;
    }

    throw new Error('未知子命令：' + cmd);
}

if (require.main === module) {
    main(process.argv.slice(2)).catch((err) => {
        console.error('[inventory-cli] ' + (err && err.message ? err.message : err));
        process.exit(1);
    });
}

module.exports = { BLOCKED_FLAGS, assertSafeArgs, parseArgs, main };
