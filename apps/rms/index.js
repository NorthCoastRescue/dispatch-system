const express = require('express');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { loadLocalEnv, envGet } = require('../_shared/env');
const { ensureUnifiedSession } = require('../_shared/session');
const permissions = require('../_shared/permissions');
const authTokens = require('../_shared/authTokens');
const authCore = require('../_shared/authCore');
const authGuard = require('../_shared/authGuard');
const rateLimit = require('../_shared/rateLimit');
const authSecurity = require('../_shared/authSecurity');
const viewToken = require('../_shared/viewToken');
const { loadSettings } = require('../_shared/systemSettings');
const mediaToken = require('../_shared/mediaToken');
const certSchema = require('../_shared/certSchema');
const notifyMessage = require('../_shared/notify/message');
const {
    notifySafe,
    sendTextToAll,
    lookupPhoneByUserId,
    lookupPhonesByUserIds,
    buildEventDescription,
    parseEventLocationDetails,
    parseReportType,
    normalizeReportType,
    REPORT_TYPES,
    formatAssignMessage,
    formatUnassignMessage,
    formatEmergencyMessage,
    formatNewEventMessage,
    formatCompleteEventMessage,
    formatDispatchCallMessage
} = require('./lib/wecom');
const {
    ensureRmsLogTables,
    writeStatusLog,
    writeEventLog,
    writeMessageLog,
    newBatchId,
    actorFromSocket,
    clientIp,
    deviceFromReq,
    userOrg: logUserOrg,
    STATUS_LABEL
} = require('./lib/dispatchLog');
const { findDuplicateEvents, formatDuplicateHint, DEFAULT_WITHIN_MINUTES } = require('./lib/duplicateEvent');
const qrCodes = require('./lib/qrCodes');
const qrImage = require('./lib/qrImage');
const eventSchema = require('./lib/eventSchema');
const lifecycle = require('./lib/lifecycle');
const taskStore = require('./lib/taskStore');
const eventUnits = require('./lib/eventUnits');
const notificationStore = require('./lib/notifications');
const notifyFilter = require('./lib/notifyFilter');
const deviceScope = require('../device/lib/scope');
const deviceState = require('../device/lib/deviceState');
const positionsQuery = require('../rtls/lib/positionsQuery');
const deviceAudit = require('../device/lib/audit');
const eventAlarms = require('./lib/eventAlarms');
const deviceAlarmEvents = require('./lib/deviceAlarmEvents');
const deviceAlarmsLib = require('../device/lib/alarms');
const { writeSettingsLog } = require('../portal/lib/orgLog');

const DISPATCH_CHANNELS = new Set(['terminal', 'wecom', 'all']);
const ALLOWED_STATUS = new Set([1, 2, 3, 4, 5, 6]);
const ALLOWED_PRIORITY = new Set([1, 2, 3]);
const EVENT_LIMITS = { title: 80, contact: 80, details: 1000, remark: 1000, description: 2000 };

function clampPriority(raw) {
    const n = parseInt(raw, 10);
    return ALLOWED_PRIORITY.has(n) ? n : 3;
}

/**
 * 归一化调度台提交的事件位置。
 * - outdoor：经纬度（地图选点）
 * - indoor：建筑/楼层 code + 归一化 x/y（楼层平面选点）
 * 未提供位置返回 null，兼容旧客户端与队员终端。
 */
function normalizeEventLocation(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const type = String(raw.location_type || raw.type || '').trim();
    if (type === 'outdoor') {
        const lat = Number(raw.latitude != null ? raw.latitude : raw.lat);
        const lng = Number(raw.longitude != null ? raw.longitude : raw.lng);
        if (!isFinite(lat) || !isFinite(lng)) return null;
        if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
        return {
            location_type: 'outdoor',
            latitude: Number(lat.toFixed(6)),
            longitude: Number(lng.toFixed(6)),
            building_id: null,
            floor_id: null,
            floor_plan_id: null,
            x: null,
            y: null,
            zone_id: null
        };
    }
    if (type === 'indoor') {
        const buildingId = String(raw.building_id || '').trim();
        const floorId = String(raw.floor_id || '').trim();
        const x = Number(raw.x);
        const y = Number(raw.y);
        if (!buildingId || !floorId) return null;
        if (!isFinite(x) || !isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return null;
        const planId = parseInt(raw.floor_plan_id, 10);
        return {
            location_type: 'indoor',
            latitude: null,
            longitude: null,
            building_id: buildingId,
            floor_id: floorId,
            floor_plan_id: planId > 0 ? planId : null,
            x: Number(x.toFixed(6)),
            y: Number(y.toFixed(6)),
            zone_id: String(raw.zone_id || '').trim() || null
        };
    }
    return null;
}

function tokensMatch(provided, expected) {
    const a = Buffer.from(String(provided || ''), 'utf8');
    const b = Buffer.from(String(expected || ''), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

/** 写接口的跨站来源拦截（无 Origin 的非浏览器客户端放行） */
function isSameOrigin(req) {
    const site = String((req.headers && req.headers['sec-fetch-site']) || '').toLowerCase();
    if (site && site !== 'same-origin' && site !== 'none') return false;
    const origin = String((req.headers && req.headers.origin) || '');
    if (!origin) return true;
    let originHost = '';
    try {
        originHost = new URL(origin).host;
    } catch (_) {
        return false;
    }
    const hosts = [String((req.headers && req.headers.host) || '')];
    const xfh = String((req.headers && req.headers['x-forwarded-host']) || '').split(',')[0].trim();
    if (xfh) hosts.push(xfh);
    return hosts.indexOf(originHost) !== -1;
}

function readPublicReportToken(req) {
    const body = req.body || {};
    const q = req.query || {};
    const hdr = req.headers || {};
    return String(
        body.token
        || body.report_token
        || q.token
        || hdr['x-report-token']
        || ''
    ).trim();
}

async function getPublicReportPolicy() {
    const settings = await loadSettings();
    const rms = (settings && settings.rms) || {};
    const enabled = String(rms.public_report_enabled || '1') === '1';
    const token = String(rms.public_report_token || '').trim();
    return { enabled, token };
}

async function notifyUser(db, userId, content) {
    const phone = await lookupPhoneByUserId(db, userId);
    if (!phone) {
        console.warn('[企业微信] 用户', userId, '未绑定志愿者手机号，无法发送企业微信消息');
        return { skipped: true, reason: '该账号未绑定志愿者手机号' };
    }
    return notifySafe(content, __dirname, { mentionMobiles: [phone] });
}

/** 通知跳过时留审计：有 eventId 写 rms_event_logs，同时打结构化错误日志（P0 阶段的管理员告警）。 */
function logNotifySkip(db, opts, code, reason) {
    const o = opts || {};
    console.warn('[企业微信] 通知跳过', code, reason);
    if (!o.eventId) return;
    writeEventLog(db, {
        action: 'notify_skip',
        eventId: Number(o.eventId),
        eventTitle: o.eventTitle || null,
        summary: '企业微信通知跳过（' + code + '）：' + reason,
        detail: { code, reason, channel: 'wecom' }
    }).catch((err) => {
        console.warn('[企业微信] 写跳过审计失败:', err && err.message ? err.message : err);
    });
}

/**
 * 原「@全体」场景：不再发群，改为按绑定手机号逐个单独发送给平台内成员。
 * 紧急通知接收人必须同时满足：事件组织范围内、账号未停用、成员在职、具备 dispatch.view。
 * 缺任一条件即跳过（不再用"离线之外全员"近似）。
 */
function notifyAllMembers(db, content, opts) {
    const org = opts || {};
    const branchId = Number(org.branchId) || 0;
    const siteId = Number(org.siteId) || 0;
    const agencyId = Number(org.agencyId) || 0;
    return (async () => {
        try {
            if (!branchId) {
                const reason = '紧急人员没有可确定的分局，未执行跨组织通知';
                logNotifySkip(db, org, 'no_org_scope', reason);
                return { skipped: true, reason };
            }
            const [rows] = await db.query(
                `SELECT DISTINCT u.id, u.role, v.phone AS phone
                 FROM users u
                 JOIN members v ON v.id = u.member_id
                 LEFT JOIN agencies a ON a.id=v.agency_id
                 LEFT JOIN sites s ON s.id=COALESCE(v.site_id,a.site_id)
                 WHERE v.phone IS NOT NULL AND TRIM(v.phone) <> ''
                   AND COALESCE(u.disabled, 0) = 0
                   AND v.status = 'active'
                   AND (u.status IS NULL OR u.status <> 6)
                   AND COALESCE(v.branch_id,s.branch_id)=?
                   AND (?=0 OR COALESCE(v.site_id,a.site_id)=?)
                   AND (?=0 OR COALESCE(v.agency_id,0)=?)`,
                [branchId, siteId, siteId, agencyId, agencyId]
            );
            const eligible = (rows || []).filter((r) => notifyFilter.hasDispatchView(r, permissions.hasPermission));
            const mobiles = [...new Set(eligible.map((r) => String(r.phone || '').trim()).filter(Boolean))];
            if (!mobiles.length) {
                const reason = '没有同时满足组织范围、在职、账号有效且有 dispatch.view 的可通知成员';
                logNotifySkip(db, org, 'no_eligible_recipient', reason);
                return { skipped: true, reason };
            }
            return await notifySafe(content, __dirname, { mentionMobiles: mobiles });
        } catch (err) {
            console.error('[企业微信] 全体通知失败:', err && err.message ? err.message : err);
            return { ok: false, error: '企业微信通知发送失败' };
        }
    })();
}

/* ---------- 本次指挥官（可多选，调度台设置） ---------- */
const COMMANDER_SETTING_KEY = 'commander_user_ids';
const COMMANDER_MAX = 50;

function parseCommanderIds(raw) {
    let list = raw;
    if (typeof raw === 'string') {
        try {
            list = JSON.parse(raw || '[]');
        } catch {
            list = [];
        }
    }
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map((v) => parseInt(v, 10)).filter((n) => Number.isInteger(n) && n > 0))];
}

/** 读取本次指挥官用户ID列表（系统设置 rms.commander_user_ids） */
async function getCommanderIds() {
    try {
        const settings = await loadSettings();
        const rms = (settings && settings.rms) || {};
        return parseCommanderIds(rms.commander_user_ids);
    } catch (err) {
        console.warn('[指挥官] 读取失败:', err && err.message ? err.message : err);
        return [];
    }
}

/** 保存本次指挥官；有变化时写入设置日志 */
async function setCommanderIds(db, ids, meta = {}) {
    const before = await getCommanderIds();
    await db.query(
        `INSERT INTO settings (category, setting_key, setting_value)
         VALUES ('rms', ?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        [COMMANDER_SETTING_KEY, JSON.stringify(ids)]
    );
    if (before.join(',') !== ids.join(',')) {
        try {
            const { writeSettingsLog } = require('../portal/lib/orgLog');
            await writeSettingsLog(db, {
                action: 'set_commanders',
                actorUserId: meta.actorUserId != null ? meta.actorUserId : null,
                actorUsername: meta.actorUsername || null,
                category: 'rms',
                summary: ids.length
                    ? `设置本次指挥官 ${ids.length} 人`
                    : '清空本次指挥官',
                before: { commander_user_ids: before },
                after: { commander_user_ids: ids },
                detail: { count: ids.length },
                ip: meta.ip || null,
                device: meta.device || null,
                userAgent: meta.userAgent || null
            });
        } catch (logErr) {
            console.warn('[指挥官] 写设置日志失败:', logErr && logErr.message ? logErr.message : logErr);
        }
    }
    return ids;
}

/**
 * 新事件 / 事件完成：只通知"本次指挥官"。
 * 指挥官必须同时满足：事件组织范围内、账号有效、成员在职、具备 dispatch.view。
 * 不设"指挥官为空 → 通知全体"的兜底；不可达时跳过并留审计。
 */
function notifyCommanderOrAll(db, content, opts) {
    const o = opts || {};
    return (async () => {
        try {
            const branchId = Number(o.branchId) || 0;
            const siteId = Number(o.siteId) || 0;
            const agencyId = Number(o.agencyId) || 0;
            if (!branchId) {
                const reason = '事件缺少可确定的分局，未执行企业微信通知';
                logNotifySkip(db, o, 'no_org_scope', reason);
                return { skipped: true, reason };
            }
            let ids = await getCommanderIds();
            if (!ids.length) {
                const reason = '未设置本次指挥官，且按既定规则不回落通知全体';
                logNotifySkip(db, o, 'no_commander', reason);
                return { skipped: true, reason };
            }
            const placeholders = ids.map(() => '?').join(',');
            const [rows] = await db.query(
                `SELECT u.id, u.role, COALESCE(u.disabled, 0) AS disabled,
                        v.id AS member_id, v.status AS member_status,
                        COALESCE(v.branch_id,s.branch_id) AS branch_id,
                        COALESCE(v.site_id,a.site_id) AS site_id,
                        COALESCE(v.agency_id,0) AS agency_id
                   FROM users u
                   LEFT JOIN members v ON v.id=u.member_id
                   LEFT JOIN agencies a ON a.id=v.agency_id
                   LEFT JOIN sites s ON s.id=COALESCE(v.site_id,a.site_id)
                  WHERE u.id IN (${placeholders})`, ids
            );
            const allowed = new Set(rows.filter((row) => notifyFilter.commanderAllowed(
                row, { branchId, siteId, agencyId }, permissions.hasPermission
            )).map((row) => Number(row.id)));
            ids = ids.filter((id) => allowed.has(Number(id)));
            if (!ids.length) {
                const reason = '本次指挥官不在事件组织范围内、已停用/离职或无 dispatch.view，已跳过';
                logNotifySkip(db, o, 'no_commander_in_scope', reason);
                return { skipped: true, reason };
            }
            const profiles = await lookupPhonesByUserIds(db, ids);
            const mobiles = [...new Set(profiles.map((p) => String((p && p.phone) || '').trim()).filter(Boolean))];
            if (!mobiles.length) {
                const reason = '本次指挥官均未绑定手机号，已跳过（不再回落通知全体）';
                logNotifySkip(db, o, 'no_reachable_commander', reason);
                return { skipped: true, reason };
            }
            return await notifySafe(content, __dirname, { mentionMobiles: mobiles });
        } catch (err) {
            console.error('[企业微信] 指挥官通知失败:', err && err.message ? err.message : err);
            return { ok: false, error: '企业微信通知发送失败' };
        }
    })();
}

async function usernameById(db, userId) {
    if (!userId) return null;
    const [rows] = await db.query('SELECT username FROM users WHERE id = ? LIMIT 1', [userId]);
    return rows[0]?.username || null;
}

function normalizeDispatchChannel(raw) {
    const ch = String(raw || '').trim().toLowerCase();
    if (ch === 'both' || ch === '全部' || ch === '全部发送') return 'all';
    if (ch === '企业微信' || ch === 'wechat') return 'wecom';
    if (ch === '终端' || ch === 'terminal_only') return 'terminal';
    return DISPATCH_CHANNELS.has(ch) ? ch : '';
}

function previewMessage(text, max = 48) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (s.length <= max) return s;
    return s.slice(0, max) + '…';
}

function emitDispatchMessageToUsers(io, userIds, payload) {
    if (!io) return { attempted: 0, connected: 0 };
    const ids = [...new Set((userIds || []).map((id) => parseInt(id, 10)).filter((id) => id > 0))];
    let connected = 0;
    for (const id of ids) {
        const room = io.sockets.adapter.rooms.get('user:' + id);
        if (room && room.size > 0) connected += 1;
        io.to('user:' + id).emit('dispatch_message', payload);
    }
    return { attempted: ids.length, connected };
}

/** 查询广播对象：与调度人员列表一致（含 admin 账号），缺列时降级 */
async function queryBroadcastCandidates(db) {
    const attempts = [
        `SELECT u.id, u.username, u.role, u.status,
                IFNULL(NULLIF(TRIM(v.name), ''), u.username) AS display_name,
                IFNULL(v.agency, '') AS agency,
                IFNULL(v.agency_id, 0) AS agency_id,
                IFNULL(v.site_id, 0) AS site_id,
                IFNULL(v.branch_id, 0) AS branch_id,
                IFNULL(v.phone, '') AS phone
         FROM users u
         LEFT JOIN members v ON v.id = u.member_id`,
        `SELECT u.id, u.username, u.role, u.status,
                IFNULL(NULLIF(TRIM(v.name), ''), u.username) AS display_name,
                '' AS agency,
                IFNULL(v.phone, '') AS phone
         FROM users u
         LEFT JOIN members v ON v.id = u.member_id`,
        `SELECT u.id, u.username, u.role, u.status,
                IFNULL(NULLIF(TRIM(v.name), ''), u.username) AS display_name,
                IFNULL(v.agency, '') AS agency,
                '' AS phone
         FROM users u
         LEFT JOIN members v ON v.id = u.member_id`,
        `SELECT u.id, u.username, u.role, u.status,
                u.username AS display_name,
                '' AS agency,
                '' AS phone
         FROM users u`
    ];
    let lastErr = null;
    for (const sql of attempts) {
        try {
            const [rows] = await db.query(sql);
            return rows || [];
        } catch (err) {
            lastErr = err;
            if (!(err && err.code === 'ER_BAD_FIELD_ERROR')) throw err;
        }
    }
    throw lastErr || new Error('无法读取广播人员');
}

/** 广播状态过滤：永远排除离线(6)；可选是否含不可用(2)。不排除发件人自己。 */
function filterBroadcastByStatus(list, options = {}) {
    const includeUnavailable = !!options.includeUnavailable;
    return (list || []).filter((u) => {
        const s = parseInt(u && u.status, 10);
        if (!Number.isFinite(s)) return false;
        if (s === 6) return false;
        if (!includeUnavailable && s === 2) return false;
        return true;
    });
}

/**
 * 解析广播对象
 * - userIds 有值：自选人员
 * - 否则按 agencies（含 __all__）
 * - 默认排除离线；includeUnavailable 控制是否含不可用
 */
async function listUsersForBroadcast(db, agencies, options = {}) {
    let list = await queryBroadcastCandidates(db);

    const rawIds = Array.isArray(options.userIds) ? options.userIds : [];
    const userIds = [...new Set(rawIds.map((id) => parseInt(id, 10)).filter((id) => id > 0))];

    if (userIds.length) {
        const idSet = new Set(userIds);
        const picked = list.filter((u) => idSet.has(Number(u.id)));
        const users = filterBroadcastByStatus(picked, options);
        return {
            all: false,
            mode: 'users',
            users,
            agencies: [],
            userIds: users.map((u) => Number(u.id))
        };
    }

    const wantAll = !agencies || !agencies.length
        || agencies.includes('__all__')
        || agencies.includes('全部');

    let scoped;
    let agencyLabels = ['全部'];
    if (wantAll) {
        scoped = list;
        agencyLabels = ['全部'];
    } else {
        const set = new Set(agencies.map((a) => String(a || '').trim()).filter(Boolean));
        const includeNone = set.has('__none__') || set.has('未分区');
        scoped = list.filter((u) => {
            const ag = String(u.agency || '').trim();
            if (!ag) return includeNone;
            return set.has(ag);
        });
        agencyLabels = [...set]
            .filter((a) => a !== '__none__' && a !== '未分区')
            .concat(includeNone ? ['未分区'] : []);
    }

    const users = filterBroadcastByStatus(scoped, options);
    return {
        all: !!wantAll,
        mode: wantAll ? 'all' : 'groups',
        users,
        agencies: agencyLabels,
        userIds: users.map((u) => Number(u.id))
    };
}

function createApp(options = {}) {
    const { io } = options;
    const local = loadLocalEnv(__dirname);
    const app = express();

    // 统一数据库：使用共享 Core Pool（apps/_shared/db.js）
    const db = require('../_shared/db').getCorePool();
    try { deviceAlarmsLib.setIo(io); } catch (_) { /* 设备通知共用同一 Socket.IO */ }

    ensureRmsLogTables(db).catch((err) => {
        console.error('[rms] 初始化日志表失败:', err.message);
    });
    notificationStore.ensureTable(db).catch((err) => {
        console.error('[rms] 初始化通知表失败:', err.message);
    });
    qrCodes.ensure(db).catch((err) => {
        console.error('[rms] 初始化二维码表失败:', err.message);
    });
    eventSchema.ensure(db).catch((err) => {
        console.error('[rms] 初始化事件扩展字段失败:', err.message);
    });
    eventUnits.ensure(db).catch((err) => {
        console.error('[rms] 初始化事件单位派遣表失败:', err.message);
    });
    require('../_shared/orgModel').ensure(db).catch((err) => {
        console.error('[rms] 初始化成员归属结构失败:', err.message);
    });

    // 二维码公开解析 / 提交限流（进程内，重启后清零）
    // 注意：现场手机常共用同一个出口 IP（NAT / 反代未开 TRUST_PROXY 时更是全站同一个 IP），
    // 因此二维码提交只按「二维码」计数，不再按 IP 计数，避免整场只允许几个人上报。
    const qrResolveLimiter = rateLimit.createLimiter({ windowMs: 60 * 1000, max: 300 });
    const qrSubmitLimiter = rateLimit.createLimiter({ windowMs: 10 * 60 * 1000, max: 60 });

    /** 二维码里写入的绝对地址；可用 PUBLIC_BASE_URL 覆盖反代后的站点地址 */
    function publicBaseUrl(req) {
        let configured = String(envGet(local, 'PUBLIC_BASE_URL', '') || '').trim().replace(/\/+$/, '');
        if (configured) {
            if (!/^[a-z][a-z0-9+.-]*:/i.test(configured)) configured = 'http://' + configured;
            return configured;
        }
        const host = req.get('host') || 'localhost';
        const hostname = host.split(':')[0];
        // 在服务器本机用 localhost 生成二维码时，自动替换成局域网地址，避免手机扫码打不开
        if (/^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?)$/i.test(hostname)) {
            const lan = lanAddress();
            if (lan) {
                const port = host.split(':')[1];
                return req.protocol + '://' + lan + (port ? ':' + port : '');
            }
        }
        return req.protocol + '://' + host;
    }

    /** 取本机第一个可用局域网 IPv4（优先 192.168 / 10 / 172.16-31 网段） */
    function lanAddress() {
        const candidates = [];
        const nets = os.networkInterfaces();
        Object.keys(nets).forEach((name) => {
            (nets[name] || []).forEach((net) => {
                if (!net || net.internal || net.family !== 'IPv4') return;
                candidates.push(String(net.address || ''));
            });
        });
        const score = (ip) => {
            if (/^192\.168\./.test(ip)) return 0;
            if (/^10\./.test(ip)) return 1;
            if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
            return 3;
        };
        candidates.sort((a, b) => score(a) - score(b));
        return candidates[0] || '';
    }

    function qrReportUrl(req, token) {
        return publicBaseUrl(req) + '/rms/report.html?token=' + encodeURIComponent(token);
    }

    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use((req, res, next) => {
        if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
        if (req.path === '/api/public-report') return next();
        if (isSameOrigin(req)) return next();
        return res.status(403).json({ success: false, message: '非法请求来源' });
    });

    function authMiddleware(req, res, next) {
        const user = ensureUnifiedSession(req);
        if (!user) {
            return res.redirect('/login.php?redirect=' + encodeURIComponent('/rms' + (req.path || '/')));
        }
        // 预览身份只作用于当前请求，不能写进管理员真实会话
        if (!user.preview) req.session.user = user;
        next();
    }

    /** 按权限点保护页面/API：统一委托 authGuard（保持原有跳转/403 文案语义） */
    function permMiddleware(perm, fallbackPath, denyText) {
        return authGuard.requirePermission(perm, {
            fallbackPath,
            denyText: denyText || '权限不足',
            denyMessage: '权限不足'
        });
    }

    const adminMiddleware = permMiddleware('dispatch.view', '/rms/dispatch.html', '拒绝访问：没有调度台权限');
    const logsMiddleware = permMiddleware('dispatch.record.view', '/rms/dispatch.html', '拒绝访问：没有调度记录查看权限');
    const dispatchPageMiddleware = permMiddleware('dispatch.view', '/rms/dispatch.html', '拒绝访问：没有调度台权限');
    const terminalPageMiddleware = permMiddleware('dispatch.terminal.use', '/rms/index.html', '拒绝访问：没有成员响应面板权限');
    const displayPageMiddleware = permMiddleware('display.view', '/rms/display.html', '拒绝访问：没有展示面板权限');

    /** 多权限点任一满足即可（用于同一接口支持多种细粒度操作的场景） */
    function requireAnyPerm(codes, fallbackPath, denyText) {
        return function (req, res, next) {
            const user = ensureUnifiedSession(req);
            const wantsJson = String(req.path || '').startsWith('/api/')
                || String(req.headers.accept || '').includes('application/json');
            if (!user) {
                if (wantsJson) return res.status(401).json({ success: false, message: '未登录' });
                return res.redirect('/login.php?redirect=' + encodeURIComponent(fallbackPath || '/rms/dispatch.html'));
            }
            const ok = codes.some((code) => permissions.hasPermission(user, code));
            if (!ok) {
                if (wantsJson) return res.status(403).json({ success: false, message: '权限不足' });
                return res.status(403).send(denyText || '拒绝访问：权限不足');
            }
            next();
        };
    }

    /** 事件是否在用户的授权组织范围内 */
    function eventVisible(user, event) {
        if (!user) return false;
        if (permissions.isSuperAdmin(user)) return true;
        return permissions.hasPermissionIn(user, 'dispatch.view', event.branch_id, event.agency_id, event.site_id);
    }

    /** 满足任一权限码即可查看该事件（展示页仅持有 display.view 时读取事件详情） */
    function eventVisibleAny(user, event, codes) {
        if (!user) return false;
        if (permissions.isSuperAdmin(user)) return true;
        return (codes || []).some((code) =>
            permissions.hasPermissionIn(user, code, event.branch_id, event.agency_id, event.site_id));
    }

    /** 单位/站点 -> 分局 ID（调度数据按组织隔离时使用） */
    let agencyScopeCache = { at: 0, map: new Map(), byId: new Map(), siteById: new Map() };
    async function agencyScopeMap() {
        if (Date.now() - agencyScopeCache.at < 30000 && agencyScopeCache.map.size) return agencyScopeCache.map;
        const [rows] = await db.query(
            'SELECT a.id, a.name, a.site_id, s.branch_id FROM agencies a JOIN sites s ON s.id = a.site_id');
        const deep = await db.query('SELECT id, branch_id FROM sites');
        const map = new Map();
        const byId = new Map();
        const siteById = new Map();
        (deep[0] || []).forEach((s) => siteById.set(Number(s.id), Number(s.branch_id) || 0));
        rows.forEach((r) => {
            const info = {
                agencyId: Number(r.id),
                siteId: Number(r.site_id) || 0,
                branchId: Number(r.branch_id) || 0
            };
            map.set(String(r.name || '').trim(), info);
            byId.set(Number(r.id), info);
        });
        agencyScopeCache = { at: Date.now(), map, byId, siteById };
        return map;
    }

    /** 成员的组织归属：单位 / 直属站点 / 直属分局，旧数据回退到单位名映射 */
    function personOrgInfo(row, map) {
        const aid = Number(row && row.agency_id) || 0;
        if (aid) {
            const info = (agencyScopeCache.byId && agencyScopeCache.byId.get(aid)) || null;
            return info || {
                agencyId: aid,
                siteId: Number(row.site_id) || 0,
                branchId: Number(row.branch_id) || 0
            };
        }
        const sid = Number(row && row.site_id) || 0;
        if (sid) {
            return { agencyId: 0, siteId: sid, branchId: Number(row.branch_id) || agencyScopeCache.siteById.get(sid) || 0 };
        }
        if (row && row.branch_id) return { agencyId: 0, siteId: 0, branchId: Number(row.branch_id) };
        const legacy = map.get(String((row && row.agency) || '').trim());
        return legacy || { agencyId: 0, siteId: 0, branchId: 0 };
    }

    function personInScope(scope, info) {
        if (!info || !info.branchId) return false;
        return permissions.scopeAllows(scope, info.branchId, info.siteId, info.agencyId);
    }

    /** 事件组织范围校验：事件不在授权范围内直接 403，避免跨分局读写任务与派遣 */
    async function eventOrgGuard(req, res, permission, eventId) {
        if (!eventId) { res.status(400).json({ success: false, message: '无效事件 ID' }); return false; }
        const [rows] = await db.query('SELECT branch_id, site_id, agency_id FROM events WHERE id = ? LIMIT 1', [eventId]);
        if (!rows.length) { res.status(404).json({ success: false, message: '事件不存在' }); return false; }
        const user = ensureUnifiedSession(req);
        if (!permissions.hasPermissionIn(user, permission, rows[0].branch_id, rows[0].agency_id, rows[0].site_id)) {
            res.status(403).json({ success: false, message: '权限不足：事件不在授权组织范围' });
            return false;
        }
        return true;
    }

    /** Socket / 内部调用：用户是否在事件所属组织范围内拥有指定权限 */
    async function eventPermitted(user, eventId, permission) {
        if (!user) return false;
        if (permissions.isSuperAdmin(user)) return true;
        const id = Number(eventId) || 0;
        if (!id) return false;
        const [rows] = await db.query('SELECT branch_id, site_id, agency_id FROM events WHERE id = ? LIMIT 1', [id]);
        if (!rows.length) return false;
        return permissions.hasPermissionIn(user, permission, rows[0].branch_id, rows[0].agency_id, rows[0].site_id);
    }

    /** 目标账号是否在用户授权组织范围内 */
    async function userPermitted(user, userId, permission) {
        if (!user) return false;
        if (permissions.isSuperAdmin(user)) return true;
        const id = Number(userId) || 0;
        if (!id) return false;
        const [rows] = await db.query(
            `SELECT COALESCE(m.branch_id, s.branch_id) AS branch_id,
                    COALESCE(m.site_id, a.site_id) AS site_id,
                    COALESCE(m.agency_id, 0) AS agency_id
               FROM users u
               LEFT JOIN members m ON m.id = u.member_id
               LEFT JOIN agencies a ON a.id = m.agency_id
               LEFT JOIN sites s ON s.id = COALESCE(m.site_id, a.site_id)
              WHERE u.id = ? LIMIT 1`, [id]);
        const org = rows[0] || {};
        if (!Number(org.branch_id)) return false;
        return permissions.hasPermissionIn(user, permission,
            Number(org.branch_id), Number(org.agency_id) || 0, Number(org.site_id) || 0);
    }

    /** 本人当前事件 / 待确认事件 / 有效响应记录是否包含该事件 */
    async function selfEventAllowed(userId, eventId) {
        const uid = Number(userId) || 0;
        const eid = Number(eventId) || 0;
        if (!uid || !eid) return false;
        const [users] = await db.query(
            'SELECT current_event_id, pending_event_id FROM users WHERE id = ? LIMIT 1', [uid]);
        if (users[0] && (Number(users[0].current_event_id) === eid || Number(users[0].pending_event_id) === eid)) return true;
        try {
            const [rows] = await db.query(
                `SELECT 1 FROM event_assignments
                  WHERE event_id = ? AND user_id = ? AND is_active = 1 LIMIT 1`, [eid, uid]);
            return rows.length > 0;
        } catch (_) {
            return false;
        }
    }

    /** 取权限范围内的第一个可写组织节点，用于创建事件 */
    function primaryOrgForScope(scope) {
        if (!scope || scope.all) return null;
        for (const [bid, branch] of scope.branches) {
            if (branch.all) return { branchId: bid, siteId: 0, agencyId: 0 };
            for (const [sid, site] of branch.sites) {
                if (site.all) return { branchId: bid, siteId: sid, agencyId: 0 };
                const aid = Array.from(site.agencies)[0];
                if (aid) return { branchId: bid, siteId: sid, agencyId: aid };
            }
            const legacyAid = Array.from(branch.agencies)[0];
            if (legacyAid) return { branchId: bid, siteId: 0, agencyId: legacyAid };
        }
        return null;
    }

    /** 成员/单位是否在用户授权组织范围内 */
    async function memberPermitted(user, memberId, permission) {
        if (!user) return false;
        if (permissions.isSuperAdmin(user)) return true;
        const id = Number(memberId) || 0;
        if (!id) return false;
        const [rows] = await db.query(
            `SELECT COALESCE(m.branch_id, s.branch_id) AS branch_id,
                    COALESCE(m.site_id, a.site_id) AS site_id,
                    COALESCE(m.agency_id, 0) AS agency_id
               FROM members m
               LEFT JOIN agencies a ON a.id = m.agency_id
               LEFT JOIN sites s ON s.id = COALESCE(m.site_id, a.site_id)
              WHERE m.id = ? LIMIT 1`, [id]);
        const org = rows[0] || {};
        if (!Number(org.branch_id)) return false;
        return permissions.hasPermissionIn(user, permission,
            Number(org.branch_id), Number(org.agency_id) || 0, Number(org.site_id) || 0);
    }

    async function agencyPermitted(user, agencyId, permission) {
        if (!user) return false;
        if (permissions.isSuperAdmin(user)) return true;
        const id = Number(agencyId) || 0;
        if (!id) return false;
        const [rows] = await db.query(
            `SELECT s.branch_id, a.site_id FROM agencies a JOIN sites s ON s.id = a.site_id WHERE a.id = ? LIMIT 1`,
            [id]);
        const org = rows[0] || {};
        if (!Number(org.branch_id)) return false;
        return permissions.hasPermissionIn(user, permission,
            Number(org.branch_id), id, Number(org.site_id) || 0);
    }

    /** 由派遣记录 / 响应记录反查所属事件（表名白名单，避免拼接注入） */
    async function eventIdOf(table, id) {
        if (['event_unit_dispatches', 'event_assignments'].indexOf(table) === -1) return 0;
        const [rows] = await db.query('SELECT event_id FROM ' + table + ' WHERE id = ? LIMIT 1', [id]);
        return rows.length ? Number(rows[0].event_id) || 0 : 0;
    }

    async function scopedPayload(user, payload) {
        if (!user) return payload;
        // 超级管理员可见全部，但组织维度字段只用于服务端过滤，不下发
        if (permissions.isSuperAdmin(user)) {
            return Object.assign({}, payload, { activity: publicActivity(payload.activity || []) });
        }
        const selfId = Number(user.id);
        const selfRow = (payload.users || []).find((u) => Number(u.id) === selfId) || null;
        // 本人始终可见：自己的状态、以及自己当前/待响应的那一条事件
        const selfEventIds = new Set();
        if (selfRow) {
            if (selfRow.current_event_id) selfEventIds.add(Number(selfRow.current_event_id));
            if (selfRow.pending_event_id) selfEventIds.add(Number(selfRow.pending_event_id));
        }
        const eventScope = permissions.allowedScopesFor(user, ['dispatch.view', 'display.view']);
        const peopleScope = permissions.allowedScopes(user, 'dispatch.view');
        const agencyMap = await agencyScopeMap();
        const events = (payload.events || []).filter((ev) => {
            if (selfEventIds.has(Number(ev.id))) return true;
            if (Number(ev.responder_id) === selfId) return true;
            return permissions.scopeAllows(eventScope, ev.branch_id, ev.site_id, ev.agency_id);
        });
        const users = (payload.users || []).filter((u) => {
            if (Number(u.id) === selfId) return true;
            if (peopleScope.all) return true;
            if (!u.member_id) return false;
            return personInScope(peopleScope, personOrgInfo(u, agencyMap));
        });
        // 实时动态同样按可见范围过滤，避免跨组织泄露人员姓名
        const activity = scopeActivity(user, payload.activity || [], agencyMap);
        return { users, events, commanders: payload.commanders || [], activity };
    }

    /**
     * 二维码管理：与 RTLS 配置页（map_settings.html）使用同一权限点 rtls.map.manage，
     * 避免「页面能打开、接口全 403」或反之的权限不一致。公开上报接口不经过此中间件。
     */
    function qrAdminMiddleware(req, res, next) {
        const user = ensureUnifiedSession(req);
        const wantsJson = String(req.path || '').startsWith('/api/')
            || String(req.headers.accept || '').includes('application/json');
        if (!user) {
            if (wantsJson) return res.status(401).json({ success: false, message: '未登录' });
            return res.redirect('/login.php?redirect=' + encodeURIComponent('/rtls/map_settings.html'));
        }
        if (!permissions.hasPermission(user, 'rtls.map.manage')) {
            if (wantsJson) return res.status(403).json({ success: false, message: '需要 RTLS 配置权限' });
            return res.status(403).send('拒绝访问：没有 RTLS 配置权限');
        }
        next();
    }

    /* ---------- 公开：二维码位置解析（不返回后台 ID / 坐标） ---------- */
    app.get('/api/qr/resolve', async (req, res) => {
        const lim = qrResolveLimiter.hit('r:' + rateLimit.clientIp(req));
        if (!lim.ok) {
            return res.status(429).json({ success: false, message: '请求过于频繁，请稍后重试' });
        }
        const token = String(req.query.token || '').trim();
        if (!token) {
            return res.status(400).json({ success: false, code: 'missing', message: '缺少二维码凭证' });
        }
        try {
            const result = await qrCodes.resolvePublic(db, token);
            if (!result) {
                return res.status(404).json({ success: false, code: 'unknown', message: '二维码无效' });
            }
            if (result.error) {
                return res.status(410).json({
                    success: false,
                    code: result.error.code,
                    message: result.error.message
                });
            }
            const qr = result.qr;
            return res.json({
                success: true,
                qr: {
                    name: qr.name,
                    location_type: qr.location_type,
                    location_label: qr.location_label
                }
            });
        } catch (err) {
            console.error('[QR] 解析失败:', err);
            return res.status(500).json({ success: false, message: '二维码校验失败' });
        }
    });

    app.get('/report.html', (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'report.html'));
    });

    app.get('/api/public-report-status', async (req, res) => {
        try {
            const policy = await getPublicReportPolicy();
            return res.json({
                success: true,
                enabled: policy.enabled,
                token_required: !!policy.token
            });
        } catch (err) {
            console.error(err);
            return res.status(500).json({ success: false, message: '无法读取上报状态' });
        }
    });

    app.get('/api/check-duplicate-event', permMiddleware('dispatch.event.create', '/rms/dispatch.html', '拒绝访问：没有事件创建权限'), async (req, res) => {
        const title = String(req.query.title || '').trim();
        if (!title) return res.json({ success: true, duplicates: [] });
        try {
            const user = ensureUnifiedSession(req);
            const scope = permissions.allowedScopes(user, 'dispatch.event.create');
            const duplicates = await findDuplicateEvents(db, title, { scope });
            res.json({
                success: true,
                withinMinutes: DEFAULT_WITHIN_MINUTES,
                duplicates: duplicates.map((d) => ({
                    id: d.id,
                    title: d.title,
                    created_at: d.created_at
                }))
            });
        } catch (err) {
            console.error(err);
            res.status(500).json({ success: false, message: '查重失败' });
        }
    });

    app.post('/api/public-report', async (req, res) => {
        // title = 事件地点；联系方式 + 详细情况写入 description；report_type = 求助类型
        let qr = null;
        try {
            const policy = await getPublicReportPolicy();
            const rawToken = readPublicReportToken(req);
            if (rawToken) {
                const resolved = await qrCodes.resolvePublic(db, rawToken);
                if (resolved && resolved.error) {
                    return res.status(410).json({
                        success: false,
                        code: resolved.error.code,
                        message: resolved.error.message
                    });
                }
                if (resolved) {
                    qr = resolved.qr;
                } else if (!(policy.token && tokensMatch(rawToken, policy.token))) {
                    return res.status(403).json({ success: false, message: '上报凭证无效' });
                }
            } else if (policy.token) {
                return res.status(403).json({ success: false, message: '上报凭证无效' });
            }
            // 二维码上报走独立的点位凭证，不受「公开上报」开关影响：
            // 关闭公开上报只应关闭无凭证的公网入口，不能连带关闭已张贴的二维码渠道。
            if (!qr && !policy.enabled) {
                return res.status(403).json({
                    success: false,
                    message: '公开上报未开放（非保障期间已关闭）'
                });
            }
        } catch (err) {
            console.error(err);
            return res.status(500).json({ success: false, message: '提交失败，请稍后重试' });
        }

        const clientIp = rateLimit.clientIp(req);
        const clientTitle = String(req.body.title || req.body.location || '').trim();
        // 二维码模式：地点完全由服务端绑定决定，忽略客户端提交的任何位置参数
        const title = qr ? String(qr.location_label || '').slice(0, 80) : clientTitle;
        const contact = String(req.body.contact || '').trim();
        const details = String(req.body.details || '').trim();
        const reportType = normalizeReportType(req.body.report_type || req.body.reportType);
        const force = req.body.force === true || req.body.force === 1 || req.body.force === '1';

        if (!reportType) {
            return res.status(400).json({
                success: false,
                message: '请选择求助类型：' + REPORT_TYPES.join(' / ')
            });
        }
        if (!title || !contact || !details) {
            return res.status(400).json({ success: false, message: '请填写事件地点、联系方式和详细情况' });
        }
        if (title.length > 80 || contact.length > 80 || details.length > 1000) {
            return res.status(400).json({ success: false, message: '字段过长，请精简后重试' });
        }

        // 二维码按二维码计数（现场手机通常共用一个出口 IP）；普通公开上报才按 IP 限流
        if (qr) {
            const qlim = qrSubmitLimiter.hit('q:' + qr.id);
            if (!qlim.ok) {
                return res.status(429).json({
                    success: false,
                    message: '该二维码提交过于频繁，请 ' + qlim.retryAfter + ' 秒后再试'
                });
            }
        } else {
            const lim = rateLimit.publicReport.hit('ip:' + clientIp);
            if (!lim.ok) {
                return res.status(429).json({
                    success: false,
                    message: '提交过于频繁，请 ' + lim.retryAfter + ' 秒后再试'
                });
            }
        }

        const contentHash = crypto.createHash('sha256')
            .update([reportType, title, contact, details].join('\u0001'))
            .digest('hex');
        const reportNo = qr ? qrCodes.reportNoFor(qr.id) : '';
        const remark = qr
            ? '二维码位置：' + qr.location_label + '；上报编号：' + reportNo
            : '';
        const description = buildEventDescription(contact, details, reportType, remark);

        try {
            await eventSchema.ensure(db);

            // 同一二维码 + 同 IP + 相同内容 90 秒内：仅标记疑似重复，不阻断、不丢弃
            // 注意：二维码上报的 title 就是位置名，同一位置会反复上报不同事件，
            // 不能按「30 分钟内同标题」拦截，否则第二次扫码会被当成重复而无法建单。
            const [[defBranch]] = await db.query('SELECT id FROM branches WHERE enabled=1 ORDER BY sort_order, id LIMIT 1');
            let duplicateEvents = [];
            if (!qr && !force) {
                duplicateEvents = await findDuplicateEvents(db, title, {
                    branchId: defBranch ? defBranch.id : 0
                }).catch(() => []);
            }
            let suspected = null;
            if (qr) {
                const recent = await qrCodes.findRecentDuplicate(db, qr.id, clientIp, contentHash, 90);
                if (recent) {
                    suspected = {
                        event_id: recent.event_id == null ? null : Number(recent.event_id),
                        report_no: recent.report_no,
                        title: recent.title
                    };
                }
            }

            // 仅非二维码的公开上报保留「同标题阻断 + 人工确认」；
            // 二维码上报一律建单，疑似重复只作为提示与关联信息返回。
            if (!qr && !force && duplicateEvents.length) {
                const list = duplicateEvents.map((d) => ({
                    id: Number(d.id),
                    title: d.title,
                    created_at: d.created_at
                }));
                return res.status(409).json({
                    success: false,
                    duplicate: true,
                    withinMinutes: DEFAULT_WITHIN_MINUTES,
                    message: formatDuplicateHint(duplicateEvents),
                    duplicates: list
                });
            }

            const duplicateOf = (suspected && suspected.event_id)
                ? Number(suspected.event_id)
                : (duplicateEvents[0] ? Number(duplicateEvents[0].id) : null);

            const [result] = await db.query(
                `INSERT INTO events
                    (title, description, priority, status, lifecycle, source, qr_id, report_no, location_type,
                     latitude, longitude, building_id, floor_id, floor_plan_id, x, y, zone_id,
                     location_label, reported_at, confirmed_at, confirmed_by, duplicate_of_event_id, branch_id)
                 VALUES (?, ?, ?, "未完成", 'accepted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 'system', ?, ?)`,
                [
                    title, description, 3,
                    qr ? 'qr' : 'public',
                    qr ? qr.id : null,
                    reportNo || null,
                    qr ? qr.location_type : null,
                    qr ? qr.latitude : null,
                    qr ? qr.longitude : null,
                    qr ? qr.building_id : null,
                    qr ? qr.floor_id : null,
                    qr ? qr.floor_plan_id : null,
                    qr ? qr.x : null,
                    qr ? qr.y : null,
                    qr ? qr.zone_id : null,
                    qr ? qr.location_label : null,
                    duplicateOf,
                    defBranch ? defBranch.id : null
                ]
            );
            const eventId = result.insertId;
            const eventNo = await eventSchema.assignEventNo(db, eventId);

            let suspectedInfo = null;
            if (duplicateOf) {
                const [targets] = await db.query('SELECT id, event_no, title FROM events WHERE id = ? LIMIT 1', [duplicateOf]);
                if (targets[0]) {
                    suspectedInfo = {
                        event_id: Number(targets[0].id),
                        event_no: targets[0].event_no || '',
                        title: targets[0].title || ''
                    };
                }
            }

            const payload = {
                id: eventId,
                event_no: eventNo,
                title,
                contact,
                details,
                description,
                report_type: reportType,
                report_no: reportNo || null,
                location: qr ? qr.location_label : null,
                location_type: qr ? qr.location_type : null,
                building_id: qr ? qr.building_id : null,
                floor_id: qr ? qr.floor_id : null,
                qr_id: qr ? qr.id : null,
                suspected_duplicate: suspectedInfo,
                created_at: new Date().toISOString()
            };

            if (qr) {
                try {
                    await qrCodes.addReport(db, {
                        qr,
                        eventId,
                        reportNo,
                        reportType,
                        title,
                        contentHash,
                        clientIp
                    });
                } catch (recordErr) {
                    console.error('[QR] 写入上报记录失败:', recordErr);
                }
            }

            if (io) {
                await emitDispatchAlert('public_report_alert', payload, { eventId });
                await broadcastDataUpdate();
            }

            console.log('[公开上报] 已创建事件', eventNo, '来源=' + (qr ? 'qr' : 'public'),
                qr ? '二维码#' + qr.id : '', '位置=' + (qr ? qr.location_label : title));

            // unified 引擎由统一通知核心按规则选渠道；legacy 引擎才发旧企业微信文案，避免双发
            if (!(await unifiedNotifyEnabled())) {
                notifyCommanderOrAll(
                    db,
                    formatNewEventMessage(title, contact, details, reportType),
                    { branchId: defBranch ? defBranch.id : 0, eventId, eventTitle: title }
                ).then((result) => {
                    if (!result) return;
                    if (result.ok === false) {
                        console.error('[企业微信] 新事件通知发送失败:', result.error || result);
                    } else if (result.skipped) {
                        console.warn('[企业微信] 新事件通知未发送:', result.reason || '无可用接收人');
                    } else {
                        console.log('[企业微信] 新事件通知已发送', eventNo);
                    }
                }).catch((err) => {
                    console.error('[企业微信] 新事件通知异常:', err && err.message ? err.message : err);
                });
            }
            await writeEventLog(db, {
                action: 'public_report',
                ...deviceFromReq(req),
                actorUsername: reportType,
                eventId,
                eventTitle: title,
                summary: force
                    ? `${reportType}（确认非重复）：${title}`
                    : `${reportType}：${title}`,
                detail: {
                    contact,
                    details,
                    report_type: reportType,
                    force: !!force,
                    qr_id: qr ? qr.id : null,
                    report_no: reportNo || null,
                    location: qr ? qr.location_label : null,
                    event_no: eventNo,
                    duplicate_of: duplicateOf || null
                },
                ip: clientIp
            });
            broadcastActivityUpdate();
            // 新事件通知：按 dispatch.view 与事件组织范围发给调度台
            notifyUsers(await dispatchAudience({ eventId }), {
                kind: 'event',
                level: Number(priority) === 1 ? 'error' : 'info',
                fields: {
                    eventNo: eventNo || '',
                    reportType: reportType || '',
                    location: qr ? qr.location_label : title,
                    eventTitle: title
                },
                eventId,
                dedupeKey: 'event:' + eventId
            }).catch(() => {});

            return res.json({
                success: true,
                id: eventId,
                event_no: eventNo,
                report_no: reportNo || null,
                suspected_duplicate: suspectedInfo
            });
        } catch (err) {
            console.error(err);
            return res.status(500).json({ success: false, message: '提交失败，请稍后重试' });
        }
    });

    /* ---------- 二维码管理（仅管理员） ---------- */

    function qrApiFail(res, err, fallback) {
        if (err && err.expose) return res.status(400).json({ success: false, message: err.message });
        console.error('[QR] ' + fallback + ':', err);
        return res.status(500).json({ success: false, message: fallback });
    }

    function qrToApi(req, row) {
        return {
            id: Number(row.id),
            token: row.token,
            name: row.name,
            location_type: row.location_type,
            latitude: row.latitude == null ? null : Number(row.latitude),
            longitude: row.longitude == null ? null : Number(row.longitude),
            building_id: row.building_id || '',
            building_name: row.building_name || '',
            floor_id: row.floor_id || '',
            floor_name: row.floor_name || '',
            floor_plan_id: row.floor_plan_id == null ? null : Number(row.floor_plan_id),
            x: row.x == null ? null : Number(row.x),
            y: row.y == null ? null : Number(row.y),
            zone_id: row.zone_id || '',
            zone_name: row.zone_name || '',
            location_label: row.location_label,
            status: row.status,
            expires_at: row.expires_at,
            expired: row.expires_at ? new Date(row.expires_at).getTime() <= Date.now() : false,
            created_by: row.created_by || '',
            created_at: row.created_at,
            revoked_at: row.revoked_at,
            remark: row.remark || '',
            report_count: row.report_count == null ? 0 : Number(row.report_count),
            image_url: '/rms/api/qr/' + row.id + '/image',
            report_url: qrReportUrl(req, row.token)
        };
    }

    /** 二维码管理关键操作审计（创建/改位/停用/撤销），失败不影响业务 */
    function auditQr(req, action, summary, detail) {
        const user = ensureUnifiedSession(req) || {};
        const entry = {
            action,
            category: 'rms_qr',
            actorUserId: user.id != null ? user.id : null,
            actorUsername: user.username || null,
            summary,
            detail,
            ip: rateLimit.clientIp(req)
        };
        // 阶段 1 双写：qr_admin_logs（按二维码逐条，失败不影响业务）
        writeQrAdminLogs(req, action, detail);
        return writeSettingsLog(db, entry);
    }

    /** 写入 qr_admin_logs：从 detail.id / detail.ids 提取二维码编号 */
    async function writeQrAdminLogs(req, action, detail) {
        const ids = detail && Array.isArray(detail.ids)
            ? detail.ids
            : (detail && detail.id != null ? [detail.id] : []);
        if (!ids.length) return;
        const user = ensureUnifiedSession(req) || {};
        const fp = deviceFromReq(req) || {};
        const ip = rateLimit.clientIp(req);
        const detailText = detail ? JSON.stringify(detail).slice(0, 8000) : null;
        for (const raw of ids) {
            const qrId = parseInt(raw, 10);
            if (!qrId) continue;
            try {
                await db.query(
                    `INSERT INTO qr_admin_logs
                        (qr_id, action, actor_user_id, actor_username, detail, ip, device, user_agent)
                     VALUES (?, ?, ?, ?, CAST(? AS JSON), ?, ?, ?)`,
                    [
                        qrId, String(action || 'qr_change').slice(0, 32),
                        user.id != null ? user.id : null, user.username || null,
                        detailText, ip || null, fp.device || null, fp.userAgent || null
                    ]
                );
            } catch (err) {
                console.error('[qr_admin_logs]', err && err.message ? err.message : err);
            }
        }
    }

    app.get('/api/qr/list', qrAdminMiddleware, async (req, res) => {
        try {
            const rows = await qrCodes.listQr(db, req.query || {});
            res.json({ success: true, items: rows.map((row) => qrToApi(req, row)) });
        } catch (err) {
            qrApiFail(res, err, '读取二维码失败');
        }
    });

    app.post('/api/qr', qrAdminMiddleware, async (req, res) => {
        try {
            const actor = ensureUnifiedSession(req) || {};
            const body = req.body || {};
            const count = Math.min(50, Math.max(1, parseInt(body.count, 10) || 1));
            const baseName = String(body.name || '二维码').trim().slice(0, 120) || '二维码';
            const created = [];
            for (let i = 0; i < count; i++) {
                const payload = Object.assign({}, body);
                payload.name = count > 1 ? baseName + ' #' + (i + 1) : baseName;
                const item = await qrCodes.createQr(db, payload, actor);
                created.push({ id: item.id, token: item.token, name: payload.name });
            }
            auditQr(req, 'qr_create', '创建二维码 ' + created.length + ' 个', {
                ids: created.map((c) => c.id),
                names: created.map((c) => c.name),
                location_type: body.location_type || 'outdoor'
            });
            res.json({ success: true, created, count: created.length });
        } catch (err) {
            qrApiFail(res, err, '创建二维码失败');
        }
    });

    // 批量下载必须在 /:id 之前定义，避免被参数路由吞掉
    app.post('/api/qr/batch-images', qrAdminMiddleware, async (req, res) => {
        try {
            const ids = Array.isArray(req.body && req.body.ids)
                ? req.body.ids.map((v) => parseInt(v, 10)).filter((n) => n > 0).slice(0, 50)
                : [];
            if (!ids.length) return res.status(400).json({ success: false, message: '请选择要下载的二维码' });
            const entries = [];
            for (const id of ids) {
                const row = await qrCodes.getQr(db, id);
                if (!row) continue;
                const url = qrReportUrl(req, row.token);
                const png = await qrImage.toPng(url, 600);
                entries.push({ name: 'qr-' + id + '.png', data: png });
                entries.push({ name: 'qr-' + id + '.txt', data: url + '\n' });
            }
            if (!entries.length) return res.status(404).json({ success: false, message: '没有可下载的二维码' });
            const zip = qrImage.zipStore(entries);
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', 'attachment; filename="qr-codes.zip"');
            res.setHeader('Cache-Control', 'no-store');
            res.send(zip);
        } catch (err) {
            qrApiFail(res, err, '批量下载失败');
        }
    });

    app.get('/api/qr/:id', qrAdminMiddleware, async (req, res) => {
        try {
            const row = await qrCodes.getQr(db, parseInt(req.params.id, 10));
            if (!row) return res.status(404).json({ success: false, message: '二维码不存在' });
            res.json({ success: true, item: qrToApi(req, row) });
        } catch (err) {
            qrApiFail(res, err, '读取二维码失败');
        }
    });

    app.put('/api/qr/:id', qrAdminMiddleware, async (req, res) => {
        try {
            const actor = ensureUnifiedSession(req) || {};
            const id = parseInt(req.params.id, 10);
            await qrCodes.updateQr(db, id, req.body || {}, actor);
            auditQr(req, 'qr_update', '修改二维码绑定位置/信息 #' + id, { id });
            res.json({ success: true });
        } catch (err) {
            qrApiFail(res, err, '保存二维码失败');
        }
    });

    app.put('/api/qr/:id/enabled', qrAdminMiddleware, async (req, res) => {
        try {
            const actor = ensureUnifiedSession(req) || {};
            const enabled = req.body && (req.body.enabled === true || req.body.enabled === 1 || req.body.enabled === '1');
            const id = parseInt(req.params.id, 10);
            const status = await qrCodes.setEnabled(db, id, enabled, actor);
            auditQr(req, enabled ? 'qr_enable' : 'qr_disable',
                (enabled ? '启用' : '停用') + '二维码 #' + id, { id, status });
            res.json({ success: true, status });
        } catch (err) {
            qrApiFail(res, err, '更新二维码状态失败');
        }
    });

    app.post('/api/qr/:id/revoke', qrAdminMiddleware, async (req, res) => {
        try {
            const actor = ensureUnifiedSession(req) || {};
            const id = parseInt(req.params.id, 10);
            await qrCodes.revoke(db, id, actor);
            auditQr(req, 'qr_revoke', '撤销二维码 #' + id, { id });
            res.json({ success: true });
        } catch (err) {
            qrApiFail(res, err, '撤销二维码失败');
        }
    });

    app.post('/api/qr/:id/detach', qrAdminMiddleware, async (req, res) => {
        try {
            const actor = ensureUnifiedSession(req) || {};
            const id = parseInt(req.params.id, 10);
            await qrCodes.detachLocation(db, id, actor);
            auditQr(req, 'qr_detach', '解除二维码位置关联 #' + id, { id });
            res.json({ success: true });
        } catch (err) {
            qrApiFail(res, err, '解除关联失败');
        }
    });

    app.delete('/api/qr/:id', qrAdminMiddleware, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const force = String((req.query && req.query.force) || '') === '1'
                || (req.body && (req.body.force === true || req.body.force === 1 || req.body.force === '1'));
            const result = await qrCodes.deleteQr(db, id, { force: !!force });
            auditQr(req, 'qr_delete', '删除二维码 #' + id + (force ? '（保留上报历史）' : ''), { id: id, ...result });
            res.json(Object.assign({ success: true }, result));
        } catch (err) {
            if (err && err.code === 'QR_IN_USE') {
                return res.status(409).json(Object.assign({
                    success: false,
                    code: 'QR_IN_USE',
                    message: '该二维码已产生上报记录，删除后二维码失效（上报历史会保留）'
                }, err.meta || {}));
            }
            qrApiFail(res, err, '删除二维码失败');
        }
    });

    app.get('/api/qr/:id/image', qrAdminMiddleware, async (req, res) => {
        try {
            const row = await qrCodes.getQr(db, parseInt(req.params.id, 10));
            if (!row) return res.status(404).json({ success: false, message: '二维码不存在' });
            const png = await qrImage.toPng(qrReportUrl(req, row.token), 600);
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            if (String(req.query.download || '') === '1') {
                res.setHeader('Content-Disposition', 'attachment; filename="qr-' + row.id + '.png"');
            }
            res.send(png);
        } catch (err) {
            qrApiFail(res, err, '生成二维码图片失败');
        }
    });

    app.get('/api/qr/:id/reports', qrAdminMiddleware, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const row = await qrCodes.getQr(db, id);
            if (!row) return res.status(404).json({ success: false, message: '二维码不存在' });
            const items = await qrCodes.listReports(db, id, req.query.limit);
            res.json({
                success: true,
                items: items.map((r) => ({
                    id: Number(r.id),
                    report_no: r.report_no,
                    event_id: r.event_id == null ? null : Number(r.event_id),
                    event_status: r.event_status || '',
                    report_type: r.report_type || '',
                    title: r.title || '',
                    location_label: r.location_label,
                    location_type: r.location_type,
                    client_ip: r.client_ip || '',
                    created_at: r.created_at
                }))
            });
        } catch (err) {
            qrApiFail(res, err, '读取上报记录失败');
        }
    });

    /* ---------- 调度台统一地图：二维码点位 / 事件点位 ---------- */

    app.get('/api/map/qr-points', permMiddleware('dispatch.view', '/rms/dispatch.html', '拒绝访问：没有调度台权限'), async (req, res) => {
        try {
            await eventSchema.ensure(db);
            const [qrs] = await db.query(`
                SELECT id, name, location_type, latitude, longitude,
                       building_id, building_name, floor_id, floor_name, floor_plan_id,
                       x, y, zone_id, zone_name, location_label, expires_at
                  FROM qr_codes
                 WHERE status = 'active' AND (expires_at IS NULL OR expires_at > NOW())
                 ORDER BY id DESC
                 LIMIT 500
            `);
            // 事件点位必须按 dispatch.view 的组织范围过滤，避免跨分局泄露事件位置
            const user = ensureUnifiedSession(req);
            const eventScope = permissions.allowedScopes(user, 'dispatch.view');
            let eventWhere = `status = '未完成'
                   AND (location_label IS NOT NULL OR latitude IS NOT NULL OR building_id IS NOT NULL)`;
            let eventParams = [];
            if (!eventScope.all) {
                const branchIds = Array.from(eventScope.branches.keys());
                if (!branchIds.length) {
                    eventWhere = '1=0';
                } else {
                    eventWhere += ` AND branch_id IN (${branchIds.map(() => '?').join(',')})`;
                    eventParams = branchIds;
                }
            }
            const [rawRows] = await db.query(`
                SELECT id, event_no, title, description, report_no, status, priority, source,
                       branch_id, site_id, agency_id,
                       location_type, latitude, longitude, building_id, floor_id, floor_plan_id,
                       x, y, zone_id, location_label, reported_at, created_at
                  FROM events
                 WHERE ${eventWhere}
                 ORDER BY id DESC
                 LIMIT 500
            `, eventParams);
            const rows = eventScope.all ? rawRows : rawRows.filter((r) =>
                permissions.scopeAllows(eventScope, r.branch_id, r.site_id, r.agency_id));
            const incidents = rows.map((r) => ({
                event_id: Number(r.id),
                event_no: r.event_no || '',
                report_no: r.report_no || '',
                // report_type 不单独存列，从 description 的【类型】前缀解析
                report_type: parseReportType(r.description || ''),
                title: r.title || '',
                location_type: r.location_type || '',
                latitude: r.latitude == null ? null : Number(r.latitude),
                longitude: r.longitude == null ? null : Number(r.longitude),
                building_id: r.building_id || '',
                floor_id: r.floor_id || '',
                floor_plan_id: r.floor_plan_id == null ? null : Number(r.floor_plan_id),
                x: r.x == null ? null : Number(r.x),
                y: r.y == null ? null : Number(r.y),
                zone_id: r.zone_id || '',
                location_label: r.location_label || '',
                priority: Number(r.priority) || 3,
                reported_at: r.reported_at || r.created_at || null
            }));
            res.json({
                success: true,
                qr_points: qrs.map((q) => ({
                    id: Number(q.id),
                    name: q.name,
                    location_type: q.location_type,
                    latitude: q.latitude == null ? null : Number(q.latitude),
                    longitude: q.longitude == null ? null : Number(q.longitude),
                    building_id: q.building_id || '',
                    building_name: q.building_name || '',
                    floor_id: q.floor_id || '',
                    floor_name: q.floor_name || '',
                    floor_plan_id: q.floor_plan_id == null ? null : Number(q.floor_plan_id),
                    x: q.x == null ? null : Number(q.x),
                    y: q.y == null ? null : Number(q.y),
                    zone_id: q.zone_id || '',
                    zone_name: q.zone_name || '',
                    location_label: q.location_label
                })),
                incidents
            });
        } catch (err) {
            console.error('[map] 读取二维码点位失败:', err);
            res.status(500).json({ success: false, message: '读取地图点位失败' });
        }
    });

    app.get('/', terminalPageMiddleware, (req, res) => res.redirect('/rms/index.html'));
    app.get('/index.html', terminalPageMiddleware, (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
    // 响应终端事件详情独立页（顶部返回按站内上一页轨迹/来源页回退）
    app.get('/terminal/event/:id', terminalPageMiddleware, (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'terminal-event.html'));
    });
    app.get('/dispatch.html', dispatchPageMiddleware, (req, res) => res.sendFile(path.join(__dirname, 'public', 'dispatch.html')));
    // 人员详情：列表页与调度台共用同一路由，支持按 id 直接访问/刷新（数据走 /api/personnel/:id）
    app.get('/personnel/detail/:id', dispatchPageMiddleware, (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'personnel-detail.html'));
    });
    // 呼叫详情：调度台「更多操作 → 打开详情」跳转的独立页面（数据走 /api/events/:id）
    app.get('/event/detail/:id', dispatchPageMiddleware, (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'event-detail.html'));
    });
    app.get('/map_display.html', dispatchPageMiddleware, (req, res) => res.sendFile(path.join(__dirname, 'public', 'map_display.html')));
    app.get('/display.html', displayPageMiddleware, (req, res) => res.sendFile(path.join(__dirname, 'public', 'display.html')));
    app.get('/login.html', (req, res) => {
        res.redirect('/login.php?redirect=' + encodeURIComponent('/rms/'));
    });

    // 静态目录之前再按解码后的路径拦截，避免编码路径绕过页面权限
    app.use((req, res, next) => {
        let p = req.path || '';
        try {
            p = decodeURIComponent(p);
        } catch (_) { /* 保留原值 */ }
        if (p === '/dispatch.html') return dispatchPageMiddleware(req, res, next);
        if (p === '/index.html') return terminalPageMiddleware(req, res, next);
        if (p === '/map_display.html') return dispatchPageMiddleware(req, res, next);
        if (p === '/display.html') return displayPageMiddleware(req, res, next);
        next();
    });
    app.use(express.static(path.join(__dirname, 'public')));

    // 登录/登出统一走中央认证核心（与 Portal 同一套密码、2FA、会话与令牌逻辑）
    app.post('/api/login', async (req, res) => {
        const { username, password, totp: totpCode } = req.body || {};
        try {
            const result = await authCore.login({ req, res, username, password, totp: totpCode, source: 'rms' });
            if (result.ok) return res.json({ success: true, user: result.user, ...result.auth });
            if (result.need2fa) {
                return res.status(result.status === 401 ? 401 : 200).json({
                    success: false,
                    need_2fa: true,
                    message: result.status === 401 ? '动态验证码不正确' : result.message
                });
            }
            return res.status(result.status || 401).json({ success: false, message: result.message });
        } catch (err) {
            console.error(err);
            return res.status(500).json({ success: false, message: '服务器内部错误' });
        }
    });

    app.post('/api/logout', (req, res) => {
        authCore.logout(req, res).finally(() => {
            if (!res.headersSent) res.json({ success: true });
        });
    });

    app.get('/api/me/events/:id', async (req, res) => {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: '事件编号无效' });
        try {
            if (!permissions.hasPermission(user, 'dispatch.terminal.use')) {
                return res.status(403).json({ success: false, message: '没有响应终端权限' });
            }
            const [rows] = await db.query(
                `SELECT id, event_no, title, description, priority, status, created_at, completed_at,
                        latitude, longitude, location_type, location_label, responder_id,
                        branch_id, site_id, agency_id
                   FROM events WHERE id = ? LIMIT 1`,
                [id]
            );
            if (!rows.length) return res.status(404).json({ success: false, message: '事件不存在' });
            const ev = rows[0];
            let allowed = Number(ev.responder_id) === Number(user.id);
            if (!allowed) {
                const [me] = await db.query(
                    'SELECT current_event_id, pending_event_id FROM users WHERE id = ? LIMIT 1',
                    [user.id]
                );
                const row = me[0] || {};
                allowed = (row.current_event_id != null && Number(row.current_event_id) === id)
                    || (row.pending_event_id != null && Number(row.pending_event_id) === id);
            }
            if (!allowed && permissions.hasPermission(user, 'dispatch.view')) {
                const scope = permissions.allowedScopes(user, 'dispatch.view');
                allowed = permissions.scopeAllows(scope, ev.branch_id, ev.site_id, ev.agency_id);
            }
            if (!allowed) return res.status(403).json({ success: false, message: '无权查看该事件' });
            return res.json({
                success: true,
                event: {
                    id: Number(ev.id),
                    event_no: ev.event_no || '',
                    title: ev.title || '',
                    description: ev.description || '',
                    priority: Number(ev.priority) || 3,
                    status: ev.status || '',
                    created_at: ev.created_at || null,
                    completed_at: ev.completed_at || null,
                    latitude: ev.latitude == null ? null : Number(ev.latitude),
                    longitude: ev.longitude == null ? null : Number(ev.longitude),
                    location_type: ev.location_type || '',
                    location_label: ev.location_label || ''
                }
            });
        } catch (err) {
            console.error('[terminal-event]', err);
            return res.status(500).json({ success: false, message: '读取事件详情失败' });
        }
    });

    app.get('/api/me', async (req, res) => {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false });
        res.json({
            success: true,
            user,
            permissions: permissions.permissionsForUser(user),
            auth: authTokens.tokenMeta(req.auth, req.authRefresh),
            totp_enabled: await authSecurity.userHas2fa(user.id)
        });
    });

    /** SLA 预告 / 超时写入事件时间线（rms_event_logs） */
    app.post('/api/sla-alert-log', permMiddleware('display.view', '/rms/display.html', '拒绝访问：没有展示面板权限'), async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const eventId = parseInt(req.body && req.body.eventId, 10);
            const stage = String((req.body && req.body.stage) || '').trim();
            if (!eventId || (stage !== 'warn' && stage !== 'timeout')) {
                return res.status(400).json({ success: false, message: '参数无效' });
            }

            const [events] = await db.query(
                'SELECT id, title, priority, description, status FROM events WHERE id = ? LIMIT 1',
                [eventId]
            );
            if (!events.length) {
                return res.status(404).json({ success: false, message: '事件不存在' });
            }
            const ev = events[0];
            if (!eventVisibleAny(ensureUnifiedSession(req), ev, ['dispatch.view', 'display.view'])) {
                return res.status(403).json({ success: false, message: '无权查看该事件所属分局' });
            }
            const parsed = parseEventLocationDetails(ev.description || '');
            const reportType = parsed.report_type
                || normalizeReportType(req.body.report_type)
                || '其他问题求助';
            const priority = Number(req.body.priority) || Number(ev.priority) || 3;
            const priorityLabel = priority === 1 ? '高' : (priority === 2 ? '中' : '低');
            const isRepeat = !!(req.body && req.body.is_repeat);
            const elapsed = Number(req.body.elapsed_minutes);
            const warnMinutes = Number(req.body.warn_minutes);
            const timeoutMinutes = Number(req.body.timeout_minutes);
            const repeatMinutes = Number(req.body.repeat_minutes);

            const action = stage === 'warn' ? 'sla_warn' : 'sla_timeout';
            let summary;
            if (stage === 'warn') {
                summary = `SLA 预告：${ev.title || eventId}（${reportType} ${priorityLabel}）`;
            } else if (isRepeat) {
                summary = `SLA 再次超时提醒：${ev.title || eventId}（${reportType} ${priorityLabel}）`;
            } else {
                summary = `SLA 超时：${ev.title || eventId}（${reportType} ${priorityLabel}）`;
            }
            if (Number.isFinite(elapsed)) {
                summary += `，已等待约 ${Math.floor(elapsed)} 分钟`;
            }

            await writeEventLog(db, {
                action,
                ...deviceFromReq(req),
                actorUserId: user && user.id,
                actorUsername: (user && user.username) || '系统',
                eventId,
                eventTitle: ev.title || null,
                summary,
                detail: {
                    stage,
                    is_repeat: isRepeat,
                    report_type: reportType,
                    priority,
                    elapsed_minutes: Number.isFinite(elapsed) ? Math.floor(elapsed) : null,
                    warn_minutes: Number.isFinite(warnMinutes) ? warnMinutes : null,
                    timeout_minutes: Number.isFinite(timeoutMinutes) ? timeoutMinutes : null,
                    repeat_minutes: Number.isFinite(repeatMinutes) ? repeatMinutes : null
                },
                ip: clientIp(req)
            });

            return res.json({ success: true });
        } catch (err) {
            console.error('[sla-alert-log]', err);
            return res.status(500).json({ success: false, message: '写入日志失败' });
        }
    });

    app.get('/api/logs', logsMiddleware, async (req, res) => {
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
        const kind = String(req.query.kind || 'event').trim();
        const user = ensureUnifiedSession(req);
        const scope = permissions.allowedScopes(user, 'dispatch.record.view');
        let scopeSql = '';
        let scopeParams = [];
        if (!scope.all) {
            const scoped = permissions.scopeCondition(scope, {
                branch: 'branch_id', site: 'site_id', agency: 'agency_id'
            });
            scopeSql = ' WHERE ' + scoped.sql;
            scopeParams = scoped.params;
        }
        try {
            if (kind === 'status') {
                const [rows] = await db.query(
                    `SELECT id, action, from_status, to_status, actor_user_id, actor_username,
                            target_user_id, target_username, event_id, event_title, summary, detail, ip, created_at
                     FROM rms_status_logs${scopeSql} ORDER BY id DESC LIMIT ?`,
                    [...scopeParams, limit]
                );
                return res.json({ success: true, kind: 'status', logs: rows });
            }
            if (kind === 'message') {
                const [rows] = await db.query(
                    `SELECT id, kind, channel, batch_id, actor_user_id, actor_username,
                            recipient_user_id, recipient_username, recipient_display_name,
                            scope, scope_label, message, detail, created_at
                     FROM dispatch_message_logs${scopeSql} ORDER BY id DESC LIMIT ?`,
                    [...scopeParams, limit]
                );
                return res.json({ success: true, kind: 'message', logs: rows });
            }
            const [rows] = await db.query(
                `SELECT id, action, actor_user_id, actor_username, target_user_id, target_username,
                        event_id, event_title, summary, detail, ip, created_at
                 FROM rms_event_logs${scopeSql}
                 ORDER BY id DESC
                 LIMIT ?`,
                [...scopeParams, limit]
            );
            res.json({ success: true, kind: 'event', logs: rows });
        } catch (err) {
            console.error(err);
            res.status(500).json({
                success: false,
                message: err.code === 'ER_NO_SUCH_TABLE'
                    ? '尚未创建日志表，请重启服务以自动建表'
                    : '读取日志失败'
            });
        }
    });

    /** 某人单呼历史（调度端） */
    app.get('/api/users/:id/unicast-history', logsMiddleware, async (req, res) => {
        const userId = parseInt(req.params.id, 10);
        if (!userId) return res.status(400).json({ success: false, message: '无效用户' });
        if (!(await userPermitted(ensureUnifiedSession(req), userId, 'dispatch.record.view'))) {
            return res.status(403).json({ success: false, message: '该人员不在授权组织范围' });
        }
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 300);
        try {
            const [rows] = await db.query(
                `SELECT id, kind, channel, actor_user_id, actor_username, message, detail, created_at
                 FROM dispatch_message_logs
                 WHERE recipient_user_id = ? AND kind = 'unicast'
                 ORDER BY id DESC
                 LIMIT ?`,
                [userId, limit]
            );
            res.json({ success: true, messages: rows });
        } catch (err) {
            console.error(err);
            res.status(500).json({ success: false, message: '读取单呼历史失败' });
        }
    });

    /** 终端：本人信息历史（单呼/广播/紧急） */
    app.get('/api/me/messages', async (req, res) => {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 300);
        try {
            const [rows] = await db.query(
                `SELECT id, kind, channel, actor_username, scope_label, message, created_at
                 FROM dispatch_message_logs
                 WHERE recipient_user_id = ?
                 ORDER BY id DESC
                 LIMIT ?`,
                [user.id, limit]
            );
            res.json({ success: true, messages: rows });
        } catch (err) {
            console.error(err);
            res.status(500).json({ success: false, message: '读取信息历史失败' });
        }
    });

    /** 调度端：广播历史（按 batch 聚合） */
    app.get('/api/broadcast-history', logsMiddleware, async (req, res) => {
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 80, 1), 200);
        const user = ensureUnifiedSession(req);
        const scope = permissions.allowedScopes(user, 'dispatch.record.view');
        let scopeSql = '';
        let scopeParams = [];
        if (!scope.all) {
            const scoped = permissions.scopeCondition(scope, {
                branch: 'branch_id', site: 'site_id', agency: 'agency_id'
            });
            scopeSql = ' AND ' + scoped.sql;
            scopeParams = scoped.params;
        }
        try {
            const [rows] = await db.query(
                `SELECT
                    COALESCE(batch_id, CONCAT('id-', id)) AS batch_key,
                    MIN(id) AS id,
                    MAX(actor_username) AS actor_username,
                    MAX(scope_label) AS scope_label,
                    MAX(channel) AS channel,
                    MAX(message) AS message,
                    COUNT(*) AS recipient_count,
                    MIN(created_at) AS created_at
                 FROM dispatch_message_logs
                 WHERE kind = 'broadcast'${scopeSql}
                 GROUP BY COALESCE(batch_id, CONCAT('id-', id))
                 ORDER BY MIN(id) DESC
                 LIMIT ?`,
                [...scopeParams, limit]
            );
            res.json({ success: true, messages: rows });
        } catch (err) {
            console.error(err);
            res.status(500).json({ success: false, message: '读取广播历史失败' });
        }
    });

    /**
     * 调度记录导出授权检查：前端生成 PDF 前必须先通过该接口。
     * 仅持有 dispatch.record.export 且至少存在一个授权组织范围时放行，并写入权限审计。
     */
    app.post('/api/export/activity-summary', permMiddleware('dispatch.record.export', '/rms/dispatch.html', '拒绝访问：没有调度记录导出权限'), async (req, res) => {
        const user = ensureUnifiedSession(req);
        const scope = permissions.allowedScopes(user, 'dispatch.record.export');
        if (!scope.all && !scope.branches.size) {
            return res.status(403).json({ success: false, message: '权限不足：没有可导出的组织范围' });
        }
        const fp = deviceFromReq(req);
        await permissions.writeAudit({
            action: 'dispatch_export_summary',
            actorUserId: user ? user.id : null,
            actorUsername: user ? user.username : null,
            targetType: 'dispatch_export',
            targetLabel: String((req.body && req.body.activity_name) || '').slice(0, 191) || null,
            detail: {
                activity_date: String((req.body && req.body.activity_date) || '').slice(0, 32) || null,
                scope_all: !!scope.all
            },
            ip: fp.ip,
            userAgent: fp.userAgent
        });
        res.json({ success: true, scope_all: !!scope.all, exported_at: new Date().toISOString() });
    });

    /** 单事件详情：基础信息 + 关联人员 + 时间线（rms_event_logs） */
    app.get('/api/events/:id', requireAnyPerm(['dispatch.view', 'display.view'], '/rms/dispatch.html', '拒绝访问：没有事件查看权限'), async (req, res) => {
        const eventId = parseInt(req.params.id, 10);
        if (!eventId) return res.status(400).json({ success: false, message: '无效事件 ID' });
        try {
            await eventSchema.ensure(db);
            const [events] = await db.query('SELECT * FROM events WHERE id = ? LIMIT 1', [eventId]);
            if (!events.length) {
                return res.status(404).json({ success: false, message: '未找到该事件' });
            }
            const ev = events[0];
            if (!eventVisibleAny(ensureUnifiedSession(req), ev, ['dispatch.view', 'display.view'])) {
                return res.status(403).json({ success: false, message: '无权查看该事件所属分局' });
            }
            const parsed = parseEventLocationDetails(ev.description || '');
            if (!ev.event_no) {
                ev.event_no = await eventSchema.assignEventNo(db, eventId, ev.created_at);
            }

            const sourceCode = String(ev.source || '').toLowerCase()
                || (parsed.report_type ? 'public' : 'dispatch');
            let source = eventSchema.sourceLabel(sourceCode);
            if (!ev.source) {
                // 旧数据没有 source 字段时，按日志推断
                try {
                    const [srcLogs] = await db.query(
                        `SELECT action FROM rms_event_logs
                         WHERE event_id = ? AND action IN ('public_report', 'add_event')
                         ORDER BY id ASC LIMIT 1`,
                        [eventId]
                    );
                    if (srcLogs[0]) {
                        source = srcLogs[0].action === 'public_report' ? '外部上报' : '系统建单';
                    }
                } catch (_) { /* 无日志表时忽略 */ }
            }

            let personnel = [];
            try {
                const responderId = ev.responder_id != null ? Number(ev.responder_id) : null;
                const [rows] = await db.query(
                    `SELECT u.id, u.username, u.status, u.current_event_id, u.pending_event_id,
                            v.name AS display_name
                     FROM users u
                     LEFT JOIN members v ON v.id = u.member_id
                     WHERE u.current_event_id = ?
                        OR u.pending_event_id = ?
                        OR (? IS NOT NULL AND u.id = ?)
                     ORDER BY u.id ASC`,
                    [eventId, eventId, responderId, responderId]
                );
                personnel = rows.map((p) => ({
                    id: Number(p.id),
                    username: p.username,
                    display_name: (p.display_name && String(p.display_name).trim()) || p.username,
                    status: Number(p.status),
                    pending: Number(p.pending_event_id) === Number(eventId),
                    is_primary_responder: responderId != null && Number(p.id) === responderId
                }));
            } catch (pErr) {
                console.warn('[event detail] personnel query fallback:', pErr.message);
                try {
                    const [rows] = await db.query(
                        `SELECT u.id, u.username, u.status
                         FROM users u
                         WHERE u.current_event_id = ?
                         ORDER BY u.id ASC`,
                        [eventId]
                    );
                    personnel = rows.map((p) => ({
                        id: Number(p.id),
                        username: p.username,
                        display_name: p.username,
                        status: Number(p.status),
                        pending: false,
                        is_primary_responder: false
                    }));
                } catch (_) {
                    personnel = [];
                }
            }

            let timeline = [];
            if (permissions.hasPermission(ensureUnifiedSession(req), 'dispatch.record.view')) try {
                const [logs] = await db.query(
                    `SELECT id, action, actor_user_id, actor_username, target_user_id, target_username,
                            event_id, event_title, summary, detail, ip, created_at
                     FROM rms_event_logs
                     WHERE event_id = ?
                     ORDER BY id DESC`,
                    [eventId]
                );
                timeline = logs.map((l) => ({
                    id: Number(l.id),
                    action: l.action,
                    actor_user_id: l.actor_user_id != null ? Number(l.actor_user_id) : null,
                    actor_username: l.actor_username,
                    target_user_id: l.target_user_id != null ? Number(l.target_user_id) : null,
                    target_username: l.target_username,
                    event_id: l.event_id != null ? Number(l.event_id) : null,
                    event_title: l.event_title,
                    summary: l.summary,
                    detail: l.detail == null ? null : String(l.detail),
                    ip: l.ip,
                    created_at: l.created_at
                }));
            } catch (logErr) {
                if (logErr.code !== 'ER_NO_SUCH_TABLE') {
                    console.warn('[event detail] timeline:', logErr.message);
                }
            }

            const hasCreate = timeline.some((l) => l.action === 'add_event' || l.action === 'public_report');
            if (!hasCreate && ev.created_at) {
                // 时间线按倒序（最新在上），创建记录作为最早的一条放在末尾
                timeline = [...timeline, {
                    id: 0,
                    action: 'event_created',
                    actor_username: null,
                    target_username: null,
                    summary: '事件已创建（历史记录，无操作人日志）',
                    detail: null,
                    created_at: ev.created_at
                }];
            }

            const priorityLabel = Number(ev.priority) === 1 ? '高' : (Number(ev.priority) === 2 ? '中' : '低');
            let unitData = { units: [], responders: [] };
            try {
                await eventUnits.ensure(db);
                unitData = await eventUnits.listEventUnits(db, eventId);
            } catch (err) { console.warn('[event units]', err.message); }
            let businessStatus = '待处理';
            try { businessStatus = await eventUnits.businessStatus(db, ev); } catch (_) { /* ignore */ }

            return res.json({
                success: true,
                event: {
                    id: Number(ev.id),
                    title: ev.title,
                    description: ev.description,
                    priority: Number(ev.priority) || 3,
                    priority_label: priorityLabel,
                    status: ev.status,
                    business_status: businessStatus,
                    lifecycle: ev.lifecycle || 'pending',
                    lifecycle_label: lifecycle.label(ev.lifecycle || 'pending'),
                    lifecycle_next: lifecycle.describe(ev.lifecycle || 'pending').next,
                    accepted_at: ev.accepted_at || null,
                    handling_at: ev.handling_at || null,
                    closed_at: ev.closed_at || null,
                    close_reason: ev.close_reason || '',
                    archived_at: ev.archived_at || null,
                    responder_id: ev.responder_id != null ? Number(ev.responder_id) : null,
                    created_at: ev.created_at,
                    completed_at: ev.completed_at || null,
                    contact: parsed.contact,
                    details: parsed.details,
                    remark: parsed.remark || '',
                    report_type: parsed.report_type || '',
                    source,
                    source_code: sourceCode,
                    event_no: ev.event_no || '',
                    reported_at: ev.reported_at || ev.created_at || null,
                    confirmed_at: ev.confirmed_at || null,
                    confirmed_by: ev.confirmed_by || '',
                    duplicate_of_event_id: ev.duplicate_of_event_id != null ? Number(ev.duplicate_of_event_id) : null,
                    merged_at: ev.merged_at || null,
                    qr_id: ev.qr_id != null ? Number(ev.qr_id) : null,
                    report_no: ev.report_no || '',
                    location: {
                        type: ev.location_type || '',
                        label: ev.location_label || '',
                        building_id: ev.building_id || '',
                        floor_id: ev.floor_id || '',
                        floor_plan_id: ev.floor_plan_id != null ? Number(ev.floor_plan_id) : null,
                        zone_id: ev.zone_id || '',
                        latitude: ev.latitude == null ? null : Number(ev.latitude),
                        longitude: ev.longitude == null ? null : Number(ev.longitude),
                        x: ev.x == null ? null : Number(ev.x),
                        y: ev.y == null ? null : Number(ev.y)
                    }
                },
                personnel,
                timeline,
                units: unitData.units,
                responders: unitData.responders
            });
        } catch (err) {
            console.error('[event detail]', err);
            return res.status(500).json({
                success: false,
                message: '读取事件详情失败'
            });
        }
    });

    /**
     * 删除事件：仅允许删除仍在进行、且没有任何派遣 / 响应记录的事件。
     * 物理删除后写入独立事件日志（rms_event_logs 不依赖外键），保留可追溯的审计留痕。
     */
    app.delete('/api/events/:id', permMiddleware('dispatch.event.delete', '/rms/dispatch.html', '拒绝访问：没有删除事件权限'), async (req, res) => {
        const eventId = parseInt(req.params.id, 10);
        if (!eventId) return res.status(400).json({ success: false, message: '无效事件 ID' });
        const user = ensureUnifiedSession(req);
        try {
            await eventSchema.ensure(db);
            const [rows] = await db.query(
                'SELECT id, event_no, title, status, branch_id, site_id, agency_id FROM events WHERE id = ? LIMIT 1',
                [eventId]
            );
            if (!rows.length) return res.status(404).json({ success: false, message: '事件不存在' });
            const ev = rows[0];
            if (!eventVisible(user, ev)) {
                return res.status(403).json({ success: false, message: '权限不足：事件不在授权组织范围' });
            }
            if (ev.status !== '未完成') {
                return res.status(409).json({ success: false, message: '已完成事件需保留归档记录，不能删除' });
            }
            async function countRefs(sql) {
                try {
                    const [r] = await db.query(sql, [eventId]);
                    return Number(r[0] && r[0].n) || 0;
                } catch (err) {
                    if (err && err.code === 'ER_NO_SUCH_TABLE') return 0;
                    throw err;
                }
            }
            const refs = {
                dispatches: await countRefs('SELECT COUNT(*) AS n FROM event_unit_dispatches WHERE event_id = ?'),
                assignments: await countRefs('SELECT COUNT(*) AS n FROM event_assignments WHERE event_id = ?'),
                responders: 0
            };
            // responders 查询需要两个参数，单独执行以避免占位符不匹配
            try {
                const [r] = await db.query(
                    'SELECT COUNT(*) AS n FROM users WHERE current_event_id = ? OR pending_event_id = ?',
                    [eventId, eventId]
                );
                refs.responders = Number(r[0] && r[0].n) || 0;
            } catch (err) {
                if (!err || err.code !== 'ER_BAD_FIELD_ERROR') throw err;
                const [r] = await db.query('SELECT COUNT(*) AS n FROM users WHERE current_event_id = ?', [eventId]);
                refs.responders = Number(r[0] && r[0].n) || 0;
            }
            if (refs.dispatches || refs.assignments || refs.responders) {
                return res.status(409).json({
                    success: false,
                    message: '事件已有派遣或响应记录，请先结案归档而不是删除'
                });
            }
            await db.query('DELETE FROM events WHERE id = ?', [eventId]);
            await writeEventLog(db, {
                action: 'delete_event',
                ...deviceFromReq(req),
                actorUserId: user ? user.id : null,
                actorUsername: user ? user.username : null,
                eventId,
                eventTitle: ev.title || null,
                summary: `删除事件：${ev.title || ('#' + eventId)}`,
                detail: { event_no: ev.event_no || null, branch_id: ev.branch_id || null, site_id: ev.site_id || null, agency_id: ev.agency_id || null }
            });
            await broadcastDataUpdate();
            await broadcastActivityUpdate();
            res.json({ success: true });
        } catch (err) {
            console.error('[delete_event]', err);
            res.status(500).json({ success: false, message: '删除事件失败' });
        }
    });

    /** 人工把重复上报关联到已有事件：保留原始上报记录，被关联事件标记完成 */
    app.post('/api/events/:id/link', requireAnyPerm(['dispatch.event.update'], '/rms/dispatch.html', '拒绝访问：没有事件编辑权限'), async (req, res) => {
        const eventId = parseInt(req.params.id, 10);
        const targetId = parseInt(req.body && req.body.target_event_id, 10);
        if (!eventId || !targetId || eventId === targetId) {
            return res.status(400).json({ success: false, message: '请选择要关联的目标事件' });
        }
        const user = ensureUnifiedSession(req);
        try {
            await eventSchema.ensure(db);
            const [rows] = await db.query(
                'SELECT id, event_no, title, status, branch_id, site_id, agency_id FROM events WHERE id IN (?, ?)',
                [eventId, targetId]
            );
            let source = null;
            let target = null;
            rows.forEach((row) => {
                if (Number(row.id) === eventId) source = row;
                if (Number(row.id) === targetId) target = row;
            });
            if (!source || !target) {
                return res.status(404).json({ success: false, message: '事件不存在' });
            }
            if (!eventVisible(user, source) || !eventVisible(user, target)) {
                return res.status(403).json({ success: false, message: '无权操作该事件所属分局' });
            }
            await db.query('UPDATE qr_reports SET event_id = ? WHERE event_id = ?', [targetId, eventId]);
            await db.query(
                `UPDATE events
                    SET duplicate_of_event_id = ?, merged_at = NOW(),
                        status = '已完成', completed_at = COALESCE(completed_at, NOW())
                  WHERE id = ?`,
                [targetId, eventId]
            );
            await db.query('UPDATE users SET status = 1, current_event_id = NULL WHERE current_event_id = ?', [eventId]);
            try {
                await db.query('UPDATE users SET pending_event_id = NULL WHERE pending_event_id = ?', [eventId]);
            } catch (_) { /* 无 pending 列时忽略 */ }

            await broadcastDataUpdate();
            writeEventLog(db, {
                action: 'link_duplicate',
                ...deviceFromReq(req),
                actorUserId: user ? user.id : null,
                actorUsername: user ? user.username : null,
                eventId,
                eventTitle: source.title,
                summary: `疑似重复事件关联到 ${target.event_no || ('#' + targetId)}：${target.title || ''}`,
                detail: { target_event_id: targetId, target_event_no: target.event_no || null },
                ip: clientIp(req)
            });
            writeEventLog(db, {
                action: 'duplicate_linked',
                ...deviceFromReq(req),
                actorUserId: user ? user.id : null,
                actorUsername: user ? user.username : null,
                eventId: targetId,
                eventTitle: target.title,
                summary: `接收重复上报关联：${source.event_no || ('#' + eventId)}（${source.title || ''}）`,
                detail: { source_event_id: eventId, source_event_no: source.event_no || null },
                ip: clientIp(req)
            });
            return res.json({
                success: true,
                target_event_id: targetId,
                target_event_no: target.event_no || ''
            });
        } catch (err) {
            console.error('[event link]', err);
            return res.status(500).json({ success: false, message: '关联事件失败' });
        }
    });

    /* ---------------- 视频报警关联（G7） ---------------- */

    function eventAlarmError(res, err, fallback) {
        if (err && err.status) {
            return res.status(err.status).json({
                success: false,
                message: err.expose ? err.message : fallback
            });
        }
        return null;
    }

    app.get('/api/events/:id/alarms',
        requireAnyPerm(['dispatch.view'], '/rms/dispatch.html', '拒绝访问：没有调度查看权限'),
        async (req, res) => {
            const eventId = parseInt(req.params.id, 10);
            if (!await eventOrgGuard(req, res, 'dispatch.view', eventId)) return;
            const user = ensureUnifiedSession(req);
            try {
                const result = await eventAlarms.listForEvent(db, user, eventId, req.query);
                res.json({
                    success: true, data: result.items,
                    total: result.total, page: result.page, size: result.size
                });
            } catch (err) {
                if (eventAlarmError(res, err, '读取关联报警失败')) return;
                if (err && err.code === 'ER_NO_SUCH_TABLE') {
                    return res.json({ success: true, data: [], total: 0, page: 1, size: 0 });
                }
                console.error('[event alarms]', err);
                return res.status(500).json({ success: false, message: '读取关联报警失败' });
            }
        });

    app.post('/api/events/:id/alarms',
        requireAnyPerm(['dispatch.event.update'], '/rms/dispatch.html', '拒绝访问：没有事件编辑权限'),
        async (req, res) => {
            const eventId = parseInt(req.params.id, 10);
            if (!await eventOrgGuard(req, res, 'dispatch.event.update', eventId)) return;
            const user = ensureUnifiedSession(req);
            try {
                const alarm = await eventAlarms.findAlarmWithDevice(db, req.body && req.body.alarm_id);
                if (!alarm) return res.status(404).json({ success: false, message: '报警记录不存在' });
                if (!deviceScope.deviceInScope(user, 'device.view', alarm, permissions)) {
                    return res.status(403).json({ success: false, message: '无权关联该设备报警' });
                }
                if (alarm.event_id && Number(alarm.event_id) !== eventId) {
                    return res.status(409).json({ success: false, message: '该报警已关联其他事件' });
                }
                await db.query(
                    `UPDATE device_gb28181_alarms
                        SET event_id=?, handled_status='linked', handled_by=?, handled_at=NOW()
                      WHERE id=?`,
                    [eventId, user && user.username ? String(user.username).slice(0, 64) : null, alarm.id]
                );
                writeEventLog(db, {
                    action: 'alarm_link',
                    ...deviceFromReq(req),
                    actorUserId: user ? user.id : null,
                    actorUsername: user ? user.username : null,
                    eventId,
                    eventTitle: '',
                    summary: `关联视频报警 #${alarm.id}（${alarm.device_name || alarm.device_no}）`,
                    detail: { alarm_id: alarm.id, device_no: alarm.device_no, channel_id: alarm.channel_id },
                    ip: clientIp(req)
                });
                await broadcastDataUpdate();
                return res.json({ success: true, alarm_id: alarm.id });
            } catch (err) {
                console.error('[event alarm link]', err);
                return res.status(500).json({ success: false, message: '关联报警失败' });
            }
        });

    app.delete('/api/events/:id/alarms/:alarmId',
        requireAnyPerm(['dispatch.event.update'], '/rms/dispatch.html', '拒绝访问：没有事件编辑权限'),
        async (req, res) => {
            const eventId = parseInt(req.params.id, 10);
            if (!await eventOrgGuard(req, res, 'dispatch.event.update', eventId)) return;
            const user = ensureUnifiedSession(req);
            try {
                const alarm = await eventAlarms.unlinkFromEvent(
                    db, user, eventId, req.params.alarmId,
                    { actorUsername: user && user.username ? user.username : null }
                );
                writeEventLog(db, {
                    action: 'alarm_unlink',
                    ...deviceFromReq(req),
                    actorUserId: user ? user.id : null,
                    actorUsername: user ? user.username : null,
                    eventId,
                    eventTitle: '',
                    summary: `解除视频报警关联 #${alarm.id}`,
                    detail: { alarm_id: alarm.id, device_no: alarm.device_no, channel_id: alarm.channel_id },
                    ip: clientIp(req)
                });
                await broadcastDataUpdate();
                return res.json({ success: true });
            } catch (err) {
                if (eventAlarmError(res, err, '解除关联失败')) return;
                console.error('[event alarm unlink]', err);
                return res.status(500).json({ success: false, message: '解除关联失败' });
            }
        });

    /* ---------------- 任务与指派 ---------------- */

    function actorCtx(req) {
        const user = ensureUnifiedSession(req) || {};
        return { id: user.id || null, username: user.username || '' };
    }
    function reqCtx(req) {
        const fp = deviceFromReq(req);
        return { ip: clientIp(req), device: fp.device, userAgent: fp.userAgent };
    }
    const CONTROL_CODES = ['dispatch.event.create', 'dispatch.event.update', 'dispatch.event.assign', 'dispatch.personnel.dispatch'];
    function canControl(req) {
        const user = ensureUnifiedSession(req);
        return !!(user && CONTROL_CODES.some((code) => permissions.hasPermission(user, code)));
    }
    /** 任务执行动作只要求登录：执行人本人即可操作，调度主管可代操作 */
    function loginApiMiddleware(req, res, next) {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        next();
    }
    function taskFail(res, err, fallback) {
        if (err && err.expose) return res.status(400).json({ success: false, message: err.message });
        console.error('[task]', err && err.message ? err.message : err);
        return res.status(500).json({ success: false, message: fallback || '任务操作失败' });
    }

    /** 可指派对象：账号 / 队员（可无账号） */
    app.get('/api/dispatch/subjects', adminMiddleware, async (req, res) => {
        const type = ['user', 'member'].indexOf(req.query.type) !== -1 ? req.query.type : 'user';
        const actor = ensureUnifiedSession(req);
        const scope = permissions.allowedScopes(actor, 'dispatch.view');
        const agencyMap = await agencyScopeMap();
        const allowedAgency = (row) => {
            if (scope.all) return true;
            return personInScope(scope, personOrgInfo(row, agencyMap));
        };
        try {
            if (type === 'user') {
                const [rows] = await db.query(
                    `SELECT u.id, u.username, u.status, v.name AS display_name, v.agency, v.agency_id, v.site_id, v.branch_id
                       FROM users u LEFT JOIN members v ON v.id = u.member_id
                      WHERE COALESCE(u.disabled, 0) = 0 AND (v.id IS NULL OR v.status = 'active')
                      ORDER BY u.id LIMIT 500`);
                return res.json({
                    success: true, type,
                    items: rows.filter((r) => allowedAgency(r)).map((r) => ({
                        id: r.id,
                        label: r.display_name ? r.display_name + '（' + r.username + '）' : r.username,
                        meta: r.agency || '', status: r.status
                    }))
                });
            }
            const [rows] = await db.query(
                "SELECT id, name, agency, agency_id, site_id, branch_id, phone FROM members WHERE status='active' ORDER BY name LIMIT 500");
            return res.json({
                success: true, type,
                items: rows.filter((r) => allowedAgency(r))
                    .map((r) => ({ id: r.id, label: r.name, meta: r.agency || '', phone: r.phone || '' }))
            });
        } catch (err) {
            console.error('[task subjects]', err.message);
            return res.status(500).json({ success: false, message: '读取可选对象失败' });
        }
    });

    /** 可派遣单位（按调度人员授权范围过滤） */
    app.get('/api/units', permMiddleware('dispatch.personnel.dispatch', '/rms/dispatch.html', '拒绝访问：没有人员派遣权限'), async (req, res) => {
        try {
            const actor = ensureUnifiedSession(req);
            const scope = permissions.allowedScopes(actor, 'dispatch.personnel.dispatch');
            const [rows] = await db.query(
                `SELECT a.id, a.name, a.site_id, s.branch_id, a.enabled
                   FROM agencies a JOIN sites s ON s.id = a.site_id
                  WHERE a.enabled = 1 ORDER BY a.sort_order, a.name`
            );
            const list = rows.filter((a) => {
                if (scope.all) return true;
                return permissions.scopeAllows(scope, a.branch_id, a.site_id, a.id);
            }).map((a) => ({
                id: Number(a.id),
                name: a.name,
                site_id: Number(a.site_id) || null,
                branch_id: a.branch_id == null ? null : Number(a.branch_id)
            }));
            res.json({ success: true, units: list });
        } catch (err) {
            console.error('[units]', err);
            res.status(500).json({ success: false, message: '读取单位失败' });
        }
    });

    /* ---------------- 事件单位派遣 / 成员响应 ---------------- */

    const dispatchOrgPerm = permMiddleware('dispatch.personnel.dispatch', '/rms/dispatch.html', '拒绝访问：没有人员派遣权限');
    const eventAssignOrgPerm = permMiddleware('dispatch.event.assign', '/rms/dispatch.html', '拒绝访问：没有事件指派权限');

    app.get('/api/events/:id/units', permMiddleware('dispatch.view', '/rms/dispatch.html', '拒绝访问：没有调度台权限'), async (req, res) => {
        const eventId = parseInt(req.params.id, 10);
        if (!eventId) return res.status(400).json({ success: false, message: '无效事件 ID' });
        try {
            if (!(await eventOrgGuard(req, res, 'dispatch.view', eventId))) return;
            await eventUnits.ensure(db);
            const data = await eventUnits.listEventUnits(db, eventId);
            res.json({ success: true, units: data.units, responders: data.responders });
        } catch (err) {
            console.error('[event units]', err);
            res.status(500).json({ success: false, message: '读取单位派遣失败' });
        }
    });

    app.post('/api/events/:id/units', dispatchOrgPerm, async (req, res) => {
        const eventId = parseInt(req.params.id, 10);
        const agencyId = parseInt((req.body || {}).agency_id, 10);
        if (!eventId || !agencyId) return res.status(400).json({ success: false, message: '缺少事件或单位' });
        try {
            if (!(await eventOrgGuard(req, res, 'dispatch.personnel.dispatch', eventId))) return;
            if (!(await agencyPermitted(ensureUnifiedSession(req), agencyId, 'dispatch.personnel.dispatch'))) {
                return res.status(403).json({ success: false, message: '单位不在授权组织范围' });
            }
            await eventUnits.ensure(db);
            const result = await eventUnits.dispatchAgency(db, eventId, agencyId, actorCtx(req), reqCtx(req));
            await taskStore.advanceEvent(db, eventId, 'dispatched');
            await broadcastDataUpdate();
            res.json({ success: true, result });
        } catch (err) {
            console.error('[unit dispatch]', err);
            res.status(err && err.expose ? 400 : 500).json({ success: false, message: (err && err.message) || '单位派遣失败' });
        }
    });

    app.delete('/api/event-units/:id', dispatchOrgPerm, async (req, res) => {
        try {
            const eid = await eventIdOf('event_unit_dispatches', parseInt(req.params.id, 10));
            if (!(await eventOrgGuard(req, res, 'dispatch.personnel.dispatch', eid))) return;
            await eventUnits.ensure(db);
            await eventUnits.releaseUnit(db, parseInt(req.params.id, 10), (req.body || {}).reason, actorCtx(req), reqCtx(req));
            await broadcastDataUpdate();
            res.json({ success: true });
        } catch (err) {
            console.error('[unit release]', err);
            res.status(err && err.expose ? 400 : 500).json({ success: false, message: (err && err.message) || '撤销单位派遣失败' });
        }
    });

    app.post('/api/event-units/:id/status', dispatchOrgPerm, async (req, res) => {
        try {
            const eid = await eventIdOf('event_unit_dispatches', parseInt(req.params.id, 10));
            if (!(await eventOrgGuard(req, res, 'dispatch.personnel.dispatch', eid))) return;
            await eventUnits.ensure(db);
            await eventUnits.setUnitStatus(db, parseInt(req.params.id, 10), (req.body || {}).status, actorCtx(req), reqCtx(req));
            res.json({ success: true });
        } catch (err) {
            console.error('[unit status]', err);
            res.status(err && err.expose ? 400 : 500).json({ success: false, message: (err && err.message) || '单位状态更新失败' });
        }
    });

    app.post('/api/event-units/:id/members', dispatchOrgPerm, async (req, res) => {
        const memberId = parseInt((req.body || {}).member_id, 10);
        if (!memberId) return res.status(400).json({ success: false, message: '缺少成员' });
        try {
            const eid = await eventIdOf('event_unit_dispatches', parseInt(req.params.id, 10));
            if (!(await eventOrgGuard(req, res, 'dispatch.personnel.dispatch', eid))) return;
            if (!(await memberPermitted(ensureUnifiedSession(req), memberId, 'dispatch.personnel.dispatch'))) {
                return res.status(403).json({ success: false, message: '成员不在授权组织范围' });
            }
            await eventUnits.ensure(db);
            const result = await eventUnits.addMember(db, parseInt(req.params.id, 10), memberId, actorCtx(req), reqCtx(req));
            await broadcastDataUpdate();
            res.json({ success: true, result });
        } catch (err) {
            console.error('[unit member add]', err);
            res.status(err && err.expose ? 400 : 500).json({ success: false, message: (err && err.message) || '增加成员失败' });
        }
    });

    app.delete('/api/event-units/:id/members/:assignmentId', dispatchOrgPerm, async (req, res) => {
        try {
            const eid = await eventIdOf('event_assignments', parseInt(req.params.assignmentId, 10));
            if (!(await eventOrgGuard(req, res, 'dispatch.personnel.dispatch', eid))) return;
            await eventUnits.ensure(db);
            await eventUnits.removeMember(db, parseInt(req.params.assignmentId, 10), (req.body || {}).reason, actorCtx(req), reqCtx(req));
            await broadcastDataUpdate();
            res.json({ success: true });
        } catch (err) {
            console.error('[unit member remove]', err);
            res.status(err && err.expose ? 400 : 500).json({ success: false, message: (err && err.message) || '移除成员失败' });
        }
    });

    app.delete('/api/event-responders/:id', dispatchOrgPerm, async (req, res) => {
        try {
            const eid = await eventIdOf('event_assignments', parseInt(req.params.id, 10));
            if (!(await eventOrgGuard(req, res, 'dispatch.personnel.dispatch', eid))) return;
            await eventUnits.ensure(db);
            await eventUnits.removeMember(db, parseInt(req.params.id, 10), (req.body || {}).reason, actorCtx(req), reqCtx(req));
            await broadcastDataUpdate();
            res.json({ success: true });
        } catch (err) {
            console.error('[event responder remove]', err);
            res.status(err && err.expose ? 400 : 500).json({ success: false, message: (err && err.message) || '移除成员失败' });
        }
    });

    app.post('/api/events/:id/responders', eventAssignOrgPerm, async (req, res) => {
        const eventId = parseInt(req.params.id, 10);
        const memberId = parseInt((req.body || {}).member_id, 10);
        if (!eventId || !memberId) return res.status(400).json({ success: false, message: '缺少事件或成员' });
        try {
            if (!(await eventOrgGuard(req, res, 'dispatch.event.assign', eventId))) return;
            if (!(await memberPermitted(ensureUnifiedSession(req), memberId, 'dispatch.event.assign'))) {
                return res.status(403).json({ success: false, message: '成员不在授权组织范围' });
            }
            await eventUnits.ensure(db);
            const result = await eventUnits.assignMemberDirect(db, eventId, memberId, actorCtx(req), reqCtx(req));
            await taskStore.advanceEvent(db, eventId, 'dispatched');
            await broadcastDataUpdate();
            res.json({ success: true, result });
        } catch (err) {
            console.error('[event responder assign]', err);
            res.status(err && err.expose ? 400 : 500).json({ success: false, message: (err && err.message) || '指派成员失败' });
        }
    });

    app.post('/api/event-responders/:id/status', loginApiMiddleware, async (req, res) => {
        const assignmentId = parseInt(req.params.id, 10);
        if (!assignmentId) return res.status(400).json({ success: false, message: '无效成员记录' });
        try {
            const [rows] = await db.query('SELECT user_id, event_id FROM event_assignments WHERE id = ? LIMIT 1', [assignmentId]);
            if (!rows.length) return res.status(404).json({ success: false, message: '成员响应记录不存在' });
            const user = ensureUnifiedSession(req);
            const mine = rows[0].user_id != null && Number(rows[0].user_id) === Number(user && user.id);
            if (mine && !permissions.hasPermission(user, 'dispatch.terminal.use')
                && !permissions.hasPermission(user, 'dispatch.personnel.dispatch')) {
                return res.status(403).json({ success: false, message: '没有成员响应面板权限' });
            }
            const canManage = permissions.hasPermission(user, 'dispatch.personnel.dispatch');
            if (!mine && !canManage) {
                return res.status(403).json({ success: false, message: '只有本人或调度主管可以更新响应状态' });
            }
            if (!mine && !(await eventOrgGuard(req, res, 'dispatch.personnel.dispatch', Number(rows[0].event_id)))) return;
            await eventUnits.ensure(db);
            await eventUnits.setMemberStatus(db, assignmentId, (req.body || {}).status, actorCtx(req), reqCtx(req));
            await broadcastDataUpdate();
            res.json({ success: true });
        } catch (err) {
            console.error('[event responder status]', err);
            res.status(err && err.expose ? 400 : 500).json({ success: false, message: (err && err.message) || '更新响应状态失败' });
        }
    });

    /** 事件生命周期：查询允许的流转 */
    app.get('/api/events/:id/lifecycle', adminMiddleware, async (req, res) => {
        const eventId = parseInt(req.params.id, 10);
        if (!eventId) return res.status(400).json({ success: false, message: '无效事件 ID' });
        try {
            const [rows] = await db.query('SELECT id, title, lifecycle, status, branch_id, site_id, agency_id, confirmed_at, completed_at, closed_at, close_reason FROM events WHERE id = ? LIMIT 1', [eventId]);
            if (!rows.length) return res.status(404).json({ success: false, message: '事件不存在' });
            const ev = rows[0];
            if (!eventVisible(ensureUnifiedSession(req), ev)) {
                return res.status(403).json({ success: false, message: '无权查看该事件所属分局' });
            }
            const desc = lifecycle.describe(ev.lifecycle || 'pending');
            res.json({
                success: true,
                event_id: eventId,
                lifecycle: desc,
                legacy_status: ev.status,
                confirmed_at: ev.confirmed_at,
                completed_at: ev.completed_at,
                closed_at: ev.closed_at,
                close_reason: ev.close_reason,
                can_control: canControl(req)
            });
        } catch (err) { taskFail(res, err, '读取事件状态失败'); }
    });

    /** 事件生命周期：执行流转（reopen=true 时按授权重新打开） */
    app.post('/api/events/:id/lifecycle', adminMiddleware, async (req, res) => {
        const eventId = parseInt(req.params.id, 10);
        if (!eventId) return res.status(400).json({ success: false, message: '无效事件 ID' });
        const body = req.body || {};
        const to = String(body.to || '');
        const reason = body.reason ? String(body.reason).slice(0, 255) : null;
        const user = ensureUnifiedSession(req);
        try {
            const [rows] = await db.query('SELECT id, title, lifecycle, status, branch_id, site_id, agency_id, confirmed_at, completed_at, closed_at FROM events WHERE id = ? LIMIT 1', [eventId]);
            if (!rows.length) return res.status(404).json({ success: false, message: '事件不存在' });
            const ev = rows[0];
            if (!eventVisible(user, ev)) {
                return res.status(403).json({ success: false, message: '无权操作该事件所属分局' });
            }
            const from = ev.lifecycle || 'pending';
            const actor = actorCtx(req);

            // 重新打开：仅已结案/已完成 → 已受理，必须填原因
            if (body.reopen === true || to === 'reopen') {
                if (!permissions.hasPermission(user, 'dispatch.event.reopen')) {
                    return res.status(403).json({ success: false, message: '没有重开事件权限' });
                }
                if (['completed', 'closed'].indexOf(from) === -1) {
                    return res.status(400).json({ success: false, message: '只有已完成或已结案的事件可以重新打开' });
                }
                if (!reason) return res.status(400).json({ success: false, message: '重新打开必须填写原因' });
                await db.query(
                    `UPDATE events SET lifecycle='accepted', status='未完成', completed_at=NULL,
                            closed_at=NULL, closed_by_user_id=NULL, archived_at=NULL, close_reason=NULL
                      WHERE id=?`, [eventId]);
                writeEventLog(db, {
                    action: 'reopen_event', ...reqCtx(req),
                    actorUserId: actor.id, actorUsername: actor.username || null,
                    eventId, eventTitle: ev.title,
                    summary: '重新打开事件（原因：' + reason + '）',
                    detail: { from, to: 'accepted', reason }
                });
                await broadcastDataUpdate();
                return res.json({ success: true, lifecycle: lifecycle.describe('accepted') });
            }

            const needCode = 'dispatch.event.update';
            if (lifecycle.requireControl(to) && !permissions.hasPermission(user, needCode)) {
                return res.status(403).json({ success: false, message: to === 'closed' || to === 'completed' ? '没有关闭事件权限' : '没有编辑事件权限' });
            }
            const check = lifecycle.check(from, to);
            if (!check.ok) return res.status(400).json({ success: false, message: check.message });
            // 非调度主管状态（responded / arrived / handling）只能由当前执行人推进
            if (!lifecycle.requireControl(to)) {
                let assigned = false;
                try {
                    const [rows] = await db.query(
                        `SELECT 1 FROM event_assignments
                          WHERE event_id = ? AND user_id = ? AND is_active = 1
                         UNION ALL
                         SELECT 1 FROM users WHERE id = ? AND current_event_id = ? LIMIT 1`,
                        [eventId, Number(user.id) || 0, Number(user.id) || 0, eventId]);
                    assigned = rows.length > 0;
                } catch (_) {
                    const [rows] = await db.query(
                        'SELECT 1 FROM users WHERE id = ? AND current_event_id = ? LIMIT 1',
                        [Number(user.id) || 0, eventId]);
                    assigned = rows.length > 0;
                }
                if (!assigned) {
                    return res.status(403).json({ success: false, message: '只有当前执行人可以推进该事件状态' });
                }
            }

            await lifecycle.apply(db, {
                eventId, from, to,
                actorUserId: actor.id, actorUsername: actor.username,
                eventTitle: ev.title, reason, ...reqCtx(req)
            }, writeEventLog);

            if (to === 'accepted' && !ev.confirmed_at) {
                await db.query('UPDATE events SET confirmed_at = NOW(), confirmed_by = ? WHERE id = ?', [actor.username || null, eventId]);
            }
            if (to === 'completed') {
                await db.query('UPDATE users SET status = 1, current_event_id = NULL WHERE current_event_id = ?', [eventId]);
                try { await db.query('UPDATE users SET pending_event_id = NULL WHERE pending_event_id = ?', [eventId]); } catch (_) { /* ignore */ }
            }
            await broadcastDataUpdate();
            res.json({ success: true, lifecycle: lifecycle.describe(to) });
        } catch (err) { taskFail(res, err, '事件状态更新失败'); }
    });

    /** 调度大屏：查看队员勾选「调度可见」的资质 */
    app.get('/api/personnel/:userId/certs', permMiddleware('dispatch.view', '/rms/dispatch.html', '拒绝访问：没有调度台权限'), async (req, res) => {
        const userId = parseInt(req.params.userId, 10);
        if (!userId) return res.status(400).json({ success: false, message: '无效用户' });
        try {
            const [users] = await db.query(
                `SELECT u.id, u.username, u.member_id, v.name AS display_name, v.agency, v.agency_id, v.site_id, v.branch_id
                 FROM users u
                 LEFT JOIN members v ON v.id = u.member_id
                 WHERE u.id = ?
                 LIMIT 1`,
                [userId]
            );
            if (!users.length) {
                return res.status(404).json({ success: false, message: '未找到该人员' });
            }
            const u = users[0];
            const certUser = ensureUnifiedSession(req);
            if (!permissions.isSuperAdmin(certUser)) {
                const scope = permissions.allowedScopes(certUser, 'dispatch.view');
                let allowed = scope.all;
                if (!allowed) {
                    const agencyMap = await agencyScopeMap();
                    allowed = personInScope(scope, personOrgInfo(u, agencyMap));
                }
                if (!allowed) return res.status(403).json({ success: false, message: '无权查看该人员所属分局' });
            }
            const displayName = (u.display_name && String(u.display_name).trim()) || u.username || '未命名';
            if (!u.member_id) {
                return res.json({ success: true, display_name: displayName, certs: [] });
            }
            // 资质图片直链绑定一次性页面令牌
            const pageToken = viewToken.issue('rms:' + (req.sessionID || 'anon'));
            try {
                await certSchema.ensureCertColumns();
            } catch (err) {
                console.warn('[certs] 表结构准备失败:', err && err.message ? err.message : err);
            }

            const [internal] = await db.query(
                `SELECT id, cert_name, issue_date, expiry_date, image_url
                 FROM certs_internal
                 WHERE member_id = ? AND show_on_dispatch = 1
                 ORDER BY issue_date DESC`,
                [u.member_id]
            );
            const [external] = await db.query(
                `SELECT id, cert_name, issue_date, expiry_date, image_url
                 FROM certs_external
                 WHERE member_id = ? AND show_on_dispatch = 1
                 ORDER BY expiry_date DESC`,
                [u.member_id]
            );

            const certs = [
                ...internal.map((c) => ({
                    id: c.id,
                    type: 'internal',
                    label: '队内',
                    cert_name: c.cert_name,
                    issue_date: c.issue_date,
                    expiry_date: c.expiry_date,
                    image_url: c.image_url || null,
                    image_src: mediaToken.certUrl(c.image_url, pageToken)
                })),
                ...external.map((c) => ({
                    id: c.id,
                    type: 'external',
                    label: '通用',
                    cert_name: c.cert_name,
                    issue_date: c.issue_date,
                    expiry_date: c.expiry_date,
                    image_url: c.image_url || null,
                    image_src: mediaToken.certUrl(c.image_url, pageToken)
                }))
            ];

            res.json({ success: true, display_name: displayName, certs });
        } catch (err) {
            console.error(err);
            res.status(500).json({
                success: false,
                message: err.code === 'ER_BAD_FIELD_ERROR'
                    ? '缺少 show_on_dispatch 字段，请先执行 ALTER TABLE'
                    : '读取资质失败'
            });
        }
    });

    /** 人员视图中的设备摘要：统一使用设备档案 + 定位来源/新鲜度；人员位置与设备位置分开表达。 */
    function presentPersonDevice(state, binding, allowMqtt) {
        const projected = deviceState.projectForViewer(state, { allowDevice: true, allowMqttPosition: allowMqtt });
        if (!projected) return null;
        const pos = projected.position || {};
        const valid = !!pos.valid;
        const lastKnown = pos.last_latitude != null && pos.last_longitude != null ? {
            latitude: pos.last_latitude,
            longitude: pos.last_longitude,
            at: pos.last_at || null,
            source_label: pos.last_source_label || null
        } : null;
        const posState = pos.position_state || (valid ? 'realtime'
            : (pos.state === 'invalid' ? 'invalid' : (lastKnown ? 'last_known' : 'none')));
        const posStateLabel = pos.position_state_label || (
            posState === 'realtime' ? '实时定位'
                : posState === 'invalid' ? '定位异常'
                    : posState === 'last_known' ? '最后已知位置' : '无有效定位'
        );
        return {
            device_id: projected.device_no,
            device_no: projected.device_no,
            nickname: projected.nickname || projected.name || '',
            name: projected.name || projected.nickname || '',
            role: projected.role || '',
            icon_type: projected.icon_type || '',
            device_type: projected.device_type,
            device_type_label: projected.device_type_label,
            access_protocol: projected.access_protocol,
            access_protocol_label: projected.access_protocol_label,
            status: projected.status,
            enabled: projected.enabled,
            is_shared: projected.is_shared,
            branch_id: projected.branch_id,
            site_id: projected.site_id,
            agency_id: projected.agency_id,
            branch_name: projected.branch_name || '',
            site_name: projected.site_name || '',
            agency_name: projected.agency_name || '',
            health_state: projected.health_state,
            online: projected.online,
            online_state: projected.online_state,
            last_seen_at: projected.last_seen_at,
            last_position_at: projected.last_position_at,
            lat: projected.lat,
            lon: projected.lon,
            batt: projected.batt,
            capabilities: projected.capabilities,
            position: projected.position,
            position_source: pos.source_type || null,
            position_source_label: pos.source_label || null,
            position_at: valid ? (pos.at || null) : (pos.last_at || pos.at || null),
            position_fresh: valid,
            position_state: pos.state || 'none',
            position_state_label: posStateLabel,
            last_known_position: lastKnown,
            // 人员位置：仅在绑定设备有当前有效定位时才是实时位置；否则不冒充人员实时位置
            person_position: {
                state: posState,
                state_label: posStateLabel,
                is_realtime: valid && posState === 'realtime',
                latitude: valid && posState === 'realtime' ? projected.lat : null,
                longitude: valid && posState === 'realtime' ? projected.lon : null,
                at: valid && posState === 'realtime' ? (pos.at || null) : null,
                source: posState === 'realtime' ? (pos.source_type || null) : null,
                source_label: posState === 'realtime' ? (pos.source_label || null) : null,
                via_device_id: projected.device_no,
                note: valid && posState === 'realtime'
                    ? '人员实时位置来源于当前绑定设备的有效定位'
                    : '绑定设备没有有效实时定位，不使用历史位置冒充人员实时位置'
            },
            gb28181: projected.gb28181,
            alarm: projected.alarm,
            binding_id: binding ? binding.id : null,
            binding_valid: !!binding
        };
    }

    /**
     * 人员档案 + 账号 + 绑定设备只读汇总（三者独立，不强制一对一）。
     * 设备位置统一由 deviceState 计算：区分 MQTT 与 GB28181 来源，明确定位时间与新鲜度；
     * 设备在线状态只描述设备，不参与人员调度状态判断。
     */
    async function queryPersonnelRoster() {
        const [vols] = await db.query(
            `SELECT v.id, v.name, v.badge_number, v.agency, v.agency_id, v.site_id, v.branch_id, v.phone, v.status
               FROM members v WHERE v.status='active' ORDER BY v.name`
        );
        const [accounts] = await db.query(
            `SELECT u.id, u.username, u.role, u.status, u.member_id,
                    u.current_event_id, u.pending_event_id,
                    ce.title AS current_event_title, pe.title AS pending_event_title
               FROM users u
               LEFT JOIN events ce ON ce.id = u.current_event_id
               LEFT JOIN events pe ON pe.id = u.pending_event_id
              ORDER BY u.id ASC`
        );
        const rolesByUser = new Map();
        try {
            const [roleRows] = await db.query(
                `SELECT ur.user_id, r.id, r.name, r.status, ur.expires_at
                   FROM perm_user_roles ur
                   JOIN perm_roles r ON r.id = ur.role_id
                  ORDER BY r.id`
            );
            roleRows.forEach((r) => {
                const uid = Number(r.user_id);
                if (!rolesByUser.has(uid)) rolesByUser.set(uid, []);
                rolesByUser.get(uid).push({
                    id: Number(r.id),
                    name: r.name,
                    status: r.status,
                    expires_at: r.expires_at || null,
                    expired: !!(r.expires_at && new Date(r.expires_at).getTime() <= Date.now())
                });
            });
        } catch (err) {
            if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
        }

        let states = { byDeviceNo: new Map(), bindingByMember: new Map() };
        try {
            states = await deviceState.loadStates(db, { onlyBound: true });
        } catch (err) {
            console.warn('[rms] device state:', err && err.message ? err.message : err);
        }

        const accountByMember = new Map();
        accounts.forEach((u) => {
            if (!u.member_id) return;
            const vid = Number(u.member_id);
            if (!vid) return;
            const item = {
                id: u.id,
                username: u.username,
                role: u.role,
                roles: rolesByUser.get(Number(u.id)) || [],
                status: u.status == null ? null : Number(u.status),
                current_event_id: u.current_event_id == null ? null : Number(u.current_event_id),
                current_event_title: u.current_event_title || '',
                pending_event_id: u.pending_event_id == null ? null : Number(u.pending_event_id),
                pending_event_title: u.pending_event_title || ''
            };
            const prev = accountByMember.get(vid);
            if (!prev || (prev.role === 'member' && item.role !== 'member')) {
                accountByMember.set(vid, item);
            }
        });

        return vols.map((v) => {
            const vid = Number(v.id);
            const binding = states.bindingByMember.get(vid) || null;
            const state = binding ? (states.byDeviceNo.get(String(binding.device_id)) || null) : null;
            const row = {
                id: vid,
                name: v.name || '',
                badge_number: v.badge_number || '',
                agency: v.agency || '',
                agency_id: v.agency_id == null ? null : Number(v.agency_id),
                site_id: v.site_id == null ? null : Number(v.site_id),
                branch_id: v.branch_id == null ? null : Number(v.branch_id),
                phone: v.phone || '',
                active: String(v.status || '') === 'active',
                user: accountByMember.get(vid) || null,
                device: state ? presentPersonDevice(state, binding, true) : null
            };
            // 原始状态只在服务端做权限/范围过滤时使用，不进入 API 响应
            Object.defineProperty(row, '_deviceRaw', {
                value: state ? { state, binding } : null,
                enumerable: false
            });
            return row;
        });
    }

    /** 人员数据范围 + 绑定设备权限/组织隔离 */
    async function scopedPersonnel(user) {
        const list = await queryPersonnelRoster();
        if (!user) return [];
        let visible = list;
        if (!permissions.isSuperAdmin(user)) {
            const scope = permissions.allowedScopes(user, 'dispatch.view');
            if (!scope.all) {
                const agencyMap = await agencyScopeMap();
                visible = visible.filter((p) => personInScope(scope, personOrgInfo(p, agencyMap)));
            }
        }
        const canDevice = permissions.hasPermission(user, 'device.view');
        const canRtls = permissions.hasPermission(user, 'rtls.live.view');
        return visible.map((p) => {
            const raw = p._deviceRaw;
            const base = {
                id: p.id,
                name: p.name,
                badge_number: p.badge_number,
                agency: p.agency,
                agency_id: p.agency_id,
                site_id: p.site_id,
                branch_id: p.branch_id,
                phone: p.phone,
                active: p.active,
                user: p.user
            };
            if (!raw || !canDevice) return Object.assign(base, { device: null });
            const scopeDevice = Object.assign({}, raw.state, { branch_id: raw.state.effective_branch_id });
            if (!deviceScope.deviceInScope(user, 'device.view', scopeDevice, permissions)) {
                return Object.assign(base, { device: null });
            }
            return Object.assign(base, { device: presentPersonDevice(raw.state, raw.binding, canRtls) });
        });
    }

    /**
     * 调度地图设备图层：按 device.view 权限与组织范围返回 GPS 设备及其定位来源。
     * 坐标保持 WGS84，由前端统一转换为底图坐标。
     */
    app.get('/api/map/devices', permMiddleware('dispatch.view', '/rms/dispatch.html', '拒绝访问：没有调度台权限'), async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            if (!permissions.hasPermission(user, 'device.view')) {
                return res.json({ success: true, data: [], restricted: true });
            }
            const canRtlsLive = permissions.hasPermission(user, 'rtls.live.view');
            const states = await deviceState.loadStates(db, {});
            const memberIds = [];
            states.bindingByDevice.forEach((b) => {
                if (!b || b.subject_type !== 'member' || b.subject_id == null) return;
                const id = Number(b.subject_id);
                if (id && memberIds.indexOf(id) === -1) memberIds.push(id);
            });
            const personById = new Map();
            if (memberIds.length) {
                const [memberRows] = await db.query(
                    `SELECT id, name, agency, badge_number FROM members
                      WHERE id IN (${memberIds.map(() => '?').join(',')})`,
                    memberIds
                );
                (memberRows || []).forEach((m) => personById.set(Number(m.id), m));
            }
            const personFor = (binding) => {
                if (!binding || binding.subject_type !== 'member' || binding.subject_id == null) return null;
                const id = Number(binding.subject_id) || null;
                const m = personById.get(Number(binding.subject_id)) || {};
                return {
                    id,
                    name: m.name || String(binding.subject_label || '').split(/\s+/)[0] || '',
                    agency: m.agency || '',
                    badge_number: m.badge_number || ''
                };
            };
            const list = [];
            states.byDeviceNo.forEach((state) => {
                if (!state.enabled) return;
                if (state.device_type !== 'gps') return;
                const scopeDevice = Object.assign({}, state, { branch_id: state.effective_branch_id });
                if (!deviceScope.deviceInScope(user, 'device.view', scopeDevice, permissions)) return;
                const projected = deviceState.projectForViewer(state, {
                    allowDevice: true, allowMqttPosition: canRtlsLive
                });
                if (!projected) return;
                const pos = projected.position || {};
                const lat = pos.valid ? pos.latitude : (pos.last_latitude != null ? pos.last_latitude : null);
                const lon = pos.valid ? pos.longitude : (pos.last_longitude != null ? pos.last_longitude : null);
                const binding = states.bindingByDevice.get(state.device_no) || null;
                const lastUpdate = projected.last_update
                    || (projected.last_seen_at ? new Date(projected.last_seen_at).getTime() : null);
                list.push({
                    device_id: projected.device_no,
                    device_no: projected.device_no,
                    nickname: projected.nickname || projected.name || projected.device_no,
                    role: projected.role || 'default',
                    icon_type: projected.icon_type || '',
                    device_type: projected.device_type,
                    device_type_label: projected.device_type_label,
                    access_protocol: projected.access_protocol,
                    access_protocol_label: projected.access_protocol_label,
                    is_enabled: projected.enabled ? 1 : 0,
                    lat,
                    lon,
                    batt: projected.batt,
                    health_state: projected.health_state,
                    health_note: projected.health_note,
                    isOffline: !projected.online,
                    online: projected.online,
                    online_state: projected.online_state,
                    freshness: pos.state || 'none',
                    position_valid: !!pos.valid,
                    position: pos,
                    lastUpdate,
                    lastPositionAt: projected.last_position_at,
                    capabilities: projected.capabilities,
                    alarm: projected.alarm,
                    status_flags: [
                        projected.enabled ? 'enabled' : 'disabled',
                        projected.health_state === 'fault' ? 'fault' : '',
                        projected.online ? 'online' : 'offline',
                        pos.valid ? 'position_valid' : 'position_stale'
                    ].filter(Boolean),
                    binding: binding ? {
                        id: binding.id,
                        subject_type: binding.subject_type,
                        subject_id: binding.subject_id,
                        subject_label: binding.subject_label || '',
                        valid_from: binding.valid_from || null
                    } : null,
                    person: personFor(binding),
                    identity: {
                        id: projected.id,
                        device_no: projected.device_no,
                        device_type: projected.device_type,
                        status: projected.status
                    }
                });
            });
            res.json({ success: true, data: list });
        } catch (err) {
            console.error('[rms] map devices:', err);
            res.status(500).json({ success: false, message: '读取设备位置失败' });
        }
    });

    /** 调度台总览数据（用户 + 事件 + 指挥官），socket 广播与 HTTP 轮询共用 */
    async function buildDataPayload() {
        let users;
        try {
            [users] = await db.query(`
                SELECT u.id, u.username, u.role, u.status, u.current_event_id, u.pending_event_id, u.member_id,
                       e.title AS event_title,
                       pe.title AS pending_event_title,
                       v.name AS display_name,
                       IFNULL(v.agency, '') AS agency,
                       v.agency_id, v.site_id, v.branch_id
                FROM users u
                LEFT JOIN events e ON u.current_event_id = e.id
                LEFT JOIN events pe ON u.pending_event_id = pe.id
                LEFT JOIN members v ON v.id = u.member_id
                WHERE COALESCE(u.disabled, 0) = 0 AND (v.id IS NULL OR v.status = 'active')
            `);
        } catch (err) {
            if (err && err.code === 'ER_BAD_FIELD_ERROR') {
                [users] = await db.query(`
                    SELECT u.id, u.username, u.role, u.status, u.current_event_id,
                           e.title AS event_title,
                           v.name AS display_name
                    FROM users u
                    LEFT JOIN events e ON u.current_event_id = e.id
                    LEFT JOIN members v ON v.id = u.member_id
                `);
                users = users.map((u) => ({
                    ...u,
                    agency: '',
                    pending_event_id: null,
                    pending_event_title: null
                }));
            } else {
                throw err;
            }
        }
        const [eventRows] = await db.query(
            `SELECT e.*,
                    (SELECT COUNT(*) FROM event_assignments a
                      WHERE a.event_id = e.id AND a.is_active = 1
                        AND a.status IN ('offered','accepted','en_route','arrived')) AS active_responders
               FROM events e ORDER BY e.priority ASC, e.created_at DESC`
        );
        // 业务三态：待处理（尚未指派）/ 进行中（已有有效指派）/ 已结束（人工结束）
        const events = eventRows.map((e) => Object.assign({}, e, {
            business_status: (e.status === '已完成' || ['completed', 'closed'].indexOf(String(e.lifecycle)) !== -1)
                ? '已结束'
                : (Number(e.active_responders) > 0 ? '进行中' : '待处理')
        }));
        const commanderIds = await getCommanderIds();
        let commanders = [];
        if (commanderIds.length) {
            const profiles = await lookupPhonesByUserIds(db, commanderIds);
            const byId = new Map(profiles.map((p) => [p.userId, p]));
            commanders = commanderIds.map((id) => {
                const p = byId.get(id);
                return {
                    id,
                    display_name: p ? p.displayName : String(id),
                    has_phone: !!(p && p.phone)
                };
            });
        }
        const activity = await buildRecentActivity(ACTIVITY_LIMIT);
        return { users, events, commanders, activity };
    }

    /* ---------------- 实时动态：状态切换 / 指派 / 取消 / 事件生命周期 ---------------- */

    const ACTIVITY_LIMIT = 50;
    const ACTIVITY_KIND = {
        event_created: 'event',
        add_event: 'event',
        public_report: 'event',
        update_event: 'event',
        assign_event: 'assign',
        batch_assign_event: 'assign',
        unassign_event: 'unassign',
        accept_assign: 'status',
        reject_assign: 'status',
        complete_event: 'complete',
        reopen_event: 'reopen',
        change_status: 'status',
        arrive_scene: 'status',
        stop_responding: 'status',
        trigger_emergency: 'status',
        cancel_emergency: 'status'
    };

    /** 最近动态：事件日志 + 人员状态日志合并，带组织维度供按权限过滤 */
    async function buildRecentActivity(limit) {
        const cap = Math.max(1, Math.min(200, parseInt(limit, 10) || ACTIVITY_LIMIT));
        // 同一动作可能同时写入两类日志（如到达现场），只取状态日志，避免动态重复
        const eventActions = ['add_event', 'public_report', 'update_event', 'assign_event',
            'batch_assign_event', 'unassign_event', 'complete_event', 'reopen_event', 'reject_assign'];
        const statusActions = ['change_status', 'arrive_scene', 'stop_responding', 'accept_assign',
            'trigger_emergency', 'cancel_emergency'];
        const sql = (table, actions) => `
            SELECT l.id, l.action, l.summary, l.event_id, l.target_user_id, l.created_at,
                   e.branch_id, e.site_id, e.agency_id, v.agency AS target_agency,
                   v.agency_id AS target_agency_id, v.site_id AS target_site_id,
                   v.branch_id AS target_branch_id
              FROM ${table} l
              LEFT JOIN events e ON e.id = l.event_id
              LEFT JOIN users u ON u.id = l.target_user_id
              LEFT JOIN members v ON v.id = u.member_id
             WHERE l.action IN (${actions.map(() => '?').join(',')})
             ORDER BY l.id DESC LIMIT ?`;
        try {
            const [[eventRows], [statusRows]] = await Promise.all([
                db.query(sql('rms_event_logs', eventActions), [...eventActions, cap]),
                db.query(sql('rms_status_logs', statusActions), [...statusActions, cap])
            ]);
            const items = [];
            const push = (rows, prefix) => (rows || []).forEach((r) => {
                items.push({
                    id: prefix + Number(r.id),
                    kind: ACTIVITY_KIND[r.action] || 'system',
                    text: String(r.summary || ''),
                    at: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
                    eventId: r.event_id != null ? Number(r.event_id) : null,
                    userId: r.target_user_id != null ? Number(r.target_user_id) : null,
                    branchId: r.branch_id != null ? Number(r.branch_id) : null,
                    siteId: r.site_id != null ? Number(r.site_id) : null,
                    agencyId: r.agency_id != null ? Number(r.agency_id) : null,
                    agency: String(r.target_agency || ''),
                    personAgencyId: r.target_agency_id != null ? Number(r.target_agency_id) : null,
                    personSiteId: r.target_site_id != null ? Number(r.target_site_id) : null,
                    personBranchId: r.target_branch_id != null ? Number(r.target_branch_id) : null
                });
            });
            push(eventRows, 'e');
            push(statusRows, 's');
            items.sort((a, b) => (a.at < b.at ? 1 : (a.at > b.at ? -1 : 0)));
            return items.slice(0, cap);
        } catch (err) {
            console.warn('读取实时动态失败:', err && err.message ? err.message : err);
            return [];
        }
    }

    /** 只把客户端需要的字段发出去，组织维度仅用于服务端过滤 */
    function publicActivity(items) {
        return (items || []).map((a) => ({
            id: a.id,
            kind: a.kind,
            text: a.text,
            at: a.at,
            eventId: a.eventId != null ? a.eventId : null,
            userId: a.userId != null ? a.userId : null
        }));
    }

    /** 动态按组织授权过滤：事件与人员统一看 dispatch.view */
    function scopeActivity(user, items, agencyMap) {
        if (!user || permissions.isSuperAdmin(user)) return publicActivity(items);
        const selfId = Number(user.id);
        const eventScope = permissions.allowedScopesFor(user, ['dispatch.view', 'display.view']);
        const peopleScope = permissions.allowedScopes(user, 'dispatch.view');
        return publicActivity((items || []).filter((a) => {
            if (a.eventId && !eventScope.all) {
                if (!permissions.scopeAllows(eventScope,
                    Number(a.branchId), Number(a.siteId) || 0, Number(a.agencyId))) return false;
            }
            if (a.userId && Number(a.userId) !== selfId && !peopleScope.all) {
                const info = a.personAgencyId
                    ? (agencyScopeCache.byId.get(Number(a.personAgencyId))
                        || {
                            agencyId: Number(a.personAgencyId),
                            siteId: Number(a.personSiteId) || 0,
                            branchId: Number(a.personBranchId) || 0
                        })
                    : (a.personBranchId
                        ? {
                            agencyId: 0,
                            siteId: Number(a.personSiteId) || 0,
                            branchId: Number(a.personBranchId)
                        }
                        : agencyMap.get(String(a.agency || '').trim()));
                if (!personInScope(peopleScope, info)) return false;
            }
            return true;
        }));
    }

    /** 仅推送动态：日志写入后调用，保证状态切换等事件即时出现在各调度台 */
    async function broadcastActivityUpdate() {
        if (!io) return;
        try {
            const items = await buildRecentActivity(ACTIVITY_LIMIT);
            const agencyMap = await agencyScopeMap();
            const sockets = await io.fetchSockets();
            for (const s of sockets) {
                const user = ensureUnifiedSession(s.request);
                if (!user) continue;
                s.emit('activity_updated', scopeActivity(user, items, agencyMap));
            }
        } catch (err) {
            console.warn('广播实时动态失败:', err && err.message ? err.message : err);
        }
    }

    /* ---------------- 站内通知：写入 + 逐人推送 ---------------- */

    /** 跳转地址按接收人权限与通知类型计算：需要本人在终端处理的派发/呼叫，直接去响应终端 */
    const TERMINAL_NOTICE_KINDS = ['assign', 'unassign', 'unicast', 'broadcast'];
    function notificationHref(user, payload) {
        const p = payload || {};
        const kind = String(p.kind || '');
        // 需要本人在终端处理的派发/呼叫优先进入响应终端（此前明确的交互要求）
        if (TERMINAL_NOTICE_KINDS.indexOf(kind) !== -1
            && permissions.hasPermission(user, 'dispatch.terminal.use')) {
            return '/rms/index.html';
        }
        // 设备告警 → 设备管理模块告警页；WBGT → 既有 WBGT 风险业务页（均按权限）
        if (p.refType === 'device_alarm' && p.refId && user && permissions.hasPermission(user, 'device.view')) {
            return '/device/alarms.html?id=' + Number(p.refId);
        }
        if (p.refType === 'wbgt' && user && permissions.hasPermission(user, 'wbgt.view')) {
            return '/wbgt/';
        }
        // 其它类别以统一 detail_action 为准，落地时重新校验登录与业务权限
        const da = p.detailAction || null;
        const target = da && da.target ? String(da.target) : '';
        if (target === 'event' && user && permissions.hasPermission(user, 'dispatch.view')) {
            return da.id ? '/rms/event/detail/' + Number(da.id) : '';
        }
        if (target === 'device_alarm' && da.id && user && permissions.hasPermission(user, 'device.view')) {
            return '/device/alarms.html?id=' + Number(da.id);
        }
        if (target === 'wbgt' && user && permissions.hasPermission(user, 'wbgt.view')) {
            return '/wbgt/';
        }
        if (target === 'message' && user && permissions.hasPermission(user, 'dispatch.terminal.use')) {
            return '/rms/index.html';
        }
        if (target === 'emergency' && user && permissions.hasPermission(user, 'dispatch.view')) {
            return '/rms/dispatch.html';
        }
        // 紧急呼救不一定关联事件，直接进调度台
        if ((kind === 'emergency' || kind === 'emergency_cancel') && permissions.hasPermission(user, 'dispatch.view')) {
            return '/rms/dispatch.html';
        }
        // 历史通知没有 detail_action 时按原逻辑回退
        if (!user || !permissions.hasPermission(user, 'dispatch.view')) return '';
        if (p.eventId) return '/rms/event/detail/' + Number(p.eventId);
        if (p.refType === 'personnel' && p.refId) return '/rms/personnel/detail/' + Number(p.refId);
        return '';
    }

    function notificationItem(id, user, payload) {
        return {
            id: Number(id),
            kind: payload.kind,
            level: payload.level || 'info',
            category: payload.category || '',
            categoryLabel: notifyMessage.categoryLabelOfKind(payload.kind),
            title: payload.title,
            message: payload.message || '',
            eventId: payload.eventId == null ? null : Number(payload.eventId),
            href: notificationHref(user, payload),
            read: false,
            at: new Date().toISOString()
        };
    }

    /* ---- 统一通知核心（P2）：默认 unified，显式设为 legacy 时完全走原逻辑 ---- */
    const STATION_EVENT_MAP = {
        event: { key: 'dispatch.event.created', permission: 'dispatch.view' },
        update: { key: 'dispatch.event.updated', permission: 'dispatch.view' },
        complete: { key: 'dispatch.event.completed', permission: 'dispatch.view' },
        reopen: { key: 'dispatch.event.reopened', permission: 'dispatch.view' },
        assign: { key: 'dispatch.assignment.offered', permission: 'dispatch.terminal.use' },
        unassign: { key: 'dispatch.assignment.cancelled', permission: 'dispatch.terminal.use' },
        accept: { key: 'dispatch.assignment.accepted', permission: 'dispatch.terminal.use' },
        reject: { key: 'dispatch.assignment.declined', permission: 'dispatch.terminal.use' },
        arrival: { key: 'dispatch.assignment.arrived', permission: 'dispatch.terminal.use' },
        emergency: { key: 'dispatch.emergency.triggered', permission: 'dispatch.view' },
        emergency_cancel: { key: 'dispatch.emergency.cancelled', permission: 'dispatch.view' },
        unicast: { key: 'dispatch.message.unicast', permission: 'dispatch.terminal.use' },
        broadcast: { key: 'dispatch.message.broadcast', permission: 'dispatch.terminal.use' }
    };
    let legacyNotifySeq = 0;
    let unifiedNotifier = null;
    let unifiedFlagCache = { at: 0, value: false };

    async function unifiedNotifyEnabled() {
        if (Date.now() - unifiedFlagCache.at < 30000) return unifiedFlagCache.value;
        let value = false;
        try {
            const settings = await loadSettings();
            const rms = (settings && settings.rms) || {};
            value = String(rms.notification_engine || 'unified') === 'unified';
        } catch (_) { /* 读取失败按 legacy 处理 */ }
        unifiedFlagCache = { at: Date.now(), value };
        return value;
    }

    function getUnifiedNotifier() {
        if (unifiedNotifier) return unifiedNotifier;
        const { createNotifier } = require('../_shared/notify');
        const { createInternalAdapter } = require('../_shared/notify/adapters/internal');
        const { createWecomAdapter } = require('../_shared/notify/adapters/wecom');
        const { createWebhookAdapter } = require('../_shared/notify/adapters/webhook');
        const { createSmtpAdapter } = require('../_shared/notify/adapters/smtp');
        const channelConfig = async () => {
            const settings = await loadSettings();
            return (settings && settings.rms) || {};
        };
        unifiedNotifier = createNotifier({
            db,
            adapters: {
                internal: createInternalAdapter({
                    db,
                    notificationStore,
                    io,
                    hrefFor: (userId, ctx) => notificationHref(
                        { id: Number(userId) },
                        {
                            eventId: ctx.eventId,
                            refType: ctx.refType,
                            refId: ctx.refId,
                            detailAction: ctx.detailAction,
                            kind: (ctx.message && ctx.message.kind) || ''
                        }
                    )
                }),
                wecom: createWecomAdapter({
                    db,
                    lookupPhone: lookupPhoneByUserId,
                    sendText: (text, phones) => sendTextToAll(text, __dirname, { mentionMobiles: phones })
                }),
                webhook: createWebhookAdapter({
                    getConfig: async () => {
                        const rms = await channelConfig();
                        return { url: rms.webhook_url, secret: rms.webhook_secret };
                    }
                }),
                smtp: createSmtpAdapter({
                    getConfig: async () => {
                        const rms = await channelConfig();
                        return {
                            host: rms.smtp_host, port: rms.smtp_port, secure: rms.smtp_secure,
                            user: rms.smtp_user, password: rms.smtp_password, from: rms.smtp_from
                        };
                    }
                })
            },
            logger: console
        });
        return unifiedNotifier;
    }

    /** 事件行 → 统一消息标准字段（事件编号 / 类型 / 地点 / 标题），缺失的字段由消息层自动隐藏 */
    function eventFields(row) {
        if (!row) return {};
        return {
            eventNo: row.event_no || '',
            reportType: parseReportType(row.description || ''),
            location: row.location_label || row.title || '',
            eventTitle: row.title || ''
        };
    }

    /** 给指定用户写通知并推送；已读状态在服务端，历史已读不会再次弹出 */
    async function notifyUsers(recipients, payload) {
        const list = (recipients || []).filter((u) => u && Number(u.id));
        const meta = STATION_EVENT_MAP[payload.kind];
        if (!meta) {
            // 未登记的通知类型直接拒绝，不再用通用兜底动作绕过消息模型校验
            console.error('[notify] 未登记的通知类型，已拒绝投递:', payload.kind,
                'eventId=' + (payload.eventId == null ? '-' : payload.eventId));
            return;
        }
        // 紧急报警即使暂无可派发对象也要留审计记录，不能静默丢弃
        if (!list.length) {
            if (payload.kind !== 'emergency') return;
            console.error('[notify] 紧急报警没有可用接收人，已记录待处理:',
                'eventId=' + (payload.eventId == null ? '-' : payload.eventId));
        }
        const fields = payload.fields || {};
        const eventId = payload.eventId == null ? null : Number(payload.eventId);
        const inputPayload = Object.assign({ message: payload.message || '', detail: payload.detail }, fields);
        // 统一消息模型：标题/类别/等级按标准动作集中生成，业务只提供字段
        const std = notifyMessage.build({
            eventKey: meta.key,
            module: 'dispatch',
            summary: payload.title || payload.message || '通知',
            payload: inputPayload,
            subjectId: eventId,
            level: payload.level || undefined,
            occurredAt: new Date(),
            dedupeKey: payload.dedupeKey || ''
        });
        const view = std.ok
            ? { title: std.message.title, message: std.message.body, level: std.message.level }
            : { title: payload.title, message: payload.message || '', level: payload.level || 'info' };
        // 站内展示分组沿用旧语义（按 kind 映射），不使用消息模型的类别，避免新旧通知语义混用
        view.category = notifyMessage.displayCategory(payload.kind);
        if (await unifiedNotifyEnabled()) {
            const ids = list.map((u) => Number(u.id)).filter((id) => id > 0);
            legacyNotifySeq += 1;
            const dedupeKey = payload.dedupeKey
                || ('legacy:' + String(payload.kind || 'system') + ':' + Number(eventId || 0) + ':' + ids.join(',') + ':' + legacyNotifySeq);
            // 业务等级 → 规则严重级：error 视为 critical（高优事件不被低阈值规则漏掉）
            const severity = payload.kind === 'emergency' || view.level === 'error' ? 'critical'
                : (view.level === 'warning' ? 'warning' : 'info');
            await getUnifiedNotifier().publish({
                eventKey: meta.key,
                module: 'dispatch',
                summary: payload.title || payload.message || '通知',
                severity,
                level: view.level,
                internalOnly: !!payload.internalOnly,
                targetUserIds: ids,
                permissionCode: meta.permission,
                // ids 已由 dispatchAudience/userPermitted 按组织范围与权限筛过
                skipScope: true,
                dedupeKey,
                subjectType: eventId ? 'event' : '',
                subjectId: eventId,
                payload: inputPayload
            }, {});
            return;
        }
        const rows = list.map((u) => ({
            userId: Number(u.id),
            kind: payload.kind,
            level: view.level,
            category: view.category,
            title: view.title,
            message: view.message,
            eventId,
            refType: payload.refType || null,
            refId: payload.refId == null ? null : Number(payload.refId),
            dedupeKey: payload.dedupeKey || null,
            actorUserId: payload.actorUserId == null ? null : Number(payload.actorUserId)
        }));
        const created = await notificationStore.create(db, rows);
        for (const item of created) {
            if (!item.inserted) continue;
            const user = list.find((u) => Number(u.id) === item.userId) || { id: item.userId };
            if (io) io.to('user:' + item.userId).emit('notification', notificationItem(item.id, user, Object.assign({}, payload, view)));
            try {
                const unread = await notificationStore.unreadCount(db, item.userId);
                if (io) io.to('user:' + item.userId).emit('notification_unread', { unread });
            } catch (_) { /* ignore */ }
        }
    }

    /** 调度台受众：有 dispatch.view 且事件/人员在其组织授权范围内的人 */
    async function dispatchAudience(opts) {
        const o = opts || {};
        const [rows] = await db.query(`
            SELECT u.id, u.role, IFNULL(v.agency, '') AS agency
              FROM users u
              LEFT JOIN members v ON v.id = u.member_id
             WHERE COALESCE(u.disabled, 0) = 0 AND (v.id IS NULL OR v.status = 'active')
        `);
        const excludeId = Number(o.excludeUserId) || 0;
        let event = null;
        if (o.eventId) {
            const [ev] = await db.query('SELECT branch_id, site_id, agency_id FROM events WHERE id = ? LIMIT 1', [Number(o.eventId)]);
            event = ev[0] || null;
        }
        let personAgency = '';
        let personOrg = null;
        const agencyMap = await agencyScopeMap();
        if (!o.eventId && o.personUserId) {
            const [pr] = await db.query(
                `SELECT IFNULL(v.agency, '') AS agency, v.agency_id, v.site_id, v.branch_id FROM users u
                   LEFT JOIN members v ON v.id = u.member_id WHERE u.id = ? LIMIT 1`,
                [Number(o.personUserId)]
            );
            personAgency = pr[0] ? String(pr[0].agency || '') : '';
            personOrg = pr[0] ? personOrgInfo(pr[0], agencyMap) : null;
        }
        return rows.filter((u) => {
            if (excludeId && Number(u.id) === excludeId) return false;
            if (!permissions.hasPermission(u, 'dispatch.view')) return false;
            if (permissions.isSuperAdmin(u)) return true;
            if (o.eventId) {
                const scope = permissions.allowedScopes(u, 'dispatch.view');
                if (scope.all) return true;
                if (!event) return false;
                return permissions.scopeAllows(scope, event.branch_id, event.site_id, event.agency_id);
            }
            if (o.personUserId) {
                const scope = permissions.allowedScopes(u, 'dispatch.view');
                if (scope.all) return true;
                return personInScope(scope, personOrg);
            }
            return true;
        }).map((u) => ({ id: Number(u.id), role: u.role }));
    }

    /** 只向对目标事件有 dispatch.view 且处于授权组织范围的在线账号发送提醒。 */
    async function emitDispatchAlert(eventName, payload, opts) {
        if (!io) return 0;
        const recipients = await dispatchAudience(opts || {});
        for (const item of recipients) {
            io.to('user:' + item.id).emit(eventName, payload);
        }
        return recipients.length;
    }

    /** 紧急报警终端与短信接收人：限定在报警人员最具体的组织节点内。 */
    async function emergencyRecipients(userId) {
        const org = await logUserOrg(db, userId);
        const [rows] = await db.query(
            `SELECT u.id, u.username, IFNULL(NULLIF(TRIM(v.name), ''), u.username) AS display_name,
                    COALESCE(v.branch_id,s.branch_id) AS branch_id,
                    COALESCE(v.site_id,a.site_id) AS site_id,
                    COALESCE(v.agency_id,0) AS agency_id
               FROM users u
               LEFT JOIN members v ON v.id = u.member_id
               LEFT JOIN agencies a ON a.id = v.agency_id
               LEFT JOIN sites s ON s.id = COALESCE(v.site_id, a.site_id)
              WHERE COALESCE(u.disabled,0)=0
                AND (u.status IS NULL OR u.status <> 6)`,
            []
        );
        if (!org.branchId) {
            return { org, users: rows.filter((row) => Number(row.id) === Number(userId)) };
        }
        const users = rows.filter((row) => {
            const x = {
                branchId: Number(row.branch_id) || 0,
                siteId: Number(row.site_id) || 0,
                agencyId: Number(row.agency_id) || 0
            };
            if (x.branchId !== org.branchId) return false;
            if (org.agencyId) return x.agencyId === org.agencyId;
            if (org.siteId) return x.siteId === org.siteId;
            return true;
        });
        return { org, users };
    }

    async function broadcastDataUpdate() {
        if (!io) return;
        try {
            const payload = await buildDataPayload();
            const sockets = await io.fetchSockets();
            for (const s of sockets) {
                const user = ensureUnifiedSession(s.request);
                s.emit('data_updated', await scopedPayload(user, payload));
            }
        } catch (err) {
            console.error('广播更新失败:', err);
        }
    }

    // HTTP 兜底：WebSocket 被代理拦截或断线时，调度台仍能轮询到最新事件
    app.get('/api/overview', permMiddleware('dispatch.view', '/rms/dispatch.html', '拒绝访问：没有调度台权限'), async (req, res) => {
        try {
            const user = ensureUnifiedSession(req);
            const payload = await scopedPayload(user, await buildDataPayload());
            res.json({
                success: true,
                users: payload.users,
                events: payload.events,
                commanders: payload.commanders,
                activity: payload.activity || []
            });
        } catch (err) {
            console.error('读取调度总览失败:', err);
            res.status(500).json({ success: false, message: '读取调度总览失败' });
        }
    });

    /* ---------------- 站内通知接口（本人可见，任何登录用户） ---------------- */

    app.get('/api/notifications', async (req, res) => {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        try {
            const rows = await notificationStore.listForUser(db, user.id, { limit: req.query.limit });
            const unread = await notificationStore.unreadCount(db, user.id);
            res.json({
                success: true,
                unread,
                items: rows.map((n) => ({
                    id: Number(n.id),
                    kind: n.kind,
                    level: n.level,
                    category: n.category,
                    categoryLabel: notifyMessage.categoryLabelOfKind(n.kind),
                    title: n.title,
                    message: n.message,
                    eventId: n.event_id == null ? null : Number(n.event_id),
                    href: notificationHref(user, {
                        kind: n.kind,
                        eventId: n.event_id,
                        refType: n.ref_type,
                        refId: n.ref_id
                    }),
                    read: !!n.read_at,
                    at: n.created_at ? new Date(n.created_at).toISOString() : new Date().toISOString()
                }))
            });
        } catch (err) {
            console.error('读取通知失败:', err);
            res.status(500).json({ success: false, message: '读取通知失败' });
        }
    });

    app.post('/api/notifications/read', async (req, res) => {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        try {
            await notificationStore.markRead(db, user.id, (req.body && req.body.ids) || []);
            res.json({ success: true, unread: await notificationStore.unreadCount(db, user.id) });
        } catch (err) {
            console.error('标记通知已读失败:', err);
            res.status(500).json({ success: false, message: '标记已读失败' });
        }
    });

    app.post('/api/notifications/read-all', async (req, res) => {
        const user = ensureUnifiedSession(req);
        if (!user) return res.status(401).json({ success: false, message: '未登录' });
        try {
            await notificationStore.markAllRead(db, user.id);
            res.json({ success: true, unread: 0 });
        } catch (err) {
            console.error('全部已读失败:', err);
            res.status(500).json({ success: false, message: '全部已读失败' });
        }
    });

    /**
     * 人员档案总览：人员（含无账号）、账号、定位设备、当前任务分开返回，
     * 前端不得用 GPS 在线状态推断人员调度状态。
     */
    app.get('/api/personnel', permMiddleware('dispatch.view', '/rms/dispatch.html', '拒绝访问：没有调度台权限'), async (req, res) => {
        const user = ensureUnifiedSession(req);
        try {
            const personnel = await scopedPersonnel(user);
            const counts = {
                total: personnel.length,
                with_account: personnel.filter((p) => p.user).length,
                with_device: personnel.filter((p) => p.device).length,
                online_devices: personnel.filter((p) => p.device && p.device.online).length
            };
            res.json({ success: true, personnel, counts, generated_at: new Date().toISOString() });
        } catch (err) {
            console.error('读取人员档案失败:', err);
            res.status(500).json({ success: false, message: '读取人员档案失败' });
        }
    });

    app.get('/api/personnel/:id', permMiddleware('dispatch.view', '/rms/dispatch.html', '拒绝访问：没有调度台权限'), async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: '人员编号无效' });
        const user = ensureUnifiedSession(req);
        try {
            const personnel = await scopedPersonnel(user);
            const item = personnel.find((p) => Number(p.id) === id);
            if (!item) return res.status(404).json({ success: false, message: '人员不存在或不在可见范围内' });
            res.json({ success: true, personnel: item });
        } catch (err) {
            console.error('读取人员档案失败:', err);
            res.status(500).json({ success: false, message: '读取人员档案失败' });
        }
    });

    /** 人员历史轨迹：仅当具备 rtls.history.view 且绑定设备在轨迹权限组织范围内时返回 */
    async function deviceTrackAllowed(user, deviceNo) {
        const scope = permissions.allowedScopes(user, 'rtls.history.view');
        if (permissions.isSuperAdmin(user) || (scope && scope.all)) return true;
        let device = null;
        try {
            const [rows] = await db.query(
                `SELECT d.branch_id, d.site_id, d.agency_id, d.is_shared, c.branch_id AS config_branch_id
                   FROM devices d LEFT JOIN device_config c ON c.device_id = d.device_no
                  WHERE d.device_no=? LIMIT 1`,
                [String(deviceNo)]
            );
            if (rows.length) {
                device = rows[0];
                if (device.branch_id == null && device.config_branch_id != null) device.branch_id = device.config_branch_id;
            } else {
                const [conf] = await db.query('SELECT branch_id FROM device_config WHERE device_id=? LIMIT 1', [String(deviceNo)]);
                if (conf.length) device = { branch_id: conf[0].branch_id };
            }
        } catch (err) {
            if (err && err.code === 'ER_BAD_FIELD_ERROR') {
                const [rows] = await db.query(
                    'SELECT branch_id FROM devices WHERE device_no=? LIMIT 1', [String(deviceNo)]);
                if (rows.length) device = rows[0];
            } else if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
                throw err;
            }
        }
        if (!device) return false;
        if (Number(device.is_shared) === 1) return true;
        return permissions.hasPermissionIn(
            user, 'rtls.history.view',
            Number(device.branch_id) || 0,
            Number(device.agency_id) || 0,
            Number(device.site_id) || 0
        );
    }

    app.get('/api/personnel/:id/track', permMiddleware('dispatch.view', '/rms/dispatch.html', '拒绝访问：没有调度台权限'), async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: '人员编号无效' });
        const user = ensureUnifiedSession(req);
        try {
            if (!permissions.hasPermission(user, 'rtls.history.view')) {
                return res.status(403).json({ success: false, message: '缺少历史轨迹查询权限（rtls.history.view）' });
            }
            const personnel = await scopedPersonnel(user);
            if (!personnel.some((p) => Number(p.id) === id)) {
                return res.status(404).json({ success: false, message: '人员不存在或不在可见范围内' });
            }
            const result = await positionsQuery.personTracks(db, {
                memberId: id,
                from: req.query.from || null,
                to: req.query.to || null,
                source: req.query.source || req.query.positioning_source || null,
                max_points: req.query.max_points
            });
            const allowedTracks = [];
            let restricted = 0;
            for (const track of result.tracks) {
                if (await deviceTrackAllowed(user, track.device_id)) allowedTracks.push(track);
                else restricted += 1;
            }
            result.tracks = allowedTracks;
            result.total_points = allowedTracks.reduce((n, t) => n + (t.points || []).length, 0);
            result.restricted_tracks = restricted;
            try {
                await deviceAudit.writeAudit(db, {
                    deviceNo: ('member:' + id).slice(0, 100),
                    action: 'track.person.query',
                    actor: { id: user.id || null, username: user.username || '' },
                    after: {
                        member_id: id,
                        from: result.window.from,
                        to: result.window.to,
                        source: result.source || '',
                        tracks: result.tracks.length,
                        total_points: result.total_points,
                        restricted_tracks: restricted
                    },
                    ctx: { ip: clientIp(req), device: 'web', userAgent: (req.headers && req.headers['user-agent']) || '' }
                });
            } catch (auditErr) {
                console.warn('[rms] personnel track audit:', auditErr && auditErr.message ? auditErr.message : auditErr);
            }
            res.json(Object.assign({ success: true }, result));
        } catch (err) {
            if (err && err.expose) return res.status(400).json({ success: false, message: err.message });
            console.error('读取人员历史轨迹失败:', err);
            res.status(500).json({ success: false, message: '读取人员历史轨迹失败' });
        }
    });

    if (io) {
        io.on('connection', async (socket) => {
            const sessionUser = ensureUnifiedSession(socket.request);
            if (!sessionUser) {
                socket.emit('auth_error', { message: '未登录' });
                socket.disconnect(true);
                return;
            }
            // 握手即查库：禁用账号不允许建立连接（会话未及时销毁时也不能绕过）
            let connectedVersion = 0;
            try {
                const [rows] = await db.query('SELECT token_version, disabled FROM users WHERE id=? LIMIT 1', [sessionUser.id]);
                const row = rows[0];
                if (!row || Number(row.disabled) === 1) {
                    socket.emit('auth_error', { message: '账号或成员状态已失效，请重新登录' });
                    socket.disconnect(true);
                    return;
                }
                connectedVersion = Number(row.token_version || 0);
            } catch (_) {
                socket.emit('auth_error', { message: '认证校验失败，请重新登录' });
                socket.disconnect(true);
                return;
            }
            socket.data.user = sessionUser;
            socket.data.tokenVersion = connectedVersion;
            if (sessionUser.id) {
                socket.join('user:' + sessionUser.id);
            }
            console.log('[socket] 已连接', socket.id, '用户=' + (sessionUser.username || ''), 'clients=' + io.engine.clientsCount);
            // 兜底轮询（主路径为服务端失效事件主动断开）：会话失效、token_version 变化或账号禁用
            const versionTimer = setInterval(async () => {
                try {
                    // 登出/会话过期不会改动 token_version，必须直接检查会话存储
                    const alive = await authCore.sessionAlive(socket.request);
                    if (!alive) {
                        socket.emit('auth_error', { message: '会话已失效，请重新登录' });
                        return socket.disconnect(true);
                    }
                    const current = ensureUnifiedSession(socket.request);
                    if (!current) return socket.disconnect(true);
                    const [rows] = await db.query('SELECT token_version, disabled FROM users WHERE id=? LIMIT 1', [current.id]);
                    const row = rows[0];
                    if (!row || Number(row.disabled) === 1
                        || Number(row.token_version || 0) !== Number(socket.data.tokenVersion || 0)) {
                        socket.emit('auth_error', { message: '权限或账号状态已变化，请重新登录' });
                        socket.disconnect(true);
                    }
                } catch (_) { /* 查询失败时保持连接，等待下次检查 */ }
            }, 30000);
            if (versionTimer.unref) versionTimer.unref();
            socket.on('disconnect', (reason) => {
                clearInterval(versionTimer);
                console.log('[socket] 已断开', socket.id, '原因=' + reason, 'clients=' + io.engine.clientsCount);
            });
            broadcastDataUpdate();
            // 连接即下发本人可见数据：不依赖全局广播时序，终端首屏不会空白
            buildDataPayload()
                .then((payload) => scopedPayload(sessionUser, payload))
                .then((data) => socket.emit('data_updated', data))
                .catch((err) => console.warn('[socket] 初始数据下发失败:', err && err.message ? err.message : err));

            function currentUser() {
                return ensureUnifiedSession(socket.request);
            }

            function requireLogin() {
                const user = currentUser();
                return user || null;
            }

            /** 按具体权限码校验（返回用户或 null） */
            function requirePermCode(code) {
                const user = requireLogin();
                return user && permissions.hasPermission(user, code) ? user : null;
            }

            /** 本人，或在授权范围内拥有指定操作权限 */
            function canActOnUser(targetUserId, code) {
                const user = requireLogin();
                if (!user) return null;
                if (code && permissions.hasPermission(user, code)) return user;
                if (Number(user.id) === Number(targetUserId)) {
                    // 成员响应面板独立授权：本人操作只需 terminal.use，不要求调度台权限
                    if (permissions.hasPermission(user, 'dispatch.terminal.use')) return user;
                }
                return null;
            }

            socket.on('change_status', async (data) => {
                const payload = data || {};
                const { userId } = payload;
                const statusNum = parseInt(payload.status, 10);
                if (!ALLOWED_STATUS.has(statusNum)) return;
                let eventId = payload.eventId != null ? parseInt(payload.eventId, 10) : null;
                if (eventId && Number.isNaN(eventId)) eventId = null;
                if (!canActOnUser(userId, 'dispatch.personnel.dispatch')) return;
                const statusActor = currentUser();
                const isSelfStatus = Number(userId) === Number(statusActor && statusActor.id);
                if (!isSelfStatus && !(await userPermitted(statusActor, userId, 'dispatch.personnel.dispatch'))) return;
                if (eventId) {
                    const allowed = isSelfStatus
                        ? await selfEventAllowed(userId, eventId)
                        : await eventPermitted(statusActor, eventId, 'dispatch.personnel.dispatch');
                    if (!allowed) return;
                }
                try {
                    const [cur] = await db.query(
                        'SELECT status, current_event_id, pending_event_id, member_id FROM users WHERE id = ?',
                        [userId]
                    );
                    if (cur[0] && Number(cur[0].status) === 5 && statusNum !== 5) {
                        return;
                    }
                    const fromStatus = cur[0] ? Number(cur[0].status) : null;
                    const boundEventId = cur[0] && cur[0].current_event_id
                        ? Number(cur[0].current_event_id)
                        : null;
                    const logEventId = eventId || boundEventId || null;

                    if (eventId) {
                        await db.query(
                            'UPDATE users SET status = ?, current_event_id = ?, pending_event_id = NULL WHERE id = ?',
                            [statusNum, eventId, userId]
                        );
                        await db.query(
                            'UPDATE events SET responder_id = ? WHERE id = ?',
                            [userId, eventId]
                        );
                    } else {
                        await db.query('UPDATE users SET status = ? WHERE id = ?', [statusNum, userId]);
                    }
                    await broadcastDataUpdate();

                    let eventTitle = null;
                    let eventRow = null;
                    if (logEventId) {
                        const [events] = await db.query(
                            'SELECT title, event_no, description, location_label FROM events WHERE id = ?',
                            [logEventId]
                        );
                        eventRow = events[0] || null;
                        eventTitle = eventRow?.title || null;
                    }

                    const actor = actorFromSocket(socket);
                    // 动态/日志按人员姓名展示，避免出现拼音账号名
                    const [nameRows] = await db.query(
                        `SELECT IFNULL(NULLIF(TRIM(v.name), ''), u.username) AS display_name
                           FROM users u LEFT JOIN members v ON v.id = u.member_id
                          WHERE u.id = ? LIMIT 1`,
                        [userId]
                    );
                    const uname = nameRows[0] ? nameRows[0].display_name : await usernameById(db, userId);
                    const statusName = STATUS_LABEL[statusNum] || String(statusNum);
                    const summary = statusNum === 4
                        ? `${uname || userId} 到达现场${eventTitle ? '「' + eventTitle + '」' : ''}`
                        : `${uname || userId} 状态改为 ${statusName}${eventTitle ? '（事件：' + eventTitle + '）' : ''}`;

                    await writeStatusLog(db, {
                        ...actor,
                        action: statusNum === 4 ? 'arrive_scene' : 'change_status',
                        fromStatus,
                        toStatus: statusNum,
                        targetUserId: userId,
                        targetUsername: uname,
                        eventId: logEventId,
                        eventTitle,
                        summary,
                        detail: { status: statusNum, eventId: logEventId }
                    });
                    await broadcastActivityUpdate();
                    if (statusNum === 4 && logEventId) {
                        writeEventLog(db, {
                            ...actor,
                            action: 'arrive_scene',
                            targetUserId: userId,
                            targetUsername: uname,
                            eventId: logEventId,
                            eventTitle,
                            summary,
                            detail: { status: 4 }
                        });
                        notifyUsers(await dispatchAudience({ eventId: logEventId, excludeUserId: userId }), {
                            kind: 'arrival',
                            level: 'info',
                            fields: eventFields(eventRow),
                            eventId: logEventId,
                            dedupeKey: 'arrival:' + logEventId + ':' + userId
                        }).catch(() => {});
                        // 任意指派人员标记到达现场 → 任务「到场」与事件「已到场」自动同步
                        try {
                            const memberId = cur[0] && cur[0].member_id
                                ? Number(cur[0].member_id) : null;
                            const synced = await taskStore.markArrival(db, logEventId, {
                                userIds: [Number(userId)],
                                memberIds: memberId ? [memberId] : []
                            }, actor);
                            if (synced.tasks || synced.eventAdvanced) await broadcastDataUpdate();
                        } catch (syncErr) {
                            console.error('[arrival sync]', syncErr && syncErr.message ? syncErr.message : syncErr);
                        }
                    }
                } catch (err) { console.error(err); }
            });

            socket.on('stop_responding', async (data) => {
                const { userId } = data;
                if (!canActOnUser(userId, 'dispatch.personnel.dispatch')) return;
                const stopActor = currentUser();
                if (Number(userId) !== Number(stopActor && stopActor.id)
                    && !(await userPermitted(stopActor, userId, 'dispatch.personnel.dispatch'))) return;
                try {
                    const [users] = await db.query(
                        'SELECT username, status, current_event_id FROM users WHERE id = ?',
                        [userId]
                    );
                    const eventId = users[0]?.current_event_id;
                    const fromStatus = users[0] != null ? Number(users[0].status) : null;
                    const uname = users[0]?.username || null;
                    let eventTitle = null;
                    if (eventId) {
                        const [events] = await db.query('SELECT title FROM events WHERE id = ?', [eventId]);
                        eventTitle = events[0]?.title || null;
                    }
                    await db.query(
                        'UPDATE users SET status = 1, current_event_id = NULL WHERE id = ?',
                        [userId]
                    );
                    if (eventId) {
                        await db.query(
                            'UPDATE events SET responder_id = NULL WHERE id = ? AND responder_id = ?',
                            [eventId, userId]
                        );
                    }
                    await broadcastDataUpdate();
                    const actor = actorFromSocket(socket);
                    const summary = `${uname || userId} 停止响应事件${eventTitle ? '「' + eventTitle + '」' : ''}`;
                    await writeStatusLog(db, {
                        ...actor,
                        action: 'stop_responding',
                        fromStatus,
                        toStatus: 1,
                        targetUserId: userId,
                        targetUsername: uname,
                        eventId: eventId || null,
                        eventTitle,
                        summary
                    });
                    if (eventId) {
                        await writeEventLog(db, {
                            ...actor,
                            action: 'stop_responding',
                            targetUserId: userId,
                            targetUsername: uname,
                            eventId,
                            eventTitle,
                            summary
                        });
                    }
                    await broadcastActivityUpdate();
                } catch (err) { console.error(err); }
            });

            socket.on('add_event', async (data, ack) => {
                const addUser = requirePermCode('dispatch.event.create');
                if (!addUser) {
                    if (typeof ack === 'function') ack({ success: false, message: '需要创建事件权限' });
                    return;
                }
                data = data || {};
                await eventSchema.ensure(db);
                const title = String(data.title || '').trim();
                const contact = String(data.contact || '').trim();
                const details = String(data.details || '').trim();
                const priority = clampPriority(data.priority);
                const force = data.force === true || data.force === 1 || data.force === '1';
                const reportType = normalizeReportType(data.report_type || data.reportType) || '';
                const location = normalizeEventLocation(data.location);
                const rawUserIds = Array.isArray(data.userIds) ? data.userIds : [];
                const userIds = [...new Set(rawUserIds.map((id) => parseInt(id, 10)).filter((id) => id > 0))].slice(0, 50);
                // 兼容旧客户端：直接传 description；有联系/详情时写入【类型】前缀供 SLA 识别
                const description = (contact || details)
                    ? buildEventDescription(contact, details, reportType || null)
                    : String(data.description || '').trim();
                if (!title || !description) {
                    if (typeof ack === 'function') ack({ success: false, message: '请填写完整信息' });
                    return;
                }
                if (title.length > EVENT_LIMITS.title || contact.length > EVENT_LIMITS.contact
                    || details.length > EVENT_LIMITS.details || description.length > EVENT_LIMITS.description) {
                    if (typeof ack === 'function') ack({ success: false, message: '字段过长，请精简后重试' });
                    return;
                }
                if (contact || details) {
                    if (!reportType) {
                        if (typeof ack === 'function') ack({ success: false, message: '请选择求助类型' });
                        return;
                    }
                }
                if (data.location && !location) {
                    if (typeof ack === 'function') ack({ success: false, message: '事件位置无效，请重新选点' });
                    return;
                }
                try {
                    const createScope = permissions.allowedScopes(addUser, 'dispatch.event.create');
                    if (!force) {
                        const duplicates = await findDuplicateEvents(db, title, { scope: createScope });
                        if (duplicates.length) {
                            const payload = {
                                success: false,
                                duplicate: true,
                                withinMinutes: DEFAULT_WITHIN_MINUTES,
                                message: formatDuplicateHint(duplicates),
                                duplicates: duplicates.map((d) => ({
                                    id: d.id,
                                    title: d.title,
                                    created_at: d.created_at
                                }))
                            };
                            if (typeof ack === 'function') ack(payload);
                            else socket.emit('add_event_duplicate', payload);
                            return;
                        }
                    }

                    if (userIds.length && !permissions.hasPermission(addUser, 'dispatch.event.assign')) {
                        if (typeof ack === 'function') ack({ success: false, message: '需要事件指派权限才能同时指派人员' });
                        return;
                    }
                    const homeOrg = permissions.getUserOrg(addUser);
                    // 事件归属取创建权限的实际授权范围，不能默认落到账号本组织
                    const scopedOrg = primaryOrgForScope(createScope);
                    let eventBranchId = scopedOrg ? scopedOrg.branchId : homeOrg.branchId;
                    let eventSiteId = scopedOrg ? scopedOrg.siteId : homeOrg.siteId;
                    let eventAgencyId = scopedOrg ? scopedOrg.agencyId : homeOrg.agencyId;
                    if (!eventBranchId) {
                        const [brs] = await db.query('SELECT id FROM branches ORDER BY sort_order, id LIMIT 1');
                        eventBranchId = brs.length ? brs[0].id : null;
                        eventSiteId = 0;
                        eventAgencyId = 0;
                    }
                    const [result] = await db.query(
                        `INSERT INTO events (title, description, priority, status, lifecycle, source, reported_at,
                                             confirmed_at, confirmed_by, branch_id, site_id, agency_id,
                                             location_type, latitude, longitude, building_id, floor_id,
                                             floor_plan_id, x, y, zone_id, location_label)
                         VALUES (?, ?, ?, '未完成', 'accepted', 'dispatch', NOW(), NOW(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [
                            title, description, priority,
                            (actorFromSocket(socket).username || null),
                            eventBranchId || null,
                            eventSiteId || null,
                            eventAgencyId || null,
                            location ? location.location_type : null,
                            location ? location.latitude : null,
                            location ? location.longitude : null,
                            location ? location.building_id : null,
                            location ? location.floor_id : null,
                            location ? location.floor_plan_id : null,
                            location ? location.x : null,
                            location ? location.y : null,
                            location ? location.zone_id : null,
                            location ? title : null
                        ]
                    );
                    const eventId = result.insertId;
                    const eventNo = await eventSchema.assignEventNo(db, eventId);
                    // 上报同时指派：与批量指派一致，写入待确认并逐人通知
                    let assigned = 0;
                    const assignedNames = [];
                    if (userIds.length) {
                        const assignActor = actorFromSocket(socket);
                        for (const userId of userIds) {
                            const [users] = await db.query(
                                `SELECT u.id, u.username, u.current_event_id, u.pending_event_id, u.status,
                                        IFNULL(NULLIF(TRIM(v.name), ''), u.username) AS display_name
                                 FROM users u LEFT JOIN members v ON v.id = u.member_id
                                 WHERE u.id = ? LIMIT 1`,
                                [userId]
                            );
                            if (!users.length) continue;
                            // 随事件上报的指派同样不能超出创建者的派遣授权范围
                            if (!(await userPermitted(addUser, userId, 'dispatch.event.assign'))) continue;
                            const u = users[0];
                            if (Number(u.status) === 6) continue;
                            if (Number(u.current_event_id) === Number(eventId)
                                || Number(u.pending_event_id) === Number(eventId)) {
                                continue;
                            }
                            await db.query('UPDATE users SET pending_event_id = ? WHERE id = ?', [eventId, userId]);
                            const displayName = u.display_name || u.username || '未知人员';
                            assignedNames.push(displayName);
                            assigned += 1;
                            if (!(await unifiedNotifyEnabled())) notifyUser(db, userId, formatAssignMessage(displayName, title, contact, details));
                            if (io) {
                                io.to('user:' + userId).emit('assign_offer', {
                                    eventId,
                                    title,
                                    contact,
                                    details
                                });
                            }
                            await writeEventLog(db, {
                                ...assignActor,
                                action: 'assign_event',
                                targetUserId: userId,
                                targetUsername: displayName,
                                eventId,
                                eventTitle: title,
                                summary: `派发待确认 ${displayName} → ${title}（随事件上报）`,
                                detail: { contact, details, batch: true, pending: true }
                            });
                        }
                    }
                    await broadcastDataUpdate();
                    // 上报时已指派人员：与单独派发一致，直接视为「已派发」
                    if (assigned > 0) await taskStore.advanceEvent(db, eventId, 'dispatched');
                    // 只提醒对事件所属组织有 dispatch.view 的调度端；发布者本端由客户端自行排除。
                    await emitDispatchAlert('event_alert', {
                        id: eventId,
                        event_no: eventNo,
                        title,
                        description,
                        report_type: reportType || '',
                        contact,
                        details,
                        priority,
                        source: 'dispatch',
                        created_at: new Date().toISOString()
                    }, { eventId, excludeUserId: addUser.id });
                    const parsed = (contact || details)
                        ? { contact: contact || '未填写', details: details || '无', report_type: reportType }
                        : parseEventLocationDetails(description);
                    if (!(await unifiedNotifyEnabled())) {
                        notifyCommanderOrAll(
                            db,
                            formatNewEventMessage(title, parsed.contact, parsed.details, reportType || parsed.report_type || ''),
                            { branchId: eventBranchId, siteId: eventSiteId, agencyId: eventAgencyId, eventId, eventTitle: title }
                        );
                    }
                    await writeEventLog(db, {
                        ...actorFromSocket(socket),
                        action: 'add_event',
                        eventId,
                        eventTitle: title,
                        summary: reportType
                            ? `调度发布新事件：${title}（${reportType}）`
                            : `调度发布新事件：${title}`,
                        detail: {
                            contact: parsed.contact,
                            details: parsed.details,
                            priority,
                            report_type: reportType || parsed.report_type || '',
                            force: !!force,
                            event_no: eventNo,
                            location: location || null,
                            assigned,
                            assigned_names: assignedNames
                        }
                    });
                    await broadcastActivityUpdate();
                    notifyUsers(await dispatchAudience({
                        eventId,
                        excludeUserId: actorFromSocket(socket).actorUserId
                    }), {
                        kind: 'event',
                        level: priority === 1 ? 'error' : 'info',
                        fields: {
                            eventNo: eventNo || '',
                            reportType: reportType || parsed.report_type || '',
                            location: location && location.label ? location.label : title,
                            eventTitle: title
                        },
                        eventId,
                        dedupeKey: 'event:' + eventId
                    }).catch(() => {});
                    if (typeof ack === 'function') {
                        ack({ success: true, id: eventId, event_no: eventNo, assigned, assigned_names: assignedNames });
                    }
                } catch (err) {
                    console.error(err);
                    if (typeof ack === 'function') ack({ success: false, message: '发布失败' });
                }
            });

            socket.on('update_event', async (data, ack) => {
                const done = (payload) => { if (typeof ack === 'function') ack(payload); };
                const updateUser = requirePermCode('dispatch.event.update');
                if (!updateUser) return done({ success: false, message: '需要编辑事件权限' });
                data = data || {};
                const eventId = parseInt(data.eventId, 10);
                const title = String(data.title || '').trim();
                const contact = String(data.contact || '').trim();
                const details = String(data.details || '').trim();
                const remark = String(data.remark || '').trim();
                const priority = clampPriority(data.priority);
                if (!eventId || !title || !contact || !details) {
                    return done({ success: false, message: '事件地点、联系方式与详细情况不能为空' });
                }
                if (!(await eventPermitted(updateUser, eventId, 'dispatch.event.update'))) {
                    return done({ success: false, message: '事件不在授权组织范围' });
                }
                if (title.length > EVENT_LIMITS.title || contact.length > EVENT_LIMITS.contact
                    || details.length > EVENT_LIMITS.details || remark.length > EVENT_LIMITS.remark) {
                    return done({ success: false, message: '内容超出长度限制' });
                }
                try {
                    const [rows] = await db.query('SELECT description, event_no FROM events WHERE id = ? AND status = "未完成"', [eventId]);
                    if (!rows.length) {
                        console.warn('[update_event] 未更新：事件不存在或已完成', eventId);
                        return done({ success: false, message: '事件不存在或已完成，无法修改' });
                    }
                    const keptType = parseReportType(rows[0].description || '');
                    const finalDesc = buildEventDescription(contact, details, keptType || null, remark);
                    await db.query(
                        'UPDATE events SET title = ?, description = ?, priority = ? WHERE id = ? AND status = "未完成"',
                        [title, finalDesc, priority, eventId]
                    );
                    await broadcastDataUpdate();
                    await writeEventLog(db, {
                        ...actorFromSocket(socket),
                        action: 'update_event',
                        eventId,
                        eventTitle: title,
                        summary: `修改进行中事件：${title}`,
                        detail: { contact, details, remark, priority }
                    });
                    await broadcastActivityUpdate();
                    notifyUsers(await dispatchAudience({
                        eventId,
                        excludeUserId: actorFromSocket(socket).actorUserId
                    }), {
                        kind: 'update',
                        level: 'info',
                        fields: {
                            eventNo: rows[0].event_no || '',
                            reportType: keptType || '',
                            location: title,
                            eventTitle: title
                        },
                        eventId
                    }).catch(() => {});
                    done({ success: true });
                } catch (err) {
                    console.error('修改事件失败:', err);
                    done({ success: false, message: '修改事件失败' });
                }
            });

            socket.on('complete_event', async (data, ack) => {
                const done = (payload) => { if (typeof ack === 'function') ack(payload); };
                const closeUser = requirePermCode('dispatch.event.update');
                if (!closeUser) return done({ success: false, message: '需要关闭事件权限' });
                const eventId = parseInt(data && data.eventId, 10);
                if (!eventId) return done({ success: false, message: '事件编号无效' });
                if (!(await eventPermitted(closeUser, eventId, 'dispatch.event.update'))) {
                    return done({ success: false, message: '事件不在授权组织范围' });
                }
                try {
                    const [events] = await db.query(
                        'SELECT title, description, status, branch_id, site_id, agency_id, event_no, location_label FROM events WHERE id = ?',
                        [eventId]);
                    if (!events.length) return done({ success: false, message: '事件不存在' });
                    if (events[0].status === '已完成') return done({ success: false, message: '事件已是完成状态' });
                    await db.query(
                        `UPDATE events SET status = "已完成", completed_at = NOW(),
                                lifecycle = CASE WHEN lifecycle IN ('completed', 'closed') THEN lifecycle ELSE 'completed' END
                          WHERE id = ?`,
                        [eventId]
                    );
                    // 结束事件时统一调整参与人员状态：待命=1 / 不可用=2 / 不改变=保留原状态
                    const adjustStatus = String((data && data.adjust_member_status) || '').trim();
                    const targetUserStatus = adjustStatus === 'standby' ? 1
                        : (adjustStatus === 'unavailable' ? 2 : null);
                    if (targetUserStatus) {
                        await db.query(
                            'UPDATE users SET status = ?, current_event_id = NULL WHERE current_event_id = ?',
                            [targetUserStatus, eventId]
                        );
                    } else {
                        await db.query(
                            'UPDATE users SET current_event_id = NULL WHERE current_event_id = ?',
                            [eventId]
                        );
                    }
                    try {
                        await db.query(
                            'UPDATE users SET pending_event_id = NULL WHERE pending_event_id = ?',
                            [eventId]
                        );
                    } catch (_) { /* 无 pending 列时忽略 */ }
                    if (adjustStatus) {
                        await writeEventLog(db, {
                            action: 'event_member_batch_status',
                            ...actorFromSocket(socket),
                            eventId,
                            eventTitle: events[0].title || '',
                            summary: `结束事件调整人员状态：${adjustStatus === 'standby' ? '待命' : (adjustStatus === 'unavailable' ? '不可用' : adjustStatus)}`,
                            detail: { adjust_member_status: adjustStatus }
                        });
                    }
                    await broadcastDataUpdate();
                    const title = events[0].title || '未填写地点';
                    const { contact, details } = parseEventLocationDetails(events[0].description);
                    if (!(await unifiedNotifyEnabled())) {
                        notifyCommanderOrAll(
                            db,
                            formatCompleteEventMessage(title, contact, details),
                            {
                                branchId: events[0].branch_id,
                                siteId: events[0].site_id,
                                agencyId: events[0].agency_id,
                                eventId,
                                eventTitle: title
                            }
                        );
                    }
                    await writeEventLog(db, {
                        ...actorFromSocket(socket),
                        action: 'complete_event',
                        eventId,
                        eventTitle: title,
                        summary: `标记事件完成：${title}`,
                        detail: {
                            contact,
                            details,
                            adjusted_member_status: adjustStatus || null
                        }
                    });
                    await broadcastActivityUpdate();
                    notifyUsers(await dispatchAudience({
                        eventId,
                        excludeUserId: actorFromSocket(socket).actorUserId
                    }), {
                        kind: 'complete',
                        level: 'success',
                        fields: eventFields(events[0]),
                        eventId
                    }).catch(() => {});
                    done({ success: true });
                } catch (err) {
                    console.error(err);
                    done({ success: false, message: '标记完成失败' });
                }
            });

            socket.on('reopen_event', async (data, ack) => {
                const done = (payload) => { if (typeof ack === 'function') ack(payload); };
                const reopenUser = requirePermCode('dispatch.event.reopen');
                if (!reopenUser) return done({ success: false, message: '需要重开事件权限' });
                const eventId = parseInt(data && data.eventId, 10);
                const reason = String((data && data.reason) || '').trim();
                if (!eventId) return done({ success: false, message: '事件编号无效' });
                if (!reason) return done({ success: false, message: '重新打开必须填写原因' });
                if (!(await eventPermitted(reopenUser, eventId, 'dispatch.event.reopen'))) {
                    return done({ success: false, message: '事件不在授权组织范围' });
                }
                try {
                    const [events] = await db.query(
                        'SELECT title, status, lifecycle, event_no, description, location_label FROM events WHERE id = ?',
                        [eventId]
                    );
                    if (!events.length) return done({ success: false, message: '事件不存在' });
                    if (['completed', 'closed'].indexOf(String(events[0].lifecycle || '')) === -1
                        && events[0].status !== '已完成') {
                        return done({ success: false, message: '事件不是完成状态，无需重新打开' });
                    }
                    // 与生命周期接口保持一致：回到「已受理」，并清理结案字段
                    await db.query(
                        `UPDATE events SET lifecycle = 'accepted', status = '未完成', completed_at = NULL,
                                closed_at = NULL, closed_by_user_id = NULL, archived_at = NULL, close_reason = NULL
                          WHERE id = ?`,
                        [eventId]
                    );
                    await broadcastDataUpdate();
                    await writeEventLog(db, {
                        ...actorFromSocket(socket),
                        action: 'reopen_event',
                        eventId,
                        eventTitle: events[0].title || null,
                        summary: `重新打开事件：${events[0].title || eventId}（原因：${reason}）`,
                        detail: { from: events[0].lifecycle || null, to: 'accepted', reason }
                    });
                    await broadcastActivityUpdate();
                    notifyUsers(await dispatchAudience({
                        eventId,
                        excludeUserId: actorFromSocket(socket).actorUserId
                    }), {
                        kind: 'reopen',
                        level: 'warning',
                        fields: eventFields(events[0]),
                        message: '原因：' + reason,
                        eventId
                    }).catch(() => {});
                    done({ success: true });
                } catch (err) {
                    console.error(err);
                    done({ success: false, message: '重新打开失败' });
                }
            });

            socket.on('trigger_emergency', async (data) => {
                const { userId } = data;
                if (!canActOnUser(userId, 'dispatch.event.update')) return;
                const emergencyActor = currentUser();
                if (Number(userId) !== Number(emergencyActor && emergencyActor.id)
                    && !(await userPermitted(emergencyActor, userId, 'dispatch.event.update'))) return;
                try {
                    const [cur] = await db.query('SELECT status, username FROM users WHERE id = ?', [userId]);
                    const fromStatus = cur[0] != null ? Number(cur[0].status) : null;
                    await db.query('UPDATE users SET status = 5 WHERE id = ?', [userId]);
                    const username = cur[0]?.username || '未知人员';
                    const emergency = await emergencyRecipients(userId);
                    const dispatchList = await dispatchAudience({ personUserId: userId });
                    const emergencyIds = new Set(emergency.users.map((u) => Number(u.id)));
                    dispatchList.forEach((u) => emergencyIds.add(Number(u.id)));
                    emergencyIds.add(Number(userId));
                    if (io) {
                        for (const id of emergencyIds) {
                            io.to('user:' + id).emit('emergency_alert_broadcast', { userId, username });
                        }
                    }
                    await broadcastDataUpdate();
                    if (!(await unifiedNotifyEnabled())) notifyAllMembers(db, formatEmergencyMessage(username), emergency.org);
                    const actor = actorFromSocket(socket);
                    const summary = `${username} 激活紧急报警`;
                    await writeStatusLog(db, {
                        ...actor,
                        action: 'trigger_emergency',
                        fromStatus,
                        toStatus: 5,
                        targetUserId: userId,
                        targetUsername: username,
                        summary
                    });
                    await broadcastActivityUpdate();
                    notifyUsers(await dispatchAudience({ personUserId: userId, excludeUserId: userId }), {
                        kind: 'emergency',
                        level: 'error',
                        fields: { initiator: username, triggeredAt: new Date() },
                        message: '已触发紧急报警，请立即处置'
                    }).catch(() => {});
                    const batchId = newBatchId();
                    const msg = formatEmergencyMessage(username);
                    try {
                        const recipients = emergency.users;
                        for (const r of recipients) {
                            writeMessageLog(db, {
                                kind: 'emergency',
                                channel: 'terminal',
                                batchId,
                                actorUserId: actor.actorUserId,
                                actorUsername: username,
                                recipientUserId: r.id,
                                recipientUsername: r.username,
                                recipientDisplayName: r.display_name,
                                message: msg,
                                detail: { source_user_id: userId }
                            });
                            if (io && Number(r.id) !== Number(userId)) {
                                io.to('user:' + r.id).emit('dispatch_message', {
                                    id: `e-${batchId}-${r.id}`,
                                    kind: 'emergency',
                                    message: msg,
                                    preview: msg,
                                    from: username,
                                    created_at: new Date().toISOString()
                                });
                            }
                        }
                    } catch (mErr) {
                        console.warn('[emergency message log]', mErr.message);
                    }
                } catch (err) { console.error(err); }
            });

            socket.on('cancel_emergency', async (data) => {
                const { userId } = data;
                if (!canActOnUser(userId, 'dispatch.event.update')) return;
                const cancelEmergencyActor = currentUser();
                if (Number(userId) !== Number(cancelEmergencyActor && cancelEmergencyActor.id)
                    && !(await userPermitted(cancelEmergencyActor, userId, 'dispatch.event.update'))) return;
                try {
                    const uname = await usernameById(db, userId);
                    await db.query('UPDATE users SET status = 1 WHERE id = ? AND status = 5', [userId]);
                    await broadcastDataUpdate();
                    await writeStatusLog(db, {
                        ...actorFromSocket(socket),
                        action: 'cancel_emergency',
                        fromStatus: 5,
                        toStatus: 1,
                        targetUserId: userId,
                        targetUsername: uname,
                        summary: `${uname || userId} 取消紧急报警`
                    });
                    await broadcastActivityUpdate();
                    notifyUsers(await dispatchAudience({ personUserId: userId, excludeUserId: userId }), {
                        kind: 'emergency_cancel',
                        level: 'info',
                        fields: { initiator: uname || String(userId) },
                        message: '紧急报警已解除'
                    }).catch(() => {});
                } catch (err) { console.error('取消紧急报警失败:', err); }
            });

            /** 调度指派：仅挂起待接受，不直接进入响应中 */
            socket.on('assign_event', async ({ userId, eventId }) => {
                const assignUser = requirePermCode('dispatch.event.assign');
                if (!assignUser) return;
                if (!(await eventPermitted(assignUser, eventId, 'dispatch.event.assign'))) return;
                if (!(await userPermitted(assignUser, userId, 'dispatch.event.assign'))) return;
                try {
                    const [events] = await db.query(
                        'SELECT id, title, description, status, event_no, location_label FROM events WHERE id = ? LIMIT 1',
                        [eventId]
                    );
                    if (!events.length || events[0].status !== '未完成') return;
                    const [users] = await db.query(
                        `SELECT u.id, u.username, IFNULL(NULLIF(TRIM(v.name), ''), u.username) AS display_name
                         FROM users u LEFT JOIN members v ON v.id = u.member_id
                         WHERE u.id = ? LIMIT 1`,
                        [userId]
                    );
                    if (!users.length) return;
                    const username = users[0].username || '未知人员';
                    const displayName = users[0].display_name || username;
                    const title = events[0].title || '未填写地点';
                    const { contact, details } = parseEventLocationDetails(events[0].description);

                    await db.query(
                        'UPDATE users SET pending_event_id = ? WHERE id = ?',
                        [eventId, userId]
                    );

                    if (!(await unifiedNotifyEnabled())) notifyUser(db, userId, formatAssignMessage(displayName, title, contact, details));
                    if (io) {
                        io.to('user:' + userId).emit('assign_offer', {
                            eventId,
                            title,
                            contact,
                            details
                        });
                    }
                    await broadcastDataUpdate();
                    await writeEventLog(db, {
                        ...actorFromSocket(socket),
                        action: 'assign_event',
                        targetUserId: userId,
                        targetUsername: displayName,
                        eventId,
                        eventTitle: title,
                        summary: `派发待确认 ${displayName} → ${title}`,
                        detail: { contact, details, pending: true }
                    });
                    await broadcastActivityUpdate();
                    notifyUsers([{ id: userId }], {
                        kind: 'assign',
                        level: 'warning',
                        fields: eventFields(events[0]),
                        message: '请确认是否接受本次派发',
                        eventId,
                        actorUserId: actorFromSocket(socket).actorUserId
                    }).catch(() => {});
                    // 人员一旦被指派即视为「已派发」，不要求队员先接受
                    await taskStore.advanceEvent(db, eventId, 'dispatched');
                } catch (err) { console.error('指派事件失败:', err); }
            });

            socket.on('batch_assign_event', async (data, ack) => {
                const assignUser = requirePermCode('dispatch.event.assign');
                if (!assignUser) {
                    if (typeof ack === 'function') ack({ success: false, message: '需要事件指派权限' });
                    return;
                }
                const eventId = parseInt(data && data.eventId, 10);
                const rawIds = Array.isArray(data && data.userIds) ? data.userIds : [];
                const userIds = [...new Set(rawIds.map((id) => parseInt(id, 10)).filter((id) => id > 0))];
                if (!eventId || !userIds.length) {
                    if (typeof ack === 'function') ack({ success: false, message: '请选择事件与人员' });
                    return;
                }
                if (!(await eventPermitted(assignUser, eventId, 'dispatch.event.assign'))) {
                    if (typeof ack === 'function') ack({ success: false, message: '事件不在授权组织范围' });
                    return;
                }
                try {
                    const [events] = await db.query(
                        'SELECT id, title, description, status, event_no, location_label FROM events WHERE id = ? LIMIT 1',
                        [eventId]
                    );
                    if (!events.length || events[0].status !== '未完成') {
                        if (typeof ack === 'function') ack({ success: false, message: '事件不存在或已完成' });
                        return;
                    }
                    const title = events[0].title || '未填写地点';
                    const assignFields = eventFields(events[0]);
                    const { contact, details } = parseEventLocationDetails(events[0].description);
                    const actor = actorFromSocket(socket);

                    let assigned = 0;
                    let skipped = 0;
                    const assignedNames = [];

                    for (const userId of userIds) {
                        const [users] = await db.query(
                            `SELECT u.id, u.username, u.current_event_id, u.pending_event_id, u.status,
                                    IFNULL(NULLIF(TRIM(v.name), ''), u.username) AS display_name
                             FROM users u LEFT JOIN members v ON v.id = u.member_id
                             WHERE u.id = ? LIMIT 1`,
                            [userId]
                        );
                        if (!users.length) continue;
                        if (!(await userPermitted(assignUser, userId, 'dispatch.event.assign'))) {
                            skipped += 1;
                            continue;
                        }
                        const u = users[0];
                        if (Number(u.status) === 6) {
                            skipped += 1;
                            continue;
                        }
                        if (Number(u.current_event_id) === Number(eventId)
                            || Number(u.pending_event_id) === Number(eventId)) {
                            skipped += 1;
                            continue;
                        }

                        await db.query('UPDATE users SET pending_event_id = ? WHERE id = ?', [eventId, userId]);
                        const displayName = u.display_name || u.username || '未知人员';
                        assignedNames.push(displayName);
                        assigned += 1;
                        if (!(await unifiedNotifyEnabled())) notifyUser(db, userId, formatAssignMessage(displayName, title, contact, details));
                        if (io) {
                            io.to('user:' + userId).emit('assign_offer', {
                                eventId,
                                title,
                                contact,
                                details
                            });
                        }
                        notifyUsers([{ id: userId }], {
                            kind: 'assign',
                            level: 'warning',
                            fields: assignFields,
                            message: '请确认是否接受本次派发',
                            eventId,
                            actorUserId: actor.actorUserId
                        }).catch(() => {});
                        await writeEventLog(db, {
                            ...actor,
                            action: 'assign_event',
                            targetUserId: userId,
                            targetUsername: displayName,
                            eventId,
                            eventTitle: title,
                            summary: `派发待确认 ${displayName} → ${title}`,
                            detail: { contact, details, batch: true, pending: true }
                        });
                    }

                    if (assigned > 0) {
                        await writeEventLog(db, {
                            ...actor,
                            action: 'batch_assign_event',
                            eventId,
                            eventTitle: title,
                            summary: `批量派发待确认 ${assigned} 人 → ${title}：${assignedNames.join('、')}`,
                            detail: {
                                user_ids: userIds,
                                assigned_names: assignedNames,
                                assigned,
                                skipped,
                                contact,
                                details,
                                pending: true
                            }
                        });
                        // 人员一旦被指派即视为「已派发」，不要求队员先接受
                        await taskStore.advanceEvent(db, eventId, 'dispatched');
                    }

                    await broadcastDataUpdate();
                    await broadcastActivityUpdate();
                    if (typeof ack === 'function') {
                        ack({ success: true, assigned, skipped, names: assignedNames });
                    }
                } catch (err) {
                    console.error('批量派发失败:', err);
                    if (typeof ack === 'function') ack({ success: false, message: '批量派发失败' });
                }
            });

            socket.on('accept_assign', async (data, ack) => {
                const userId = parseInt(data && data.userId, 10);
                if (!canActOnUser(userId, 'dispatch.personnel.dispatch')) {
                    if (typeof ack === 'function') ack({ success: false, message: '无权限' });
                    return;
                }
                const acceptActor = currentUser();
                if (Number(userId) !== Number(acceptActor && acceptActor.id)
                    && !(await userPermitted(acceptActor, userId, 'dispatch.personnel.dispatch'))) {
                    if (typeof ack === 'function') ack({ success: false, message: '该人员不在授权组织范围' });
                    return;
                }
                try {
                    const [users] = await db.query(
                        `SELECT u.id, u.username, u.pending_event_id, u.status,
                                IFNULL(NULLIF(TRIM(v.name), ''), u.username) AS display_name
                         FROM users u LEFT JOIN members v ON v.id = u.member_id
                         WHERE u.id = ? LIMIT 1`,
                        [userId]
                    );
                    if (!users.length || !users[0].pending_event_id) {
                        if (typeof ack === 'function') ack({ success: false, message: '没有待确认的派发' });
                        return;
                    }
                    const eventId = Number(users[0].pending_event_id);
                    const [events] = await db.query(
                        'SELECT id, title, status, event_no, description, location_label FROM events WHERE id = ? LIMIT 1',
                        [eventId]
                    );
                    if (!events.length || events[0].status !== '未完成') {
                        await db.query('UPDATE users SET pending_event_id = NULL WHERE id = ?', [userId]);
                        await broadcastDataUpdate();
                        if (typeof ack === 'function') ack({ success: false, message: '事件已不存在或已完成' });
                        return;
                    }
                    const fromStatus = Number(users[0].status);
                    const displayName = users[0].display_name || users[0].username;
                    const title = events[0].title || '未填写地点';
                    await db.query(
                        'UPDATE users SET status = 3, current_event_id = ?, pending_event_id = NULL WHERE id = ?',
                        [eventId, userId]
                    );
                    await db.query('UPDATE events SET responder_id = ? WHERE id = ?', [userId, eventId]);
                    // 正式生命周期：执行人接受指派后事件推进到「已接受」（只前进不回退）
                    await taskStore.advanceEvent(db, eventId, 'responded');
                    await broadcastDataUpdate();
                    const actor = actorFromSocket(socket);
                    const summary = `${displayName} 接受派发 → ${title}`;
                    await writeEventLog(db, {
                        ...actor,
                        action: 'accept_assign',
                        targetUserId: userId,
                        targetUsername: displayName,
                        eventId,
                        eventTitle: title,
                        summary
                    });
                    await writeStatusLog(db, {
                        ...actor,
                        action: 'accept_assign',
                        fromStatus,
                        toStatus: 3,
                        targetUserId: userId,
                        targetUsername: displayName,
                        eventId,
                        eventTitle: title,
                        summary
                    });
                    await broadcastActivityUpdate();
                    notifyUsers(await dispatchAudience({ eventId, excludeUserId: userId }), {
                        kind: 'accept',
                        level: 'success',
                        fields: eventFields(events[0]),
                        eventId
                    }).catch(() => {});
                    if (typeof ack === 'function') ack({ success: true });
                } catch (err) {
                    console.error('接受派发失败:', err);
                    if (typeof ack === 'function') ack({ success: false, message: '接受失败' });
                }
            });

            socket.on('reject_assign', async (data, ack) => {
                const userId = parseInt(data && data.userId, 10);
                if (!canActOnUser(userId, 'dispatch.personnel.dispatch')) {
                    if (typeof ack === 'function') ack({ success: false, message: '无权限' });
                    return;
                }
                const rejectActor = currentUser();
                if (Number(userId) !== Number(rejectActor && rejectActor.id)
                    && !(await userPermitted(rejectActor, userId, 'dispatch.personnel.dispatch'))) {
                    if (typeof ack === 'function') ack({ success: false, message: '该人员不在授权组织范围' });
                    return;
                }
                try {
                    const [users] = await db.query(
                        `SELECT u.id, u.username, u.pending_event_id,
                                IFNULL(NULLIF(TRIM(v.name), ''), u.username) AS display_name
                         FROM users u LEFT JOIN members v ON v.id = u.member_id
                         WHERE u.id = ? LIMIT 1`,
                        [userId]
                    );
                    if (!users.length || !users[0].pending_event_id) {
                        if (typeof ack === 'function') ack({ success: false, message: '没有待确认的派发' });
                        return;
                    }
                    const eventId = Number(users[0].pending_event_id);
                    const displayName = users[0].display_name || users[0].username;
                    let title = null;
                    const [events] = await db.query(
                        'SELECT title, event_no, description, location_label FROM events WHERE id = ? LIMIT 1',
                        [eventId]
                    );
                    title = events[0]?.title || null;
                    await db.query('UPDATE users SET pending_event_id = NULL WHERE id = ?', [userId]);
                    await broadcastDataUpdate();
                    await writeEventLog(db, {
                        ...actorFromSocket(socket),
                        action: 'reject_assign',
                        targetUserId: userId,
                        targetUsername: displayName,
                        eventId,
                        eventTitle: title,
                        summary: `${displayName} 拒绝派发${title ? ' ← ' + title : ''}`
                    });
                    await broadcastActivityUpdate();
                    notifyUsers(await dispatchAudience({ eventId, excludeUserId: userId }), {
                        kind: 'reject',
                        level: 'warning',
                        fields: eventFields(events[0]),
                        eventId
                    }).catch(() => {});
                    if (typeof ack === 'function') ack({ success: true });
                } catch (err) {
                    console.error('拒绝派发失败:', err);
                    if (typeof ack === 'function') ack({ success: false, message: '拒绝失败' });
                }
            });

            socket.on('unassign_event', async (data, ack) => {
                const done = (payload) => { if (typeof ack === 'function') ack(payload); };
                const unassignUser = requirePermCode('dispatch.personnel.dispatch');
                if (!unassignUser) return done({ success: false, message: '需要撤销派遣权限' });
                const userId = parseInt(data && data.userId, 10);
                if (!userId) return done({ success: false, message: '人员编号无效' });
                if (!(await userPermitted(unassignUser, userId, 'dispatch.personnel.dispatch'))) {
                    return done({ success: false, message: '该人员不在授权组织范围' });
                }
                try {
                    const [users] = await db.query(
                        'SELECT username, current_event_id, pending_event_id FROM users WHERE id = ?',
                        [userId]
                    );
                    if (!users.length) return done({ success: false, message: '人员不存在' });
                    if (!users[0].current_event_id && !users[0].pending_event_id) {
                        return done({ success: false, message: '该人员当前没有可取消的派发' });
                    }
                    const eventId = users[0].current_event_id || users[0].pending_event_id;
                    if (!(await eventPermitted(unassignUser, eventId, 'dispatch.personnel.dispatch'))) {
                        return done({ success: false, message: '事件不在授权组织范围' });
                    }
                    const expectEventId = parseInt(data && data.eventId, 10);
                    // 按事件取消指派时校验事件，避免过期界面误取消其它事件的派发
                    if (expectEventId && Number(eventId) !== expectEventId) {
                        return done({ success: false, message: '该人员已不在本事件' });
                    }
                    const wasPendingOnly = !users[0]?.current_event_id && !!users[0]?.pending_event_id;
                    const username = users[0]?.username || '未知人员';

                    let title = '未填写地点';
                    let contact = '未填写';
                    let details = '无';
                    let eventRow = null;
                    if (eventId) {
                        const [events] = await db.query(
                            'SELECT title, description, event_no, location_label FROM events WHERE id = ?',
                            [eventId]
                        );
                        if (events[0]) {
                            eventRow = events[0];
                            title = events[0].title || title;
                            ({ contact, details } = parseEventLocationDetails(events[0].description));
                        }
                    }

                    await db.query(
                        'UPDATE users SET status = 1, current_event_id = NULL, pending_event_id = NULL WHERE id = ?',
                        [userId]
                    );
                    if (users[0]?.current_event_id) {
                        await db.query(
                            'UPDATE events SET responder_id = NULL WHERE id = ? AND responder_id = ?',
                            [users[0].current_event_id, userId]
                        );
                    }
                    // 单位派遣中的成员被移除：结束本次有效响应，保留历史记录
                    try {
                        await db.query(
                            `UPDATE event_assignments
                                SET status = 'cancelled', is_active = 0, removed_at = NOW(),
                                    removed_by_user_id = ?, remove_reason = ?, updated_at = NOW()
                              WHERE event_id = ? AND user_id = ? AND task_id IS NULL AND is_active = 1`,
                            [actorFromSocket(socket).actorUserId || null, '调度取消指派', eventId || 0, userId]
                        );
                    } catch (assignErr) {
                        console.warn('[unassign_event] 结束成员响应失败:', assignErr && assignErr.message);
                    }
                    await broadcastDataUpdate();

                    if (eventId) {
                        if (!wasPendingOnly && !(await unifiedNotifyEnabled())) {
                            notifyUser(db, userId, formatUnassignMessage(username, title, contact, details));
                        }
                        await writeEventLog(db, {
                            ...actorFromSocket(socket),
                            action: 'unassign_event',
                            targetUserId: userId,
                            targetUsername: username,
                            eventId,
                            eventTitle: title,
                            summary: wasPendingOnly
                                ? `撤销待确认派发 ${username} ← ${title}`
                                : `取消派发 ${username} ← ${title}`,
                            detail: { contact, details, pending_only: wasPendingOnly }
                        });
                        notifyUsers([{ id: userId }], {
                            kind: 'unassign',
                            level: 'info',
                            fields: eventFields(eventRow),
                            message: wasPendingOnly ? '调度已撤销本次待确认派发' : '调度已取消本次派发',
                            eventId
                        }).catch(() => {});
                    }
                    await broadcastActivityUpdate();
                    done({ success: true });
                } catch (err) {
                    console.error('取消派发失败:', err);
                    done({ success: false, message: '取消派发失败' });
                }
            });

            /** 单呼：可选终端 / 企业微信 / 全部 */
            socket.on('unicast_message', async (data, ack) => {
                const unicastUser = requirePermCode('dispatch.message.send');
                if (!unicastUser) {
                    if (typeof ack === 'function') ack({ success: false, message: '需要消息发送权限' });
                    return;
                }
                const userId = parseInt(data && data.userId, 10);
                const message = String((data && data.message) || '').trim();
                const channel = normalizeDispatchChannel(data && data.channel);
                if (!userId) {
                    if (typeof ack === 'function') ack({ success: false, message: '请选择队员' });
                    return;
                }
                if (!(await userPermitted(unicastUser, userId, 'dispatch.message.send'))) {
                    if (typeof ack === 'function') ack({ success: false, message: '该人员不在授权组织范围' });
                    return;
                }
                if (!message) {
                    if (typeof ack === 'function') ack({ success: false, message: '请填写通知内容' });
                    return;
                }
                if (message.length > 1000) {
                    if (typeof ack === 'function') ack({ success: false, message: '内容过长（最多 1000 字）' });
                    return;
                }
                if (!channel) {
                    if (typeof ack === 'function') ack({ success: false, message: '请选择发送渠道' });
                    return;
                }
                try {
                    const profiles = await lookupPhonesByUserIds(db, [userId]);
                    const profile = profiles[0];
                    if (!profile) {
                        if (typeof ack === 'function') ack({ success: false, message: '队员不存在' });
                        return;
                    }
                    const actor = actorFromSocket(socket);
                    const fromName = actor.actorUsername || '调度员';
                    const targetName = profile.displayName;
                    const payload = {
                        id: `u-${Date.now()}-${userId}`,
                        kind: 'unicast',
                        message,
                        preview: previewMessage(message),
                        from: fromName,
                        target_user_id: userId,
                        created_at: new Date().toISOString()
                    };

                    let terminalSent = 0;
                    let terminalConnected = 0;
                    let wecomResult = null;
                    if (channel === 'terminal' || channel === 'all') {
                        const sent = emitDispatchMessageToUsers(io, [userId], payload);
                        terminalSent = sent.attempted;
                        terminalConnected = sent.connected;
                    }
                    if (channel === 'wecom' || channel === 'all') {
                        wecomResult = await notifySafe(
                            formatDispatchCallMessage('unicast', targetName, message, fromName),
                            __dirname,
                            { mentionMobiles: profile.phone ? [profile.phone] : [] }
                        );
                    }

                    writeMessageLog(db, {
                        kind: 'unicast',
                        channel,
                        actorUserId: actor.actorUserId,
                        actorUsername: fromName,
                        recipientUserId: userId,
                        recipientUsername: profile.displayName,
                        recipientDisplayName: targetName,
                        message,
                        detail: {
                            terminal_sent: terminalSent,
                            terminal_connected: terminalConnected,
                            wecom: wecomResult,
                            phone: profile.phone || null
                        }
                    });

                    notifyUsers([{ id: userId }], {
                        kind: 'unicast',
                        level: 'info',
                        internalOnly: true,
                        fields: { sender: fromName, content: message },
                        actorUserId: actor.actorUserId
                    }).catch(() => {});

                    if (typeof ack === 'function') {
                        ack({
                            success: true,
                            channel,
                            terminal_sent: terminalSent,
                            terminal_connected: terminalConnected,
                            wecom: wecomResult
                        });
                    }
                } catch (err) {
                    console.error('单呼失败:', err);
                    if (typeof ack === 'function') ack({ success: false, message: '单呼发送失败' });
                }
            });

            /** 广播：全体(非离线) / 分区 / 自选人员；可选含不可用 */
            socket.on('broadcast_message', async (data, ack) => {
                const admin = requirePermCode('dispatch.message.send');
                if (!admin) {
                    if (typeof ack === 'function') ack({ success: false, message: '需要消息发送权限' });
                    return;
                }
                const message = String((data && data.message) || '').trim();
                const channel = normalizeDispatchChannel(data && data.channel);
                const rawAgencies = Array.isArray(data && data.agencies) ? data.agencies : [];
                const rawUserIds = Array.isArray(data && data.userIds) ? data.userIds : [];
                const includeUnavailable = !!(data && (data.includeUnavailable || data.include_unavailable));
                if (!message) {
                    if (typeof ack === 'function') ack({ success: false, message: '请填写广播内容' });
                    return;
                }
                if (message.length > 1000) {
                    if (typeof ack === 'function') ack({ success: false, message: '内容过长（最多 1000 字）' });
                    return;
                }
                if (!channel) {
                    if (typeof ack === 'function') ack({ success: false, message: '请选择发送渠道' });
                    return;
                }
                try {
                    const scoped = await listUsersForBroadcast(db, rawAgencies, {
                        includeUnavailable,
                        userIds: rawUserIds
                    });
                    // 广播对象不能超出发送人的数据授权范围
                    const messageScope = permissions.allowedScopes(admin, 'dispatch.message.send');
                    if (!messageScope.all) {
                        const agencyMap = await agencyScopeMap();
                        scoped.users = scoped.users.filter((u) => personInScope(messageScope, personOrgInfo(u, agencyMap)));
                    }
                    const targets = scoped.users;
                    if (!targets.length) {
                        if (typeof ack === 'function') {
                            let tip = '当前没有可通知人员（已排除离线';
                            if (!includeUnavailable) tip += '与不可用';
                            tip += '）';
                            if (scoped.mode === 'groups') {
                                tip = '所选分区无人：' + (scoped.agencies.join('、') || '未选择');
                            } else if (scoped.mode === 'users') {
                                tip = '所选人员均不可发送（离线' + (includeUnavailable ? '' : '/不可用') + '）';
                            }
                            ack({ success: false, message: tip });
                        }
                        return;
                    }
                    const actor = actorFromSocket(socket);
                    const fromName = actor.actorUsername || '调度员';
                    let targetLabel;
                    if (scoped.mode === 'users') {
                        targetLabel = `自选 ${targets.length} 人`;
                    } else if (scoped.all) {
                        targetLabel = `全体非离线${includeUnavailable ? '' : '（不含不可用）'}（${targets.length}人）`;
                    } else {
                        targetLabel = `${scoped.agencies.join('、')}（${targets.length}人）`;
                    }
                    const payload = {
                        id: `b-${Date.now()}`,
                        kind: 'broadcast',
                        message,
                        preview: previewMessage(message),
                        from: fromName,
                        scope: scoped.mode,
                        agencies: scoped.agencies,
                        created_at: new Date().toISOString()
                    };

                    let terminalAttempted = 0;
                    let terminalConnected = 0;
                    let wecomResult = null;

                    if (channel === 'terminal' || channel === 'all') {
                        const sent = emitDispatchMessageToUsers(
                            io,
                            targets.map((u) => u.id),
                            payload
                        );
                        terminalAttempted = sent.attempted;
                        terminalConnected = sent.connected;
                    }
                    if (channel === 'wecom' || channel === 'all') {
                        // 全体也按实际名单 @ 手机号（不再盲 @all，避免离线/不可用被 @）
                        const mobiles = targets.map((u) => u.phone).filter(Boolean);
                        const wecomText = formatDispatchCallMessage('broadcast', targetLabel, message, fromName);
                        if (scoped.mode === 'groups') {
                            const byAgency = new Map();
                            for (const u of targets) {
                                const key = String(u.agency || '').trim() || '未分区';
                                if (!byAgency.has(key)) byAgency.set(key, []);
                                byAgency.get(key).push(u);
                            }
                            const groupResults = [];
                            for (const [agencyName, members] of byAgency.entries()) {
                                const m = members.map((u) => u.phone).filter(Boolean);
                                const label = `${agencyName}（${members.length}人）`;
                                const text = formatDispatchCallMessage('broadcast', label, message, fromName);
                                const r = await notifySafe(text, __dirname, { mentionMobiles: m });
                                groupResults.push({ agency: agencyName, mobiles: m.length, result: r });
                            }
                            wecomResult = { groups: groupResults };
                        } else {
                            wecomResult = await notifySafe(wecomText, __dirname, {
                                mentionMobiles: mobiles
                            });
                        }
                    }

                    const wecomSkipped = !!(wecomResult && (wecomResult.skipped || wecomResult.error));
                    const scopeSummary = scoped.mode === 'users'
                        ? '自选人员'
                        : (scoped.all ? '全体非离线' : ('分组 ' + scoped.agencies.join('/')));
                    const batchId = newBatchId();
                    const scopeKey = scoped.mode === 'users' ? 'pick' : (scoped.all ? 'all' : 'agency');
                    for (const u of targets) {
                        writeMessageLog(db, {
                            kind: 'broadcast',
                            channel,
                            batchId,
                            actorUserId: actor.actorUserId,
                            actorUsername: fromName,
                            recipientUserId: u.id,
                            recipientUsername: u.username || null,
                            recipientDisplayName: u.display_name || null,
                            scope: scopeKey,
                            scopeLabel: targetLabel,
                            message,
                            detail: {
                                terminal_sent: terminalAttempted,
                                terminal_connected: terminalConnected,
                                wecom: wecomResult,
                                include_unavailable: includeUnavailable
                            }
                        });
                    }

                    notifyUsers(targets.map((u) => ({ id: u.id })), {
                        kind: 'broadcast',
                        level: 'info',
                        internalOnly: true,
                        fields: { sender: fromName, content: message },
                        actorUserId: actor.actorUserId
                    }).catch(() => {});

                    if (typeof ack === 'function') {
                        ack({
                            success: true,
                            channel,
                            count: targets.length,
                            terminal_sent: terminalAttempted,
                            terminal_connected: terminalConnected,
                            wecom: wecomResult,
                            wecom_skipped: wecomSkipped,
                            agencies: scoped.agencies,
                            all: scoped.all,
                            mode: scoped.mode,
                            names: targets.map((u) => u.display_name)
                        });
                    }
                } catch (err) {
                    console.error('广播失败:', err);
                    if (typeof ack === 'function') {
                        ack({ success: false, message: '广播发送失败，请稍后重试' });
                    }
                }
            });

            /** 本次指挥官：可多选；设置后新事件与事件完成只通知指挥官 */
            socket.on('set_commanders', async (data, ack) => {
                const commanderActor = requirePermCode('dispatch.event.update');
                if (!commanderActor) {
                    if (typeof ack === 'function') ack({ success: false, message: '需要编辑事件权限' });
                    return;
                }
                const raw = Array.isArray(data && data.userIds) ? data.userIds : [];
                const ids = [...new Set(raw.map((v) => parseInt(v, 10)).filter((n) => Number.isInteger(n) && n > 0))];
                if (ids.length > COMMANDER_MAX) {
                    if (typeof ack === 'function') ack({ success: false, message: `指挥官最多 ${COMMANDER_MAX} 人` });
                    return;
                }
                try {
                    let valid = [];
                    if (ids.length) {
                        const placeholders = ids.map(() => '?').join(',');
                        const [rows] = await db.query(`SELECT id FROM users WHERE id IN (${placeholders})`, ids);
                        const found = new Set(rows.map((r) => Number(r.id)));
                        valid = ids.filter((id) => found.has(id));
                        // 指挥官同样不能超出操作人的组织授权范围
                        const scopedValid = [];
                        for (const id of valid) {
                            if (await userPermitted(commanderActor, id, 'dispatch.event.update')) scopedValid.push(id);
                        }
                        valid = scopedValid;
                    }
                    await setCommanderIds(db, valid, actorFromSocket(socket));
                    await broadcastDataUpdate();
                    let noPhone = [];
                    if (valid.length) {
                        const profiles = await lookupPhonesByUserIds(db, valid);
                        noPhone = profiles.filter((p) => !p.phone).map((p) => p.displayName);
                    }
                    if (typeof ack === 'function') {
                        ack({
                            success: true,
                            commanders: valid,
                            no_phone: noPhone,
                            message: valid.length
                                ? `本次指挥官 ${valid.length} 人`
                                    + (noPhone.length ? `；${noPhone.join('、')} 未绑定手机号，收不到企业微信通知` : '')
                                : '已清空指挥官：新事件与事件完成将通知全体非离线成员'
                        });
                    }
                } catch (err) {
                    console.error('设置指挥官失败:', err);
                    if (typeof ack === 'function') ack({ success: false, message: '设置指挥官失败' });
                }
            });
        });
    }

    /**
     * 执法记录仪报警联动：事件创建/报警关联/人员紧急状态由数据层完成，
     * 这里负责时间线、调度台提醒、通知与实时广播。
     */
    async function handleBodycamAlarm(payload) {
        const out = (payload && payload.trigger === 'mqtt_sos')
            ? await deviceAlarmEvents.createForDeviceSos(db, payload)
            : await deviceAlarmEvents.createForBodycamAlarm(db, payload);
        if (!out || out.duplicate || !out.event_id) return out;
        const actor = {
            actorUserId: null,
            actorUsername: 'device_alarm',
            ip: null,
            device: null,
            userAgent: null
        };
        const locationLabel = out.location ? out.location.location_label : '';
        await writeEventLog(db, {
            ...actor,
            action: 'add_event',
            eventId: out.event_id,
            eventTitle: out.title,
            summary: (out.trigger === 'mqtt_sos' ? '设备 SOS 报警创建事件：' : '执法记录仪报警创建事件：') + out.title,
            detail: {
                source: out.trigger === 'mqtt_sos' ? 'mqtt_sos' : 'device_alarm',
                alarm_id: out.alarm_id,
                device_no: out.device_no,
                contact: out.contact,
                details: out.details,
                event_no: out.event_no
            }
        }).catch((err) => console.warn('[device alarm event log]', err && err.message ? err.message : err));

        emitDispatchAlert('event_alert', {
            id: out.event_id,
            event_no: out.event_no,
            title: out.title,
            description: out.description,
            report_type: '',
            contact: out.contact,
            details: out.details,
            priority: out.priority,
            source: 'device',
            location_label: locationLabel,
            created_at: new Date().toISOString()
        }, { eventId: out.event_id }).catch(() => {});

        if (!(await unifiedNotifyEnabled())) {
            notifyCommanderOrAll(
                db,
                formatNewEventMessage(out.title, out.contact, out.details, ''),
                {
                    branchId: out.branch_id, siteId: out.site_id, agencyId: out.agency_id,
                    eventId: out.event_id, eventTitle: out.title
                }
            );
        }
        notifyUsers(await dispatchAudience({ eventId: out.event_id }), {
            kind: 'event',
            level: out.priority === 1 ? 'error' : 'info',
            fields: {
                eventNo: out.event_no || '',
                reportType: '',
                location: locationLabel || out.title,
                eventTitle: out.title
            },
            eventId: out.event_id,
            dedupeKey: 'event:' + out.event_id
        }).catch(() => {});

        if (out.emergency) {
            const em = out.emergency;
            await writeStatusLog(db, {
                ...actor,
                action: 'trigger_emergency',
                fromStatus: em.fromStatus,
                toStatus: 5,
                targetUserId: em.userId,
                targetUsername: em.displayName,
                eventId: out.event_id,
                eventTitle: out.title,
                summary: `${em.displayName} 设备报警触发紧急状态（${out.alarm_text}）`,
                detail: {
                    source: 'device_alarm',
                    device_no: out.device_no,
                    alarm_id: out.alarm_id,
                    event_id: out.event_id
                }
            }).catch((err) => console.warn('[device alarm status log]', err && err.message ? err.message : err));
            let emergency = { org: await logUserOrg(db, em.userId), users: [] };
            try {
                emergency = await emergencyRecipients(em.userId);
            } catch (err) {
                console.warn('[device alarm emergency]', err && err.message ? err.message : err);
            }
            const dispatchList = await dispatchAudience({ personUserId: em.userId }).catch(() => []);
            const ids = new Set(dispatchList.map((u) => Number(u.id)).filter(Boolean));
            (emergency.users || []).forEach((u) => ids.add(Number(u.id)));
            ids.add(Number(em.userId));
            if (io) {
                for (const id of ids) {
                    if (!id) continue;
                    io.to('user:' + id).emit('emergency_alert_broadcast', {
                        userId: em.userId,
                        username: em.displayName,
                        source: 'device_alarm',
                        deviceNo: out.device_no,
                        eventId: out.event_id
                    });
                }
            }
            if (!(await unifiedNotifyEnabled())) {
                notifyAllMembers(db, formatEmergencyMessage(em.displayName), emergency.org || {});
            }
            notifyUsers(await dispatchAudience({ personUserId: em.userId, excludeUserId: em.userId }), {
                kind: 'emergency',
                level: 'error',
                fields: { initiator: em.displayName, triggeredAt: new Date() },
                message: '设备报警触发紧急状态，请立即处置'
            }).catch(() => {});
        }
        await broadcastDataUpdate();
        await broadcastActivityUpdate();
        return out;
    }

    deviceAlarmEvents.register(handleBodycamAlarm);

    return app;
}

module.exports = { createApp };

if (require.main === module) {
    throw new Error('请使用统一入口：在项目根目录执行 npm start（node server.js）');
}
