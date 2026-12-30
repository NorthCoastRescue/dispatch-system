/**
 * 中央认证核心：唯一负责「身份识别 + 登录/登出 + 凭证失效」。
 *
 * - 授权（能不能做）仍由 permissions.js 负责，二者通过 authGuard 协作，互不替代。
 * - Portal / RMS 登录、登出、账号失效都必须走本模块，不允许模块自行实现一套。
 */
'use strict';

const bcrypt = require('bcryptjs');
const authTokens = require('./authTokens');
const authSecurity = require('./authSecurity');
const authEvents = require('./authEvents');
const { ensureUnifiedSession, setUnifiedSession } = require('./session');

let dummyHashPromise = null;

/** 用户不存在时也执行一次 bcrypt，抹平登录响应时间差 */
function dummyPasswordHash() {
    if (!dummyHashPromise) {
        dummyHashPromise = bcrypt.hash(require('crypto').randomBytes(18).toString('hex'), 12);
    }
    return dummyHashPromise;
}

async function verifyPassword(plain, hash) {
    if (!hash) return false;
    if (hash.startsWith('$2a$') || hash.startsWith('$2b$') || hash.startsWith('$2y$')) {
        return bcrypt.compare(plain, hash.replace(/^\$2y\$/, '$2b$'));
    }
    return false;
}

async function hashPassword(plain) {
    return bcrypt.hash(plain, 12);
}

/** 当前请求的可信身份（预览请求返回模拟身份，已在服务端校验） */
function authenticate(req) {
    return ensureUnifiedSession(req);
}

/** 登录成功后：重建会话 + 写入统一身份 + 签发令牌（token_version 取库值） */
function establishSession(req, res, user) {
    return new Promise((resolve, reject) => {
        req.session.regenerate((err) => {
            if (err) return reject(err);
            const sessionUser = {
                id: user.id,
                username: user.username,
                role: user.role,
                member_id: user.member_id || null,
                token_version: Number(user.token_version || 0)
            };
            setUnifiedSession(req, sessionUser);
            // 必须等会话落库后再让调用方重定向：浏览器会立刻请求下一页，
            // 若此时会话尚未写入存储，会被判定为未登录并退回登录页（无错误提示）。
            req.session.save((saveErr) => {
                if (saveErr) return reject(saveErr);
                const auth = authTokens.issueForUser(req, res, sessionUser);
                resolve({ user: sessionUser, auth });
            });
        });
    });
}

/**
 * 统一登录：密码 + 2FA + 会话重建 + 令牌签发。
 * @returns {{ok:true,user:object,auth:object}|{ok:false,status:number,message:string,need2fa?:boolean}}
 */
async function login(opts) {
    const o = opts || {};
    const req = o.req;
    const res = o.res;
    const source = o.source || 'portal';
    const username = String(o.username || '').trim();
    const password = String(o.password || '');
    const totp = String(o.totp || '').trim();

    const started = await authSecurity.beginLogin(req, username, source);
    if (!started.ok) {
        return { ok: false, status: started.status || 429, message: started.error || '登录过于频繁' };
    }

    // 第二步：已通过密码、等待动态验证码
    const pending = authSecurity.getPending2fa(req);
    if (pending && totp) {
        const user = await authSecurity.loadUserById(pending.id);
        if (!user || Number(user.disabled) === 1) {
            authSecurity.clearPending2fa(req);
            return { ok: false, status: 403, message: '该账号已被禁用，请联系管理员' };
        }
        if (Number(user.password_pending) === 1) {
            authSecurity.clearPending2fa(req);
            return { ok: false, status: 403, message: '该账号尚未完成初始化，请先使用初始化链接设置密码' };
        }
        const totpOk = Number(user.totp_enabled) === 1
            ? await authSecurity.verifyUserTotp(user, totp)
            : false;
        if (!totpOk) {
            const fail = await authSecurity.failLogin(req, pending.username, 'bad_totp', source, pending.id);
            return {
                ok: false,
                status: 401,
                need2fa: true,
                message: fail.locked ? fail.error : '动态验证码不正确'
            };
        }
        authSecurity.clearPending2fa(req);
        await authSecurity.succeedLogin(req, user, source);
        const established = await establishSession(req, res, user);
        return Object.assign({ ok: true }, established);
    }

    // 第一步：账号密码
    const user = await authSecurity.loadUserByUsername(username);
    const hash = user ? String(user.password_hash || '') : await dummyPasswordHash();
    const passwordOk = await verifyPassword(password, hash);
    if (!user || !passwordOk) {
        const fail = await authSecurity.failLogin(
            req,
            username,
            user ? 'bad_password' : 'no_user',
            source,
            user && user.id
        );
        return { ok: false, status: 401, message: fail.locked ? fail.error : '账号或密码错误' };
    }
    if (Number(user.disabled) === 1) {
        return { ok: false, status: 403, message: '该账号已被禁用，请联系管理员' };
    }
    if (Number(user.password_pending) === 1) {
        return { ok: false, status: 403, message: '该账号尚未完成初始化，请先使用初始化链接设置密码' };
    }
    if (Number(user.totp_enabled) === 1) {
        authSecurity.setPending2fa(req, user);
        return { ok: false, status: 200, need2fa: true, message: '请输入动态验证码' };
    }
    await authSecurity.succeedLogin(req, user, source);
    const established = await establishSession(req, res, user);
    return Object.assign({ ok: true }, established);
}

/**
 * 统一登出：吊销刷新令牌 + 销毁会话 + 断开该账号已建立的 Socket。
 * 认证上下文不明确时也照常清理本请求的凭证（默认安全），但不影响其他会话。
 */
async function logout(req, res) {
    const user = authenticate(req);
    authTokens.logoutTokens(req, res);
    if (user && Number(user.id) > 0) {
        authEvents.emitUserInvalidated([Number(user.id)], 'logout');
    }
    await new Promise((resolve, reject) => {
        if (!req.session) return resolve();
        req.session.destroy((err) => {
            if (err) return reject(err);
            resolve();
        });
    });
}

/** 账号级失效：令牌版本 + 刷新令牌 + 会话 + Socket 一次完成 */
async function invalidateUser(userId, reason) {
    const id = Number(userId) || 0;
    if (!id) return;
    await authSecurity.invalidateAuthState(id);
    authTokens.revokeUserTokens(id);
    authEvents.emitUserInvalidated([id], reason || 'invalidate');
    return { ok: true, userId: id };
}

/** 会话是否仍存在于服务端存储（用于 Socket 周期校验，识别登出/过期） */
function sessionAlive(req) {
    return new Promise((resolve) => {
        const store = req && req.sessionStore;
        const sid = req && req.sessionID;
        if (!store || !sid || typeof store.get !== 'function') return resolve(false);
        try {
            store.get(sid, (err, sess) => {
                if (err || !sess) return resolve(false);
                const raw = sess.cookie && sess.cookie.expires ? sess.cookie.expires : null;
                const exp = raw ? new Date(raw).getTime() : 0;
                resolve(!exp || exp > Date.now());
            });
        } catch (_) {
            resolve(false);
        }
    });
}

/** Socket 失效广播：账号失效时断开该账号所有连接（与 server.js 共用同一实现） */
function attachSocket(io) {
    authEvents.onUserInvalidated((ids) => {
        if (!io) return;
        const nsp = io.of('/');
        for (const id of ids) {
            authTokens.invalidateVersion(id);
            const room = nsp.adapter.rooms.get('user:' + id);
            if (!room) continue;
            for (const sid of Array.from(room)) {
                const sock = nsp.sockets.get(sid);
                if (!sock) continue;
                try { sock.emit('auth_error', { message: '权限或账号状态已变化，请重新登录' }); } catch (_) { /* ignore */ }
                try { sock.disconnect(true); } catch (_) { /* ignore */ }
            }
        }
    });
}

module.exports = {
    authenticate,
    login,
    logout,
    invalidateUser,
    sessionAlive,
    attachSocket,
    verifyPassword,
    hashPassword,
    dummyPasswordHash,
    passwordMeetsPolicy
};

/** 密码策略（与 Portal 表单保持一致） */
function passwordMeetsPolicy(plain) {
    const s = String(plain || '');
    if (s.length < 8 || Buffer.byteLength(s, 'utf8') > 72) return false;
    if (!/[a-z]/.test(s)) return false;
    if (!/[A-Z]/.test(s)) return false;
    if (!/[0-9]/.test(s)) return false;
    if (!/[^A-Za-z0-9]/.test(s)) return false;
    return true;
}
