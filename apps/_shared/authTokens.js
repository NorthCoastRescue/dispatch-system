/**
 * Access JWT（短时、带 exp）+ Refresh JWT（长时、可撤销）
 * 浏览器：HttpOnly Cookie，并与登录会话绑定；登出/改密/改角色后立即失效。
 */
const crypto = require('crypto');

let COOKIE_AT = 'dispatch.at';
let COOKIE_RT = 'dispatch.rt';

let secret = '';
let trustProxy = false;
let accessTtlSec = 15 * 60;
let refreshTtlSec = 24 * 60 * 60;
let issuer = 'areon-dispatch';
let audience = 'areon-dispatch-web';
let pool = null;
let onRefreshReplay = null;

/** jti -> { userId, username, role, member_id, familyId, exp, revoked } */
const refreshStore = new Map();
/** 并发请求共用同一次刷新轮换，避免同一浏览器并行请求误报重放 */
const refreshLocks = new Map();

/** userId -> { v: token_version, at: timestamp } */
const versionCache = new Map();

function configure(opts) {
    if (!opts) return;
    if (opts.secret) secret = String(opts.secret);
    if (opts.trustProxy != null) {
        trustProxy = !!opts.trustProxy;
        // HTTPS（反向代理）下使用 __Host- 前缀，防止子域覆盖
        COOKIE_AT = trustProxy ? '__Host-dispatch.at' : 'dispatch.at';
        COOKIE_RT = trustProxy ? '__Host-dispatch.rt' : 'dispatch.rt';
    }
    if (opts.accessTtlSec > 0) accessTtlSec = Number(opts.accessTtlSec);
    if (opts.refreshTtlSec > 0) refreshTtlSec = Number(opts.refreshTtlSec);
    if (opts.issuer) issuer = String(opts.issuer);
    if (opts.audience) audience = String(opts.audience);
    if (opts.pool) pool = opts.pool;
    if (typeof opts.onRefreshReplay === 'function') onRefreshReplay = opts.onRefreshReplay;
}

function getSecret() {
    if (!secret) {
        throw new Error('SESSION_SECRET 未配置');
    }
    return secret;
}

function b64urlJson(obj) {
    return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function signJwt(payload) {
    const header = { alg: 'HS256', typ: 'JWT' };
    const h = b64urlJson(header);
    const p = b64urlJson(payload);
    const sig = crypto.createHmac('sha256', getSecret()).update(h + '.' + p).digest('base64url');
    return h + '.' + p + '.' + sig;
}

function verifyJwt(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [h, p, sig] = parts;
    let header;
    try {
        header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    } catch {
        return null;
    }
    if (!header || header.alg !== 'HS256' || header.typ !== 'JWT') return null;
    const expect = crypto.createHmac('sha256', getSecret()).update(h + '.' + p).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expect);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    let payload;
    try {
        payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    } catch {
        return null;
    }
    const now = Math.floor(Date.now() / 1000);
    if (!payload || typeof payload !== 'object') return null;
    if (payload.iss !== issuer || payload.aud !== audience) return null;
    if (!Number.isFinite(Number(payload.iat)) || !Number.isFinite(Number(payload.exp))) return null;
    if (Number(payload.iat) > now + 30) return null;
    if (now >= Number(payload.exp)) return { expired: true, payload };
    return { expired: false, payload };
}

function parseCookies(req) {
    const hdr = String((req && req.headers && req.headers.cookie) || '');
    const out = {};
    hdr.split(';').forEach((part) => {
        const i = part.indexOf('=');
        if (i < 0) return;
        const k = part.slice(0, i).trim();
        const v = part.slice(i + 1).trim();
        try {
            out[k] = decodeURIComponent(v);
        } catch {
            out[k] = v;
        }
    });
    return out;
}

function readBearer(req) {
    const h = String((req && req.headers && req.headers.authorization) || '');
    const m = h.match(/^Bearer\s+(\S+)/i);
    return m ? m[1] : '';
}

function cookieSecure(req) {
    if (trustProxy) return true;
    return !!(req && req.secure);
}

function serializeCookie(name, value, req, extra) {
    const opts = extra || {};
    const parts = [`${name}=${encodeURIComponent(value == null ? '' : String(value))}`];
    parts.push('Path=' + (opts.path || '/'));
    if (opts.maxAgeSec != null) parts.push('Max-Age=' + Math.max(0, Number(opts.maxAgeSec)));
    parts.push('HttpOnly');
    parts.push('SameSite=' + (opts.sameSite || 'Strict'));
    if (cookieSecure(req)) parts.push('Secure');
    return parts.join('; ');
}

function appendCookie(res, line) {
    if (!res) return;
    if (typeof res.append === 'function') {
        res.append('Set-Cookie', line);
        return;
    }
    if (typeof res.setHeader !== 'function') return;
    const prev = res.getHeader('Set-Cookie');
    const list = prev == null ? [] : (Array.isArray(prev) ? prev.slice() : [String(prev)]);
    list.push(line);
    res.setHeader('Set-Cookie', list);
}

function userFromClaims(payload) {
    if (!payload || payload.sub == null) return null;
    const id = parseInt(payload.sub, 10);
    if (!id) return null;
    return {
        id,
        username: payload.username,
        role: payload.role,
        member_id: payload.member_id || null
    };
}

function claimsForUser(user, extra) {
    const now = Math.floor(Date.now() / 1000);
    return Object.assign({
        iss: issuer,
        aud: audience,
        sub: String(user.id),
        username: user.username,
        role: user.role,
        member_id: user.member_id || null,
        tv: Number(user.token_version || 0),
        iat: now
    }, extra || {});
}

/** 读取用户当前 token_version（短缓存）；用户不存在返回 null */
async function currentTokenVersion(userId) {
    const id = Number(userId);
    if (!id) return null;
    if (!pool) return 0;
    const now = Date.now();
    const hit = versionCache.get(id);
    if (hit && now - hit.at < 5000) return hit.v;
    try {
        const [rows] = await pool.query('SELECT token_version, disabled FROM users WHERE id=? LIMIT 1', [id]);
        if (!rows.length) {
            versionCache.set(id, { v: null, at: now });
            return null;
        }
        // 账号禁用即刻拒绝旧令牌（HTTP 侧不依赖 Socket 轮询）
        if (Number(rows[0].disabled) === 1) {
            versionCache.set(id, { v: null, at: now });
            return null;
        }
        const v = Number(rows[0].token_version || 0);
        versionCache.set(id, { v, at: now });
        return v;
    } catch (err) {
        throw err;
    }
}

function invalidateVersion(userId) {
    versionCache.delete(Number(userId));
}

/** 令牌与会话双向绑定：登出/会话被删后，即使旧令牌还在也无法继续使用 */
function sessionBindingOk(payload, req) {
    // 无 sid 的令牌一律不接受，避免绕过会话绑定
    if (!payload || !payload.sid) return false;
    if (!req || !req.session || req.session.user_id == null) return false;
    if (String(req.sessionID || '') !== String(payload.sid)) return false;
    return Number(req.session.user_id) === Number(payload.sub);
}

async function accessClaimsValid(payload, req) {
    if (!payload) return false;
    if (!sessionBindingOk(payload, req)) return false;
    const tv = await currentTokenVersion(payload.sub);
    if (tv == null) return false;
    return Number(payload.tv || 0) === tv;
}

async function refreshClaimsValid(payload, req) {
    if (!payload) return false;
    // 刷新令牌必须与签发时的会话绑定，登出/会话销毁后立即失效
    if (!payload.sid) return false;
    if (!req || !req.session || req.session.user_id == null) return false;
    if (String(req.sessionID || '') !== String(payload.sid)) return false;
    if (Number(req.session.user_id) !== Number(payload.sub)) return false;
    const tv = await currentTokenVersion(payload.sub);
    if (tv == null) return false;
    return Number(payload.tv || 0) === tv;
}

function persistRefreshRec(jti, rec) {
    if (!pool || !jti || !rec) return;
    pool.query(
        `INSERT INTO auth_refresh_tokens
         (jti, user_id, username, role, member_id, family_id, exp, revoked)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           user_id = VALUES(user_id),
           username = VALUES(username),
           role = VALUES(role),
           member_id = VALUES(member_id),
           family_id = VALUES(family_id),
           exp = VALUES(exp),
           revoked = VALUES(revoked)`,
        [
            jti,
            rec.userId,
            rec.username || null,
            rec.role || null,
            rec.member_id != null ? rec.member_id : null,
            rec.familyId,
            rec.exp,
            rec.revoked ? 1 : 0
        ]
    ).catch((err) => console.warn('[auth] 刷新令牌写入失败:', err.message));
}

function deleteRefreshRec(jti) {
    if (!pool || !jti) return;
    pool.query('DELETE FROM auth_refresh_tokens WHERE jti = ?', [jti])
        .catch((err) => console.warn('[auth] 刷新令牌删除失败:', err.message));
}

function pruneRefreshStore() {
    const now = Math.floor(Date.now() / 1000);
    for (const [jti, rec] of refreshStore) {
        // 已撤销令牌保留到自然过期，否则无法识别同一刷新令牌的二次使用。
        if (!rec || rec.exp <= now) refreshStore.delete(jti);
    }
    if (pool) {
        pool.query('DELETE FROM auth_refresh_tokens WHERE exp <= ?', [now])
            .catch(() => {});
    }
}

async function hydrateRefreshStore() {
    if (!pool) return;
    const now = Math.floor(Date.now() / 1000);
    const [rows] = await pool.query(
        `SELECT jti, user_id, username, role, member_id, family_id, exp, revoked
         FROM auth_refresh_tokens
         WHERE exp > ?`,
        [now]
    );
    refreshStore.clear();
    for (const row of rows || []) {
        refreshStore.set(row.jti, {
            userId: row.user_id,
            username: row.username,
            role: row.role,
            member_id: row.member_id || null,
            familyId: row.family_id,
            exp: Number(row.exp),
            revoked: Number(row.revoked) === 1
        });
    }
}

function issueTokenPair(user, opts) {
    pruneRefreshStore();
    const now = Math.floor(Date.now() / 1000);
    const sid = opts && opts.sid ? String(opts.sid) : '';
    if (!sid) throw new Error('签发令牌前必须建立 Session');
    const userWithVersion = Object.assign({}, user);
    if (opts && opts.tv != null) userWithVersion.token_version = opts.tv;
    const familyId = crypto.randomBytes(12).toString('hex');
    const atJti = crypto.randomBytes(10).toString('hex');
    const rtJti = crypto.randomBytes(12).toString('hex');
    const accessPayload = claimsForUser(userWithVersion, {
        typ: 'access',
        jti: atJti,
        exp: now + accessTtlSec,
        sid
    });
    const refreshPayload = claimsForUser(userWithVersion, {
        typ: 'refresh',
        jti: rtJti,
        fid: familyId,
        exp: now + refreshTtlSec,
        sid
    });
    refreshStore.set(rtJti, {
        userId: user.id,
        username: user.username,
        role: user.role,
        member_id: user.member_id || null,
        familyId,
        exp: refreshPayload.exp,
        revoked: false
    });
    persistRefreshRec(rtJti, refreshStore.get(rtJti));
    return {
        accessToken: signJwt(accessPayload),
        refreshToken: signJwt(refreshPayload),
        accessClaims: accessPayload,
        refreshClaims: refreshPayload
    };
}

function revokeRefreshFamily(familyId, userId) {
    const fid = String(familyId || '');
    const uid = Number(userId) || 0;
    let found = false;
    for (const rec of refreshStore.values()) {
        if (!rec) continue;
        if ((fid && String(rec.familyId) === fid) || (!fid && uid && Number(rec.userId) === uid)) {
            rec.revoked = true;
            found = true;
        }
    }
    if (pool) {
        if (fid) {
            pool.query('UPDATE auth_refresh_tokens SET revoked=1 WHERE family_id=?', [fid]).catch(() => {});
        } else if (uid) {
            pool.query('UPDATE auth_refresh_tokens SET revoked=1 WHERE user_id=?', [uid]).catch(() => {});
        }
    }
    return found;
}

async function rotateRefresh(oldPayload, sid, tv) {
    const rec = refreshStore.get(oldPayload.jti);
    if (!rec) return null;
    if (rec.revoked) {
        revokeRefreshFamily(rec.familyId, rec.userId);
        if (onRefreshReplay) {
            try { await onRefreshReplay(Number(rec.userId), 'refresh_replay'); } catch (_) { /* ignore */ }
        }
        return { reused: true };
    }
    const now = Math.floor(Date.now() / 1000);
    if (rec.exp <= now) {
        rec.revoked = true;
        persistRefreshRec(oldPayload.jti, rec);
        return { expired: true };
    }
    rec.revoked = true;
    persistRefreshRec(oldPayload.jti, rec);
    const user = {
        id: rec.userId,
        username: rec.username,
        role: rec.role,
        member_id: rec.member_id,
        token_version: tv != null ? tv : Number(oldPayload.tv || 0)
    };
    const remain = rec.exp - now;
    if (remain <= 0) {
        rec.revoked = true;
        persistRefreshRec(oldPayload.jti, rec);
        return { expired: true };
    }
    const rtJti = crypto.randomBytes(12).toString('hex');
    const atJti = crypto.randomBytes(10).toString('hex');
    const accessPayload = claimsForUser(user, {
        typ: 'access',
        jti: atJti,
        exp: now + accessTtlSec,
        sid: sid ? String(sid) : ''
    });
    const refreshPayload = claimsForUser(user, {
        typ: 'refresh',
        jti: rtJti,
        fid: rec.familyId,
        exp: now + remain,
        sid: sid ? String(sid) : ''
    });
    refreshStore.set(rtJti, {
        userId: user.id,
        username: user.username,
        role: user.role,
        member_id: rec.member_id,
        familyId: rec.familyId,
        exp: refreshPayload.exp,
        revoked: false
    });
    persistRefreshRec(rtJti, refreshStore.get(rtJti));
    const pair = {
        accessToken: signJwt(accessPayload),
        refreshToken: signJwt(refreshPayload),
        accessClaims: accessPayload,
        refreshClaims: refreshPayload,
        user
    };
    return pair;
}

async function rotateRefreshOnce(payload, sid, tv) {
    const key = String((sid || '') + '|' + (payload && payload.jti || ''));
    if (refreshLocks.has(key)) return refreshLocks.get(key);
    const task = rotateRefresh(payload, sid, tv);
    refreshLocks.set(key, task);
    try {
        return await task;
    } finally {
        refreshLocks.delete(key);
    }
}

function revokeRefreshToken(token) {
    const v = verifyJwt(token);
    const payload = v && v.payload;
    if (!payload || payload.typ !== 'refresh' || !payload.jti) return;
    const rec = refreshStore.get(payload.jti);
    if (rec) {
        rec.revoked = true;
        persistRefreshRec(payload.jti, rec);
    }
}

function setAuthCookies(req, res, pair) {
    appendCookie(res, serializeCookie(COOKIE_AT, pair.accessToken, req, { maxAgeSec: accessTtlSec }));
    appendCookie(res, serializeCookie(COOKIE_RT, pair.refreshToken, req, { maxAgeSec: refreshTtlSec }));
}

function clearAuthCookies(req, res) {
    appendCookie(res, serializeCookie(COOKIE_AT, '', req, { maxAgeSec: 0 }));
    appendCookie(res, serializeCookie(COOKIE_RT, '', req, { maxAgeSec: 0 }));
}

function tokenMeta(accessClaims, refreshClaims) {
    const exp = accessClaims && accessClaims.exp ? Number(accessClaims.exp) : 0;
    const rexp = refreshClaims && refreshClaims.exp ? Number(refreshClaims.exp) : 0;
    return {
        token_type: 'Bearer',
        expires_in: Math.max(0, exp - Math.floor(Date.now() / 1000)),
        expires_at: exp ? new Date(exp * 1000).toISOString() : null,
        refresh_expires_at: rexp ? new Date(rexp * 1000).toISOString() : null
    };
}

function issueForUser(req, res, user, opts) {
    const pair = issueTokenPair(user, {
        sid: req && req.sessionID,
        tv: user && user.token_version
    });
    setAuthCookies(req, res, pair);
    const json = tokenMeta(pair.accessClaims, pair.refreshClaims);
    if (opts && opts.includeTokens) {
        json.access_token = pair.accessToken;
        json.refresh_token = pair.refreshToken;
    }
    req.auth = pair.accessClaims;
    req.authRefresh = pair.refreshClaims;
    return json;
}

function applyUserToSession(req, user) {
    if (!req || !req.session || !user) return;
    req.session.user = {
        id: user.id,
        username: user.username,
        role: user.role,
        member_id: user.member_id || null
    };
    req.session.user_id = user.id;
    req.session.username = user.username;
    req.session.role = user.role;
    req.session.member_id = user.member_id || null;
}

async function middleware(req, res, next) {
    // 是否携带了任何令牌：用于区分「正常匿名请求」与「认证系统内部异常」
    let hadToken = false;
    try {
        const cookies = parseCookies(req);
        const bearer = readBearer(req);
        const at = bearer || cookies[COOKIE_AT] || '';
        const rt = cookies[COOKIE_RT] || '';
        hadToken = !!(at || rt);

        const atv = at ? verifyJwt(at) : null;
        if (atv && !atv.expired && atv.payload && atv.payload.typ === 'access'
            && await accessClaimsValid(atv.payload, req)) {
            req.auth = atv.payload;
            applyUserToSession(req, userFromClaims(atv.payload));
            return next();
        }

        const rtv = rt ? verifyJwt(rt) : null;
        const refreshEndpoint = String(req.path || '') === '/api/auth/refresh';
        if (!refreshEndpoint && rtv && !rtv.expired && rtv.payload && rtv.payload.typ === 'refresh'
            && await refreshClaimsValid(rtv.payload, req)) {
            const tv = await currentTokenVersion(rtv.payload.sub);
            const issued = await rotateRefreshOnce(rtv.payload, req.sessionID, tv);
            if (issued && issued.reused) {
                clearAuthCookies(req, res);
                req.authFailed = true;
                return next();
            }
            if (issued && issued.accessToken && issued.refreshToken) {
                setAuthCookies(req, res, issued);
                req.auth = issued.accessClaims;
                applyUserToSession(req, issued.user);
                return next();
            }
        }
    } catch (err) {
        console.warn('[auth] token middleware:', err && err.message ? err.message : err);
        // 认证系统内部异常（如 token_version 查询失败）必须 fail-closed：
        // 标记本次请求认证失败，禁止静默回退到 req.session.user 的旧身份。
        // 不带任何令牌的正常匿名请求不受影响。
        if (hadToken) req.authFailed = true;
    }
    return next();
}

async function refreshHandler(req, res) {
    const cookies = parseCookies(req);
    const body = req.body || {};
    const raw = body.refresh_token || cookies[COOKIE_RT] || '';
    const rtv = raw ? verifyJwt(raw) : null;
    if (!rtv || rtv.expired || !rtv.payload || rtv.payload.typ !== 'refresh') {
        clearAuthCookies(req, res);
        return res.status(401).json({ success: false, message: '刷新令牌无效或已过期，请重新登录' });
    }
    let valid = false;
    try {
        valid = await refreshClaimsValid(rtv.payload, req);
    } catch (_) {
        valid = false;
    }
    if (!valid) {
        clearAuthCookies(req, res);
        return res.status(401).json({ success: false, message: '刷新令牌已失效，请重新登录' });
    }
    const tv = await currentTokenVersion(rtv.payload.sub);
    const rotated = await rotateRefreshOnce(rtv.payload, req.sessionID, tv);
    if (!rotated || rotated.reused || rotated.expired || !rotated.accessToken) {
        clearAuthCookies(req, res);
        return res.status(401).json({ success: false, message: '刷新令牌已失效，请重新登录' });
    }
    setAuthCookies(req, res, rotated);
    applyUserToSession(req, rotated.user);
    req.auth = rotated.accessClaims;
    const meta = tokenMeta(rotated.accessClaims, rotated.refreshClaims);
    const out = {
        success: true,
        user: rotated.user,
        ...meta
    };
    if (body.refresh_token) {
        out.access_token = rotated.accessToken;
        out.refresh_token = rotated.refreshToken;
    }
    return res.json(out);
}

function logoutTokens(req, res) {
    const cookies = parseCookies(req);
    revokeRefreshToken(cookies[COOKIE_RT] || '');
    if (req.body && req.body.refresh_token) revokeRefreshToken(req.body.refresh_token);
    clearAuthCookies(req, res);
}

/** 改密/改角色/删号：吊销该用户全部刷新令牌，并让 token_version 缓存立即失效 */
function revokeUserTokens(userId) {
    const id = Number(userId);
    if (!id) return;
    versionCache.delete(id);
    for (const [jti, rec] of refreshStore) {
        if (rec && Number(rec.userId) === id) {
            rec.revoked = true;
            persistRefreshRec(jti, rec);
        }
    }
    if (pool) {
        pool.query('UPDATE auth_refresh_tokens SET revoked=1 WHERE user_id = ?', [id]).catch(() => {});
    }
}

function isCrossSiteGet(req) {
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (site === 'cross-site') return true;
    if (site === 'same-origin' || site === 'same-site' || site === 'none') return false;
    const ref = String(req.headers.origin || req.headers.referer || '');
    if (!ref) return false;
    try {
        const host = String(req.headers.host || '');
        return new URL(ref).host !== host;
    } catch {
        return true;
    }
}

module.exports = {
    get COOKIE_AT() { return COOKIE_AT; },
    get COOKIE_RT() { return COOKIE_RT; },
    configure,
    hydrateRefreshStore,
    middleware,
    issueForUser,
    refreshHandler,
    logoutTokens,
    clearAuthCookies,
    revokeUserTokens,
    invalidateVersion,
    tokenMeta,
    userFromClaims,
    isCrossSiteGet,
    getAccessTtlSec: () => accessTtlSec,
    getRefreshTtlSec: () => refreshTtlSec
};
