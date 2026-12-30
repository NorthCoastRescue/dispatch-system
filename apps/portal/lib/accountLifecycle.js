/**
 * 成员—账号生命周期
 *
 * 规则：每个 members 记录必须有且只有一个 users 账号；users 亦最多绑定一个 members。
 * 新账号密码为不可用随机值，管理员发放一次性初始化凭证，成员凭链接自行设置密码。
 * 凭证只存 SHA-256 摘要，明文仅在发放时展示一次，不写日志。
 */
'use strict';

const crypto = require('crypto');
const { pool } = require('./db');
const { hashPassword, passwordMeetsPolicy } = require('./helpers');
const roleStore = require('../../_shared/roleStore');

const INIT_TOKEN_TTL_HOURS = 72;
const USERNAME_PATTERN = /^[A-Za-z0-9_.-]{3,50}$/;

function tokenHash(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function newToken() {
    return crypto.randomBytes(32).toString('base64url');
}

async function ensure(db) {
    if (require('../../_shared/schemaContract').managed()) return true;
    const conn = db || pool;
    try {
        await conn.query("ALTER TABLE users ADD COLUMN password_pending TINYINT NOT NULL DEFAULT 0 COMMENT '1=待初始化，尚未设置密码' AFTER disabled");
    } catch (err) {
        if (!err || err.code !== 'ER_DUP_FIELDNAME') throw err;
    }
    // 禁用原因区分：admin=管理员主动禁用；member=成员停用联动禁用
    for (const ddl of [
        "ALTER TABLE users ADD COLUMN disabled_admin TINYINT NOT NULL DEFAULT 0 COMMENT '1=管理员主动禁用（成员恢复不解除）' AFTER disabled",
        "ALTER TABLE users ADD COLUMN disabled_member TINYINT NOT NULL DEFAULT 0 COMMENT '1=成员停用联动禁用（成员恢复自动解除）' AFTER disabled_admin"
    ]) {
        try {
            await conn.query(ddl);
        } catch (err) {
            if (!err || err.code !== 'ER_DUP_FIELDNAME') throw err;
        }
    }
    await conn.query(`CREATE TABLE IF NOT EXISTS user_init_tokens (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        user_id INT NOT NULL,
        token_hash CHAR(64) NOT NULL,
        expires_at DATETIME NOT NULL,
        used_at DATETIME NULL,
        revoked_at DATETIME NULL,
        created_by_user_id INT NULL,
        created_by_username VARCHAR(64) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_init_token_hash (token_hash),
        KEY idx_init_user (user_id, created_at),
        CONSTRAINT fk_init_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='账号一次性初始化凭证'`);
}

/** 兼容旧库：确保账号相关列/表存在（进程内只执行一次） */
let ensureOnce = null;
function ensureReady(db) {
    if (!ensureOnce) {
        ensureOnce = ensure(db).catch((err) => {
            ensureOnce = null;
            throw err;
        });
    }
    return ensureOnce;
}

async function usernameTaken(db, username) {
    const [rows] = await db.query('SELECT id FROM users WHERE username=? LIMIT 1', [username]);
    return rows.length > 0;
}

/** 生成唯一登录名：优先管理员指定，其次编号，否则 v<memberId>；冲突时追加序号 */
async function generateUsername(db, preferredUsername, badgeNumber, memberId) {
    const preferred = String(preferredUsername == null ? '' : preferredUsername).trim();
    const badge = String(badgeNumber == null ? '' : badgeNumber).trim();
    let base = USERNAME_PATTERN.test(preferred) ? preferred
        : (USERNAME_PATTERN.test(badge) ? badge : ('v' + memberId));
    if (base.length > 44) base = base.slice(0, 44);
    for (let i = 0; i < 20; i += 1) {
        const candidate = i === 0 ? base : base + '-' + (i + 1);
        if (!(await usernameTaken(db, candidate))) return candidate;
    }
    return base + '-' + crypto.randomBytes(3).toString('hex');
}

/**
 * 为成员创建唯一账号（须在成员创建事务内调用）。
 * opts.password 若提供且符合密码策略，则直接启用；否则进入待初始化并签发凭证。
 */
async function createUserForMember(db, opts) {
    const memberId = Number(opts && opts.memberId);
    if (!memberId) throw new Error('createUserForMember: memberId required');
    const lock = await db.query('SELECT id, badge_number, status FROM members WHERE id=? FOR UPDATE', [memberId]);
    if (!lock[0].length) throw new Error('成员不存在');

    const exists = await db.query('SELECT id FROM users WHERE member_id=? LIMIT 1', [memberId]);
    if (exists[0].length) {
        const err = new Error('该成员已有账号');
        err.code = 'ACCOUNT_EXISTS';
        throw err;
    }

    const username = await generateUsername(db, opts.username, opts.badgeNumber != null ? opts.badgeNumber : lock[0][0].badge_number, memberId);
    const usePassword = !!(opts.password && passwordMeetsPolicy(opts.password));
    // 待初始化账号写入不可用随机密码，任何默认/共享密码都不会存在
    const passwordHash = usePassword
        ? await hashPassword(opts.password)
        : await hashPassword(crypto.randomBytes(32).toString('hex'));

    let userId;
    try {
        // 成员已停用时开户：账号直接进入“成员停用联动禁用”，恢复成员后才可登录
        const memberInactive = String(lock[0][0].status) !== 'active' ? 1 : 0;
        const [ins] = await db.query(
            'INSERT INTO users (username, password_hash, member_id, role, password_pending, disabled, disabled_member) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [username, passwordHash, memberId, 'member', usePassword ? 0 : 1, memberInactive, memberInactive]
        );
        userId = ins.insertId;
    } catch (err) {
        if (err && err.code === 'ER_DUP_ENTRY') {
            const friendly = new Error('账号创建失败：登录名或成员绑定已存在');
            friendly.code = 'ACCOUNT_EXISTS';
            throw friendly;
        }
        throw err;
    }

    if (usePassword) return { userId, username, token: null, expiresAt: null };
    const token = await issueInitToken(db, userId, opts.actor);
    return { userId, username, token: token.token, expiresAt: token.expiresAt };
}

/** 签发一次性初始化凭证：作废旧凭证，账号重新进入待初始化 */
async function issueInitToken(db, userId, actor) {
    const uid = Number(userId);
    if (!uid) throw new Error('issueInitToken: userId required');
    await db.query(
        'UPDATE user_init_tokens SET revoked_at=NOW() WHERE user_id=? AND used_at IS NULL AND revoked_at IS NULL',
        [uid]
    );
    await db.query('UPDATE users SET password_pending=1 WHERE id=?', [uid]);
    const token = newToken();
    const hours = INIT_TOKEN_TTL_HOURS;
    await db.query(
        `INSERT INTO user_init_tokens (user_id, token_hash, expires_at, created_by_user_id, created_by_username)
         VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? HOUR), ?, ?)`,
        [uid, tokenHash(token), hours, (actor && actor.id) || null, (actor && actor.username) || null]
    );
    const [rows] = await db.query(
        'SELECT expires_at FROM user_init_tokens WHERE token_hash=? LIMIT 1',
        [tokenHash(token)]
    );
    return { token, expiresAt: rows[0] ? rows[0].expires_at : null, ttlHours: hours };
}

/** 只读查凭证（用于展示初始化页面），不消费 */
async function findInitToken(db, token) {
    const conn = db || pool;
    const [rows] = await conn.query(
        `SELECT t.id, t.user_id, t.expires_at, t.used_at, t.revoked_at, (t.expires_at > NOW()) AS not_expired,
                u.username, u.password_pending, u.disabled, u.member_id, v.name AS member_name
           FROM user_init_tokens t
           JOIN users u ON u.id = t.user_id
           LEFT JOIN members v ON v.id = u.member_id
          WHERE t.token_hash=? LIMIT 1`,
        [tokenHash(token)]
    );
    const row = rows[0] || null;
    if (!row) return { valid: false, reason: 'not_found' };
    if (row.used_at) return { valid: false, reason: 'used' };
    if (row.revoked_at) return { valid: false, reason: 'revoked' };
    if (Number(row.not_expired) !== 1) return { valid: false, reason: 'expired' };
    if (Number(row.password_pending) !== 1) return { valid: false, reason: 'already_set' };
    return { valid: true, row };
}

/** 消费凭证并设置新密码（事务 + 行锁，保证一次性） */
async function redeemInitToken(token, plainPassword) {
    if (!passwordMeetsPolicy(plainPassword)) {
        const err = new Error('密码不符合策略');
        err.code = 'BAD_PASSWORD';
        throw err;
    }
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [rows] = await conn.query(
            `SELECT *, (expires_at > NOW()) AS not_expired FROM user_init_tokens WHERE token_hash=? FOR UPDATE`,
            [tokenHash(token)]
        );
        const row = rows[0];
        if (!row) {
            const err = new Error('初始化链接无效');
            err.code = 'TOKEN_INVALID';
            throw err;
        }
        if (row.used_at || row.revoked_at) {
            const err = new Error('初始化链接已使用或已失效');
            err.code = 'TOKEN_USED';
            throw err;
        }
        if (Number(row.not_expired) !== 1) {
            const err = new Error('初始化链接已过期');
            err.code = 'TOKEN_EXPIRED';
            throw err;
        }
        const [users] = await conn.query('SELECT id, username, member_id, password_pending FROM users WHERE id=? FOR UPDATE', [row.user_id]);
        const user = users[0];
        if (!user || Number(user.password_pending) !== 1) {
            const err = new Error('账号已初始化，请直接登录或联系管理员重置');
            err.code = 'ALREADY_SET';
            throw err;
        }
        const hash = await hashPassword(plainPassword);
        await conn.query('UPDATE users SET password_hash=?, password_pending=0, token_version=token_version+1 WHERE id=?', [hash, user.id]);
        await conn.query('UPDATE user_init_tokens SET used_at=NOW() WHERE id=? AND used_at IS NULL', [row.id]);
        await conn.commit();
        return { userId: Number(user.id), username: user.username, memberId: user.member_id == null ? null : Number(user.member_id) };
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
}

/** 账号状态摘要：初始化状态、登录启用状态、有效凭证 */
async function accountState(db, userId) {
    const conn = db || pool;
    const [rows] = await conn.query(
        `SELECT u.id, u.username, u.disabled, u.password_pending, u.last_login,
                t.expires_at AS token_expires_at
           FROM users u
           LEFT JOIN user_init_tokens t
             ON t.user_id = u.id AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > NOW()
          WHERE u.id=? ORDER BY t.id DESC LIMIT 1`,
        [Number(userId)]
    );
    const row = rows[0];
    if (!row) return null;
    const fmt = (v) => (v ? new Date(v).toLocaleString('zh-CN', { hour12: false }) : null);
    return {
        disabled: Number(row.disabled) === 1,
        passwordPending: Number(row.password_pending) === 1,
        lastLogin: fmt(row.last_login),
        activeTokenExpiresAt: fmt(row.token_expires_at)
    };
}

/** 吊销账号全部凭证：token_version+1、清刷新令牌、销毁会话、断开 Socket */
async function invalidateAccount(db, userIds) {
    return roleStore.invalidateUsers(db || pool, userIds);
}

/**
 * 成员状态联动账号（必须在调用方事务内、members 行已锁定后调用）。
 * 只改 disabled_member 与生效的 disabled，不动 disabled_admin。
 * 返回 becameDisabled=true 表示本次由可登录变为禁用，调用方提交事务后应吊销凭证。
 */
async function syncMemberAccountState(db, memberId, memberStatus) {
    const vid = Number(memberId);
    if (!vid) return { userId: null, changed: false, becameDisabled: false };
    const [rows] = await db.query(
        `SELECT id, username, disabled, disabled_admin, disabled_member
           FROM users WHERE member_id=? FOR UPDATE`, [vid]);
    if (!rows.length) return { userId: null, changed: false, becameDisabled: false };
    const u = rows[0];
    const nextMember = String(memberStatus) === 'active' ? 0 : 1;
    const nextDisabled = (Number(u.disabled_admin) === 1 || nextMember === 1) ? 1 : 0;
    const changed = Number(u.disabled_member) !== nextMember || Number(u.disabled) !== nextDisabled;
    if (changed) {
        await db.query('UPDATE users SET disabled_member=?, disabled=? WHERE id=?',
            [nextMember, nextDisabled, u.id]);
        // 离队/恢复都重新走授权流程：登录能力恢复不等于原模块权限自动恢复。
        if (Number(u.disabled_member) !== nextMember) {
            try {
                await db.query('DELETE FROM perm_user_roles WHERE user_id=?', [u.id]);
            } catch (err) {
                if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
            }
        }
    }
    return {
        userId: Number(u.id),
        username: u.username,
        changed,
        becameDisabled: changed && nextDisabled === 1 && Number(u.disabled) === 0,
        before: {
            member_status: memberStatus,
            disabled: Number(u.disabled) === 1,
            disabled_admin: Number(u.disabled_admin) === 1,
            disabled_member: Number(u.disabled_member) === 1
        },
        after: {
            member_status: memberStatus,
            disabled: nextDisabled === 1,
            disabled_admin: Number(u.disabled_admin) === 1,
            disabled_member: nextMember === 1
        }
    };
}

/**
 * 管理员单独启停账号（独立事务）。
 * 启用时若绑定成员仍停用则拒绝，避免绕过成员状态；
 * 启用只解除 disabled_admin，成员联动禁用的原因保持不变。
 */
async function setAdminDisabled(userId, disabled) {
    const uid = Number(userId);
    if (!uid) return { ok: false, code: 'NOT_FOUND' };
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [u0] = await conn.query('SELECT member_id FROM users WHERE id=? LIMIT 1', [uid]);
        if (!u0.length) { await conn.rollback(); return { ok: false, code: 'NOT_FOUND' }; }
        let memberStatus = null;
        // 与成员联动路径保持相同加锁顺序：members -> users，避免死锁
        if (u0[0].member_id != null) {
            const [v] = await conn.query('SELECT status FROM members WHERE id=? FOR UPDATE', [u0[0].member_id]);
            memberStatus = v.length ? String(v[0].status) : null;
        }
        const [rows] = await conn.query(
            'SELECT id, username, disabled, disabled_admin, disabled_member FROM users WHERE id=? FOR UPDATE', [uid]);
        const u = rows[0];
        if (!disabled && memberStatus && memberStatus !== 'active') {
            await conn.rollback();
            return { ok: false, code: 'MEMBER_INACTIVE', memberStatus };
        }
        const nextAdmin = disabled ? 1 : 0;
        let nextMember = Number(u.disabled_member) === 1 ? 1 : 0;
        if (memberStatus) nextMember = memberStatus === 'active' ? 0 : 1;
        const nextDisabled = (nextAdmin === 1 || nextMember === 1) ? 1 : 0;
        await conn.query('UPDATE users SET disabled_admin=?, disabled_member=?, disabled=? WHERE id=?',
            [nextAdmin, nextMember, nextDisabled, uid]);
        await conn.commit();
        const becameDisabled = nextDisabled === 1 && Number(u.disabled) === 0;
        if (becameDisabled) await invalidateAccount(pool, [uid]);
        return {
            ok: true,
            userId: uid,
            username: u.username,
            member_status: memberStatus,
            before: {
                disabled: Number(u.disabled) === 1,
                disabled_admin: Number(u.disabled_admin) === 1,
                disabled_member: Number(u.disabled_member) === 1
            },
            after: { disabled: nextDisabled === 1, disabled_admin: nextAdmin === 1, disabled_member: nextMember === 1 }
        };
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
}

module.exports = {
    INIT_TOKEN_TTL_HOURS,
    ensure,
    ensureReady,
    createUserForMember,
    issueInitToken,
    findInitToken,
    redeemInitToken,
    accountState,
    tokenHash,
    invalidateAccount,
    syncMemberAccountState,
    setAdminDisabled
};
