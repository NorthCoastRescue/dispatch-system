/**
 * KML 文件库：独立于建筑/楼层的文件存储管理
 * - 仅存元数据，文件本体在 apps/rtls/uploads/kml/
 * - 不参与建筑/楼层级联删除
 */
'use strict';

const crypto = require('crypto');

let ready = false;

function fail(message) {
    const err = new Error(message);
    err.expose = true;
    return err;
}

async function ensure(db) {
    if (require('../../_shared/schemaContract').managed()) return true;
    if (ready) return;
    await db.query(
        `CREATE TABLE IF NOT EXISTS indoor_kml_files (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            branch_id INT UNSIGNED NULL COMMENT '所属分局；NULL=共享基础设施或历史归属未知',
            name VARCHAR(128) NOT NULL,
            file_name VARCHAR(128) NOT NULL,
            size_bytes INT UNSIGNED NOT NULL DEFAULT 0,
            point_count INT UNSIGNED NOT NULL DEFAULT 0,
            is_enabled TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1=在地图上显示',
            created_by VARCHAR(64) NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uk_kml_file (file_name),
            KEY idx_kml_enabled (is_enabled),
            KEY idx_indoor_kml_files_branch (branch_id),
            CONSTRAINT fk_indoor_kml_files_branch FOREIGN KEY (branch_id)
                REFERENCES branches (id) ON DELETE SET NULL ON UPDATE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
    );
    // 旧库补列（幂等）
    try {
        const [cols] = await db.query(
            `SELECT COLUMN_NAME FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'indoor_kml_files' AND COLUMN_NAME = 'is_enabled'`);
        if (!cols.length) {
            await db.query('ALTER TABLE indoor_kml_files ADD COLUMN is_enabled TINYINT(1) NOT NULL DEFAULT 0 AFTER point_count');
            await db.query('ALTER TABLE indoor_kml_files ADD KEY idx_kml_enabled (is_enabled)');
        }
    } catch (err) {
        if (!err || err.code !== 'ER_DUP_FIELDNAME') throw err;
    }
    ready = true;
}

function toApi(row) {
    return {
        id: Number(row.id),
        branch_id: row.branch_id == null ? null : Number(row.branch_id),
        name: row.name,
        file_name: row.file_name,
        size: Number(row.size_bytes) || 0,
        point_count: Number(row.point_count) || 0,
        is_enabled: Number(row.is_enabled) === 1,
        created_by: row.created_by || '',
        created_at: row.created_at,
        updated_at: row.updated_at,
        download_url: '/rtls/uploads/kml/' + row.file_name
    };
}

async function list(db) {
    await ensure(db);
    const [rows] = await db.query('SELECT * FROM indoor_kml_files ORDER BY id DESC');
    return rows.map(toApi);
}

async function get(db, id) {
    await ensure(db);
    const [rows] = await db.query('SELECT * FROM indoor_kml_files WHERE id = ? LIMIT 1', [id]);
    return rows[0] || null;
}

function makeFileName() {
    return crypto.randomBytes(16).toString('hex') + '.kml';
}

/** 粗略统计 <coordinates> 中的点数量，用于列表展示 */
function countPoints(text) {
    const blocks = text.match(/<coordinates>[\s\S]*?<\/coordinates>/gi) || [];
    let total = 0;
    blocks.forEach((block) => {
        const body = block.replace(/<\/?coordinates>/gi, '').trim();
        if (!body) return;
        total += body.split(/\s+/).filter(Boolean).length;
    });
    return total;
}

async function create(db, payload) {
    await ensure(db);
    const name = String(payload.name || '').trim().slice(0, 128) || '未命名 KML';
    const [result] = await db.query(
        'INSERT INTO indoor_kml_files (branch_id, name, file_name, size_bytes, point_count, created_by) VALUES (?, ?, ?, ?, ?, ?)',
        [payload.branch_id == null ? null : Number(payload.branch_id) || null,
            name, payload.file_name, payload.size || 0, payload.point_count || 0,
            String(payload.created_by || '').slice(0, 64) || null]
    );
    return result.insertId;
}

async function rename(db, id, name) {
    await ensure(db);
    const clean = String(name || '').trim().slice(0, 128);
    if (!clean) throw fail('KML 名称不能为空');
    const row = await get(db, id);
    if (!row) throw fail('KML 文件不存在');
    await db.query('UPDATE indoor_kml_files SET name = ? WHERE id = ?', [clean, id]);
    return toApi(Object.assign({}, row, { name: clean }));
}

async function remove(db, id) {
    await ensure(db);
    const row = await get(db, id);
    if (!row) throw fail('KML 文件不存在');
    await db.query('DELETE FROM indoor_kml_files WHERE id = ?', [id]);
    return row.file_name;
}

/** 单条 / 批量启用或停用（地图只显示已启用的轨迹） */
async function setEnabled(db, ids, enabled) {
    await ensure(db);
    const list = (Array.isArray(ids) ? ids : [ids])
        .map((v) => parseInt(v, 10))
        .filter((v) => Number.isFinite(v) && v > 0);
    if (!list.length) throw fail('请选择 KML 文件');
    const [result] = await db.query(
        'UPDATE indoor_kml_files SET is_enabled = ? WHERE id IN (' + list.map(() => '?').join(',') + ')',
        [enabled ? 1 : 0].concat(list));
    return { updated: result.affectedRows || 0, ids: list, enabled: !!enabled };
}

/** 已启用的轨迹（按名称排序，供地图渲染） */
async function listEnabled(db) {
    await ensure(db);
    const [rows] = await db.query('SELECT * FROM indoor_kml_files WHERE is_enabled = 1 ORDER BY name ASC, id ASC');
    return rows.map(toApi);
}

module.exports = {
    ensure, list, listEnabled, get, create, rename, remove, setEnabled,
    makeFileName, countPoints
};
