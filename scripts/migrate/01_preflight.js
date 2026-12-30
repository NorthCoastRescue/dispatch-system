/**
 * 01_preflight.js —— 迁移前只读体检
 *
 * 检查：
 *  - 源库版本/字符集/排序规则/时区/sql_mode
 *  - 表清单、非表对象（视图/触发器/存储过程/事件）
 *  - 与统一安装基线 schema.sql 的差集（未知表 = 停止条件）
 *  - 目标库是否存在、当前账号是否可建库
 *  - utf8mb3 转码唯一键冲突预检
 *  - RTLS 文件目录与数据库引用
 *
 * 只读：不创建库、不写表。
 * 用法：SOURCE_HOST=192.168.1.18 node scripts/migrate/01_preflight.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
    ROOT, BACKUP_ROOT, sourceConfigs, targetConfig, createConnection, logger,
    listTables, countRows, tableChecksum
} = require('./lib');

const log = logger('preflight');

function schemaTables() {
    const file = path.join(ROOT, 'apps', '_shared', 'sql', 'schema.sql');
    const text = fs.readFileSync(file, 'utf8');
    const out = [];
    const re = /-- source: (org|mqttgps)\r?\nCREATE TABLE IF NOT EXISTS `([^`]+)`/g;
    let m;
    while ((m = re.exec(text))) out.push({ source: m[1], table: m[2] });
    return out;
}

async function dbMeta(conn) {
    const [v] = await conn.query("SELECT VERSION() v, DATABASE() db, USER() u, CURRENT_USER() cu, @@character_set_server cs, @@collation_server co, @@sql_mode sm, @@time_zone tz, @@system_time_zone stz");
    return v[0];
}

async function nonTableObjects(conn) {
    const [views] = await conn.query("SELECT TABLE_NAME t FROM information_schema.VIEWS WHERE TABLE_SCHEMA=DATABASE()");
    const [trg] = await conn.query("SELECT TRIGGER_NAME t FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()");
    const [rout] = await conn.query("SELECT ROUTINE_NAME t FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE()");
    const [ev] = await conn.query("SELECT EVENT_NAME t FROM information_schema.EVENTS WHERE EVENT_SCHEMA=DATABASE()");
    return {
        views: views.map((r) => r.t),
        triggers: trg.map((r) => r.t),
        routines: rout.map((r) => r.t),
        events: ev.map((r) => r.t)
    };
}

async function grants(conn) {
    const [rows] = await conn.query('SHOW GRANTS');
    return rows.map((r) => Object.values(r)[0]);
}

async function uniqueConflicts(conn, db, table, cols) {
    const expr = cols.map((c) => 'CONVERT(`' + c + '` USING utf8mb4) COLLATE utf8mb4_0900_ai_ci').join(', ');
    const sql = 'SELECT ' + expr + ' AS k, COUNT(*) n FROM `' + table + '` WHERE '
        + cols.map((c) => '`' + c + '` IS NOT NULL').join(' AND ')
        + ' GROUP BY ' + expr + ' HAVING COUNT(*) > 1 LIMIT 20';
    try {
        const [rows] = await conn.query(sql);
        return { table: db + '.' + table, cols: cols.join(','), conflicts: rows };
    } catch (err) {
        return { table: db + '.' + table, cols: cols.join(','), error: String(err.message).slice(0, 160) };
    }
}

function listFiles(dir) {
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        if (!st.isFile() || name === '.gitkeep') continue;
        const h = crypto.createHash('sha256');
        h.update(fs.readFileSync(p));
        out.push({ name, size: st.size, sha256: h.digest('hex') });
    }
    return out;
}

async function main() {
    const cfgs = sourceConfigs();
    const results = { at: new Date().toISOString(), sources: {}, target: {}, checks: {}, files: {}, stop: [] };
    const expected = schemaTables();
    const expectedBySource = { org: [], mqttgps: [] };
    expected.forEach((e) => expectedBySource[e.source].push(e.table));

    const conns = {};
    for (const key of ['core', 'rtls']) {
        const conn = await createConnection(cfgs[key], 'source-' + key);
        conns[key] = conn;
        const dbName = cfgs[key].database;
        const meta = await dbMeta(conn);
        const tables = await listTables(conn);
        const obj = await nonTableObjects(conn);
        const g = await grants(conn);
        results.sources[key] = {
            database: dbName, meta, tables, objects: obj,
            can_create_database: g.some((x) => /GRANT .*CREATE.*ON \*\.\*/i.test(x)),
            grants: g
        };
        const exp = expectedBySource[key === 'core' ? 'org' : 'mqttgps'];
        // schema_migrations 由统一台账单独处理，不属于业务表基线
        const unknown = tables.filter((t) => t !== 'schema_migrations' && !exp.includes(t));
        const missing = exp.filter((t) => !tables.includes(t));
        results.checks[key] = { table_count: tables.length, expected: exp.length, unknown_tables: unknown, missing_in_source: missing };
        log.info(key + ' 库=' + dbName + ' 表=' + tables.length + ' 未知表=' + unknown.length + ' 基线缺表=' + missing.length);
        if (unknown.length) results.stop.push('存在未纳入统一基线的表：' + key + ' → ' + unknown.join(','));
        const o = obj;
        if (o.views.length || o.triggers.length || o.routines.length || o.events.length) {
            results.stop.push('发现非表对象（需人工确认迁移）：' + key + ' ' + JSON.stringify(o));
        }
    }

    // 精确行数
    for (const key of ['core', 'rtls']) {
        const rows = {};
        for (const t of results.sources[key].tables) rows[t] = await countRows(conns[key], t);
        results.sources[key].rows = rows;
    }

    // 转码冲突预检
    const conflictSpecs = {
        core: [['users', ['username']], ['volunteers', ['badge_number']], ['events', ['event_no']],
            ['qr_codes', ['token']], ['agencies', ['name']], ['teams', ['name']],
            ['event_types', ['code']], ['settings', ['category', 'setting_key']], ['inv_stations', ['code']]],
        rtls: [['device_config', ['device_id']], ['marker_categories', ['category_key']],
            ['indoor_buildings', ['code']], ['rtls_activities', ['code']],
            ['indoor_kml_files', ['file_name']], ['indoor_zones', ['zone_id']]]
    };
    results.checks.unique = {};
    for (const key of ['core', 'rtls']) {
        const list = [];
        for (const [table, cols] of conflictSpecs[key]) {
            list.push(await uniqueConflicts(conns[key], results.sources[key].database, table, cols));
        }
        results.checks.unique[key] = list;
        const bad = list.filter((x) => (x.conflicts && x.conflicts.length) || x.error);
        if (bad.length) results.stop.push('转码唯一键预检异常：' + JSON.stringify(bad));
    }

    // 目标库检查
    const tc = targetConfig();
    results.target = { host: tc.host, port: tc.port, name: tc.database, exists: null, creatable: false };
    try {
        const rootConn = await createConnection({ host: tc.host, port: tc.port, user: tc.user, password: tc.password, database: undefined }, 'target');
        const [dbs] = await rootConn.query('SELECT SCHEMA_NAME s FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?', [tc.database]);
        results.target.exists = dbs.length > 0;
        if (results.target.exists) {
            const [tabs] = await rootConn.query(
                "SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE'", [tc.database]);
            results.target.tables = tabs.map((r) => r.t);
            const [cnts] = await rootConn.query(
                "SELECT SUM(TABLE_ROWS) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=?", [tc.database]);
            results.target.estimated_rows = Number((cnts[0] && cnts[0].n) || 0);
            if (results.target.tables.length) {
                results.stop.push('目标库已存在且非空，需人工确认归属：' + tc.database + '（表数 ' + results.target.tables.length + '）');
            }
        }
        const g = await grants(rootConn);
        results.target.grants = g;
        results.target.creatable = g.some((x) => /GRANT .*CREATE.*ON \*\.\*/i.test(x)) || g.some((x) => /ALL PRIVILEGES ON \*\.\*/i.test(x));
        await rootConn.end();
    } catch (err) {
        results.target.error = String(err.message).slice(0, 200);
        results.stop.push('目标库连接失败：' + results.target.error);
    }
    if (!results.target.creatable) {
        results.stop.push('目标库账号不具备建库权限（缺少 *.* 上的 CREATE）；需要 DBA 提供迁移账号');
    }

    // RTLS 文件
    const rtlsRoot = process.env.RTLS_UPLOADS_DIR || path.join(ROOT, 'apps', 'rtls', 'uploads');
    results.files = {
        uploads: listFiles(rtlsRoot),
        kml: listFiles(path.join(rtlsRoot, 'kml')),
        floorplans: listFiles(path.join(rtlsRoot, 'floorplans'))
    };
    const [kmlRows] = await conns.rtls.query('SELECT id, file_name FROM indoor_kml_files');
    const [planRows] = await conns.rtls.query('SELECT id, image_path FROM indoor_floor_plans');
    results.files.db_kml = kmlRows;
    results.files.db_plans = planRows;
    const planNames = new Set(results.files.floorplans.map((f) => f.name));
    const missingPlan = planRows.filter((p) => p.image_path && !planNames.has(p.image_path));
    if (missingPlan.length) results.stop.push('平面图文件缺失：' + JSON.stringify(missingPlan));
    const kmlNames = new Set(results.files.kml.map((f) => f.name));
    const missingKml = kmlRows.filter((k) => !kmlNames.has(k.file_name));
    if (missingKml.length) results.stop.push('KML 文件缺失：' + JSON.stringify(missingKml));

    fs.mkdirSync(BACKUP_ROOT, { recursive: true });
    const out = path.join(BACKUP_ROOT, 'preflight-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
    fs.writeFileSync(out, JSON.stringify(results, null, 2), 'utf8');

    log.info('体检结果写入 ' + out);
    log.info('停止条件数量 = ' + results.stop.length);
    results.stop.forEach((s) => log.warn('STOP: ' + s));

    for (const c of Object.values(conns)) await c.end();
    process.exit(results.stop.length ? 2 : 0);
}

main().catch((err) => {
    log.error('preflight 失败：' + (err && err.stack ? err.stack : err));
    process.exit(1);
});
