/**
 * 设备接入凭据：密文存储、掩码展示、生成/轮换/撤销、EMQX 认证校验。
 * 复用 secretBox（AES-256-GCM，密钥由 SESSION_SECRET 派生）。
 */
'use strict';

const crypto = require('crypto');
const secretBox = require('../../_shared/secretBox');
const audit = require('./audit');

const TYPE = 'mqtt_username_password';

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

function randomPassword() {
    return crypto.randomBytes(18).toString('base64url');
}

function safeEqual(a, b) {
    const left = Buffer.from(String(a == null ? '' : a));
    const right = Buffer.from(String(b == null ? '' : b));
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
}

async function ensureTable(db) {
    try {
        await db.query('SELECT 1 FROM device_credentials LIMIT 1');
    } catch (err) {
        if (err && err.code === 'ER_NO_SUCH_TABLE') {
            throw httpError(503, '设备凭据表尚未迁移，请先执行迁移 69');
        }
        throw err;
    }
}

async function list(db, deviceNo) {
    await ensureTable(db);
    const [rows] = await db.query(
        `SELECT c.id, c.credential_type, c.username, c.version, c.is_active,
                c.created_by, c.created_at, c.rotated_at
           FROM device_credentials c
           JOIN devices d ON d.id=c.device_id
          WHERE d.device_no=? AND c.credential_type=? AND c.is_active=1
          ORDER BY c.id DESC LIMIT 50`,
        [String(deviceNo).slice(0, 100), TYPE]
    );
    return rows.map((r) => Object.assign({}, r, { is_active: Number(r.is_active) === 1 }));
}

async function generate(db, deviceNo, actor, ctx) {
    await ensureTable(db);
    const no = String(deviceNo || '').trim().slice(0, 100);
    const [dev] = await db.query('SELECT id, device_no FROM devices WHERE device_no=? LIMIT 1', [no]);
    if (!dev.length) throw httpError(404, '设备不存在');
    const deviceId = Number(dev[0].id);
    const [[vrow]] = await db.query(
        'SELECT COALESCE(MAX(version),0) AS v FROM device_credentials WHERE device_id=? AND credential_type=?',
        [deviceId, TYPE]
    );
    const version = Number(vrow.v) + 1;
    const username = ('dev_' + no.slice(0, 45) + '_' + crypto.randomBytes(3).toString('hex')).slice(0, 64);
    const password = randomPassword();
    const ciphertext = secretBox.encrypt(password);
    const conn = await db.getConnection();
    let insertId;
    try {
        await conn.beginTransaction();
        const [oldCreds] = await conn.query(
            `SELECT credential_type, username FROM device_credentials
              WHERE device_id=? AND credential_type=? AND is_active=1`,
            [deviceId, TYPE]
        );
        await conn.query(
            `UPDATE device_credentials SET is_active=0, active_key=NULL, revoked_at=NOW()
              WHERE device_id=? AND credential_type=? AND is_active=1`,
            [deviceId, TYPE]
        );
        const [r] = await conn.query(
            `INSERT INTO device_credentials
                (device_id, credential_type, username, secret_ciphertext, version, is_active, active_key, created_by, rotated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?, NOW())`,
            [
                deviceId, TYPE, username, ciphertext, version,
                deviceId + ':' + TYPE,
                actor && actor.username ? String(actor.username).slice(0, 64) : null
            ]
        );
        insertId = r.insertId;
        await audit.writeAudit(conn, {
            deviceNo: no,
            action: 'credential.create',
            actor,
            before: oldCreds[0] ? { username: oldCreds[0].username } : null,
            after: { id: insertId, credential_type: TYPE, username, version },
            ctx
        });
        await conn.commit();
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
    return { id: insertId, username, password, version, credential_type: TYPE };
}

async function revoke(db, deviceNo, id, actor, ctx) {
    await ensureTable(db);
    const [rows] = await db.query(
        `SELECT c.id, c.username, c.credential_type
           FROM device_credentials c JOIN devices d ON d.id=c.device_id
          WHERE d.device_no=? AND c.id=? LIMIT 1`,
        [String(deviceNo).slice(0, 100), Number(id) || 0]
    );
    if (!rows.length) throw httpError(404, '凭据不存在');
    await db.query(
        'UPDATE device_credentials SET is_active=0, active_key=NULL, revoked_at=NOW() WHERE id=? AND is_active=1',
        [rows[0].id]
    );
    await audit.writeAudit(db, {
        deviceNo,
        action: 'credential.revoke',
        actor,
        before: { id: rows[0].id, username: rows[0].username, credential_type: rows[0].credential_type },
        ctx
    });
    return true;
}

/** EMQX/接入层认证：只返回是否有效，不返回凭据内容 */
async function verify(db, username, password) {
    await ensureTable(db);
    const [rows] = await db.query(
        `SELECT c.secret_ciphertext, c.username, d.id AS device_id, d.device_no, d.status,
                (SELECT MAX(s.enabled) FROM device_services s
                  WHERE s.device_id=d.id AND s.service_type IN ('gps_mqtt','mqtt')) AS service_enabled
           FROM device_credentials c JOIN devices d ON d.id=c.device_id
          WHERE c.username=? AND c.credential_type=? AND c.is_active=1
          ORDER BY c.version DESC LIMIT 1`,
        [String(username || '').slice(0, 64), TYPE]
    );
    if (!rows.length) return null;
    const row = rows[0];
    const plain = secretBox.decrypt(row.secret_ciphertext);
    if (!plain || !safeEqual(plain, password)) return null;
    if (String(row.status) !== 'enabled') return null;
    if (Number(row.service_enabled) !== 1) return null;
    try {
        await db.query(
            `UPDATE device_services SET last_seen_at=NOW()
              WHERE device_id=? AND service_type IN ('gps_mqtt','mqtt')`,
            [row.device_id]
        );
    } catch (_) { /* 认证成功不因状态回写失败而拒绝 */ }
    return { device_no: row.device_no, username: row.username };
}

module.exports = { TYPE, list, generate, revoke, verify };
