/**
 * 二维码位置（QR Codes）
 *
 * 设计要点：
 * - 二维码 token 由服务端随机生成（24 字节 → base64url），不使用自增 ID；
 * - 位置（经纬度 / 建筑楼层平面坐标 / 区域）只存在服务端，公开上报时由服务端按 token 解析；
 * - 二维码可停用、可撤销，可选失效时间；
 * - 每次上报落一条 qr_reports 快照，便于追溯与防重复提交。
 */
'use strict';

const crypto = require('crypto');

const LOCATION_TYPES = new Set(['outdoor', 'indoor']);
const STATUS = { ACTIVE: 'active', DISABLED: 'disabled', REVOKED: 'revoked' };
const TOKEN_BYTES = 24;
const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{1,31}$/;
const ZONE_RE = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;

let ready = null;

function fail(message) {
    const err = new Error(message);
    err.expose = true;
    return err;
}

function asText(value, max) {
    return String(value == null ? '' : value).trim().slice(0, max);
}

function asInt(value) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : 0;
}

function asCoord(value, min, max, label) {
    if (value == null || String(value).trim() === '') throw fail('请填写' + label);
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) throw fail(label + '不合法');
    return n;
}

function asUnit(value, label) {
    if (value == null || String(value).trim() === '') throw fail('请填写' + label);
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 1) throw fail(label + '必须是 0~1 之间的相对坐标');
    return Math.round(n * 10000) / 10000;
}

function toMysqlDate(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
}

function parseExpiry(raw) {
    if (raw == null || raw === '') return null;
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) throw fail('失效时间格式不正确');
    if (d.getTime() <= Date.now()) throw fail('失效时间必须晚于当前时间');
    return toMysqlDate(d);
}

function labelOf(input) {
    const name = input.name;
    if (input.location_type === 'outdoor') {
        return name + '（室外 ' + input.latitude.toFixed(5) + ', ' + input.longitude.toFixed(5) + '）';
    }
    const building = input.building_name || input.building_id;
    const floor = input.floor_name || input.floor_id;
    let label = name + '（' + building + ' ' + floor;
    if (input.zone_name) label += ' ' + input.zone_name;
    label += '）';
    return label.slice(0, 255);
}

/** 表单入参归一化 + 校验（新增与修改共用） */
function normalizeInput(raw) {
    const src = raw || {};
    const name = asText(src.name, 128);
    if (!name) throw fail('请填写二维码名称');
    const locationType = String(src.location_type || '').trim().toLowerCase();
    if (!LOCATION_TYPES.has(locationType)) throw fail('位置类型只能是室外或室内');

    const base = {
        name,
        remark: asText(src.remark, 255) || null,
        location_type: locationType,
        expires_at: parseExpiry(src.expires_at)
    };

    if (locationType === 'outdoor') {
        base.latitude = asCoord(src.latitude, -90, 90, '纬度');
        base.longitude = asCoord(src.longitude, -180, 180, '经度');
        base.building_id = null;
        base.building_name = null;
        base.floor_id = null;
        base.floor_name = null;
        base.floor_plan_id = null;
        base.x = null;
        base.y = null;
        base.zone_id = null;
        base.zone_name = null;
    } else {
        const buildingId = asText(src.building_id, 32).toUpperCase();
        if (!CODE_RE.test(buildingId)) throw fail('建筑编号格式不正确');
        const floorId = asText(src.floor_id, 32).toUpperCase();
        if (!CODE_RE.test(floorId)) throw fail('楼层编号格式不正确');
        base.building_id = buildingId;
        base.building_name = asText(src.building_name, 128) || buildingId;
        base.floor_id = floorId;
        base.floor_name = asText(src.floor_name, 64) || floorId;
        base.floor_plan_id = asInt(src.floor_plan_id) || null;
        base.x = asUnit(src.x, '横坐标 x');
        base.y = asUnit(src.y, '纵坐标 y');
        const zoneId = asText(src.zone_id, 32).toUpperCase();
        if (zoneId && !ZONE_RE.test(zoneId)) throw fail('区域编号格式不正确');
        base.zone_id = zoneId || null;
        base.zone_name = zoneId ? (asText(src.zone_name, 128) || zoneId) : null;
        base.latitude = null;
        base.longitude = null;
    }

    base.location_label = labelOf(base);
    return base;
}

async function ensure(db) {
    if (require('../../_shared/schemaContract').managed()) return true;
    if (ready) return ready;
    ready = (async () => {
        await db.query(`
            CREATE TABLE IF NOT EXISTS qr_codes (
                id INT UNSIGNED NOT NULL AUTO_INCREMENT,
                token VARCHAR(64) NOT NULL COMMENT '公开唯一 token，随机生成',
                name VARCHAR(128) NOT NULL,
                remark VARCHAR(255) NULL COMMENT '二维码备注',
                location_type VARCHAR(16) NOT NULL DEFAULT 'outdoor' COMMENT 'outdoor / indoor',
                latitude DOUBLE NULL,
                longitude DOUBLE NULL,
                building_id VARCHAR(32) NULL,
                building_name VARCHAR(128) NULL,
                floor_id VARCHAR(32) NULL,
                floor_name VARCHAR(64) NULL,
                floor_plan_id INT UNSIGNED NULL,
                x DOUBLE NULL COMMENT '0~1 归一化横坐标',
                y DOUBLE NULL COMMENT '0~1 归一化纵坐标',
                zone_id VARCHAR(32) NULL,
                zone_name VARCHAR(128) NULL,
                location_label VARCHAR(255) NOT NULL,
                status VARCHAR(16) NOT NULL DEFAULT 'active' COMMENT 'active / disabled / revoked',
                expires_at DATETIME NULL,
                created_by VARCHAR(64) NULL,
                updated_by VARCHAR(64) NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                revoked_at DATETIME NULL,
                revoked_by VARCHAR(64) NULL,
                PRIMARY KEY (id),
                UNIQUE KEY uk_qr_token (token),
                KEY idx_qr_status (status),
                KEY idx_qr_type (location_type)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
              COMMENT='上报二维码'
        `);
        // 兼容旧库：补充备注列（已存在则忽略）
        try {
            await db.query("ALTER TABLE qr_codes ADD COLUMN remark VARCHAR(255) NULL COMMENT '二维码备注' AFTER name");
        } catch (err) {
            if (!err || err.code !== 'ER_DUP_FIELDNAME') throw err;
        }
        await db.query(`
            CREATE TABLE IF NOT EXISTS qr_reports (
                id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
                qr_id INT UNSIGNED NOT NULL,
                token VARCHAR(64) NOT NULL,
                report_no VARCHAR(32) NOT NULL,
                event_id INT UNSIGNED NULL,
                report_type VARCHAR(32) NULL,
                title VARCHAR(255) NULL,
                location_type VARCHAR(16) NOT NULL DEFAULT 'outdoor',
                latitude DOUBLE NULL,
                longitude DOUBLE NULL,
                building_id VARCHAR(32) NULL,
                floor_id VARCHAR(32) NULL,
                floor_plan_id INT UNSIGNED NULL,
                x DOUBLE NULL,
                y DOUBLE NULL,
                zone_id VARCHAR(32) NULL,
                location_label VARCHAR(255) NOT NULL,
                content_hash CHAR(64) NULL,
                client_ip VARCHAR(64) NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (id),
                UNIQUE KEY uk_qr_report_no (report_no),
                KEY idx_qr_report_qr (qr_id, created_at),
                KEY idx_qr_report_ip (client_ip, created_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
              COMMENT='二维码上报记录'
        `);
    })().catch((err) => {
        ready = null;
        throw err;
    });
    return ready;
}

function newToken() {
    return crypto.randomBytes(TOKEN_BYTES).toString('base64url');
}

async function createQr(db, raw, actor) {
    await ensure(db);
    const input = normalizeInput(raw);
    let token = '';
    for (let i = 0; i < 5; i++) {
        const candidate = newToken();
        const [rows] = await db.query('SELECT id FROM qr_codes WHERE token = ? LIMIT 1', [candidate]);
        if (!rows.length) { token = candidate; break; }
    }
    if (!token) throw fail('生成 token 失败，请重试');
    const username = asText(actor && actor.username, 64) || null;
    const [result] = await db.query(
        `INSERT INTO qr_codes
            (token, name, remark, location_type, latitude, longitude, building_id, building_name,
             floor_id, floor_name, floor_plan_id, x, y, zone_id, zone_name, location_label,
             status, expires_at, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        [token, input.name, input.remark, input.location_type, input.latitude, input.longitude,
            input.building_id, input.building_name, input.floor_id, input.floor_name,
            input.floor_plan_id, input.x, input.y, input.zone_id, input.zone_name,
            input.location_label, input.expires_at, username, username]
    );
    return { id: result.insertId, token };
}

async function getQr(db, id) {
    await ensure(db);
    const [rows] = await db.query('SELECT * FROM qr_codes WHERE id = ? LIMIT 1', [id]);
    return rows[0] || null;
}

async function updateQr(db, id, raw, actor) {
    await ensure(db);
    const current = await getQr(db, id);
    if (!current) throw fail('二维码不存在');
    if (current.status === STATUS.REVOKED) throw fail('已撤销的二维码不能修改');
    const input = normalizeInput(raw);
    const username = asText(actor && actor.username, 64) || null;
    await db.query(
        `UPDATE qr_codes
            SET name = ?, remark = ?, location_type = ?, latitude = ?, longitude = ?,
                building_id = ?, building_name = ?, floor_id = ?, floor_name = ?,
                floor_plan_id = ?, x = ?, y = ?, zone_id = ?, zone_name = ?,
                location_label = ?, expires_at = ?, updated_by = ?
          WHERE id = ?`,
        [input.name, input.remark, input.location_type, input.latitude, input.longitude,
            input.building_id, input.building_name, input.floor_id, input.floor_name,
            input.floor_plan_id, input.x, input.y, input.zone_id, input.zone_name,
            input.location_label, input.expires_at, username, id]
    );
    return true;
}

/** 解除二维码与建筑/楼层/平面图/区域的关联（保留 token 与上报历史） */
async function detachLocation(db, id, actor) {
    await ensure(db);
    const current = await getQr(db, id);
    if (!current) throw fail('二维码不存在');
    if (current.status === STATUS.REVOKED) throw fail('已撤销的二维码不能修改');
    const username = asText(actor && actor.username, 64) || null;
    await db.query(
        `UPDATE qr_codes
            SET location_type = 'outdoor', latitude = NULL, longitude = NULL,
                building_id = NULL, building_name = NULL, floor_id = NULL, floor_name = NULL,
                floor_plan_id = NULL, x = NULL, y = NULL, zone_id = NULL, zone_name = NULL,
                location_label = ?, updated_by = ?
          WHERE id = ?`,
        [asText(current.name, 96) + '（位置待重新关联）', username, id]
    );
    return true;
}

async function setEnabled(db, id, enabled, actor) {
    await ensure(db);
    const current = await getQr(db, id);
    if (!current) throw fail('二维码不存在');
    if (current.status === STATUS.REVOKED) throw fail('已撤销的二维码不能重新启用');
    const status = enabled ? STATUS.ACTIVE : STATUS.DISABLED;
    await db.query('UPDATE qr_codes SET status = ?, updated_by = ? WHERE id = ?',
        [status, asText(actor && actor.username, 64) || null, id]);
    return status;
}

/**
 * 删除二维码
 * - 默认：已产生上报记录时拒绝删除，提示改用停用/撤销
 * - force：保留 qr_reports 历史快照与 events（仅解除 qr_id 引用）后物理删除
 */
async function deleteQr(db, id, options) {
    await ensure(db);
    const current = await getQr(db, id);
    if (!current) throw fail('二维码不存在');
    const [reportRows] = await db.query('SELECT COUNT(*) AS n FROM qr_reports WHERE qr_id = ?', [id]);
    const reportCount = Number(reportRows[0] && reportRows[0].n) || 0;
    const [eventRows] = await db.query('SELECT COUNT(*) AS n FROM events WHERE qr_id = ?', [id]);
    const eventCount = Number(eventRows[0] && eventRows[0].n) || 0;
    const force = !!(options && options.force);
    if ((reportCount > 0 || eventCount > 0) && !force) {
        const err = fail('该二维码已产生上报记录，不能直接删除');
        err.code = 'QR_IN_USE';
        err.meta = { report_count: reportCount, event_count: eventCount };
        throw err;
    }
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        if (eventCount > 0) {
            // 事件本体与上报编号保留，只解除对二维码的引用
            await conn.query('UPDATE events SET qr_id = NULL WHERE qr_id = ?', [id]);
        }
        await conn.query('DELETE FROM qr_codes WHERE id = ?', [id]);
        await conn.commit();
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
    return { report_count: reportCount, event_count: eventCount };
}

async function revoke(db, id, actor) {
    await ensure(db);
    const current = await getQr(db, id);
    if (!current) throw fail('二维码不存在');
    if (current.status === STATUS.REVOKED) return true;
    const username = asText(actor && actor.username, 64) || null;
    await db.query(
        `UPDATE qr_codes SET status = 'revoked', revoked_at = NOW(), revoked_by = ?, updated_by = ? WHERE id = ?`,
        [username, username, id]
    );
    return true;
}

function statusOf(row) {
    const status = String(row.status || STATUS.ACTIVE);
    if (status === STATUS.REVOKED) return { ok: false, code: 'revoked', message: '二维码已撤销，请联系工作人员' };
    if (status === STATUS.DISABLED) return { ok: false, code: 'disabled', message: '二维码已停用，请联系工作人员' };
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
        return { ok: false, code: 'expired', message: '二维码已过期，请联系工作人员' };
    }
    return { ok: true };
}

/** 按 token 查询（不做状态过滤，状态由调用方判断） */
async function getByToken(db, token) {
    await ensure(db);
    const t = asText(token, 64);
    if (!t) return null;
    const [rows] = await db.query('SELECT * FROM qr_codes WHERE token = ? LIMIT 1', [t]);
    return rows[0] || null;
}

/**
 * 公开解析：返回 null 表示 token 不属于任何二维码（可回退到旧版通用上报凭证）；
 * 返回 { error } 表示确实是二维码但不可用。
 */
async function resolvePublic(db, token) {
    const row = await getByToken(db, token);
    if (!row) return null;
    const check = statusOf(row);
    if (!check.ok) return { error: check };
    return { qr: row };
}

async function listQr(db, filter) {
    await ensure(db);
    const opts = filter || {};
    const where = [];
    const params = [];
    const status = String(opts.status || '').trim();
    if (status && status !== 'all') { where.push('q.status = ?'); params.push(status); }
    const type = String(opts.type || '').trim();
    if (type && type !== 'all') { where.push('q.location_type = ?'); params.push(type); }
    const q = String(opts.q || '').trim();
    if (q) {
        where.push('(q.name LIKE ? OR q.token LIKE ? OR q.location_label LIKE ?)');
        const like = '%' + q + '%';
        params.push(like, like, like);
    }
    const sql = `SELECT q.*, (SELECT COUNT(*) FROM qr_reports r WHERE r.qr_id = q.id) AS report_count
                   FROM qr_codes q
                  ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                  ORDER BY q.id DESC
                  LIMIT 500`;
    const [rows] = await db.query(sql, params);
    return rows;
}

function reportNoFor(qrId) {
    const d = new Date();
    const pad = (n, w) => String(n).padStart(w, '0');
    const day = '' + d.getFullYear() + pad(d.getMonth() + 1, 2) + pad(d.getDate(), 2);
    return 'RPT-' + day + '-' + pad(qrId, 4) + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();
}

async function findRecentDuplicate(db, qrId, ip, contentHash, seconds) {
    const [rows] = await db.query(
        `SELECT id, event_id, report_no, title, created_at FROM qr_reports
          WHERE qr_id = ? AND client_ip = ? AND content_hash = ?
            AND created_at > (NOW() - INTERVAL ? SECOND)
          ORDER BY id DESC LIMIT 1`,
        [qrId, String(ip || ''), String(contentHash || ''), Math.max(10, asInt(seconds) || 90)]
    );
    return rows[0] || null;
}

/** 写入上报记录，返回 report_no */
async function addReport(db, data) {
    await ensure(db);
    for (let attempt = 0; attempt < 3; attempt++) {
        const reportNo = (attempt === 0 && data.reportNo) ? data.reportNo : reportNoFor(data.qr.id);
        try {
            await db.query(
                `INSERT INTO qr_reports
                    (qr_id, token, report_no, event_id, report_type, title, location_type,
                     latitude, longitude, building_id, floor_id, floor_plan_id, x, y, zone_id,
                     location_label, content_hash, client_ip)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [data.qr.id, data.qr.token, reportNo, data.eventId || null,
                    data.reportType || null, data.title || null, data.qr.location_type,
                    data.qr.latitude, data.qr.longitude, data.qr.building_id, data.qr.floor_id,
                    data.qr.floor_plan_id, data.qr.x, data.qr.y, data.qr.zone_id,
                    data.qr.location_label, data.contentHash || null, data.clientIp || null]
            );
            return reportNo;
        } catch (err) {
            if (err && err.code === 'ER_DUP_ENTRY' && attempt < 2) continue;
            throw err;
        }
    }
    throw fail('生成上报编号失败');
}

async function listReports(db, qrId, limit) {
    await ensure(db);
    const max = Math.min(200, Math.max(1, asInt(limit) || 50));
    const [rows] = await db.query(
        `SELECT r.*, e.status AS event_status
           FROM qr_reports r
           LEFT JOIN events e ON e.id = r.event_id
          WHERE r.qr_id = ?
          ORDER BY r.id DESC
          LIMIT ${max}`,
        [qrId]
    );
    return rows;
}

module.exports = {
    STATUS,
    ensure,
    normalizeInput,
    createQr,
    getQr,
    getByToken,
    updateQr,
    setEnabled,
    revoke,
    deleteQr,
    detachLocation,
    listQr,
    resolvePublic,
    statusOf,
    addReport,
    listReports,
    findRecentDuplicate,
    reportNoFor,
    fail
};
