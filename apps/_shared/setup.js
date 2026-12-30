/**
 * 首次安装：仅在未完成安装时出现。
 * 用户自行填写平台信息 / 管理员 / 数据库，以及可选的 WBGT、MQTT、GB28181、RS232 与网络配置，表由系统创建。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const { loadLocalEnv } = require('./env');
const { ident, ensureUnifiedSchema, ensureWbgtSchema, countCreateTables } = require('./schema');
const memberIntegrity = require('./memberIntegrity');
const systemSettings = require('./systemSettings');
const secretBox = require('./secretBox');
const { passwordMeetsPolicy, passwordPolicyMessage } = require('../portal/lib/helpers');

const ROOT = path.join(__dirname, '..', '..');
const LOCK = path.join(__dirname, 'data', 'install.lock');
const PAGE = path.join(__dirname, 'setup.html');

const setupHits = new Map();

function envLine(key, value) {
    const s = String(value == null ? '' : value);
    if (/[\s#"\\]/.test(s) || s.includes("'")) {
        return key + '="' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    }
    return key + '=' + s;
}

function writeEnvFile(filePath, pairs) {
    const body = pairs.map(([k, v]) => envLine(k, v)).join('\n') + '\n';
    // 含数据库口令，权限收紧到仅属主可读写
    fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(filePath, 0o600); } catch (_) { /* Windows 可能不支持 */ }
}

function hasLock() {
    return fs.existsSync(LOCK);
}

function writeLock(note) {
    const dir = path.dirname(LOCK);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(LOCK, JSON.stringify({
        at: new Date().toISOString(),
        note: note || 'installed'
    }, null, 2), 'utf8');
}

function portalEnvFilled(local) {
    return !!(local && String(local.DB_HOST || '').trim() && String(local.DB_NAME || '').trim() && String(local.DB_USER || '').trim());
}

async function needsSetup() {
    if (hasLock()) return false;
    const portalDir = path.join(ROOT, 'apps', 'portal');
    const local = loadLocalEnv(portalDir);
    if (!portalEnvFilled(local)) return true;
    try {
        const conn = await mysql.createConnection({
            host: local.DB_HOST,
            port: Number(local.DB_PORT || 3306),
            user: local.DB_USER,
            password: local.DB_PASSWORD || '',
            database: local.DB_NAME,
            connectTimeout: 5000
        });
        const [tables] = await conn.query("SHOW TABLES LIKE 'users'");
        if (!tables.length) {
            await conn.end();
            return true;
        }
        const [admins] = await conn.query("SELECT id FROM users WHERE role IN ('admin', 'superadmin') LIMIT 1");
        await conn.end();
        if (!admins.length) return true;
        writeLock('detected-existing');
        return false;
    } catch {
        // 已有库配置但暂时连不上：绝不进入安装页，避免覆盖生产 .env
        return false;
    }
}

function setupRateOk(ip) {
    const now = Date.now();
    const rec = setupHits.get(ip) || { n: 0, resetAt: now + 15 * 60 * 1000 };
    if (now >= rec.resetAt) {
        rec.n = 0;
        rec.resetAt = now + 15 * 60 * 1000;
    }
    rec.n += 1;
    setupHits.set(ip, rec);
    return rec.n <= 8;
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** 数据库/驱动错误含连接串与账号信息，不回显给浏览器 */
function publicInstallError(err) {
    if (!err) return '安装失败';
    if (err.code) return '安装失败：数据库连接或建表失败，请检查数据库配置。';
    return String(err.message || '安装失败').slice(0, 300);
}

const DEVICE_ACCESS_FIELDS = [
    'mqtt_broker_url', 'mqtt_port', 'mqtt_vhost', 'mqtt_username', 'mqtt_password',
    'mqtt_client_id', 'mqtt_qos', 'mqtt_auto_connect',
    'gb28181_enabled', 'sip_server_id', 'sip_realm', 'sip_port', 'heartbeat_timeout_sec',
    'sip_bind_ip', 'media_bind_ip', 'media_rtp_port_start', 'media_rtp_port_end',
    'rs232_enabled', 'rs232_default_baud_rate', 'rs232_default_data_bits',
    'rs232_default_stop_bits', 'rs232_default_parity', 'rs232_default_flow_control',
    'rs232_default_receive_timeout_ms', 'rs232_default_auto_reconnect',
    'rs232_default_reconnect_interval_ms', 'rs232_log_retention_days'
];

const SETUP_FIELDS = [
    'internal_platform_name', 'logo_url',
    'public_site_url', 'public_site_label', 'footer_copyright', 'footer_motto',
    'admin_username', 'admin_password', 'admin_password2',
    'db_host', 'db_port', 'db_user', 'db_password', 'db_name', 'rtls_db_name',
    'pg_host', 'pg_port', 'pg_user', 'pg_password', 'pg_database',
    'default_branch_name', 'trust_proxy', 'port'
].concat(DEVICE_ACCESS_FIELDS);

// 口令类字段不写回页面，避免明文回显
const SETUP_SECRET_FIELDS = new Set(['admin_password', 'admin_password2', 'db_password', 'pg_password', 'mqtt_password']);

function pickValues(body) {
    const out = {};
    const src = body || {};
    for (const key of SETUP_FIELDS) {
        if (src[key] == null) continue;
        if (SETUP_SECRET_FIELDS.has(key)) continue;
        out[key] = String(src[key]);
    }
    return out;
}

function renderPage(csrf, error, values) {
    let html = fs.readFileSync(PAGE, 'utf8');
    html = html.replace('{{CSRF}}', escapeHtml(csrf));
    html = html.replace('{{ERROR}}', error
        ? '<div class="err" id="setup-err">✖ ' + escapeHtml(error) + '</div>'
        : '<div class="err" id="setup-err" hidden></div>');
    html = html.replace(
        '{{VALUES_JSON}}',
        JSON.stringify(pickValues(values)).replace(/</g, '\\u003c')
    );
    return html;
}

function successPage() {
    return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width, initial-scale=1">'
        + '<title>安装完成 AREON</title><link rel="stylesheet" href="/platform/workspace.css?v=20261206c">'
        + '</head><body class="work-app"><header class="workbar"><div class="workbar-inner">'
        + '<span class="workbar-mark">AREON</span></div></header>'
        + '<main class="work-page"><header class="work-page-header"><h1 class="work-title">安装完成</h1></header>'
        + '<p class="work-message is-success">数据库和配置已写入。重新运行 <code>npm start</code> 后，用管理员账号登录；设备接入等配置可在「系统设置」继续调整。</p>'
        + '</main></body></html>';
}

function trim(v) {
    return String(v == null ? '' : v).trim();
}

/** 首次安装页的设备接入字段：空值回落系统默认，未填 Broker 时不自动连接。 */
function buildDeviceAccess(body) {
    const b = body || {};
    const def = systemSettings.defaults().device_access;
    const pick = (key) => {
        const raw = b[key];
        if (raw == null) return def[key];
        const s = String(raw).trim();
        return s === '' ? def[key] : s;
    };
    const broker = trim(b.mqtt_broker_url);
    const auto = String(b.mqtt_auto_connect == null ? '' : b.mqtt_auto_connect).trim();
    return {
        mqtt_broker_url: broker,
        mqtt_port: pick('mqtt_port'),
        mqtt_vhost: pick('mqtt_vhost'),
        mqtt_username: trim(b.mqtt_username),
        mqtt_password: String(b.mqtt_password == null ? '' : b.mqtt_password),
        mqtt_client_id: pick('mqtt_client_id'),
        mqtt_qos: pick('mqtt_qos'),
        mqtt_auto_connect: broker ? (auto === '0' ? '0' : '1') : '0',
        gb28181_enabled: pick('gb28181_enabled'),
        sip_server_id: trim(b.sip_server_id),
        sip_realm: trim(b.sip_realm),
        sip_port: pick('sip_port'),
        heartbeat_timeout_sec: pick('heartbeat_timeout_sec'),
        sip_bind_ip: pick('sip_bind_ip'),
        media_bind_ip: pick('media_bind_ip'),
        media_rtp_port_start: pick('media_rtp_port_start'),
        media_rtp_port_end: pick('media_rtp_port_end'),
        rs232_enabled: pick('rs232_enabled'),
        rs232_default_baud_rate: pick('rs232_default_baud_rate'),
        rs232_default_data_bits: pick('rs232_default_data_bits'),
        rs232_default_stop_bits: pick('rs232_default_stop_bits'),
        rs232_default_parity: pick('rs232_default_parity'),
        rs232_default_flow_control: pick('rs232_default_flow_control'),
        rs232_default_receive_timeout_ms: pick('rs232_default_receive_timeout_ms'),
        rs232_default_auto_reconnect: pick('rs232_default_auto_reconnect'),
        rs232_default_reconnect_interval_ms: pick('rs232_default_reconnect_interval_ms'),
        rs232_log_retention_days: pick('rs232_log_retention_days')
    };
}

function deviceAccessErrors(da) {
    const errors = [];
    if (!da.mqtt_broker_url && (da.mqtt_username || da.mqtt_password)) {
        errors.push('MQTT：填写用户名或密码前请先填写 Broker 地址');
    }
    if (da.gb28181_enabled === '1') {
        if (!da.sip_server_id || !da.sip_realm) errors.push('GB28181：启用时请填写 SIP 服务器编号和 SIP 注册域');
    } else if (da.sip_server_id || da.sip_realm) {
        errors.push('GB28181：已填写 SIP 信息，请将「启用 GB28181 接入」设为启用，或清空 SIP 信息');
    }
    return errors;
}

async function runInstall(body, onProgress) {
    const branding = {
        internal_platform_name: trim(body.internal_platform_name),
        logo_url: trim(body.logo_url),
        public_site_url: trim(body.public_site_url),
        public_site_label: trim(body.public_site_label),
        footer_copyright: trim(body.footer_copyright),
        footer_motto: trim(body.footer_motto)
    };
    const adminUser = trim(body.admin_username);
    const adminPass = String(body.admin_password || '');
    const adminPass2 = String(body.admin_password2 || '');
    const dbHost = trim(body.db_host);
    const dbPort = Number(trim(body.db_port) || 3306) || 3306;
    const dbUser = trim(body.db_user);
    const dbPass = String(body.db_password || '');
    const dbName = ident(body.db_name, '');
    const rtlsName = dbName; // 统一数据库：不再创建独立 RTLS 库
    const port = Number(trim(body.port) || 12000) || 12000;
    const trustProxy = trim(body.trust_proxy) === '1' ? '1' : '0';
    const defaultBranch = trim(body.default_branch_name).slice(0, 64) || '主分局';
    const pgHost = trim(body.pg_host);
    const pgUser = trim(body.pg_user);
    const pgPass = String(body.pg_password || '');
    const pgDb = ident(body.pg_database, '');
    const pgPort = Number(trim(body.pg_port) || 5432) || 5432;
    const deviceAccess = buildDeviceAccess(body);

    if (!branding.internal_platform_name) {
        throw new Error('请填写平台名称');
    }
    if (!branding.public_site_url || !branding.public_site_label || !branding.footer_copyright) {
        throw new Error('请填写公开网站网址、链接文案和页脚版权行');
    }
    try {
        const u = new URL(branding.public_site_url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad');
    } catch {
        throw new Error('公开网站网址必须以 http:// 或 https:// 开头');
    }
    if (branding.logo_url && !/^\/(?!\/)/.test(branding.logo_url)) {
        try {
            const u = new URL(branding.logo_url);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad');
        } catch {
            throw new Error('Logo 图片地址必须以 http://、https:// 或 / 开头');
        }
    }
    if (!adminUser) throw new Error('请填写管理员用户名');
    if (!passwordMeetsPolicy(adminPass)) throw new Error('管理员' + passwordPolicyMessage());
    if (adminPass !== adminPass2) throw new Error('两次输入的管理员密码不一致');
    if (!dbHost || !dbUser || !dbName) throw new Error('请填写 MySQL 主机、用户名和数据库名');
    if (!/^[A-Za-z0-9_]+$/.test(dbName)) {
        throw new Error('数据库名只能包含字母、数字和下划线');
    }
    const daErrors = deviceAccessErrors(deviceAccess);
    if (daErrors.length) throw new Error(daErrors[0]);
    const candidate = systemSettings.defaults();
    candidate.branding = Object.assign({}, candidate.branding, branding);
    candidate.rms.rms_firstaid_form_enabled = '0';
    candidate.device_access = Object.assign({}, candidate.device_access, deviceAccess);
    const cfgErrors = systemSettings.validateSettings(candidate);
    if (cfgErrors.length) throw new Error(cfgErrors[0]);

    const sessionSecret = crypto.randomBytes(32).toString('hex');
    secretBox.configure({ secret: sessionSecret });
    const deviceAuthKey = crypto.randomBytes(32).toString('hex');
    const gbServiceKey = deviceAccess.gb28181_enabled === '1' ? crypto.randomBytes(32).toString('hex') : '';

    const schemaSql = path.join(__dirname, 'sql', 'schema.sql');
    const wantWbgt = !!(pgHost && pgUser && pgDb);
    const total = countCreateTables(schemaSql) + (wantWbgt ? 1 : 0);
    let current = 0;
    const emit = (label) => {
        if (typeof onProgress === 'function') {
            onProgress({ current, total, label: label || '' });
        }
    };
    const onTable = async (name, scope) => {
        current += 1;
        emit('正在写入数据表 ' + current + ' / ' + total + '（' + (scope ? scope + '.' : '') + name + '）');
    };

    emit('正在连接 MySQL');

    const rootConn = await mysql.createConnection({
        host: dbHost,
        port: dbPort,
        user: dbUser,
        password: dbPass,
        multipleStatements: false,
        connectTimeout: 10000
    });
    emit('正在创建数据库');
    try {
        await rootConn.query(
            'CREATE DATABASE IF NOT EXISTS `' + dbName + '` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci'
        );
    } finally {
        await rootConn.end();
    }

    const orgConn = await mysql.createConnection({
        host: dbHost, port: dbPort, user: dbUser, password: dbPass, database: dbName
    });
    try {
        await ensureUnifiedSchema(orgConn, (name) => onTable(name, '统一库'));
        await memberIntegrity.ensure(orgConn);
        const hash = await bcrypt.hash(adminPass, 10);
        await orgConn.beginTransaction();
        try {
            await memberIntegrity.beginMemberInsert(orgConn);
            const orgName = String(branding.internal_platform_name || 'AREON 先进应急响应与行动协同网络').slice(0, 128);
            let [orgRows] = await orgConn.query('SELECT id FROM organizations ORDER BY id LIMIT 1');
            let organizationId = orgRows.length ? Number(orgRows[0].id) : 0;
            if (!organizationId) {
                const [r] = await orgConn.query('INSERT INTO organizations (name) VALUES (?)', [orgName]);
                organizationId = Number(r.insertId);
            }
            let [branchRows] = await orgConn.query('SELECT id FROM branches ORDER BY sort_order, id LIMIT 1');
            let branchId = branchRows.length ? Number(branchRows[0].id) : 0;
            if (!branchId) {
                const [r] = await orgConn.query(
                    'INSERT INTO branches (organization_id, name, sort_order) VALUES (?, ?, 10)',
                    [organizationId, defaultBranch]);
                branchId = Number(r.insertId);
            }
            // 安装账户是唯一的 System Owner；User 与 Member 必须同一事务创建
            await orgConn.query('UPDATE users SET is_owner=0 WHERE is_owner=1');
            const [exists] = await orgConn.query('SELECT id, member_id FROM users WHERE username = ? LIMIT 1', [adminUser]);
            if (exists.length && exists[0].member_id) {
                await orgConn.query(
                    "UPDATE users SET password_hash = ?, role = 'superadmin', is_owner = 1 WHERE id = ?",
                    [hash, exists[0].id]
                );
            } else if (exists.length) {
                const [m] = await orgConn.query(
                    `INSERT INTO members (name, badge_number, branch_id, status)
                     VALUES (?, 'OWNER', ?, 'active')`,
                    [adminUser, branchId]);
                await orgConn.query(
                    "UPDATE users SET member_id = ?, password_hash = ?, role = 'superadmin', is_owner = 1 WHERE id = ?",
                    [m.insertId, hash, exists[0].id]
                );
            } else {
                const [m] = await orgConn.query(
                    `INSERT INTO members (name, badge_number, branch_id, status)
                     VALUES (?, 'OWNER', ?, 'active')`,
                    [adminUser, branchId]);
                await orgConn.query(
                    "INSERT INTO users (username, password_hash, role, status, is_owner, member_id) VALUES (?, ?, 'superadmin', 1, 1, ?)",
                    [adminUser, hash, m.insertId]
                );
            }
            const now = new Date().toISOString();
            const brandingRows = Object.entries(branding);
            for (const [key, value] of brandingRows) {
                await orgConn.query(
                    `INSERT INTO settings (category, setting_key, setting_value)
                     VALUES ('branding', ?, ?)
                     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
                    [key, value]
                );
            }
            for (const [key, value] of Object.entries(deviceAccess)) {
                const stored = key === 'mqtt_password'
                    ? (value ? secretBox.encrypt(value) : '')
                    : String(value);
                await orgConn.query(
                    `INSERT INTO settings (category, setting_key, setting_value)
                     VALUES ('device_access', ?, ?)
                     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
                    [key, stored]
                );
            }
            await orgConn.query(
                `INSERT INTO org_settings_logs (action, actor_username, category, summary, after_json)
                 VALUES ('install', ?, 'branding', '首次安装写入系统信息', CAST(? AS JSON))`,
                [adminUser, JSON.stringify({ branding, at: now })]
            );
            await orgConn.commit();
        } catch (err) {
            await orgConn.rollback();
            throw err;
        }
    } finally {
        await orgConn.end();
    }

    if (wantWbgt) {
        const { Client } = require('pg');
        const adminPg = new Client({
            host: pgHost, port: pgPort, user: pgUser, password: pgPass, database: 'postgres'
        });
        await adminPg.connect();
        try {
            const found = await adminPg.query('SELECT 1 FROM pg_database WHERE datname = $1', [pgDb]);
            if (!found.rowCount) {
                await adminPg.query('CREATE DATABASE "' + pgDb + '"');
            }
        } finally {
            await adminPg.end();
        }
        const wbgtPg = new Client({
            host: pgHost, port: pgPort, user: pgUser, password: pgPass, database: pgDb
        });
        await wbgtPg.connect();
        try {
            await ensureWbgtSchema(wbgtPg, (name) => onTable(name, 'WBGT'));
        } finally {
            await wbgtPg.end();
        }
    }

    emit('正在写入配置');

    writeEnvFile(path.join(ROOT, '.env'), [
        ['PORT', String(port)],
        ['SESSION_SECRET', sessionSecret],
        ['TRUST_PROXY', trustProxy],
        ['DEFAULT_BRANCH_NAME', defaultBranch],
        ['DEVICE_AUTH_KEY', deviceAuthKey],
        ['GB28181_SERVICE_KEY', gbServiceKey],
        ['TOKEN_ACCESS_TTL_SEC', '900'],
        ['TOKEN_REFRESH_TTL_SEC', '86400'],
        ['DB_UNIFIED', '1'],
        ['DB_NAME', dbName],
        ['DB_TIMEZONE', '+08:00'],
        ['DB_POOL_CORE', '12'],
        ['DB_POOL_TELEMETRY', '8']
    ]);
    const mysqlPairs = [
        ['DB_HOST', dbHost],
        ['DB_PORT', String(dbPort)],
        ['DB_USER', dbUser],
        ['DB_PASSWORD', dbPass],
        ['DB_NAME', dbName]
    ];
    writeEnvFile(path.join(ROOT, 'apps', 'portal', '.env'), mysqlPairs);
    writeEnvFile(path.join(ROOT, 'apps', 'rms', '.env'), mysqlPairs.concat([
        ['WECOM_ENABLED', '1'],
        ['WECOM_CORP_ID', ''],
        ['WECOM_AGENT_ID', ''],
        ['WECOM_SECRET', ''],
        ['WECOM_API_BASE', ''],
        ['WECOM_API_KEY', ''],
        ['WECOM_WEBHOOK_URL', '']
    ]));
    writeEnvFile(path.join(ROOT, 'apps', 'rtls', '.env'), [
        ['DB_HOST', dbHost],
        ['DB_USER', dbUser],
        ['DB_PASSWORD', dbPass],
        ['DB_NAME', rtlsName]
    ]);
    writeEnvFile(path.join(ROOT, 'apps', 'wbgt', '.env'), [
        ['PG_HOST', pgHost],
        ['PG_USER', pgUser],
        ['PG_PASSWORD', pgPass],
        ['PG_DATABASE', pgDb],
        ['PG_PORT', String(pgPort)]
    ]);

    writeLock('wizard');
    emit(total ? ('数据表已写入 ' + total + ' / ' + total) : '安装完成');
    return { port };
}

function mount(app, opts) {
    const onDone = opts && opts.onDone;

    app.get(['/setup.php', '/setup', '/'], (req, res) => {
        if (!req.session.csrf_token) {
            req.session.csrf_token = crypto.randomBytes(24).toString('hex');
        }
        res.set('Cache-Control', 'no-store');
        res.type('html').send(renderPage(req.session.csrf_token, ''));
    });

    app.post('/setup.php', async (req, res) => {
        const ip = (req.socket && req.socket.remoteAddress) || '0.0.0.0';
        const body = req.body || {};
        const stream = String(req.headers.accept || '').includes('ndjson')
            || body.setup_stream === '1';
        const fail = (status, message) => {
            if (stream) {
                if (!res.headersSent) {
                    res.status(status);
                    res.set('Content-Type', 'application/x-ndjson; charset=utf-8');
                    res.set('Cache-Control', 'no-store');
                }
                res.end(JSON.stringify({ type: 'error', message }) + '\n');
                return;
            }
            res.status(status).type('html').send(renderPage(req.session.csrf_token || '', message, body));
        };
        if (!setupRateOk(ip)) {
            return fail(429, '尝试次数过多，请稍后再试');
        }
        if (!req.session.csrf_token || body.csrf_token !== req.session.csrf_token) {
            return fail(403, '安全校验失败，请刷新页面后重试');
        }
        if (stream) {
            res.status(200);
            res.set('Content-Type', 'application/x-ndjson; charset=utf-8');
            res.set('Cache-Control', 'no-store');
            res.set('X-Accel-Buffering', 'no');
            if (typeof res.flushHeaders === 'function') res.flushHeaders();
            const send = (obj) => {
                res.write(JSON.stringify(obj) + '\n');
                if (typeof res.flush === 'function') res.flush();
            };
            try {
                const result = await runInstall(body, (p) => send({ type: 'progress', ...p }));
                send({ type: 'done', port: result.port });
                res.end();
                if (typeof onDone === 'function') onDone(result);
            } catch (err) {
                console.error('[setup]', err);
                send({ type: 'error', message: publicInstallError(err) });
                res.end();
            }
            return;
        }
        try {
            const result = await runInstall(body);
            res.type('html').send(successPage());
            if (typeof onDone === 'function') onDone(result);
        } catch (err) {
            console.error('[setup]', err);
            if (!req.session.csrf_token) {
                req.session.csrf_token = crypto.randomBytes(24).toString('hex');
            }
            res.status(400).type('html').send(renderPage(req.session.csrf_token, publicInstallError(err), body));
        }
    });
}

module.exports = { needsSetup, mount, hasLock, buildDeviceAccess, deviceAccessErrors };
