/**
 * 00_generate_schema.js —— 权威 DDL 校验 / 受控导出工具
 *
 * 重要变更（第二阶段整改）：
 *   - 本脚本不再直接覆盖 apps/_shared/sql/schema.sql。
 *   - 默认模式只做“源库 vs 权威基线”的结构比对，输出差异报告；有差异退出码 1。
 *   - 导出模式写到独立文件（默认 schema.generated.sql），不触碰权威文件。
 *   - 只有同时给出 --write --out <权威文件> --confirm-authoritative 才允许覆盖权威文件。
 *
 * 权威来源约定：
 *   - MySQL 权威 = apps/_shared/sql/schema.sql（手工维护、随代码版本管理）。
 *   - 生产库反向导出结果只能作为“校验输入”，不能直接当作权威 DDL。
 *
 * 来源标注规则：
 *   - org / mqttgps：历史来源库，可在连接可用时与源库逐表比对。
 *   - inventory / unified / forms：代码内定义（无独立源库），仅与权威文件自校验，
 *     导出时原样保留，不会因源库缺失而丢失。
 *
 * 用法：
 *   node scripts/migrate/00_generate_schema.js
 *       校验模式：连源库比对，写差异报告到 migration-backups/，有差异退出码 1。
 *
 *   node scripts/migrate/00_generate_schema.js --export [--out <file>]
 *       导出到独立文件（默认 apps/_shared/sql/schema.generated.sql）。
 *
 *   node scripts/migrate/00_generate_schema.js --write --out apps/_shared/sql/schema.sql --confirm-authoritative
 *       显式覆盖权威文件（需双参数确认，谨慎使用）。
 *
 * 可选：
 *   --report <path>   差异报告路径（默认 migration-backups/schema-check-<时间戳>.md）
 *   --allow-drift     允许“源库有、基线无”的表存在（默认视为错误）
 *
 * 环境变量（沿用 scripts/migrate/lib.js 的 sourceConfigs）：
 *   MIGRATE_SOURCE_PORTAL_ENV / MIGRATE_SOURCE_RTLS_ENV / SOURCE_HOST
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT, createConnection, sourceConfigs } = require('./lib');

const AUTHORITATIVE = path.join(ROOT, 'apps', '_shared', 'sql', 'schema.sql');
const DEFAULT_EXPORT = path.join(ROOT, 'apps', '_shared', 'sql', 'schema.generated.sql');

/** 代码内定义、无独立源库的来源标签 */
const CODE_DEFINED_LABELS = ['inventory', 'unified', 'forms'];

const BASE_COLLATIONS = [
    'utf8mb4_unicode_ci', 'utf8mb4_general_ci', 'utf8mb4_0900_ai_ci',
    'utf8mb3_general_ci', 'utf8mb3_unicode_ci'
];

const ARGS = process.argv.slice(2);
const OPT = {
    export: ARGS.includes('--export'),
    write: ARGS.includes('--write'),
    confirm: ARGS.includes('--confirm-authoritative'),
    allowDrift: ARGS.includes('--allow-drift'),
    out: argValue('--out'),
    report: argValue('--report')
};

function argValue(name) {
    const i = ARGS.indexOf(name);
    return i >= 0 ? ARGS[i + 1] : null;
}

function normalizeDdl(ddl) {
    let out = String(ddl);
    out = out.replace(/^CREATE TABLE `/, 'CREATE TABLE IF NOT EXISTS `');
    for (const c of BASE_COLLATIONS) {
        out = out.split('COLLATE ' + c).join('COLLATE utf8mb4_0900_ai_ci');
        out = out.split('COLLATE=' + c).join('COLLATE=utf8mb4_0900_ai_ci');
    }
    out = out.replace(/CHARSET=utf8mb3/g, 'CHARSET=utf8mb4');
    out = out.replace(/CHARACTER SET utf8mb3/g, 'CHARACTER SET utf8mb4');
    out = out.replace(/\sAUTO_INCREMENT=\d+/g, '');
    return out;
}

function references(ddl) {
    const refs = [];
    const re = /REFERENCES `([A-Za-z0-9_]+)`/g;
    let m;
    while ((m = re.exec(ddl))) refs.push(m[1]);
    return refs;
}

function topoSort(items) {
    const byName = new Map(items.map((i) => [i.name, i]));
    const deps = new Map(items.map((i) => [i.name, references(i.ddl).filter((r) => r !== i.name && byName.has(r))]));
    const result = [];
    const state = new Map();
    function visit(name) {
        const st = state.get(name) || 0;
        if (st === 2) return;
        if (st === 1) return;
        state.set(name, 1);
        for (const d of deps.get(name) || []) visit(d);
        state.set(name, 2);
        result.push(byName.get(name));
    }
    for (const i of items) visit(i.name);
    return result;
}

/** 解析权威 schema.sql：逐块提取表名、来源标注、DDL、列与索引 */
function parseAuthoritative() {
    const text = fs.readFileSync(AUTHORITATIVE, 'utf8');
    const tables = new Map();
    const re = /CREATE TABLE IF NOT EXISTS `([^`]+)`/g;
    const marks = [];
    let m;
    while ((m = re.exec(text))) marks.push({ name: m[1], index: m.index });
    for (let i = 0; i < marks.length; i += 1) {
        const start = marks[i].index;
        const end = text.indexOf(';', start);
        const ddl = text.slice(start, end >= 0 ? end : text.length).trim();
        const prev = text.slice(Math.max(0, start - 300), start);
        const srcM = prev.match(/--\s*source:\s*([^\r\n]*)[\r\n]+[^\S\r\n]*$/);
        const label = srcM ? srcM[1].trim() : 'core';
        tables.set(marks[i].name, { name: marks[i].name, label, ddl, ...parseDdl(ddl) });
    }
    return tables;
}

/** 从建表 DDL 中提取列（类型/NULL/默认值）与索引名 */
function parseDdl(ddl) {
    const cols = new Map();
    const indexes = new Map();
    const lines = String(ddl).split(/\r?\n/);
    for (const raw of lines) {
        const line = raw.trim();
        const colM = line.match(/^`([A-Za-z0-9_]+)`\s+([a-z]+(?:\([^)]*\))?(?:\s+unsigned)?)/i);
        if (colM) {
            const name = colM[1];
            const type = colM[2].toLowerCase().replace(/\s+/g, ' ');
            const nullable = !/NOT NULL/i.test(line);
            const defM = line.match(/DEFAULT\s+('(?:[^']|'')*'|[^\s,]+)/i);
            let def = defM ? defM[1] : null;
            if (def != null) {
                def = def.replace(/^'|'$/g, '');
                if (/^null$/i.test(def)) def = null;
                def = def.toLowerCase();
            }
            cols.set(name, { type, nullable, def });
            continue;
        }
        const idxM = line.match(/^(?:UNIQUE\s+)?(?:KEY|INDEX)\s+`([A-Za-z0-9_]+)`/i);
        if (idxM) indexes.set(idxM[1], /^UNIQUE/i.test(line) ? 'unique' : 'key');
    }
    return { cols, indexes };
}

async function collectFromSources() {
    const cfgs = sourceConfigs();
    const collected = new Map();
    const map = [['org', cfgs.core], ['mqttgps', cfgs.rtls]];
    for (const [label, cfg] of map) {
        let conn;
        try {
            conn = await createConnection(cfg, 'source-' + label);
        } catch (err) {
            throw new Error('无法连接来源库 ' + label + '（' + (err && err.message ? err.message : err)
                + '）；校验不能静默跳过，请检查 .env 或 MIGRATE_SOURCE_* 配置');
        }
        try {
            const [rows] = await conn.query(
                "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME"
            );
            for (const row of rows) {
                const t = row.t;
                if (t === 'schema_migrations') continue;
                if (collected.has(t)) {
                    throw new Error('发现重名表（' + t + ' 同时存在于 ' + collected.get(t).label + ' 与 ' + label + '），需人工确认归属');
                }
                const [ddlRows] = await conn.query('SHOW CREATE TABLE `' + t + '`');
                const ddl = normalizeDdl(ddlRows[0]['Create Table']);
                collected.set(t, { name: t, label, ddl, ...parseDdl(ddl) });
            }
        } finally {
            await conn.end();
        }
    }
    return collected;
}

function diffSets(authoritative, sources) {
    // schema_migrations 由基线统一维护，不在源库比对范围内
    const SKIP = 'schema_migrations';
    const authNames = new Set([...authoritative.keys()].filter((n) => n !== SKIP));
    const srcNames = new Set(sources.keys());
    const inSourceNotAuth = [...srcNames].filter((n) => !authNames.has(n)).sort();
    const inAuthNotSource = [...authNames].filter((n) => !srcNames.has(n)).sort();
    const common = [...authNames].filter((n) => srcNames.has(n)).sort();
    return { inSourceNotAuth, inAuthNotSource, common };
}

function diffTable(name, auth, src) {
    const out = { name, label: auth.label, columns: [], indexes: [] };
    for (const [col, meta] of auth.cols) {
        const s = src.cols.get(col);
        if (!s) { out.columns.push({ type: 'missing_in_source', col, detail: describeCol(meta) }); continue; }
        if (s.type !== meta.type) out.columns.push({ type: 'type', col, detail: meta.type + ' → ' + s.type });
        if (s.nullable !== meta.nullable) out.columns.push({ type: 'null', col, detail: (meta.nullable ? 'NULL' : 'NOT NULL') + ' → ' + (s.nullable ? 'NULL' : 'NOT NULL') });
        if ((s.def || '') !== (meta.def || '')) out.columns.push({ type: 'default', col, detail: String(meta.def) + ' → ' + String(s.def) });
    }
    for (const col of src.cols.keys()) {
        if (!auth.cols.has(col)) out.columns.push({ type: 'missing_in_baseline', col, detail: describeCol(src.cols.get(col)) });
    }
    for (const idx of auth.indexes.keys()) {
        if (!src.indexes.has(idx)) out.indexes.push({ type: 'missing_in_source', idx });
    }
    for (const idx of src.indexes.keys()) {
        if (!auth.indexes.has(idx)) out.indexes.push({ type: 'missing_in_baseline', idx });
    }
    return out;
}

function describeCol(meta) {
    return meta.type + (meta.nullable ? ' NULL' : ' NOT NULL') + (meta.def != null ? ' DEFAULT ' + meta.def : '');
}

function buildReport(ctx) {
    const lines = [];
    lines.push('# 权威 DDL 校验报告');
    lines.push('');
    lines.push('- 生成时间：' + ctx.at);
    lines.push('- 权威文件：`apps/_shared/sql/schema.sql`（' + ctx.authCount + ' 张表）');
    lines.push('- 来源库：`org`（core）+ `mqttgps`（telemetry），共 ' + ctx.srcCount + ' 张表');
    lines.push('- 模式：' + ctx.mode);
    lines.push('');
    lines.push('## 1. 概览');
    lines.push('');
    lines.push('| 项 | 数量 |');
    lines.push('|---|---|');
    lines.push('| 源库有、基线无（未纳入权威） | ' + ctx.sets.inSourceNotAuth.length + ' |');
    lines.push('| 基线有、源库无（代码定义或缺失） | ' + ctx.sets.inAuthNotSource.length + ' |');
    lines.push('| 两侧都有（逐列比对） | ' + ctx.sets.common.length + ' |');
    lines.push('| 存在结构差异的表 | ' + ctx.tableDiffs.filter((d) => d.columns.length || d.indexes.length).length + ' |');
    lines.push('');
    lines.push('## 2. 源库有、基线无（必须处理，不能静默跳过）');
    lines.push('');
    lines.push(ctx.sets.inSourceNotAuth.length ? ctx.sets.inSourceNotAuth.map((n) => '- `' + n + '`').join('\n') : '- 无');
    lines.push('');
    lines.push('## 3. 基线有、源库无');
    lines.push('');
    if (!ctx.sets.inAuthNotSource.length) lines.push('- 无');
    else {
        for (const n of ctx.sets.inAuthNotSource) {
            const t = ctx.authoritative.get(n);
            const kind = CODE_DEFINED_LABELS.includes(t.label) ? '代码定义（预期不在源库）' : '基线声明但源库缺失（需核实）';
            lines.push('- `' + n + '` — source: ' + t.label + ' — ' + kind);
        }
    }
    lines.push('');
    lines.push('## 4. 结构差异明细');
    lines.push('');
    const diffs = ctx.tableDiffs.filter((d) => d.columns.length || d.indexes.length);
    if (!diffs.length) lines.push('- 无');
    for (const d of diffs) {
        lines.push('### `' + d.name + '`（source: ' + d.label + '）');
        lines.push('');
        for (const c of d.columns) lines.push('- 列 `' + c.col + '`：' + c.type + ' — ' + c.detail);
        for (const i of d.indexes) lines.push('- 索引 `' + i.idx + '`：' + i.type);
        lines.push('');
    }
    lines.push('---');
    lines.push('');
    lines.push('说明：本报告由 `scripts/migrate/00_generate_schema.js` 生成，仅用于漂移检测；');
    lines.push('权威结构以 `apps/_shared/sql/schema.sql` 为准，禁止用导出结果直接覆盖。');
    return lines.join('\n');
}

function buildExport(ctx) {
    const header = [
        '-- 由 scripts/migrate/00_generate_schema.js 从来源库导出（非权威文件，禁止直接用于覆盖 schema.sql）',
        '-- 生成时间：' + ctx.at,
        '-- 来源：org（core）+ mqttgps（telemetry）',
        '-- 结构差异摘要：源库有/基线无 ' + ctx.sets.inSourceNotAuth.length
            + ' 张；基线有/源库无 ' + ctx.sets.inAuthNotSource.length
            + ' 张；差异表 ' + ctx.tableDiffs.filter((d) => d.columns.length || d.indexes.length).length + ' 张',
        '-- 代码定义来源（inventory / unified / forms）原样保留自权威基线',
        '',
        'SET NAMES utf8mb4;',
        'SET FOREIGN_KEY_CHECKS = 1;',
        ''
    ].join('\n');

    const items = [];
    for (const [name, t] of ctx.authoritative) {
        const src = ctx.sources.get(name);
        if (src) {
            items.push({ name, ddl: src.ddl, label: 'org/mqttgps（源库导出）' });
        } else {
            items.push({ name, ddl: t.ddl, label: 'baseline:' + t.label + '（源库无，保留基线）' });
        }
    }
    for (const name of ctx.sets.inSourceNotAuth) {
        const src = ctx.sources.get(name);
        items.push({ name, ddl: src.ddl, label: 'org/mqttgps（未纳入基线，需人工确认）' });
    }
    const ordered = topoSort(items);
    const body = ordered.map((i) => '-- exported-from: ' + i.label + '\n' + i.ddl + ';').join('\n\n');
    return header + '\n' + body + '\n';
}

async function main() {
    if (OPT.write && !OPT.confirm) {
        throw new Error('--write 必须同时提供 --confirm-authoritative（二次确认）；普通导出请使用 --export');
    }
    if (OPT.write && !OPT.out) {
        throw new Error('--write 必须用 --out 显式指定目标文件');
    }
    if (OPT.write && OPT.out && path.resolve(OPT.out) !== path.resolve(AUTHORITATIVE)) {
        throw new Error('--write 只允许覆盖权威文件 apps/_shared/sql/schema.sql；其他路径请使用 --export --out');
    }
    const mode = OPT.write ? 'write' : (OPT.export ? 'export' : 'check');
    const at = new Date().toISOString();

    const authoritative = parseAuthoritative();
    if (!authoritative.size) throw new Error('无法从权威文件解析出任何表：' + AUTHORITATIVE);

    const sources = await collectFromSources();
    const sets = diffSets(authoritative, sources);
    const tableDiffs = sets.common.map((n) => diffTable(n, authoritative.get(n), sources.get(n)));
    const ctx = { at, mode, authoritative, sources, sets, tableDiffs, authCount: authoritative.size, srcCount: sources.size };

    const reportPath = OPT.report
        ? path.resolve(OPT.report)
        : path.join(ROOT, '_dev', 'migration-backups', 'schema-check-' + at.replace(/[:.]/g, '-') + '.md');
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, buildReport(ctx), 'utf8');

    const drift = sets.inSourceNotAuth.length
        || tableDiffs.filter((d) => d.columns.length || d.indexes.length).length;
    console.log('[schema] 权威表数=' + ctx.authCount + ' 源库表数=' + ctx.srcCount
        + ' 差异表=' + tableDiffs.filter((d) => d.columns.length || d.indexes.length).length
        + ' 源库独有=' + sets.inSourceNotAuth.length);
    console.log('[schema] 报告：' + reportPath);

    if (mode === 'check') {
        if (drift) {
            console.error('[schema] 检测到结构差异（详见报告）；权威结构以 schema.sql 为准，请人工确认后修订。');
            process.exit(1);
        }
        console.log('[schema] 结构一致');
        return;
    }

    if (sets.inSourceNotAuth.length && !OPT.allowDrift) {
        throw new Error('源库存在未纳入权威基线的表：' + sets.inSourceNotAuth.join(', ')
            + '；请先确认归属，或显式加 --allow-drift');
    }

    const outPath = OPT.out ? path.resolve(OPT.out) : DEFAULT_EXPORT;
    if (outPath === path.resolve(AUTHORITATIVE) && !(OPT.write && OPT.confirm)) {
        throw new Error('拒绝写入权威文件：请使用 --export --out <其他文件>，或 --write --out <权威文件> --confirm-authoritative');
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buildExport(ctx), 'utf8');
    console.log('[schema] 已导出：' + outPath);
    if (mode === 'write') {
        console.warn('[schema] 已按显式确认覆盖权威文件；请务必人工 review 后再提交。');
    }
}

if (require.main === module) {
    main().catch((err) => {
        console.error('[schema] 失败：' + (err && err.message ? err.message : err));
        process.exit(1);
    });
}

module.exports = { normalizeDdl, topoSort, references, parseDdl, parseAuthoritative };
