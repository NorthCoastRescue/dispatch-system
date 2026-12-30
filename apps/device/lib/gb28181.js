/**
 * GB28181 接入适配层（AREON 侧）。
 *
 * 边界：
 * - 只负责设备身份核验、准入、目录与状态落库、审计；
 * - 不实现 SIP 协议栈、不接收媒体流（由独立 SIP/媒体服务负责）；
 * - SIP 注册成功不等于 AREON 登记成功；未登记/未授权设备不建档、不写目录。
 */
'use strict';

const crypto = require('crypto');
const path = require('path');
const secretBox = require('../../_shared/secretBox');
const systemSettings = require('../../_shared/systemSettings');
const { loadLocalEnv, envGet } = require('../../_shared/env');
const audit = require('./audit');
const alarms = require('./alarms');
const positions = require('./positions');
const scope = require('./scope');
const permissions = require('../../_shared/permissions');
const indoor = require('../../rtls/lib/indoor');

const CREDENTIAL_TYPE = 'gb28181_password';
const rootEnv = loadLocalEnv(path.join(__dirname, '..', '..', '..'));
const SERVICE_KEY = String(envGet(rootEnv, 'GB28181_SERVICE_KEY', '') || '');

const counters = new Map();
function bump(reason) {
    counters.set(reason, (counters.get(reason) || 0) + 1);
}

function stats() {
    const out = { total_rejected: 0, by_reason: {} };
    for (const [reason, count] of counters) {
        out.by_reason[reason] = count;
        out.total_rejected += count;
    }
    return out;
}

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

function safeEqual(a, b) {
    const left = Buffer.from(String(a == null ? '' : a));
    const right = Buffer.from(String(b == null ? '' : b));
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
}

function verifyServiceKey(provided) {
    if (!SERVICE_KEY) return false;
    return safeEqual(provided, SERVICE_KEY);
}

function md5(text) {
    return crypto.createHash('md5').update(String(text), 'utf8').digest('hex');
}

/** SIP 协议服务的本机控制地址（回环）。 */
function sipControlBase() {
    const root = path.join(__dirname, '..', '..', '..');
    const env = loadLocalEnv(root);
    const host = envGet(env, 'GB28181_SIP_CONTROL_HOST', '127.0.0.1');
    const port = envGet(env, 'GB28181_SIP_HEALTH_PORT', '5970');
    return 'http://' + host + ':' + port;
}

async function markCatalogError(db, sipDeviceId, message) {
    try {
        await db.query(
            'UPDATE device_gb28181 SET last_catalog_error=? WHERE sip_device_id=?',
            [String(message || '').slice(0, 255), sipDeviceId]
        );
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
}

/**
 * 主动目录同步：AREON 触发 SIP 服务发送 Catalog，SIP 服务把结果回写 AREON。
 */
async function requestCatalog(db, deviceNo, actor, ctx) {
    await ensureTable(db);
    const no = String(deviceNo || '').trim().slice(0, 100);
    const [rows] = await db.query(
        `SELECT g.id, g.sip_device_id, g.register_status, g.transport,
                d.status AS device_status
           FROM device_gb28181 g JOIN devices d ON d.id=g.device_id
          WHERE d.device_no=? LIMIT 1`,
        [no]
    );
    if (!rows.length) throw httpError(404, '该设备未绑定 GB28181');
    const row = rows[0];
    if (String(row.device_status) !== 'enabled') {
        throw httpError(400, '设备已停用，不能同步目录');
    }
    if (!SERVICE_KEY) throw httpError(503, 'GB28181_SERVICE_KEY 未配置');

    let resp;
    let json = {};
    try {
        resp = await fetch(sipControlBase() + '/catalog', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-gb28181-service-key': SERVICE_KEY
            },
            body: JSON.stringify({ sip_device_id: row.sip_device_id }),
            signal: AbortSignal.timeout(15000)
        });
        json = await resp.json().catch(() => ({}));
    } catch (err) {
        await markCatalogError(db, row.sip_device_id, 'SIP 服务不可用');
        throw httpError(502, 'SIP 服务不可用：' + (err && err.message ? err.message : ''));
    }

    if (!resp.ok || !json.success) {
        const message = json.message || '目录同步失败';
        await markCatalogError(db, row.sip_device_id, message);
        const status = resp.status === 409 ? 409 : (resp.status === 429 ? 429 : (resp.status === 504 ? 504 : 502));
        throw httpError(status, message);
    }

    const data = json.data || {};
    await audit.writeAudit(db, {
        deviceNo: no,
        action: 'gb28181.catalog.sync',
        actor,
        after: {
            channels: data.channels,
            sum: data.sum,
            complete: data.complete,
            elapsed_ms: data.elapsed_ms
        },
        ctx
    });
    return data;
}

/** 协议服务运行配置（系统设置优先，.env 兜底）。 */
async function getServiceConfig() {
    const settings = await systemSettings.loadSettings();
    const root = path.join(__dirname, '..', '..', '..');
    const env = loadLocalEnv(root);
    return systemSettings.resolveGb28181Config(settings, {
        sipServerId: envGet(env, 'GB28181_SIP_SERVER_ID', ''),
        sipRealm: envGet(env, 'GB28181_SIP_REALM', ''),
        sipPort: envGet(env, 'GB28181_SIP_PORT', ''),
        sipBindIp: envGet(env, 'GB28181_SIP_BIND', ''),
        heartbeatTimeoutSec: envGet(env, 'GB28181_HEARTBEAT_TIMEOUT', ''),
        mediaBindIp: envGet(env, 'GB28181_MEDIA_BIND', ''),
        mediaRtpPortStart: envGet(env, 'GB28181_MEDIA_RTP_START', ''),
        mediaRtpPortEnd: envGet(env, 'GB28181_MEDIA_RTP_END', '')
    });
}

function normalizeSipId(v) {
    const s = String(v == null ? '' : v).trim();
    return /^\d{20}$/.test(s) ? s : '';
}

function normalizeTransport(v) {
    const t = String(v == null ? '' : v).trim().toUpperCase();
    return t === 'TCP' ? 'TCP' : 'UDP';
}

/** 自定义 SIP 密码：仅允许 8-32 位字母或数字（兼容常见摄像机输入限制）。 */
function normalizeSipPassword(v) {
    const s = String(v == null ? '' : v).trim();
    return /^[A-Za-z0-9]{8,32}$/.test(s) ? s : '';
}

async function ensureTable(db) {
    try {
        await db.query('SELECT 1 FROM device_gb28181 LIMIT 1');
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') {
            throw httpError(503, 'GB28181 表尚未迁移，请先执行迁移 70');
        }
        throw err;
    }
}

/** 绑定 SIP 身份；允许已登记的摄像机与执法记录仪设备（bodycam 使用 GB28181 接入协议，不转换为 camera） */
async function bind(db, deviceNo, params, actor, ctx) {
    await ensureTable(db);
    const no = String(deviceNo || '').trim().slice(0, 100);
    const sipId = normalizeSipId(params && params.sip_device_id);
    if (!sipId) throw httpError(400, 'SIP 设备编号必须是 20 位数字');
    const realm = String((params && params.sip_realm) || '').trim().slice(0, 64) || null;
    const username = String((params && params.sip_username) || '').trim().slice(0, 64) || null;
    const transport = normalizeTransport(params && params.transport);

    const [dev] = await db.query('SELECT id, device_no, device_type, status, access_protocol FROM devices WHERE device_no=? LIMIT 1', [no]);
    if (!dev.length) throw httpError(404, '设备不存在');
    if (dev[0].access_protocol && dev[0].access_protocol !== 'gb28181') {
        throw httpError(400, '请先将设备接入协议设为 GB28181');
    }
    const devType = String(dev[0].device_type || '');
    if (devType !== 'camera' && devType !== 'bodycam') {
        throw httpError(400, '只有摄像机或执法记录仪设备可绑定 GB28181');
    }

    const [used] = await db.query(
        'SELECT device_id FROM device_gb28181 WHERE sip_device_id=? AND device_id<>? LIMIT 1',
        [sipId, dev[0].id]
    );
    if (used.length) throw httpError(409, 'SIP 设备编号已被其他设备使用');

    await db.query(
        `INSERT INTO device_gb28181
            (device_id, sip_device_id, sip_realm, sip_username, transport, register_status)
         VALUES (?, ?, ?, ?, ?, 'unknown')
         ON DUPLICATE KEY UPDATE
            sip_device_id=VALUES(sip_device_id), sip_realm=VALUES(sip_realm),
            sip_username=VALUES(sip_username), transport=VALUES(transport),
            register_status='unknown', last_register_at=NULL, last_heartbeat_at=NULL`,
        [dev[0].id, sipId, realm, username, transport]
    );
    await audit.writeAudit(db, {
        deviceNo: no, action: 'gb28181.bind', actor,
        after: { sip_device_id: sipId, sip_realm: realm, sip_username: username, transport },
        ctx
    });
    return { device_no: no, sip_device_id: sipId, sip_realm: realm, sip_username: username, transport };
}

/** 解绑 SIP 身份：撤销 SIP 凭据与目录，不删除设备档案 */
async function unbind(db, deviceNo, actor, ctx) {
    await ensureTable(db);
    const no = String(deviceNo || '').trim().slice(0, 100);
    const [rows] = await db.query(
        `SELECT g.id, g.device_id, g.sip_device_id FROM device_gb28181 g
           JOIN devices d ON d.id=g.device_id WHERE d.device_no=? LIMIT 1`,
        [no]
    );
    if (!rows.length) throw httpError(404, '该设备未绑定 GB28181');
    const row = rows[0];
    await db.query(
        'UPDATE device_credentials SET is_active=0, active_key=NULL, revoked_at=NOW() WHERE device_id=? AND credential_type=? AND is_active=1',
        [row.device_id, CREDENTIAL_TYPE]
    );
    await db.query('DELETE FROM device_gb28181_channels WHERE device_id=?', [row.device_id]);
    await db.query('DELETE FROM device_gb28181 WHERE id=?', [row.id]);
    await audit.writeAudit(db, {
        deviceNo: no, action: 'gb28181.unbind', actor,
        before: { sip_device_id: row.sip_device_id }, ctx
    });
    return true;
}

async function listCredentials(db, deviceNo) {
    await ensureTable(db);
    const [rows] = await db.query(
        `SELECT c.id, c.username, c.version, c.is_active, c.created_by, c.created_at, c.rotated_at
           FROM device_credentials c JOIN devices d ON d.id=c.device_id
          WHERE d.device_no=? AND c.credential_type=? AND c.is_active=1 ORDER BY c.id DESC LIMIT 20`,
        [String(deviceNo || '').slice(0, 100), CREDENTIAL_TYPE]
    );
    return rows.map((r) => Object.assign({}, r, { is_active: Number(r.is_active) === 1 }));
}

/** 生成/轮换 SIP 密码；明文只返回一次。opts.password 可指定兼容摄像头的密码。 */
async function issueCredential(db, deviceNo, actor, ctx, opts = {}) {
    await ensureTable(db);
    const no = String(deviceNo || '').trim().slice(0, 100);
    const [rows] = await db.query(
        `SELECT g.device_id, g.sip_device_id, g.sip_username FROM device_gb28181 g
           JOIN devices d ON d.id=g.device_id WHERE d.device_no=? LIMIT 1`,
        [no]
    );
    if (!rows.length) throw httpError(400, '请先绑定 GB28181 SIP 编号');
    const deviceId = Number(rows[0].device_id);
    const username = String(rows[0].sip_username || ('gb_' + rows[0].sip_device_id)).slice(0, 64);
    const custom = String((opts && opts.password) || '').trim();
    if (custom && !normalizeSipPassword(custom)) {
        throw httpError(400, 'SIP 密码需为 8-32 位字母或数字');
    }
    const password = custom || crypto.randomBytes(18).toString('base64url');
    const ciphertext = secretBox.encrypt(password);

    const conn = await db.getConnection();
    let insertId = 0;
    try {
        await conn.beginTransaction();
        const [old] = await conn.query(
            'SELECT credential_type, username FROM device_credentials WHERE device_id=? AND credential_type=? AND is_active=1',
            [deviceId, CREDENTIAL_TYPE]
        );
        await conn.query(
            'UPDATE device_credentials SET is_active=0, active_key=NULL, revoked_at=NOW() WHERE device_id=? AND credential_type=? AND is_active=1',
            [deviceId, CREDENTIAL_TYPE]
        );
        const [[vrow]] = await conn.query(
            'SELECT COALESCE(MAX(version),0) AS v FROM device_credentials WHERE device_id=? AND credential_type=?',
            [deviceId, CREDENTIAL_TYPE]
        );
        const version = Number(vrow.v) + 1;
        const [r] = await conn.query(
            `INSERT INTO device_credentials
                (device_id, credential_type, username, secret_ciphertext, version, is_active, active_key, created_by, rotated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?, NOW())`,
            [deviceId, CREDENTIAL_TYPE, username, ciphertext, version,
                deviceId + ':' + CREDENTIAL_TYPE,
                actor && actor.username ? String(actor.username).slice(0, 64) : null]
        );
        insertId = r.insertId;
        await audit.writeAudit(conn, {
            deviceNo: no, action: 'gb28181.credential.create', actor,
            before: old[0] ? { username: old[0].username } : null,
            after: { id: insertId, username, version }, ctx
        });
        await conn.commit();
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
    return { id: insertId, username, password };
}

async function revokeCredential(db, deviceNo, id, actor, ctx) {
    await ensureTable(db);
    const no = String(deviceNo || '').trim().slice(0, 100);
    const [rows] = await db.query(
        `SELECT c.id, c.username, c.credential_type FROM device_credentials c
           JOIN devices d ON d.id=c.device_id
          WHERE d.device_no=? AND c.id=? AND c.credential_type=? LIMIT 1`,
        [no, Number(id) || 0, CREDENTIAL_TYPE]
    );
    if (!rows.length) throw httpError(404, 'SIP 凭据不存在');
    await db.query(
        'UPDATE device_credentials SET is_active=0, active_key=NULL, revoked_at=NOW() WHERE id=? AND is_active=1',
        [rows[0].id]
    );
    await audit.writeAudit(db, {
        deviceNo: no, action: 'gb28181.credential.revoke', actor,
        before: { id: rows[0].id, username: rows[0].username }, ctx
    });
    return true;
}

async function postSipControl(pathname, payload, timeoutMs = 15000) {
    const resp = await fetch(sipControlBase() + pathname, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-gb28181-service-key': SERVICE_KEY
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs)
    });
    const json = await resp.json().catch(() => ({}));
    return { resp, json };
}

/** 实时/回放/下载点播：关联已登记设备与通道，由 SIP 服务发 INVITE。 */
async function startMedia(db, deviceNo, channelId, actor, ctx, opts = {}) {
    await ensureTable(db);
    const no = String(deviceNo || '').trim().slice(0, 100);
    const mode = ['playback', 'download'].indexOf(String(opts.mode || '')) !== -1
        ? String(opts.mode) : 'live';
    const startTime = Number(opts.startTime) || 0;
    const endTime = Number(opts.endTime) || 0;
    const [rows] = await db.query(
        `SELECT g.device_id, g.sip_device_id, g.register_status, g.transport,
                d.status AS device_status, d.access_protocol
           FROM device_gb28181 g JOIN devices d ON d.id=g.device_id
          WHERE d.device_no=? LIMIT 1`,
        [no]
    );
    if (!rows.length) throw httpError(404, '该设备未绑定 GB28181');
    const row = rows[0];
    if (row.access_protocol && row.access_protocol !== 'gb28181') {
        throw httpError(400, '设备接入协议不是 GB28181，不能点播');
    }
    if (String(row.device_status) !== 'enabled') throw httpError(400, '设备已停用，不能点播');
    const ch = String(channelId || row.sip_device_id).trim();
    if (!/^\d{20}$/.test(ch)) throw httpError(400, '通道编号必须是 20 位数字');
    const [cref] = await db.query(
        'SELECT is_stale FROM device_gb28181_channels WHERE device_id=? AND channel_id=? LIMIT 1',
        [row.device_id, ch]
    );
    if (!cref.length) throw httpError(404, '通道不存在，请先同步目录');
    if (Number(cref[0].is_stale) === 1) throw httpError(409, '通道已失效，请重新同步目录');
    if (mode !== 'live' && (!(startTime > 0) || !(endTime > startTime))) {
        throw httpError(400, '回放/下载必须提供有效的开始与结束时间');
    }
    if (!SERVICE_KEY) throw httpError(503, 'GB28181_SERVICE_KEY 未配置');
    const limits = playLimits();
    const now = Date.now();
    const active = activeMediaSessions(now);
    const userId = actor && actor.id != null ? actor.id : null;
    if (userId != null && active.filter((s) => Number(s.userId) === Number(userId)).length >= limits.perUser) {
        throw httpError(429, '并发播放会话已达上限（用户）');
    }
    if (active.filter((s) => s.deviceNo === no).length >= limits.perDevice) {
        throw httpError(429, '该设备并发播放会话已达上限');
    }

    let resp;
    let json = {};
    try {
        ({ resp, json } = await postSipControl('/invite', {
            sip_device_id: row.sip_device_id, channel_id: ch,
            mode, start_time: startTime, end_time: endTime
        }));
    } catch (err) {
        throw httpError(502, 'SIP 服务不可用：' + (err && err.message ? err.message : ''));
    }
    if (!resp.ok || !json.success) {
        const status = [409, 429, 504].indexOf(resp.status) !== -1 ? resp.status : 502;
        throw httpError(status, json.message || '实时点播失败');
    }
    if (json.data && json.data.sdp_answer) json.data.sdp_answer = sanitizeSdp(json.data.sdp_answer);
    const sid = String((json.data && json.data.session_id) || '');
    const ttlMs = mode === 'live' ? 300000
        : Math.min(4 * 3600 * 1000, Math.max(300000, (endTime - startTime) * 1000 + 300000));
    if (sid) {
        mediaSessions.set(sid, {
            sessionId: sid, deviceNo: no, channelId: ch, userId,
            mode, createdAt: Date.now(), ttlMs
        });
    }
    try {
        await audit.writeAudit(db, {
            deviceNo: no, action: 'gb28181.media.start', actor,
            after: {
                session_id: json.data.session_id,
                channel_id: ch,
                mode,
                start_time: mode === 'live' ? null : new Date(startTime * 1000).toISOString(),
                end_time: mode === 'live' ? null : new Date(endTime * 1000).toISOString(),
                media_port: json.data.media_port,
                remote_ip: json.data.remote_ip
            },
            ctx
        });
    } catch (err) {
        console.warn('[gb28181] 媒体启动审计失败，释放会话', sid, err.message);
        try {
            await postSipControl('/bye', {
                session_id: sid, sip_device_id: row.sip_device_id, reason: 'audit_failed'
            }, 5000);
        } catch (_) { /* 交给 TTL/空闲回收 */ }
        mediaSessions.delete(sid);
        throw err;
    }
    return json.data;
}

/** 停止点播：发送 BYE 并释放媒体会话。 */
async function stopMedia(db, deviceNo, sessionId, actor, ctx) {
    await ensureTable(db);
    const no = String(deviceNo || '').trim().slice(0, 100);
    const sid = String(sessionId || '').trim();
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(sid)) throw httpError(400, '媒体会话编号无效');
    if (!SERVICE_KEY) throw httpError(503, 'GB28181_SERVICE_KEY 未配置');
    const [binds] = await db.query(
        `SELECT g.sip_device_id FROM device_gb28181 g JOIN devices d ON d.id=g.device_id
          WHERE d.device_no=? LIMIT 1`,
        [no]
    );
    if (!binds.length) throw httpError(404, '该设备未绑定 GB28181');

    let resp;
    let json = {};
    try {
        ({ resp, json } = await postSipControl('/bye', {
            session_id: sid, sip_device_id: binds[0].sip_device_id, reason: 'user_bye'
        }));
    } catch (err) {
        throw httpError(502, 'SIP 服务不可用：' + (err && err.message ? err.message : ''));
    }
    if (!resp.ok || !json.success) {
        throw httpError(resp.status === 404 ? 404 : (resp.status === 403 ? 403 : 502), json.message || '停止点播失败');
    }
    mediaSessions.delete(sid);
    const stats = json.data.stats || {};
    await audit.writeAudit(db, {
        deviceNo: no, action: 'gb28181.media.stop', actor,
        after: {
            session_id: sid,
            packets: stats.packets || 0,
            lost: stats.lost || 0,
            codec: stats.video_codec || ''
        },
        ctx
    });
    revokeSessionTokens(sid);
    return json.data;
}

/* ---------------- G5 录像查询 / 回放 / 下载 ---------------- */

function gbTime(v) {
    const s = String(v == null ? '' : v).trim().replace(' ', 'T');
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(s)) {
        throw httpError(400, '时间格式必须为 YYYY-MM-DD HH:mm:ss');
    }
    return s;
}

function toUnixSec(v) {
    const t = Date.parse(v);
    if (!Number.isFinite(t)) throw httpError(400, '时间格式无效');
    return Math.floor(t / 1000);
}

/** 校验设备/通道归属、启用与失效状态，返回通道与设备组织信息。 */
async function channelRow(db, deviceNo, channelId) {
    await ensureTable(db);
    const no = String(deviceNo || '').trim().slice(0, 100);
    const ch = String(channelId || '').trim();
    if (!/^\d{20}$/.test(ch)) throw httpError(400, '通道编号必须是 20 位数字');
    const [rows] = await db.query(
        `SELECT g.device_id, g.sip_device_id, g.register_status, g.transport,
                c.channel_id, c.is_stale, c.ptz_type, c.ptz_capable,
                c.map_location_type, c.map_lat, c.map_lng, c.map_building_id, c.map_floor_id,
                c.map_floor_plan_id, c.map_x, c.map_y, c.map_zone_id, c.map_location_desc,
                c.map_updated_at, c.map_updated_by,
                d.device_no, d.name AS device_name, d.status AS device_status,
                d.branch_id, d.site_id, d.agency_id, d.is_shared, d.access_protocol
           FROM device_gb28181 g
           JOIN devices d ON d.id=g.device_id
           JOIN device_gb28181_channels c ON c.device_id=g.device_id AND c.channel_id=?
          WHERE d.device_no=? LIMIT 1`,
        [ch, no]
    );
    if (!rows.length) throw httpError(404, '通道不存在，请先同步目录');
    const row = rows[0];
    if (row.access_protocol && row.access_protocol !== 'gb28181') {
        throw httpError(400, '设备接入协议不是 GB28181');
    }
    if (String(row.device_status) !== 'enabled') throw httpError(400, '设备已停用');
    if (Number(row.is_stale) === 1) throw httpError(409, '通道已失效，请重新同步目录');
    return row;
}

async function sipControlOrThrow(pathname, payload, timeoutMs, fallback) {
    let resp;
    let json = {};
    try {
        ({ resp, json } = await postSipControl(pathname, payload, timeoutMs));
    } catch (err) {
        throw httpError(502, 'SIP 服务不可用：' + (err && err.message ? err.message : ''));
    }
    if (!resp.ok || !json.success) {
        const status = [400, 409, 429, 501, 504].indexOf(resp.status) !== -1 ? resp.status : 502;
        throw httpError(status, json.message || fallback);
    }
    return json.data;
}

/** 录像目录查询：真实 RecordInfo，结果保留设备/通道关联。 */
async function queryRecords(db, deviceNo, channelId, opts, actor, ctx) {
    const row = await channelRow(db, deviceNo, channelId);
    const o = opts || {};
    const startText = gbTime(o.start_time);
    const endText = gbTime(o.end_time);
    const start = toUnixSec(startText);
    const end = toUnixSec(endText);
    if (!(start < end)) throw httpError(400, '开始时间必须早于结束时间');
    if (end - start > 7 * 86400) throw httpError(400, '录像查询范围不能超过 7 天');
    const data = await sipControlOrThrow('/record/query', {
        sip_device_id: row.sip_device_id,
        channel_id: row.channel_id,
        start_time: startText,
        end_time: endText,
        type: String(o.type || 'all').slice(0, 16)
    }, 20000, '录像查询失败');
    await audit.writeAudit(db, {
        deviceNo: row.device_no, action: 'gb28181.record.query', actor,
        after: {
            channel_id: row.channel_id, start_time: startText, end_time: endText,
            type: String(o.type || 'all'), records: (data.records || []).length
        },
        ctx
    });
    return Object.assign({ device_no: row.device_no, channel_id: row.channel_id }, data);
}

/** 历史回放：短时令牌绑定用户/设备/通道/会话与时间范围。 */
async function startPlayback(db, deviceNo, channelId, opts, user, ctx) {
    const limits = playLimits();
    const now = Date.now();
    const active = activeTokens(now);
    const userId = user && user.id != null ? user.id : null;
    if (userId != null && active.filter((r) => Number(r.userId) === Number(userId)).length >= limits.perUser) {
        throw httpError(429, '并发播放会话已达上限（用户）');
    }
    if (active.filter((r) => r.deviceNo === String(deviceNo || '').trim()).length >= limits.perDevice) {
        throw httpError(429, '该设备并发播放会话已达上限');
    }
    const o = opts || {};
    const startText = gbTime(o.start_time);
    const endText = gbTime(o.end_time);
    const start = toUnixSec(startText);
    const end = toUnixSec(endText);
    if (!(start < end)) throw httpError(400, '开始时间必须早于结束时间');
    const data = await startMedia(db, deviceNo, channelId, user, ctx, {
        mode: 'playback', startTime: start, endTime: end
    });
    if (data && data.sdp_answer) data.sdp_answer = sanitizeSdp(data.sdp_answer);
    const token = crypto.randomBytes(24).toString('base64url');
    const exp = Math.min(Date.now() + 4 * 3600 * 1000, Date.now() + (end - start) * 1000 + 60000);
    playTokens.set(token, {
        token,
        mode: 'playback',
        deviceNo: String(deviceNo || '').slice(0, 100),
        channelId: String((data && data.channel_id) || '').slice(0, 64),
        sessionId: data.session_id,
        userId,
        startTime: start,
        endTime: end,
        createdAt: Date.now(),
        exp,
        clients: 0,
        lastDetachedAt: 0
    });
    return {
        token,
        mode: 'playback',
        session_id: data.session_id,
        channel_id: data.channel_id,
        start_time: startText,
        end_time: endText,
        expires_at: new Date(exp).toISOString()
    };
}

/** 回放暂停/恢复：SIP INFO(MANSRTSP)，设备不支持时返回 501。 */
async function playbackControl(db, token, action, user, ctx) {
    const rec = getPlayToken(token, user && user.id);
    if (!rec) throw httpError(401, '播放令牌无效或已过期');
    if (rec.mode !== 'playback') throw httpError(400, '仅历史回放支持暂停/恢复');
    const act = String(action || '').trim();
    if (act !== 'pause' && act !== 'resume') throw httpError(400, 'action 必须是 pause 或 resume');
    const data = await sipControlOrThrow('/playback/control', {
        session_id: rec.sessionId, action: act
    }, 8000, '回放控制失败');
    await audit.writeAudit(db, {
        deviceNo: rec.deviceNo, action: 'gb28181.playback.control', actor: user,
        after: { session_id: rec.sessionId, action: act }, ctx
    });
    return data;
}

const downloadActive = new Map();

function downloadFileName(row, startText, endText) {
    const compact = (s) => s.replace(/[-:T]/g, '').slice(0, 14);
    return 'gb28181_' + String(row.device_no).replace(/[^\w-]/g, '') + '_'
        + String(row.channel_id).replace(/[^\w-]/g, '')
        + '_' + compact(startText) + '_' + compact(endText) + '.ps';
}

function mediaServiceCall(pathname, timeoutMs) {
    if (!SERVICE_KEY) throw httpError(503, 'GB28181_SERVICE_KEY 未配置');
    return fetch(mediaControlBase() + pathname, {
        headers: { 'x-gb28181-service-key': SERVICE_KEY },
        signal: AbortSignal.timeout(timeoutMs || 3000)
    });
}

/** 设备录像下载：真实 Download INVITE，媒体服务把 PS 落盘。 */
async function startDownload(db, deviceNo, channelId, opts, user, ctx) {
    const row = await channelRow(db, deviceNo, channelId);
    const o = opts || {};
    const startText = gbTime(o.start_time);
    const endText = gbTime(o.end_time);
    const start = toUnixSec(startText);
    const end = toUnixSec(endText);
    if (!(start < end)) throw httpError(400, '开始时间必须早于结束时间');
    const limits = playLimits();
    const userId = user && user.id != null ? user.id : null;
    const [[mine]] = await db.query(
        "SELECT COUNT(*) c FROM device_gb28181_downloads WHERE status='downloading' AND user_id=?",
        [userId || 0]
    );
    if (Number(mine.c) >= limits.perUser) throw httpError(429, '并发下载会话已达上限（用户）');
    const [[dev]] = await db.query(
        "SELECT COUNT(*) c FROM device_gb28181_downloads WHERE status='downloading' AND device_id=?",
        [row.device_id]
    );
    if (Number(dev.c) >= limits.perDevice) throw httpError(429, '该设备并发下载会话已达上限');

    const data = await startMedia(db, deviceNo, channelId, user, ctx, {
        mode: 'download', startTime: start, endTime: end
    });
    const filename = downloadFileName(row, startText, endText);
    const totalBytes = Number(o.file_size) > 0 ? Math.floor(Number(o.file_size)) : null;
    let r;
    try {
        [r] = await db.query(
            `INSERT INTO device_gb28181_downloads
                (user_id, device_id, channel_id, session_id, record_name, start_time, end_time,
                 filename, total_bytes, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'downloading')`,
            [userId || 0, row.device_id, row.channel_id, data.session_id,
                String(o.record_name || '').slice(0, 255) || null,
                startText.replace('T', ' '), endText.replace('T', ' '), filename, totalBytes]
        );
        downloadActive.set(String(data.session_id), { id: r.insertId, userId });
        await audit.writeAudit(db, {
            deviceNo: row.device_no, action: 'gb28181.download.start', actor: user,
            after: {
                id: r.insertId, session_id: data.session_id, channel_id: row.channel_id,
                start_time: startText, end_time: endText, file_size: totalBytes
            },
            ctx
        });
    } catch (err) {
        console.warn('[gb28181] 下载任务记录失败，释放会话', data && data.session_id, err.message);
        try { await stopMedia(db, deviceNo, data.session_id, null, null); } catch (_) { /* TTL 兜底 */ }
        throw err;
    }
    return {
        id: r.insertId, session_id: data.session_id, channel_id: row.channel_id,
        filename, total_bytes: totalBytes, status: 'downloading'
    };
}

/** 同步下载进度：以媒体服务真实收到的字节数为准。 */
async function syncDownload(db, row) {
    let info = null;
    try {
        const resp = await mediaServiceCall('/downloads/' + encodeURIComponent(row.session_id), 3000);
        const json = await resp.json().catch(() => ({}));
        if (resp.ok && json.success) info = json.data;
    } catch (_) { /* 媒体服务不可用时保留上次进度 */ }
    if (!info) return { bytes: Number(row.bytes) || 0, status: row.status };

    const session = info.session || null;
    const bytes = session && session.download_bytes != null ? Number(session.download_bytes) : (Number(info.size) || 0);
    let status = row.status;
    if (row.status === 'downloading') {
        if (session && session.state === 'failed') status = 'failed';
        else if (session && session.state === 'completed') status = 'completed';
        else if (!session && info.exists) status = 'completed';
        else if (!session && !info.exists && row.created_at
            && Date.now() - new Date(row.created_at).getTime() > 10 * 60 * 1000) status = 'failed';
    }
    if (bytes !== Number(row.bytes) || status !== row.status) {
        await db.query(
            `UPDATE device_gb28181_downloads
                SET bytes=?, status=?, finished_at=IF(? IN ('completed','failed','cancelled'), NOW(), finished_at)
              WHERE id=?`,
            [bytes, status, status, row.id]
        ).catch(() => {});
    }
    if (status !== 'downloading') downloadActive.delete(String(row.session_id));
    return { bytes, status, total_bytes: row.total_bytes == null ? null : Number(row.total_bytes) };
}

async function getDownload(db, id) {
    const [rows] = await db.query(
        `SELECT dl.*, d.device_no, d.name AS device_name
           FROM device_gb28181_downloads dl JOIN devices d ON d.id=dl.device_id
          WHERE dl.id=? LIMIT 1`,
        [Number(id) || 0]
    );
    if (!rows.length) throw httpError(404, '下载任务不存在');
    const row = rows[0];
    const progress = await syncDownload(db, row);
    return Object.assign({}, row, progress, {
        bytes: progress.bytes,
        status: progress.status,
        total_bytes: row.total_bytes == null ? null : Number(row.total_bytes),
        percent: row.total_bytes && Number(row.total_bytes) > 0
            ? Math.min(100, Math.round(progress.bytes * 100 / Number(row.total_bytes))) : null
    });
}

async function stopDownload(db, id, user, ctx) {
    const row = await getDownload(db, id);
    if (row.status !== 'downloading') return row;
    try {
        await stopMedia(db, row.device_no, row.session_id, user, ctx);
    } catch (err) {
        if (!err || err.status !== 404) throw err;
    }
    await db.query(
        "UPDATE device_gb28181_downloads SET status='cancelled', finished_at=NOW() WHERE id=?",
        [row.id]
    );
    downloadActive.delete(String(row.session_id));
    await audit.writeAudit(db, {
        deviceNo: row.device_no, action: 'gb28181.download.stop', actor: user,
        after: { id: row.id, session_id: row.session_id, bytes: Number(row.bytes) || 0 }, ctx
    });
    return Object.assign({}, row, { status: 'cancelled' });
}

/** 打开媒体服务上的下载文件流（内部服务密钥）。 */
async function openDownloadFile(sessionId) {
    const resp = await mediaServiceCall('/downloads/' + encodeURIComponent(sessionId) + '/file', 8000)
        .catch(() => null);
    if (!resp || !resp.ok) throw httpError(resp && resp.status === 404 ? 404 : 502, '下载文件不可用');
    return resp;
}

/* ---------------- G6 云台控制与能力 ---------------- */

const PTZ_COMMANDS = [
    'up', 'down', 'left', 'right', 'up-left', 'up-right', 'down-left', 'down-right',
    'zoom-in', 'zoom-out', 'focus-far', 'focus-near', 'stop',
    'preset-set', 'preset-goto', 'preset-delete'
];
const ptzWatchdogs = new Map();

/** 能力判定：人工指定优先；否则仅 PTZType=1(球机)/4(遥控枪机) 视为支持。 */
function ptzSupported(row) {
    if (row.ptz_capable === 1 || row.ptz_capable === '1') return true;
    if (row.ptz_capable === 0 || row.ptz_capable === '0') return false;
    const t = String(row.ptz_type == null ? '' : row.ptz_type).trim();
    return t === '1' || t === '4';
}

async function getChannelCapabilities(db, deviceNo, channelId) {
    const row = await channelRow(db, deviceNo, channelId);
    const supported = ptzSupported(row);
    return {
        device_no: row.device_no,
        channel_id: row.channel_id,
        ptz: supported,
        preset: supported,
        focus: supported,
        ptz_type: row.ptz_type == null ? null : String(row.ptz_type),
        source: row.ptz_capable == null ? 'catalog' : 'manual'
    };
}

async function setChannelCapability(db, deviceNo, channelId, value, actor, ctx) {
    const row = await channelRow(db, deviceNo, channelId);
    const v = value === true || value === 1 || value === '1' ? 1
        : (value === false || value === 0 || value === '0' ? 0 : null);
    await db.query(
        'UPDATE device_gb28181_channels SET ptz_capable=? WHERE device_id=? AND channel_id=?',
        [v, row.device_id, row.channel_id]
    );
    await audit.writeAudit(db, {
        deviceNo: row.device_no, action: 'gb28181.capability.update', actor,
        after: { channel_id: row.channel_id, ptz_capable: v }, ctx
    });
    return getChannelCapabilities(db, deviceNo, channelId);
}

/** 云台控制：服务端校验通道后由 SIP 服务发 DeviceControl。 */
async function ptzControl(db, deviceNo, channelId, opts, actor, ctx) {
    const row = await channelRow(db, deviceNo, channelId);
    if (!ptzSupported(row)) throw httpError(409, '该通道不具备云台能力');
    const o = opts || {};
    const command = String(o.command || '').trim();
    if (PTZ_COMMANDS.indexOf(command) === -1) throw httpError(400, '不支持的云台指令');
    const preset = /^preset-/.test(command) ? Number(o.preset) : null;
    if (/^preset-/.test(command) && (!(preset > 0) || preset > 255)) {
        throw httpError(400, '预置位编号必须在 1-255 之间');
    }
    const key = row.channel_id + ':' + (actor && actor.id);
    let data;
    try {
        data = await sipControlOrThrow('/device/control', {
            sip_device_id: row.sip_device_id,
            channel_id: row.channel_id,
            command,
            speed: Number(o.speed) || 31,
            preset: preset || undefined
        }, 8000, '云台控制失败');
    } catch (err) {
        if (command === 'stop') {
            console.warn('[gb28181] PTZ stop 发送失败，保留看门狗', row.device_no, row.channel_id, err.message);
        }
        throw err;
    }
    if (command === 'stop') {
        clearTimeout(ptzWatchdogs.get(key));
        ptzWatchdogs.delete(key);
    } else if (!/^preset-/.test(command)) {
        // 防止异常情况下云台持续运动：运动指令发送成功后 30 秒未收到停止则自动补发停止
        clearTimeout(ptzWatchdogs.get(key));
        const timer = setTimeout(() => {
            ptzWatchdogs.delete(key);
            postSipControl('/device/control', {
                sip_device_id: row.sip_device_id, channel_id: row.channel_id, command: 'stop'
            }, 5000).catch(() => {});
        }, 30000);
        if (timer.unref) timer.unref();
        ptzWatchdogs.set(key, timer);
    }
    await audit.writeAudit(db, {
        deviceNo: row.device_no, action: 'gb28181.ptz', actor,
        after: {
            channel_id: row.channel_id, command,
            speed: Number(o.speed) || 31, preset: preset || null,
            ptz_cmd: data.ptz_cmd || null
        },
        ctx
    });
    return { channel_id: row.channel_id, command, preset: preset || null, ptz_cmd: data.ptz_cmd || null };
}


/* ---------------- 通道地图位置（R-MAP） ---------------- */

const MAP_FIELDS = [
    'map_location_type', 'map_lat', 'map_lng', 'map_building_id', 'map_floor_id',
    'map_floor_plan_id', 'map_x', 'map_y', 'map_zone_id', 'map_location_desc',
    'map_updated_at', 'map_updated_by'
];

function mapFieldsOf(row) {
    const out = {};
    MAP_FIELDS.forEach((key) => { out[key] = row && row[key] != null ? row[key] : null; });
    return out;
}

function mapNumber(value) {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/** 通道地图位置入参规范化（纯函数，不访问数据库）；非法入参抛 400。 */
function normalizeChannelMapLocation(input) {
    const b = input || {};
    const type = String(b.location_type || '').trim();
    const desc = String(b.location_desc == null ? '' : b.location_desc).trim().slice(0, 255) || null;
    const cleared = {
        map_location_type: null, map_lat: null, map_lng: null,
        map_building_id: null, map_floor_id: null, map_floor_plan_id: null,
        map_x: null, map_y: null, map_zone_id: null, map_location_desc: desc
    };
    if (!type || type === 'none') return cleared;
    if (type === 'outdoor') {
        const lat = mapNumber(b.latitude !== undefined ? b.latitude : b.lat);
        const lng = mapNumber(b.longitude !== undefined ? b.longitude : b.lng);
        if (lat == null || lat < -90 || lat > 90) throw httpError(400, '纬度需在 -90~90');
        if (lng == null || lng < -180 || lng > 180) throw httpError(400, '经度需在 -180~180');
        return Object.assign(cleared, {
            map_location_type: 'outdoor', map_lat: lat, map_lng: lng, map_location_desc: desc
        });
    }
    if (type !== 'indoor') throw httpError(400, 'location_type 必须是 outdoor、indoor 或空');
    const building = String(b.building_id || '').trim().slice(0, 32);
    const floor = String(b.floor_id || '').trim().slice(0, 32);
    const planId = mapNumber(b.floor_plan_id);
    const x = mapNumber(b.x);
    const y = mapNumber(b.y);
    if (!building) throw httpError(400, '室内位置缺少 building_id');
    if (!floor) throw httpError(400, '室内位置缺少 floor_id');
    if (!planId) throw httpError(400, '室内位置缺少 floor_plan_id');
    if (x == null || x < 0 || x > 1) throw httpError(400, 'x 必须在 0~1 之间');
    if (y == null || y < 0 || y > 1) throw httpError(400, 'y 必须在 0~1 之间');
    return Object.assign(cleared, {
        map_location_type: 'indoor',
        map_building_id: building, map_floor_id: floor, map_floor_plan_id: Math.trunc(planId),
        map_x: x, map_y: y,
        map_zone_id: String(b.zone_id || '').trim().slice(0, 32) || null,
        map_location_desc: desc
    });
}

/** 位置审计上下文：通道编号 + 设备组织归属快照（来自本次校验通过的设备记录）。 */
function locationAuditContext(row) {
    return {
        channel_id: row && row.channel_id != null ? String(row.channel_id) : null,
        device_org: {
            branch_id: row && row.branch_id != null ? Number(row.branch_id) : null,
            site_id: row && row.site_id != null ? Number(row.site_id) : null,
            agency_id: row && row.agency_id != null ? Number(row.agency_id) : null
        }
    };
}

/** 保存/清除通道地图位置；`location_type` 为空表示清除，不影响其他目录字段。 */
async function saveChannelMapLocation(db, deviceNo, channelId, input, actor, ctx) {
    const row = await channelRow(db, deviceNo, channelId);
    if (!scope.deviceInScope(actor, 'device.manage', row, permissions)) {
        throw httpError(403, '超出设备管理组织范围');
    }
    const value = normalizeChannelMapLocation(input);
    if (value.map_location_type === 'indoor') {
        const [buildings] = await db.query('SELECT id, branch_id FROM indoor_buildings WHERE code=? LIMIT 1', [value.map_building_id]);
        if (!buildings.length) throw httpError(400, '建筑不存在');
        const scopes = permissions.allowedScopes(actor, 'device.manage');
        if (!scopes.all && buildings[0].branch_id != null
            && !scopes.branches.has(Number(buildings[0].branch_id))) {
            throw httpError(403, '建筑不在当前组织范围');
        }
        const [floors] = await db.query(
            'SELECT id FROM indoor_floors WHERE building_id=? AND code=? LIMIT 1',
            [buildings[0].id, value.map_floor_id]
        );
        if (!floors.length) throw httpError(400, '楼层不存在或不属于该建筑');
        const [plans] = await db.query(
            'SELECT id FROM indoor_floor_plans WHERE id=? AND floor_id=? LIMIT 1',
            [value.map_floor_plan_id, floors[0].id]
        );
        if (!plans.length) throw httpError(400, '平面图不存在或不属于该楼层');
        if (value.map_zone_id) {
            const ok = await indoor.validateZoneForFloor(
                db, value.map_zone_id, value.map_building_id, value.map_floor_id
            );
            if (!ok) throw httpError(400, '区域不存在或不属于该楼层');
        }
    }
    const auditContext = locationAuditContext(row);
    const before = Object.assign({}, auditContext, mapFieldsOf(row));
    const after = Object.assign({}, auditContext, value);
    const operator = actor && actor.username ? String(actor.username).slice(0, 64) : null;
    await db.query(
        `UPDATE device_gb28181_channels
            SET map_location_type=?, map_lat=?, map_lng=?, map_building_id=?, map_floor_id=?,
                map_floor_plan_id=?, map_x=?, map_y=?, map_zone_id=?, map_location_desc=?,
                map_updated_at=NOW(), map_updated_by=?
          WHERE device_id=? AND channel_id=?`,
        [value.map_location_type, value.map_lat, value.map_lng, value.map_building_id,
            value.map_floor_id, value.map_floor_plan_id, value.map_x, value.map_y,
            value.map_zone_id, value.map_location_desc, operator,
            row.device_id, row.channel_id]
    );
    await audit.writeAudit(db, {
        deviceNo: row.device_no, action: 'gb28181.channel.location', actor,
        before, after, ctx
    });
    return Object.assign({
        device_no: row.device_no,
        channel_id: row.channel_id,
        map_configured: !!value.map_location_type
    }, value, { map_updated_by: operator });
}

/** 地图摄像头图层：仅已配置位置、通道未失效、设备启用且在当前用户组织范围内。 */
async function listMapCameras(db, user, query) {
    await ensureTable(db);
    const q = query || {};
    const locationType = String(q.location_type || '').trim();
    if (locationType !== 'outdoor' && locationType !== 'indoor') {
        throw httpError(400, 'location_type 必须是 outdoor 或 indoor');
    }
    const sc = scope.scopeClause(permissions.allowedScopes(user, 'device.view'), 'd');
    const where = [sc.sql, 'c.map_location_type=?', 'c.is_stale=0', "d.status='enabled'"];
    const params = sc.params.concat([locationType]);
    if (locationType === 'indoor') {
        const building = String(q.building_id || '').trim().slice(0, 32);
        const floor = String(q.floor_id || '').trim().slice(0, 32);
        if (building) { where.push('c.map_building_id=?'); params.push(building); }
        if (floor) { where.push('c.map_floor_id=?'); params.push(floor); }
    }
    const [rows] = await db.query(
        `SELECT c.device_id, c.channel_id, c.name AS channel_name, c.is_online,
                c.ptz_type, c.ptz_capable,
                c.map_location_type, c.map_lat, c.map_lng, c.map_building_id, c.map_floor_id,
                c.map_floor_plan_id, c.map_x, c.map_y, c.map_zone_id, c.map_location_desc,
                c.map_updated_at, c.map_updated_by,
                d.device_no, d.name AS device_name, d.branch_id, d.site_id, d.agency_id,
                g.register_status,
                b.name AS branch_name, s.name AS site_name, a.name AS agency_name,
                ib.name AS building_name, ifl.name AS floor_name, iz.name AS zone_name
           FROM device_gb28181_channels c
           JOIN devices d ON d.id=c.device_id
           LEFT JOIN device_gb28181 g ON g.device_id=d.id
           LEFT JOIN branches b ON b.id=d.branch_id
           LEFT JOIN sites s ON s.id=d.site_id
           LEFT JOIN agencies a ON a.id=d.agency_id
           LEFT JOIN indoor_buildings ib ON ib.code=c.map_building_id
           LEFT JOIN indoor_floors ifl ON ifl.building_id=ib.id AND ifl.code=c.map_floor_id
           LEFT JOIN indoor_zones iz ON iz.zone_id=c.map_zone_id
          WHERE ${where.join(' AND ')}
          ORDER BY d.device_no, c.channel_id`,
        params
    );
    if (!rows.length) return [];
    const deviceIds = Array.from(new Set(rows.map((r) => Number(r.device_id))));
    const placeholders = deviceIds.map(() => '?').join(',');
    const [latest] = await db.query(
        `SELECT device_id, channel_id, id, alarm_time, alarm_type, alarm_priority, description, handled_status
           FROM (
                SELECT device_id, channel_id, id, alarm_time, alarm_type, alarm_priority, description, handled_status,
                       ROW_NUMBER() OVER (PARTITION BY device_id, channel_id ORDER BY alarm_time DESC, id DESC) rn
                  FROM device_gb28181_alarms
                 WHERE alarm_level='channel' AND device_id IN (${placeholders})
           ) t WHERE t.rn=1`,
        deviceIds
    );
    const [pending] = await db.query(
        `SELECT device_id, channel_id, COUNT(*) n
           FROM device_gb28181_alarms
          WHERE alarm_level='channel' AND handled_status='new' AND event_id IS NULL
            AND device_id IN (${placeholders})
          GROUP BY device_id, channel_id`,
        deviceIds
    );
    const latestBy = new Map();
    latest.forEach((a) => latestBy.set(a.device_id + ':' + a.channel_id, a));
    const pendingBy = new Map();
    pending.forEach((a) => pendingBy.set(a.device_id + ':' + a.channel_id, Number(a.n) || 0));
    return rows.map((r) => {
        const key = r.device_id + ':' + r.channel_id;
        const last = latestBy.get(key) || null;
        return {
            device_no: r.device_no,
            device_name: r.device_name || r.device_no,
            channel_id: r.channel_id,
            channel_name: r.channel_name || r.channel_id,
            branch_id: r.branch_id == null ? null : Number(r.branch_id),
            branch_name: r.branch_name || null,
            site_id: r.site_id == null ? null : Number(r.site_id),
            site_name: r.site_name || null,
            agency_id: r.agency_id == null ? null : Number(r.agency_id),
            agency_name: r.agency_name || null,
            location_type: r.map_location_type,
            latitude: r.map_lat == null ? null : Number(r.map_lat),
            longitude: r.map_lng == null ? null : Number(r.map_lng),
            building_id: r.map_building_id || null,
            building_name: r.building_name || null,
            floor_id: r.map_floor_id || null,
            floor_name: r.floor_name || null,
            floor_plan_id: r.map_floor_plan_id == null ? null : Number(r.map_floor_plan_id),
            x: r.map_x == null ? null : Number(r.map_x),
            y: r.map_y == null ? null : Number(r.map_y),
            zone_id: r.map_zone_id || null,
            zone_name: r.zone_name || null,
            location_desc: r.map_location_desc || '',
            is_online: Number(r.is_online) === 1,
            register_status: r.register_status || 'unknown',
            ptz_supported: ptzSupported(r),
            last_alarm: last ? {
                id: Number(last.id),
                alarm_time: last.alarm_time,
                alarm_type: last.alarm_type || null,
                alarm_priority: last.alarm_priority || null,
                description: last.description || '',
                handled_status: last.handled_status
            } : null,
            pending_alarms: pendingBy.get(key) || 0
        };
    });
}

/** 位置编辑用的空间选项：启用建筑/楼层/默认平面图，可选某楼层区域。 */
async function listMapSpaces(db, user, floorId) {
    const buildings = await indoor.listBuildings(db, { includeDisabled: false });
    const allowedScopes = permissions.allowedScopes(user, 'device.manage');
    const allowed = allowedScopes && !allowedScopes.all
        ? new Set(Array.from(allowedScopes.branches.keys()).map(Number).filter(Boolean))
        : null;
    const visible = allowed
        ? buildings.filter((b) => b.branch_id == null || allowed.has(Number(b.branch_id)))
        : buildings;
    const out = {
        buildings: visible.map((b) => ({
            code: b.code,
            name: b.name,
            branch_id: b.branch_id == null ? null : Number(b.branch_id),
            floors: (b.floors || []).filter((f) => Number(f.enabled) !== 0).map((f) => ({
                id: Number(f.id),
                code: f.code,
                name: f.name,
                level: Number(f.level) || 0,
                plan: f.active_plan ? {
                    id: Number(f.active_plan.id),
                    name: f.active_plan.name,
                    width: Number(f.active_plan.width),
                    height: Number(f.active_plan.height),
                    image_url: f.active_plan.image_url || null
                } : null
            }))
        })),
        zones: []
    };
    const visibleFloorIds = new Set();
    visible.forEach((b) => (b.floors || []).forEach((f) => visibleFloorIds.add(Number(f.id))));
    const fid = Number(floorId) || 0;
    if (fid && visibleFloorIds.has(fid)) {
        out.zones = (await indoor.listZones(db, fid))
            .filter((z) => Number(z.enabled) !== 0)
            .map((z) => ({ zone_id: z.zone_id, name: z.name, floor_plan_id: z.floor_plan_id || null }));
    }
    return out;
}

/* ---------------- 播放令牌与媒体流 ---------------- */
const playTokens = new Map();
const mediaSessions = new Map();
let playReaperStarted = false;
let reaping = false;

function playTtlMs() {
    return Math.max(5, Number(process.env.GB28181_PLAY_TOKEN_TTL_SEC) || 120) * 1000;
}

function intEnv(name, def) {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
}

/** 并发策略：与 SIP 最大会话数（8）对齐，单设备默认 2 路防重复拉流。 */
function playLimits() {
    return {
        perUser: intEnv('GB28181_PLAY_MAX_PER_USER', 8),
        perDevice: intEnv('GB28181_PLAY_MAX_PER_DEVICE', 2)
    };
}

function activeTokens(now) {
    const out = [];
    for (const rec of playTokens.values()) if (rec.clients > 0 || rec.exp > now) out.push(rec);
    return out;
}

function activeMediaSessions(now) {
    const out = [];
    for (const [sid, rec] of mediaSessions) {
        const maxAge = Number(rec.ttlMs || 300000) + 60000;
        if (rec.createdAt + maxAge < now) {
            let inUse = false;
            for (const tokenRec of playTokens.values()) {
                if (tokenRec.sessionId === sid && (tokenRec.clients > 0 || tokenRec.exp > now)) {
                    inUse = true;
                    break;
                }
            }
            if (!inUse) {
                mediaSessions.delete(sid);
                continue;
            }
        }
        out.push(rec);
    }
    return out;
}

function sanitizeSdp(text) {
    return String(text || '').replace(/(a=password:)[^\r\n]*/gi, '$1***');
}

function mediaControlBase() {
    const root = path.join(__dirname, '..', '..', '..');
    const env = loadLocalEnv(root);
    const host = envGet(env, 'GB28181_MEDIA_CONTROL_HOST', '127.0.0.1');
    const port = envGet(env, 'GB28181_MEDIA_HEALTH_PORT', '5971');
    return 'http://' + host + ':' + port;
}

function hasSessionTokens(sessionId, excludeToken) {
    for (const [token, rec] of playTokens) {
        if (token !== excludeToken && rec.sessionId === sessionId) return true;
    }
    return false;
}

async function resolvePlayChannel(db, deviceNo, channelId) {
    const ch = String(channelId || '').trim();
    if (ch) return ch;
    try {
        const [rows] = await db.query(
            `SELECT g.sip_device_id FROM device_gb28181 g JOIN devices d ON d.id=g.device_id
              WHERE d.device_no=? LIMIT 1`,
            [String(deviceNo || '').trim()]
        );
        return rows.length ? String(rows[0].sip_device_id || '').trim() : '';
    } catch (_) {
        return '';
    }
}

/** 同设备同通道已有直播会话时复用，避免重复 INVITE 与设备只支持一路流导致失败。 */
async function findReusableLiveSession(db, deviceNo, channelId) {
    const no = String(deviceNo || '').trim();
    const ch = await resolvePlayChannel(db, no, channelId);
    if (!ch) return null;
    for (const rec of Array.from(mediaSessions.values())) {
        if (rec.mode !== 'live' || rec.deviceNo !== no || String(rec.channelId || '') !== ch) continue;
        try {
            const resp = await mediaServiceCall('/sessions/' + encodeURIComponent(rec.sessionId), 2000);
            if (resp.ok) {
                const payload = await resp.json().catch(() => null);
                const state = payload && payload.data && payload.data.state;
                if (!state || ['idle', 'timeout', 'closed'].indexOf(state) === -1) return rec;
            }
        } catch (_) { /* 媒体服务不可达时按失效会话处理 */ }
        mediaSessions.delete(rec.sessionId);
    }
    return null;
}

/** 开始播放：已有直播会话直接复用，否则建立 INVITE；签发短时、可撤销、绑定用户与设备的令牌。 */
async function startPlay(db, deviceNo, channelId, user, ctx) {
    const limits = playLimits();
    const now = Date.now();
    const active = activeTokens(now);
    const userId = user && user.id != null ? user.id : null;
    if (userId != null && active.filter((r) => Number(r.userId) === Number(userId)).length >= limits.perUser) {
        throw httpError(429, '并发播放会话已达上限（用户）');
    }
    const no = String(deviceNo || '').trim();
    const reuse = await findReusableLiveSession(db, no, channelId);
    if (!reuse && active.filter((r) => r.deviceNo === no).length >= limits.perDevice) {
        throw httpError(429, '该设备并发播放会话已达上限');
    }
    let data;
    if (reuse) {
        data = { session_id: reuse.sessionId, channel_id: reuse.channelId, sdp_answer: '' };
    } else {
        data = await startMedia(db, no, channelId, user, ctx);
        if (data && data.sdp_answer) data.sdp_answer = sanitizeSdp(data.sdp_answer);
    }
    const token = crypto.randomBytes(24).toString('base64url');
    const exp = Date.now() + playTtlMs();
    playTokens.set(token, {
        token,
        deviceNo: no.slice(0, 100),
        channelId: String((data && data.channel_id) || '').slice(0, 64),
        sessionId: data.session_id,
        userId: user && user.id != null ? user.id : null,
        createdAt: Date.now(),
        exp,
        clients: 0,
        lastDetachedAt: 0
    });
    return {
        token,
        session_id: data.session_id,
        channel_id: data.channel_id,
        expires_at: new Date(exp).toISOString()
    };
}

function getPlayToken(token, userId, allowExpired) {
    const rec = playTokens.get(String(token || ''));
    if (!rec) return null;
    if (!allowExpired && rec.exp < Date.now()) return null; // 未连接令牌过期后不可再开流，由 reaper 回收会话
    if (userId != null && rec.userId != null && Number(userId) !== Number(rec.userId)) return null;
    return rec;
}

function revokeSessionTokens(sessionId) {
    for (const [token, rec] of playTokens) {
        if (rec.sessionId === sessionId) playTokens.delete(token);
    }
}

function attachPlayStream(rec) {
    rec.clients++;
    rec.lastDetachedAt = 0;
}

function detachPlayStream(rec) {
    rec.clients = Math.max(0, (rec.clients || 0) - 1);
    rec.lastDetachedAt = Date.now();
}

/** 打开媒体服务内部流（带服务密钥），返回可中止的响应。 */
async function openMediaStream(sessionId) {
    if (!SERVICE_KEY) throw httpError(503, 'GB28181_SERVICE_KEY 未配置');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
        const resp = await fetch(mediaControlBase() + '/stream/' + encodeURIComponent(sessionId), {
            headers: { 'x-gb28181-service-key': SERVICE_KEY },
            signal: controller.signal
        });
        if (!resp.ok) {
            let message = '媒体流不可用';
            try {
                const body = await resp.json();
                if (body && body.message) message = String(body.message);
            } catch (_) { /* 保留默认提示 */ }
            controller.abort();
            const status = resp.status === 404 ? 410
                : (resp.status === 503 || resp.status === 429 ? resp.status : 502);
            throw httpError(status, message);
        }
        return { resp, abort: () => controller.abort() };
    } catch (err) {
        if (err && err.status) throw err;
        throw httpError(502, '媒体服务不可用');
    } finally {
        clearTimeout(timer);
    }
}

/** 停止播放：仅撤销该令牌；会话无其他观看令牌时才真正停止并撤销残留令牌。 */
async function stopPlay(db, token, user, ctx) {
    const rec = getPlayToken(token, user && user.id, true);
    if (!rec) throw httpError(401, '播放令牌无效或已过期');
    const shared = hasSessionTokens(rec.sessionId, rec.token);
    playTokens.delete(rec.token);
    if (shared) return { session_id: rec.sessionId };
    try {
        await stopMedia(db, rec.deviceNo, rec.sessionId, user, ctx);
    } catch (err) {
        if (!err || err.status !== 404) {
            playTokens.set(rec.token, rec);
            throw err;
        }
    }
    revokeSessionTokens(rec.sessionId);
    return { session_id: rec.sessionId };
}

/** 退出登录：撤销该用户全部播放令牌，会话无其他观看令牌时才停止。 */
async function revokeUserPlay(db, userId) {
    if (userId == null) return 0;
    const sessions = new Map();
    for (const [token, rec] of playTokens) {
        if (Number(rec.userId) === Number(userId)) {
            playTokens.delete(token);
            sessions.set(rec.sessionId, rec);
        }
    }
    let stopped = 0;
    for (const rec of sessions.values()) {
        if (hasSessionTokens(rec.sessionId, null)) continue;
        try {
            await stopMedia(db, rec.deviceNo, rec.sessionId, null, null);
            stopped++;
        } catch (_) { /* 会话可能已释放 */ }
    }
    return stopped;
}

/** 设备离线/撤销时清理该设备全部播放令牌与会话。 */
async function revokeDeviceSessions(db, deviceNo, reason) {
    const no = String(deviceNo || '').trim();
    if (!no) return 0;
    const sessionIds = new Set();
    for (const [token, rec] of playTokens) {
        if (rec.deviceNo === no) {
            playTokens.delete(token);
            sessionIds.add(rec.sessionId);
        }
    }
    for (const [sid, rec] of mediaSessions) {
        if (rec.deviceNo === no) sessionIds.add(sid);
    }
    let stopped = 0;
    for (const sid of sessionIds) {
        try {
            await stopMedia(db, no, sid, null, { ip: null, device: 'system', userAgent: reason || 'revoke' });
            stopped++;
        } catch (_) {
            mediaSessions.delete(sid);
        }
    }
    return stopped;
}

/** 页面关闭/断流后回收：播放中的会话不因令牌到期中断；未连接令牌过期或无客户端 15 秒后停止会话。 */
function startPlayReaper(db) {
    if (playReaperStarted) return;
    playReaperStarted = true;
    setInterval(async () => {
        if (reaping) return;
        reaping = true;
        try {
            const now = Date.now();
            for (const [token, rec] of playTokens) {
                if (rec.clients > 0) continue; // 正在播放：直到客户端关闭或媒体流结束再回收
                const expired = rec.exp < now;
                // 仅在有过客户端连接并断开后按空闲回收；未打开页面的令牌由过期回收处理
                const detached = rec.lastDetachedAt && now - rec.lastDetachedAt > 15000;
                if (!expired && !detached) continue;
                playTokens.delete(token);
                if (hasSessionTokens(rec.sessionId, token)) continue;
                try {
                    await stopMedia(db, rec.deviceNo, rec.sessionId, null, null);
                } catch (_) { /* 会话可能已释放 */ }
            }
        } finally {
            reaping = false;
        }
    }, 5000).unref();
}

/** 设备级报警摘要（SOS 等 device 级报警）；表未迁移时返回空。 */
async function deviceAlarmSummary(db, deviceId) {
    const id = Number(deviceId) || 0;
    if (!id) return { last_alarm: null, pending_alarms: 0 };
    try {
        const [rows] = await db.query(
            `SELECT id, alarm_time, alarm_type, alarm_priority, alarm_method, description, handled_status
               FROM device_gb28181_alarms
              WHERE device_id=? AND alarm_level='device'
              ORDER BY alarm_time DESC, id DESC LIMIT 1`,
            [id]
        );
        const [[cnt]] = await db.query(
            `SELECT COUNT(*) n FROM device_gb28181_alarms
              WHERE device_id=? AND alarm_level='device' AND handled_status='new' AND event_id IS NULL`,
            [id]
        );
        const a = rows[0];
        return {
            last_alarm: a ? {
                id: Number(a.id),
                alarm_time: a.alarm_time,
                alarm_type: a.alarm_type || null,
                alarm_priority: a.alarm_priority || null,
                alarm_method: a.alarm_method || null,
                description: a.description || '',
                handled_status: a.handled_status
            } : null,
            pending_alarms: Number(cnt.n) || 0
        };
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return { last_alarm: null, pending_alarms: 0 };
        throw err;
    }
}

async function getStatus(db, deviceNo) {
    await ensureTable(db);
    const no = String(deviceNo || '').slice(0, 100);
    const [rows] = await db.query(
        `SELECT g.sip_device_id, g.sip_realm, g.sip_username, g.transport,
                g.register_status, g.last_register_at, g.last_heartbeat_at,
                g.channel_count, g.online_channel_count, g.catalog_sum,
                g.last_catalog_at, g.last_catalog_error,
                d.id AS device_id, d.device_no, d.status AS device_status
           FROM device_gb28181 g JOIN devices d ON d.id=g.device_id
          WHERE d.device_no=? LIMIT 1`,
        [no]
    );
    if (!rows.length) {
        const [devRows] = await db.query('SELECT id FROM devices WHERE device_no=? LIMIT 1', [no]);
        const deviceId = devRows.length ? Number(devRows[0].id) : 0;
        const position = await positions.getForDevice(db, deviceId);
        const alarmSummary = await deviceAlarmSummary(db, deviceId);
        return Object.assign({
            bound: false, credentials: [], channels: [], position
        }, alarmSummary);
    }
    const row = rows[0];
    const [channels] = await db.query(
        `SELECT channel_id, name, status, ptz_type, ptz_capable, manufacturer, model, parent_id,
                parental, secrecy, register_way, ip_address, port,
                is_online, is_stale, extra_json, last_seen_at, last_sync_at,
                map_location_type, map_lat, map_lng, map_building_id, map_floor_id,
                map_floor_plan_id, map_x, map_y, map_zone_id, map_location_desc, map_updated_at
           FROM device_gb28181_channels WHERE device_id=?
          ORDER BY is_stale, channel_id`,
        [row.device_id]
    );
    const credentials = await listCredentials(db, no);
    const position = await positions.getForDevice(db, row.device_id);
    const alarmSummary = await deviceAlarmSummary(db, row.device_id);
    return Object.assign({
        bound: true,
        sip_device_id: row.sip_device_id,
        sip_realm: row.sip_realm,
        sip_username: row.sip_username,
        transport: row.transport,
        register_status: row.register_status,
        last_register_at: row.last_register_at,
        last_heartbeat_at: row.last_heartbeat_at,
        channel_count: Number(row.channel_count) || 0,
        online_channel_count: Number(row.online_channel_count) || 0,
        catalog_sum: Number(row.catalog_sum) || 0,
        last_catalog_at: row.last_catalog_at,
        last_catalog_error: row.last_catalog_error || null,
        device_status: row.device_status,
        position,
        credentials,
        channels: channels.map((c) => Object.assign({}, c, {
            ptz_supported: ptzSupported(c),
            map_configured: !!c.map_location_type
        }))
    }, alarmSummary);
}

async function findBound(db, sipDeviceId) {
    const [rows] = await db.query(
        `SELECT g.id, g.device_id, g.sip_device_id, g.sip_realm, g.transport, g.register_status,
                d.device_no, d.status AS device_status, d.access_protocol, d.branch_id
           FROM device_gb28181 g JOIN devices d ON d.id=g.device_id
          WHERE g.sip_device_id=? LIMIT 1`,
        [sipDeviceId]
    );
    return rows[0] || null;
}

/**
 * SIP 注册准入（协议服务调用）。
 * 未登记、停用、无凭据一律拒绝；只返回 Digest 所需的 HA1，不返回明文密码。
 */
async function authorizeSip(db, payload) {
    const body = payload || {};
    const sipId = normalizeSipId(body.sip_device_id);
    if (!sipId) return { allowed: false, reason: 'invalid_sip_device_id' };

    let row;
    try {
        row = await findBound(db, sipId);
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return { allowed: false, reason: 'not_migrated' };
        throw err;
    }
    if (!row) {
        bump('unknown_device');
        console.warn('[gb28181] sip authorize rejected', JSON.stringify({ sip_device_id: sipId, reason: 'unknown_device' }));
        return { allowed: false, reason: 'unknown_device' };
    }
    if (String(row.device_status) !== 'enabled') {
        bump('device_not_enabled');
        return { allowed: false, reason: 'device_not_enabled', device_no: row.device_no };
    }
    if (row.access_protocol && row.access_protocol !== 'gb28181') {
        bump('protocol_mismatch');
        return { allowed: false, reason: 'protocol_mismatch', device_no: row.device_no };
    }

    const [creds] = await db.query(
        `SELECT username, secret_ciphertext FROM device_credentials
          WHERE device_id=? AND credential_type=? AND is_active=1
          ORDER BY id DESC LIMIT 1`,
        [row.device_id, CREDENTIAL_TYPE]
    );
    if (!creds.length) {
        bump('no_credential');
        return { allowed: false, reason: 'no_credential', device_no: row.device_no };
    }

    const requested = String(body.username || '').trim();
    const stored = String(creds[0].username || '').trim();
    if (requested && requested !== stored && requested !== sipId) {
        bump('bad_username');
        return { allowed: false, reason: 'bad_username', device_no: row.device_no };
    }
    // 未携带用户名时（如 INVITE 取 HA1）使用已登记的凭据用户名
    const authUser = requested || stored;

    const password = secretBox.decrypt(creds[0].secret_ciphertext);
    if (!password) {
        bump('credential_unreadable');
        return { allowed: false, reason: 'credential_unreadable', device_no: row.device_no };
    }

    const realm = String(body.realm || '').trim() || String(row.sip_realm || '').trim();
    if (!realm) {
        bump('realm_not_configured');
        return { allowed: false, reason: 'realm_not_configured', device_no: row.device_no };
    }

    return {
        allowed: true,
        reason: 'ok',
        device_no: row.device_no,
        realm,
        username: authUser,
        ha1: md5(authUser + ':' + realm + ':' + password)
    };
}

/**
 * SIP 服务回调事件。
 * @returns {{allowed:boolean, reason:string, device_no?:string}}
 */
async function handleEvent(db, payload) {
    const body = payload || {};
    const event = String(body.event || '').trim();
    const sipId = normalizeSipId(body.sip_device_id);
    if (!event) return { allowed: false, reason: 'missing_event' };
    if (!sipId) return { allowed: false, reason: 'invalid_sip_device_id' };

    let row;
    try {
        row = await findBound(db, sipId);
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return { allowed: false, reason: 'not_migrated' };
        throw err;
    }
    if (!row) {
        bump('unknown_device');
        console.warn('[gb28181] rejected', JSON.stringify({ event, sip_device_id: sipId, reason: 'unknown_device' }));
        return { allowed: false, reason: 'unknown_device' };
    }
    if (String(row.device_status) !== 'enabled') {
        bump('device_not_enabled');
        await db.query(
            "UPDATE device_gb28181 SET register_status='rejected', last_register_at=NOW() WHERE id=?",
            [row.id]
        ).catch(() => {});
        revokeDeviceSessions(db, row.device_no, 'device_not_enabled').catch(() => {});
        console.warn('[gb28181] rejected', JSON.stringify({ event, sip_device_id: sipId, reason: 'device_not_enabled' }));
        return { allowed: false, reason: 'device_not_enabled', device_no: row.device_no };
    }

    if (event === 'register') {
        await db.query(
            `UPDATE device_gb28181
                SET register_status='registered', last_register_at=NOW(), last_heartbeat_at=NOW(),
                    sip_realm=COALESCE(?, sip_realm), transport=COALESCE(?, transport)
              WHERE id=?`,
            [String(body.sip_realm || '').trim().slice(0, 64) || null,
                String(body.transport || '').trim().toUpperCase() === 'TCP' ? 'TCP' : null,
                row.id]
        );
        await videoAlarmHook(db, row.device_no, 'recover', { types: ['video_offline'], reason: 'device_registered' });
        return { allowed: true, reason: 'ok', device_no: row.device_no };
    }
    if (event === 'heartbeat') {
        await db.query(
            "UPDATE device_gb28181 SET register_status='registered', last_heartbeat_at=NOW() WHERE id=?",
            [row.id]
        );
        await videoAlarmHook(db, row.device_no, 'recover', { types: ['video_offline'], reason: 'heartbeat_ok' });
        return { allowed: true, reason: 'ok', device_no: row.device_no };
    }
    if (event === 'offline') {
        await db.query("UPDATE device_gb28181 SET register_status='offline' WHERE id=?", [row.id]);
        revokeDeviceSessions(db, row.device_no, 'device_offline').catch(() => {});
        await videoAlarmHook(db, row.device_no, 'raise', {
            type: 'video_offline', summary: '视频设备已离线（SIP 注销/断开）', detail: { sip_device_id: sipId, reason: 'device_offline' }
        });
        return { allowed: true, reason: 'ok', device_no: row.device_no };
    }
    if (event === 'catalog') {
        const list = Array.isArray(body.channels) ? body.channels : [];
        const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n) || null;
        const int = (v, d) => {
            const n = Number(v);
            return Number.isFinite(n) ? Math.trunc(n) : d;
        };
        const byId = new Map();
        for (const c of list) {
            const id = str(c && c.channel_id, 64);
            if (!id) continue;
            byId.set(id, {
                channel_id: id,
                name: str(c.name, 128),
                status: str(c.status, 16) || 'unknown',
                ptz_type: str(c.ptz_type, 32),
                manufacturer: str(c.manufacturer, 128),
                model: str(c.model, 128),
                parent_id: str(c.parent_id, 64),
                parental: int(c.parental, 0),
                secrecy: int(c.secrecy, 0),
                register_way: int(c.register_way, 0),
                ip_address: str(c.ip_address, 64),
                port: c.port == null || c.port === '' ? null : int(c.port, 0),
                is_online: int(c.is_online, 0) ? 1 : 0,
                extra_json: c.extra_json ? String(c.extra_json).slice(0, 4096) : null
            });
        }
        const valid = Array.from(byId.values());
        const complete = body.complete === true;
        const conn = await db.getConnection();
        let total = 0;
        let online = 0;
        try {
            await conn.beginTransaction();
            if (complete) {
                await conn.query(
                    'UPDATE device_gb28181_channels SET is_stale=1, is_online=0 WHERE device_id=?',
                    [row.device_id]
                );
            }
            for (const c of valid) {
                await conn.query(
                    `INSERT INTO device_gb28181_channels
                        (device_id, channel_id, name, status, ptz_type, manufacturer, model,
                         parent_id, parental, secrecy, register_way, ip_address, port,
                         is_online, is_stale, extra_json, last_seen_at, last_sync_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NOW(), NOW())
                     ON DUPLICATE KEY UPDATE name=VALUES(name), status=VALUES(status),
                        ptz_type=VALUES(ptz_type), manufacturer=VALUES(manufacturer),
                        model=VALUES(model), parent_id=VALUES(parent_id),
                        parental=VALUES(parental), secrecy=VALUES(secrecy),
                        register_way=VALUES(register_way), ip_address=VALUES(ip_address),
                        port=VALUES(port), is_online=VALUES(is_online), is_stale=0,
                        extra_json=VALUES(extra_json), last_seen_at=NOW(), last_sync_at=NOW()`,
                    [row.device_id, c.channel_id, c.name, c.status, c.ptz_type, c.manufacturer,
                        c.model, c.parent_id, c.parental, c.secrecy, c.register_way,
                        c.ip_address, c.port, c.is_online, c.extra_json]
                );
            }
            const [[counts]] = await conn.query(
                `SELECT COUNT(*) total, COALESCE(SUM(is_online=1), 0) online
                   FROM device_gb28181_channels WHERE device_id=? AND is_stale=0`,
                [row.device_id]
            );
            total = Number(counts.total) || 0;
            online = Number(counts.online) || 0;
            await conn.query(
                `UPDATE device_gb28181
                    SET channel_count=?, online_channel_count=?, catalog_sum=?,
                        last_catalog_at=NOW(), last_catalog_error=NULL
                  WHERE id=?`,
                [total, online, int(body.sum_num, valid.length), row.id]
            );
            await audit.writeAudit(conn, {
                deviceNo: row.device_no, action: 'gb28181.channel_sync', actor: null,
                after: {
                    channels: total, online, complete,
                    sum: int(body.sum_num, valid.length), sip_device_id: sipId
                },
                ctx: null
            });
            await conn.commit();
        } catch (err) {
            try { await conn.rollback(); } catch (_) { /* ignore */ }
            throw err;
        } finally {
            conn.release();
        }
        return {
            allowed: true, reason: 'ok', device_no: row.device_no,
            channels: total, online, complete
        };
    }
    if (event === 'mobile_position') {
        return positions.save(db, row, body.position || body);
    }
    if (event === 'alarm') {
        return alarms.record(db, row, body);
    }
    if (event === 'media_stop') {
        mediaSessions.delete(String(body.session_id || '').slice(0, 64));
        const stats = body.stats || {};
        if (String(body.reason || '') !== 'user_bye') {
            await audit.writeAudit(db, {
                deviceNo: row.device_no, action: 'gb28181.media.stop', actor: null,
                after: {
                    session_id: String(body.session_id || '').slice(0, 64),
                    channel_id: String(body.channel_id || '').slice(0, 64),
                    reason: String(body.reason || '').slice(0, 64),
                    packets: Number(stats.packets) || 0,
                    lost: Number(stats.lost) || 0,
                    codec: String(stats.video_codec || '').slice(0, 32)
                },
                ctx: null
            });
        }
        return { allowed: true, reason: 'ok', device_no: row.device_no };
    }
    return { allowed: false, reason: 'unknown_event' };
}

/** 心跳超时：仅把真实注册中的设备置为离线 */
async function sweepOffline(db, timeoutSec) {
    try {
        const sec = Math.max(30, Math.min(Number(timeoutSec) || 180, 3600));
        const [rows] = await db.query(
            `SELECT d.device_no
               FROM device_gb28181 g JOIN devices d ON d.id=g.device_id
              WHERE g.register_status='registered'
                AND (g.last_heartbeat_at IS NULL OR g.last_heartbeat_at < (NOW() - INTERVAL ? SECOND))`,
            [sec]
        );
        const [r] = await db.query(
            `UPDATE device_gb28181 SET register_status='offline'
              WHERE register_status='registered'
                AND (last_heartbeat_at IS NULL OR last_heartbeat_at < (NOW() - INTERVAL ? SECOND))`,
            [sec]
        );
        for (const row of rows) {
            revokeDeviceSessions(db, row.device_no, 'heartbeat_timeout').catch(() => {});
            await videoAlarmHook(db, row.device_no, 'raise', {
                type: 'video_offline', summary: '视频设备心跳超时（' + sec + ' 秒）离线',
                detail: { reason: 'heartbeat_timeout', timeout_sec: sec }
            });
        }
        return r.affectedRows || 0;
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') return 0;
        throw err;
    }
}

/** GB28181 运行异常（离线）写入统一设备告警；不创建调度事件，不影响 SIP 主流程。 */
async function videoAlarmHook(db, deviceNo, action, info) {
    try {
        if (!deviceNo) return;
        const deviceAlarms = require('./deviceAlarms');
        const [rows] = await db.query(
            'SELECT id, device_no, name, device_type, access_protocol, branch_id, site_id, agency_id, is_shared FROM devices WHERE device_no=? LIMIT 1',
            [deviceNo]
        );
        const device = rows && rows[0];
        if (!device) return;
        if (action === 'recover') {
            await deviceAlarms.recover(db, device, (info && info.types) || ['video_offline'], { reason: info && info.reason });
        } else {
            const type = (info && info.type) || 'video_offline';
            await deviceAlarms.raise(db, {
                device,
                alarm_type: type,
                source: 'gb28181',
                title: (device.name || device.device_no) + ' · ' + deviceAlarms.typeLabel(type),
                summary: (info && info.summary) || deviceAlarms.typeLabel(type),
                detail: Object.assign({ sip_device_id: null }, (info && info.detail) || {})
            });
        }
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
            console.warn('[gb28181] video alarm hook:', err && err.message ? err.message : err);
        }
    }
}

module.exports = {
    CREDENTIAL_TYPE,
    SERVICE_KEY_CONFIGURED: !!SERVICE_KEY,
    verifyServiceKey,
    bind,
    unbind,
    normalizeSipPassword,
    listCredentials,
    issueCredential,
    revokeCredential,
    getStatus,
    getServiceConfig,
    authorizeSip,
    requestCatalog,
    startMedia,
    stopMedia,
    startPlay,
    stopPlay,
    queryRecords,
    startPlayback,
    playbackControl,
    startDownload,
    getDownload,
    stopDownload,
    openDownloadFile,
    getChannelCapabilities,
    setChannelCapability,
    ptzControl,
    normalizeChannelMapLocation,
    saveChannelMapLocation,
    listMapCameras,
    listMapSpaces,
    getPlayToken,
    attachPlayStream,
    detachPlayStream,
    openMediaStream,
    startPlayReaper,
    revokeUserPlay,
    sanitizeSdp,
    handleEvent,
    sweepOffline,
    stats
};
