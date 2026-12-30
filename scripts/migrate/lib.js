/**
 * 迁移脚本公共库
 *
 * 安全约束：
 * - 只读源库（除了备份/校验读取）；
 * - 目标库写入只使用普通 INSERT，禁止 INSERT IGNORE / REPLACE INTO；
 * - 不在日志中输出密码；
 * - 所有批处理支持断点续传（状态文件）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');

const ROOT = path.join(__dirname, '..', '..');
const BACKUP_ROOT = path.join(ROOT, '_dev', 'migration-backups');
const LOG_DIR = path.join(ROOT, 'logs');
const STATE_FILE = path.join(BACKUP_ROOT, '.migrate-state.json');

function loadEnvFile(file) {
    if (!file || !fs.existsSync(file)) return {};
    const out = {};
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    for (const line of text.split(/\r?\n/)) {
        const s = line.trim();
        if (!s || s.startsWith('#') || !s.includes('=')) continue;
        const i = s.indexOf('=');
        const k = s.slice(0, i).trim();
        let v = s.slice(i + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            v = v.slice(1, -1);
        }
        out[k] = v;
    }
    return out;
}

function projectEnvs() {
    return {
        root: loadEnvFile(path.join(ROOT, '.env')),
        portal: loadEnvFile(path.join(ROOT, 'apps', 'portal', '.env')),
        rtls: loadEnvFile(path.join(ROOT, 'apps', 'rtls', '.env'))
    };
}

function pick(envs, key, fallback) {
    for (const e of envs) {
        if (e && e[key] !== undefined && e[key] !== '') return e[key];
    }
    if (process.env[key] !== undefined && process.env[key] !== '') return process.env[key];
    return fallback;
}

/** 源库连接配置（默认读取项目 .env，可用 MIGRATE_SOURCE_* 覆盖） */
function sourceConfigs() {
    const envs = projectEnvs();
    const coreEnv = process.env.MIGRATE_SOURCE_PORTAL_ENV
        ? loadEnvFile(process.env.MIGRATE_SOURCE_PORTAL_ENV) : envs.portal;
    const rtlsEnv = process.env.MIGRATE_SOURCE_RTLS_ENV
        ? loadEnvFile(process.env.MIGRATE_SOURCE_RTLS_ENV) : envs.rtls;
    const hostOverride = process.env.SOURCE_HOST || '';
    return {
        core: {
            host: hostOverride || pick([coreEnv], 'DB_HOST', '127.0.0.1'),
            port: Number(pick([coreEnv], 'DB_PORT', '3306')) || 3306,
            user: pick([coreEnv], 'DB_USER', ''),
            password: pick([coreEnv], 'DB_PASSWORD', ''),
            database: pick([coreEnv], 'DB_NAME', 'org')
        },
        rtls: {
            host: hostOverride || pick([rtlsEnv], 'DB_HOST', '127.0.0.1'),
            port: Number(pick([rtlsEnv], 'DB_PORT', '3306')) || 3306,
            user: pick([rtlsEnv], 'DB_USER', ''),
            password: pick([rtlsEnv], 'DB_PASSWORD', ''),
            database: pick([rtlsEnv], 'DB_NAME', 'mqttgps')
        }
    };
}

/** 统一库单 profile：从根 .env 读取，或使用 MIGRATE_SOURCE_* 覆盖 */
function unifiedSourceConfig() {
    const envs = projectEnvs();
    const root = envs.root;
    return {
        host: process.env.MIGRATE_SOURCE_HOST || process.env.SOURCE_HOST || pick([root], 'DB_HOST', '127.0.0.1'),
        port: Number(process.env.MIGRATE_SOURCE_PORT || pick([root], 'DB_PORT', '3306')) || 3306,
        user: process.env.MIGRATE_SOURCE_USER || pick([root], 'DB_USER', ''),
        password: process.env.MIGRATE_SOURCE_PASSWORD !== undefined
            ? process.env.MIGRATE_SOURCE_PASSWORD
            : pick([root], 'DB_PASSWORD', ''),
        database: process.env.MIGRATE_SOURCE_DB_NAME || pick([root], 'DB_NAME', 'dispatch')
    };
}

/** 目标库连接配置（必须使用具备建库/建表权限的账号） */
function targetConfig() {
    const envs = projectEnvs();
    return {
        host: process.env.MIGRATE_TARGET_HOST || process.env.TARGET_HOST
            || pick([envs.root], 'DB_HOST', '127.0.0.1'),
        port: Number(process.env.MIGRATE_TARGET_PORT || pick([envs.root], 'DB_PORT', '3306')) || 3306,
        user: process.env.MIGRATE_TARGET_USER || pick([envs.root], 'DB_USER', ''),
        password: process.env.MIGRATE_TARGET_PASSWORD !== undefined ? process.env.MIGRATE_TARGET_PASSWORD
            : pick([envs.root], 'DB_PASSWORD', ''),
        database: process.env.MIGRATE_TARGET_NAME || pick([envs.root], 'DB_NAME', 'dispatch')
    };
}

const CONN_OPTS = {
    charset: 'utf8mb4',
    // 采用字符串形式读写时间，避免任何时区平移；按字面值原样迁移
    dateStrings: true,
    jsonStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    multipleStatements: false,
    connectTimeout: 15000
};

async function createConnection(cfg, label) {
    if (!cfg || !cfg.user) throw new Error((label || 'db') + ' 缺少 DB_USER');
    const conn = await mysql.createConnection(Object.assign({}, CONN_OPTS, {
        host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password,
        database: cfg.database || undefined
    }));
    return conn;
}

async function connectTarget(cfg) {
    if (!cfg.user) throw new Error('缺少目标库账号（MIGRATE_TARGET_USER 或根 .env DB_USER）');
    return mysql.createConnection(Object.assign({}, CONN_OPTS, {
        host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password,
        database: cfg.database
    }));
}

/* ---------------- 日志 ---------------- */

let logStream = null;
function logger(tag) {
    if (!logStream) {
        fs.mkdirSync(LOG_DIR, { recursive: true });
        const name = 'migrate-' + new Date().toISOString().replace(/[:.]/g, '-') + '.log';
        logStream = fs.createWriteStream(path.join(LOG_DIR, name), { flags: 'a' });
    }
    return {
        info: (msg) => write('INFO', tag, msg),
        warn: (msg) => write('WARN', tag, msg),
        error: (msg) => write('ERROR', tag, msg)
    };
}
function write(level, tag, msg) {
    const line = '[' + new Date().toISOString() + '][' + level + '][' + tag + '] ' + msg;
    console.log(line);
    if (logStream) logStream.write(line + '\n');
}

/* ---------------- 元数据 ---------------- */

async function listTables(conn) {
    const [rows] = await conn.query(
        "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME"
    );
    return rows.map((r) => r.t);
}

async function columns(conn, table) {
    const [rows] = await conn.query(
        "SELECT COLUMN_NAME c, EXTRA e FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION",
        [table]
    );
    return rows.filter((r) => !/GENERATED/i.test(r.e || '')).map((r) => r.c);
}

async function primaryKey(conn, table) {
    const [rows] = await conn.query(
        "SELECT COLUMN_NAME c FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME='PRIMARY' ORDER BY ORDINAL_POSITION",
        [table]
    );
    return rows.map((r) => r.c);
}

async function countRows(conn, table) {
    const [rows] = await conn.query('SELECT COUNT(*) AS n FROM `' + table + '`');
    return Number(rows[0].n);
}

async function showCreate(conn, table) {
    const [rows] = await conn.query('SHOW CREATE TABLE `' + table + '`');
    return rows[0]['Create Table'];
}

/* ---------------- 校验和 ---------------- */

/** 规范化：Date -> 原样字符串；Buffer -> hex；其余保持 */
function normalizeValue(v) {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return v.toISOString();
    if (Buffer.isBuffer(v)) return v.toString('hex');
    if (typeof v === 'bigint') return v.toString();
    return v;
}

function rowHash(row, cols) {
    const arr = cols.map((c) => normalizeValue(row[c]));
    return crypto.createHash('md5').update(JSON.stringify(arr)).digest('hex');
}

/** 整表校验和：行哈希排序后再 md5（与行顺序无关） */
async function tableChecksum(conn, table, opts) {
    const cols = await columns(conn, table);
    const batch = (opts && opts.batch) || 2000;
    const pk = await primaryKey(conn, table);
    const order = pk.length ? pk.map((c) => '`' + c + '`').join(',') : '`' + cols[0] + '`';
    const hashes = [];
    let offset = 0;
    for (;;) {
        const [rows] = await conn.query(
            'SELECT * FROM `' + table + '` ORDER BY ' + order + ' LIMIT ? OFFSET ?', [batch, offset]
        );
        if (!rows.length) break;
        for (const r of rows) hashes.push(rowHash(r, cols));
        offset += rows.length;
        if (rows.length < batch) break;
    }
    hashes.sort();
    return crypto.createHash('md5').update(hashes.join('')).digest('hex');
}

/* ---------------- 状态文件 ---------------- */

function readState() {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (_) { return { tables: {} }; }
}
function writeState(state) {
    fs.mkdirSync(BACKUP_ROOT, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

module.exports = {
    ROOT,
    BACKUP_ROOT,
    loadEnvFile,
    projectEnvs,
    sourceConfigs,
    unifiedSourceConfig,
    targetConfig,
    createConnection,
    connectTarget,
    logger,
    listTables,
    columns,
    primaryKey,
    countRows,
    showCreate,
    tableChecksum,
    rowHash,
    normalizeValue,
    readState,
    writeState
};
