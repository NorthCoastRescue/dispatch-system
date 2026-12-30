/**
 * 统一数据库连接管理
 *
 * 目标：所有模块访问同一个物理库（默认配置为 dispatch）。
 * 保留两套逻辑连接池：
 *   - core      ：Portal / RMS / Dispatch / Inventory / RTLS 设备与空间等普通业务
 *   - telemetry ：RTLS 高频位置写入与轨迹查询（与业务事务隔离）
 *
 * 过渡开关（迁移期必须显式设置，避免误连）：
 *   DB_UNIFIED=1       两个池必须指向同一 DATABASE()，否则拒绝启动
 *   DB_EXPECT_NAME     （可选）断言当前库名，例如 dispatch
 *
 * 配置优先级：根目录 .env > 模块 .env > process.env > 默认值。
 * 本模块不打印、不导出数据库密码。
 */
'use strict';

const path = require('path');
const mysql = require('mysql2/promise');
const { loadLocalEnv } = require('./env');

const ROOT = path.join(__dirname, '..', '..');
const PORTAL_DIR = path.join(ROOT, 'apps', 'portal');
const RTLS_DIR = path.join(ROOT, 'apps', 'rtls');

const rootEnv = loadLocalEnv(ROOT);
const portalEnv = loadLocalEnv(PORTAL_DIR);
const rtlsEnv = loadLocalEnv(RTLS_DIR);

function pick(envs, key, fallback) {
    for (const env of envs) {
        if (env && env[key] !== undefined && env[key] !== '') return env[key];
    }
    if (process.env[key] !== undefined && process.env[key] !== '') return process.env[key];
    return fallback;
}

const unified = String(pick([rootEnv], 'DB_UNIFIED', '0')) === '1';
const expectedName = String(pick([rootEnv], 'DB_EXPECT_NAME', '') || '').trim();
const schemaManaged = String(pick([rootEnv], 'SCHEMA_MANAGED', '0')) === '1';

// 统一模式下两个池使用同一份配置；过渡模式保留原有两库各自的配置
const coreConfig = {
    host: pick([rootEnv, portalEnv], 'DB_HOST', '127.0.0.1'),
    port: Number(pick([rootEnv, portalEnv], 'DB_PORT', '3306')) || 3306,
    user: pick([rootEnv, portalEnv], 'DB_USER', 'org'),
    password: pick([rootEnv, portalEnv], 'DB_PASSWORD', ''),
    database: pick([rootEnv, portalEnv], 'DB_NAME', unified ? 'dispatch' : 'org')
};

const telemetryConfig = unified
    ? Object.assign({}, coreConfig)
    : {
        host: pick([rootEnv, rtlsEnv], 'DB_HOST', '127.0.0.1'),
        port: Number(pick([rootEnv, rtlsEnv], 'DB_PORT', '3306')) || 3306,
        user: pick([rootEnv, rtlsEnv], 'DB_USER', 'mqttgps'),
        password: pick([rootEnv, rtlsEnv], 'DB_PASSWORD', ''),
        database: pick([rootEnv, rtlsEnv], 'DB_NAME', 'mqttgps')
    };

const COMMON = {
    waitForConnections: true,
    charset: 'utf8mb4',
    timezone: pick([rootEnv], 'DB_TIMEZONE', '+08:00'),
    supportBigNumbers: true,
    bigNumberStrings: false,
    multipleStatements: false,
    connectTimeout: 10000
};

const coreLimit = Number(pick([rootEnv], 'DB_POOL_CORE', '12')) || 12;
const telemetryLimit = Number(pick([rootEnv], 'DB_POOL_TELEMETRY', '8')) || 8;

let corePool = null;
let telemetryPool = null;
const skippedSchemaMutations = new Set();

function ddlVerb(sql) {
    const text = String(sql || '')
        .replace(/^\s*(?:--[^\r\n]*(?:\r?\n|$)|#[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/\s*)*/g, '')
        .trim();
    const match = text.match(/^(CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i);
    return match ? match[1].toUpperCase() : '';
}

function guardSchemaClient(client) {
    if (!schemaManaged || !client || client.__schemaGuarded) return client;
    Object.defineProperty(client, '__schemaGuarded', { value: true, enumerable: false });
    for (const method of ['query', 'execute']) {
        if (typeof client[method] !== 'function') continue;
        const original = client[method].bind(client);
        client[method] = function guardedSchemaQuery(sql, ...rest) {
            const verb = ddlVerb(sql);
            if (verb) {
                const key = verb + ':' + String(sql).replace(/\s+/g, ' ').trim().slice(0, 240);
                skippedSchemaMutations.add(key);
                return Promise.resolve([{ affectedRows: 0, changedRows: 0, warningStatus: 0 }, []]);
            }
            return original(sql, ...rest);
        };
    }
    return client;
}

function getCorePool() {
    if (!corePool) {
        corePool = mysql.createPool(Object.assign({}, COMMON, {
            connectionLimit: coreLimit, database: coreConfig.database,
            host: coreConfig.host, port: coreConfig.port,
            user: coreConfig.user, password: coreConfig.password
        }));
        guardSchemaClient(corePool);
        const originalGetConnection = corePool.getConnection.bind(corePool);
        corePool.getConnection = function guardedGetConnection() {
            return originalGetConnection().then((conn) => guardSchemaClient(conn));
        };
    }
    return corePool;
}

function getTelemetryPool() {
    if (!telemetryPool) {
        telemetryPool = mysql.createPool(Object.assign({}, COMMON, {
            connectionLimit: telemetryLimit, database: telemetryConfig.database,
            host: telemetryConfig.host, port: telemetryConfig.port,
            user: telemetryConfig.user, password: telemetryConfig.password
        }));
        guardSchemaClient(telemetryPool);
        const originalGetConnection = telemetryPool.getConnection.bind(telemetryPool);
        telemetryPool.getConnection = function guardedGetConnection() {
            return originalGetConnection().then((conn) => guardSchemaClient(conn));
        };
    }
    return telemetryPool;
}

/** 兼容别名：历史上各模块调用 getOrgPool() 访问主业务库 */
function getOrgPool() {
    return getCorePool();
}

/**
 * 统一事务：回调内使用同一连接，异常自动回滚。
 * @param {(conn:object)=>Promise<any>} fn
 * @param {{pool?: 'core'|'telemetry'}} [opts]
 */
async function withTransaction(fn, opts) {
    const pool = (opts && opts.pool === 'telemetry') ? getTelemetryPool() : getCorePool();
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const result = await fn(conn);
        await conn.commit();
        return result;
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
}

/** 连接健康状态（不含敏感信息） */
async function health() {
    const out = {
        unified,
        schema_managed: schemaManaged,
        schema_mutation_attempts_blocked: skippedSchemaMutations.size,
        expected_name: expectedName || null,
        same_database: false,
        core: false,
        telemetry: false,
        core_database: null,
        telemetry_database: null,
        connected: false
    };
    try {
        const [rows] = await getCorePool().query('SELECT DATABASE() AS db');
        out.core = true;
        out.core_database = rows[0] ? rows[0].db : null;
    } catch (err) {
        out.core_error = String(err && err.code ? err.code : (err && err.message) || 'core_error');
    }
    try {
        const [rows] = await getTelemetryPool().query('SELECT DATABASE() AS db');
        out.telemetry = true;
        out.telemetry_database = rows[0] ? rows[0].db : null;
    } catch (err) {
        out.telemetry_error = String(err && err.code ? err.code : (err && err.message) || 'telemetry_error');
    }
    out.connected = out.core || out.telemetry;
    out.same_database = !!(out.core && out.telemetry && out.core_database === out.telemetry_database);
    return out;
}

/**
 * 启动断言：
 * - 统一模式（DB_UNIFIED=1）下两个池必须同库，否则抛错拒绝启动；
 * - 配置了 DB_EXPECT_NAME 时库名必须一致。
 */
async function assertSingleDatabase() {
    const h = await health();
    if (expectedName) {
        const actual = h.core_database || h.telemetry_database;
        if (actual !== expectedName) {
            throw new Error('数据库名不符：期望 ' + expectedName + '，实际 ' + actual);
        }
    }
    if (unified && !h.same_database) {
        throw new Error('统一模式要求 core/telemetry 指向同一数据库：'
            + String(h.core_database) + ' vs ' + String(h.telemetry_database));
    }
    if (!h.connected) {
        throw new Error('数据库不可连接（core=' + (h.core ? 'ok' : 'fail')
            + ', telemetry=' + (h.telemetry ? 'ok' : 'fail') + '）');
    }
    return h;
}

/** 供启动日志使用：只输出库名/主机，不含账号密码 */
function describe() {
    return {
        unified,
        core: { host: coreConfig.host, port: coreConfig.port, database: coreConfig.database },
        telemetry: { host: telemetryConfig.host, port: telemetryConfig.port, database: telemetryConfig.database },
        limits: { core: coreLimit, telemetry: telemetryLimit }
    };
}

module.exports = {
    getCorePool,
    getTelemetryPool,
    getOrgPool,
    withTransaction,
    health,
    assertSingleDatabase,
    describe,
    config: { core: coreConfig, telemetry: telemetryConfig, unified, expectedName }
};
