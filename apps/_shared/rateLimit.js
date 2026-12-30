/**
 * 进程内滑动窗口限流（不改表）。TRUST_PROXY=1 时才信 X-Forwarded-For。
 */

let trustProxy = false;

function configure(opts) {
    if (opts && opts.trustProxy != null) trustProxy = !!opts.trustProxy;
}

function clientIp(req) {
    if (trustProxy) {
        const xf = req.headers && req.headers['x-forwarded-for'];
        if (xf) {
            // 取最右侧一跳：反向代理（如 nginx $proxy_add_x_forwarded_for）会把真实对端追加在末尾，
            // 左侧可能是客户端伪造的值，不能作为限流判定的来源 IP。
            const parts = String(xf).split(',').map((s) => s.trim()).filter(Boolean);
            if (parts.length) return parts[parts.length - 1];
        }
        const xr = req.headers && req.headers['x-real-ip'];
        if (xr) return String(xr).trim();
    }
    return (req.socket && req.socket.remoteAddress) || '0.0.0.0';
}

function createLimiter({ windowMs, max }) {
    const buckets = new Map();
    let lastPrune = 0;

    function prune(now) {
        if (now - lastPrune < 60000) return;
        lastPrune = now;
        for (const [k, b] of buckets) {
            if (!b || now >= b.resetAt) buckets.delete(k);
        }
    }

    function bucket(key, now) {
        prune(now);
        let b = buckets.get(key);
        if (!b || now >= b.resetAt) {
            b = { count: 0, resetAt: now + windowMs };
            buckets.set(key, b);
        }
        return b;
    }

    return {
        isBlocked(key) {
            const now = Date.now();
            const b = buckets.get(key);
            if (!b || now >= b.resetAt) return { blocked: false, retryAfter: 0 };
            if (b.count >= max) {
                return { blocked: true, retryAfter: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
            }
            return { blocked: false, retryAfter: 0 };
        },
        fail(key) {
            const now = Date.now();
            const b = bucket(key, now);
            b.count += 1;
            return {
                blocked: b.count >= max,
                retryAfter: Math.max(1, Math.ceil((b.resetAt - now) / 1000))
            };
        },
        hit(key) {
            const now = Date.now();
            const blocked = this.isBlocked(key);
            if (blocked.blocked) return { ok: false, retryAfter: blocked.retryAfter };
            const b = bucket(key, now);
            b.count += 1;
            if (b.count > max) {
                return { ok: false, retryAfter: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
            }
            return { ok: true, retryAfter: 0 };
        },
        reset(key) {
            buckets.delete(key);
        }
    };
}

const loginIp = createLimiter({ windowMs: 15 * 60 * 1000, max: 30 });
const loginUser = createLimiter({ windowMs: 15 * 60 * 1000, max: 5 });
const reauthUser = createLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
const publicReport = createLimiter({ windowMs: 10 * 60 * 1000, max: 12 });
const searchGet = createLimiter({ windowMs: 60 * 1000, max: 40 });
const certGet = createLimiter({ windowMs: 60 * 1000, max: 90 });
/** 公众证件查询：按来源 IP 与证件凭证双维度限流，防止批量扫描 */
const cardViewIp = createLimiter({ windowMs: 60 * 1000, max: 30 });
const cardViewToken = createLimiter({ windowMs: 60 * 1000, max: 10 });

/**
 * 登录失败按「IP + 用户名」计数：避免攻击者仅凭用户名就把受害者账号全局锁死。
 */
function loginUserKey(req, username) {
    const ip = clientIp(req);
    const u = String(username || '').trim().toLowerCase() || '-';
    return 'u:' + ip + '|' + u;
}

function loginGate(req, username) {
    const ip = clientIp(req);
    const a = loginIp.isBlocked('ip:' + ip);
    const b = loginUser.isBlocked(loginUserKey(req, username));
    if (a.blocked || b.blocked) {
        return { ok: false, retryAfter: Math.max(a.retryAfter, b.retryAfter) };
    }
    return { ok: true, retryAfter: 0 };
}

function loginFail(req, username) {
    loginIp.fail('ip:' + clientIp(req));
    loginUser.fail(loginUserKey(req, username));
}

function loginOk(req, username) {
    loginIp.reset('ip:' + clientIp(req));
    loginUser.reset(loginUserKey(req, username));
}

/* ---------- 二次授权（敏感操作）限流 ---------- */

function reauthKey(req, uid) {
    return 'r:' + clientIp(req) + '|' + (uid == null ? '-' : String(uid));
}

function reauthGate(req, uid) {
    return reauthUser.isBlocked(reauthKey(req, uid));
}

function reauthFail(req, uid) {
    return reauthUser.fail(reauthKey(req, uid));
}

function reauthOk(req, uid) {
    reauthUser.reset(reauthKey(req, uid));
}

module.exports = {
    configure,
    clientIp,
    createLimiter,
    loginGate,
    loginFail,
    loginOk,
    reauthGate,
    reauthFail,
    reauthOk,
    publicReport,
    searchGet,
    certGet,
    cardViewIp,
    cardViewToken
};
