/**
 * 室内结构：建筑 / 楼层 / 平面图
 * 仅由 RTLS 空间域读写；标记通过 building_id(code) + floor_id(code) + floor_plan_id 关联。
 */
'use strict';

const crypto = require('crypto');
const { getOrgPool } = require('../../_shared/orgDb');

const BUILDING_ICONS = new Set(['building', 'hospital', 'school', 'stadium', 'mall', 'station', 'office', 'custom']);
const ZONE_TYPES = new Set(['room', 'corridor', 'seating', 'medical', 'equipment', 'entrance', 'danger', 'custom']);

/**
 * 二维码存放在组织主库（org），与 RTLS 的 mqttgps 库不同库，
 * 必须通过组织库连接统计，否则会报 qr_codes 不存在。
 */
async function countQrRefs(where, params) {
    const [rows] = await getOrgPool().query(`SELECT COUNT(*) AS n FROM qr_codes WHERE ${where}`, params);
    return Number(rows[0] && rows[0].n) || 0;
}

function fail(message) {
    const err = new Error(message);
    err.expose = true;
    return err;
}

function asText(value, max) {
    return String(value == null ? '' : value).trim().slice(0, max);
}

function asInt(value, fallback) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
}

function asBoolInt(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const s = String(value).toLowerCase();
    if (s === '1' || s === 'true' || s === 'on') return 1;
    if (s === '0' || s === 'false' || s === 'off') return 0;
    return fallback;
}

function buildingToApi(row) {
    var boundary = [];
    if (row.boundary_json) {
        try {
            var parsed = JSON.parse(row.boundary_json);
            if (Array.isArray(parsed)) boundary = parsed;
        } catch (_) { boundary = []; }
    }
    return {
        id: Number(row.id),
        branch_id: row.branch_id == null ? null : Number(row.branch_id),
        code: row.code,
        name: row.name,
        address: row.address || '',
        description: row.description || '',
        icon: row.icon || 'building',
        lat: row.lat == null ? null : Number(row.lat),
        lng: row.lng == null ? null : Number(row.lng),
        entrance_lat: row.entrance_lat == null ? null : Number(row.entrance_lat),
        entrance_lng: row.entrance_lng == null ? null : Number(row.entrance_lng),
        boundary: boundary,
        enabled: Number(row.enabled) === 0 ? 0 : 1,
        sort_order: Number(row.sort_order) || 0
    };
}

function floorToApi(row) {
    return {
        id: Number(row.id),
        branch_id: row.branch_id == null ? null : Number(row.branch_id),
        building_id: row.building_code || null,
        building_pk: Number(row.building_id),
        code: row.code,
        name: row.name,
        level: Number(row.level) || 0,
        sort_order: Number(row.sort_order) || 0,
        enabled: Number(row.enabled) === 0 ? 0 : 1,
        active_plan: row.plan_id ? {
            id: Number(row.plan_id),
            name: row.plan_name,
            image_url: '/rtls/uploads/floorplans/' + row.plan_file,
            width: Number(row.plan_width),
            height: Number(row.plan_height),
            file_type: row.plan_file_type || 'image',
            version: Number(row.plan_version) || 1,
            uploaded_by: row.plan_uploaded_by || '',
            is_default: true
        } : null
    };
}

async function listBuildings(db, opts = {}) {
    const includeDisabled = opts.includeDisabled !== false;
    const where = [];
    const params = [];
    if (!includeDisabled) where.push('enabled = 1');
    const sql = `SELECT * FROM indoor_buildings
                  ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                  ORDER BY sort_order ASC, id ASC`;
    const [buildings] = await db.query(sql, params);
    const result = buildings.map(buildingToApi);
    if (!result.length) return result;

    const [floors] = await db.query(
        `SELECT f.*, b.code AS building_code,
                p.id AS plan_id, p.name AS plan_name, p.image_path AS plan_file,
                p.width AS plan_width, p.height AS plan_height,
                p.file_type AS plan_file_type, p.version AS plan_version, p.uploaded_by AS plan_uploaded_by
           FROM indoor_floors f
           JOIN indoor_buildings b ON b.id = f.building_id
           LEFT JOIN indoor_floor_plans p ON p.floor_id = f.id AND p.is_default = 1 AND p.is_active = 1
          ${includeDisabled ? '' : 'WHERE f.enabled = 1 AND b.enabled = 1'}
          ORDER BY f.level DESC, f.sort_order ASC, f.id ASC`
    );
    const byBuilding = new Map();
    floors.forEach((row) => {
        const list = byBuilding.get(Number(row.building_id)) || [];
        list.push(floorToApi(row));
        byBuilding.set(Number(row.building_id), list);
    });
    result.forEach((b) => {
        b.floors = byBuilding.get(b.id) || [];
    });
    return result;
}

function normalizeCoordinate(value, min, max, label) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) throw fail(label + '不合法');
    return n;
}

function normalizeBoundary(raw) {
    if (raw == null || raw === '') return null;
    let arr = raw;
    if (typeof raw === 'string') {
        try { arr = JSON.parse(raw); } catch (_) { throw fail('建筑轮廓格式不正确'); }
    }
    if (!Array.isArray(arr) || !arr.length) return null;
    if (arr.length < 3 || arr.length > 200) throw fail('建筑轮廓至少 3 个点、最多 200 个点');
    return arr.map(function (point) {
        let lat;
        let lng;
        if (Array.isArray(point)) {
            lat = point[0];
            lng = point[1];
        } else if (point && typeof point === 'object') {
            lat = point.lat != null ? point.lat : point.latitude;
            lng = point.lng != null ? point.lng : point.longitude;
        }
        return [
            normalizeCoordinate(lat, -90, 90, '轮廓纬度'),
            normalizeCoordinate(lng, -180, 180, '轮廓经度')
        ];
    });
}

async function saveBuilding(db, input) {
    const id = asInt(input && input.id, 0);
    const code = asText(input && input.code, 32).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(code)) {
        throw fail('建筑编号只能是 2~32 位大写字母、数字、下划线或短横线');
    }
    const name = asText(input && input.name, 128);
    if (!name) throw fail('建筑名称不能为空');
    const address = asText(input && input.address, 255) || null;
    const description = asText(input && input.description, 500) || null;
    const icon = asText(input && input.icon, 32) || 'building';
    if (!BUILDING_ICONS.has(icon)) throw fail('建筑图标不在允许范围内');
    const lat = input && input.lat !== '' && input.lat != null ? Number(input.lat) : null;
    const lng = input && input.lng !== '' && input.lng != null ? Number(input.lng) : null;
    if (lat != null && (!Number.isFinite(lat) || lat < -90 || lat > 90)) throw fail('纬度需在 -90~90');
    if (lng != null && (!Number.isFinite(lng) || lng < -180 || lng > 180)) throw fail('经度需在 -180~180');
    const entranceLat = input && input.entrance_lat !== '' && input.entrance_lat != null ? Number(input.entrance_lat) : null;
    const entranceLng = input && input.entrance_lng !== '' && input.entrance_lng != null ? Number(input.entrance_lng) : null;
    if (entranceLat != null && (!Number.isFinite(entranceLat) || entranceLat < -90 || entranceLat > 90)) throw fail('入口纬度需在 -90~90');
    if (entranceLng != null && (!Number.isFinite(entranceLng) || entranceLng < -180 || entranceLng > 180)) throw fail('入口经度需在 -180~180');
    if ((entranceLat == null) !== (entranceLng == null)) throw fail('入口经纬度需要同时填写');
    const boundary = normalizeBoundary(input && input.boundary);
    const boundaryJson = boundary ? JSON.stringify(boundary) : null;
    const enabled = asBoolInt(input && input.enabled, 1);
    const sortOrder = asInt(input && input.sort_order, 0);
    const hasBranch = !!(input && Object.prototype.hasOwnProperty.call(input, 'branch_id'));
    let branchId = hasBranch && input.branch_id != null && String(input.branch_id) !== ''
        ? (asInt(input.branch_id, 0) || null) : null;

    const [dup] = await db.query('SELECT id FROM indoor_buildings WHERE code = ? AND id <> ? LIMIT 1', [code, id || 0]);
    if (dup.length) throw fail('建筑编号已存在');

    if (id) {
        const [exists] = await db.query('SELECT id, code, branch_id FROM indoor_buildings WHERE id = ? LIMIT 1', [id]);
        if (!exists.length) throw fail('建筑不存在');
        if (!hasBranch) branchId = exists[0].branch_id == null ? null : Number(exists[0].branch_id);
        const sets = ['code = ?', 'name = ?', 'address = ?', 'description = ?', 'icon = ?',
            'lat = ?', 'lng = ?', 'entrance_lat = ?', 'entrance_lng = ?', 'boundary_json = ?',
            'enabled = ?', 'sort_order = ?', 'branch_id = ?'];
        const vals = [code, name, address, description, icon, lat, lng,
            entranceLat, entranceLng, boundaryJson, enabled, sortOrder, branchId];
        await db.query(`UPDATE indoor_buildings SET ${sets.join(', ')} WHERE id = ?`, vals.concat([id]));
        // 建筑编号变化时同步标记上的冗余编号
        if (exists[0].code !== code) {
            await db.query('UPDATE map_markers SET building_id = ? WHERE building_id = ?', [code, exists[0].code]);
        }
        await db.query('UPDATE indoor_floors SET branch_id = ? WHERE building_id = ?', [branchId, id]);
        await db.query(
            `UPDATE indoor_floor_plans p JOIN indoor_floors f ON f.id=p.floor_id
                SET p.branch_id=? WHERE f.building_id=?`, [branchId, id]);
        await db.query(
            `UPDATE indoor_zones z JOIN indoor_floors f ON f.id=z.floor_id
                SET z.branch_id=? WHERE f.building_id=?`, [branchId, id]);
        await db.query('UPDATE map_markers SET branch_id = ? WHERE building_id = ?', [branchId, code]);
        return { id, created: false };
    }
    const [result] = await db.query(
        `INSERT INTO indoor_buildings
            (branch_id, code, name, address, description, icon, lat, lng, entrance_lat, entrance_lng,
             boundary_json, enabled, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [branchId, code, name, address, description, icon, lat, lng, entranceLat, entranceLng,
            boundaryJson, enabled, sortOrder]
    );
    return { id: result.insertId, created: true };
}

/**
 * 删除建筑：级联删除下属楼层、平面图、标记、区域
 * - 二维码属于可能已被打印/引用的数据，存在关联时拒绝删除，交由「二维码管理」先处理
 * - 所有数据库操作在同一事务内，失败整体回滚；返回待删除的平面图文件名，由调用方清理磁盘
 */
async function deleteBuilding(db, id) {
    const [rows] = await db.query('SELECT id, code FROM indoor_buildings WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) throw fail('建筑不存在');
    const code = rows[0].code;

    const qrCount = await countQrRefs('building_id = ?', [code]);
    if (qrCount > 0) {
        throw fail('该建筑下还有 ' + qrCount + ' 个二维码，请先在「二维码管理」中解除关联或删除二维码');
    }

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [floors] = await conn.query('SELECT id FROM indoor_floors WHERE building_id = ?', [id]);
        const floorIds = floors.map((f) => f.id);
        const files = [];
        if (floorIds.length) {
            const [plans] = await conn.query(
                'SELECT image_path FROM indoor_floor_plans WHERE floor_id IN (?)', [floorIds]
            );
            plans.forEach((p) => { if (p.image_path) files.push(p.image_path); });
            await conn.query('DELETE FROM indoor_zones WHERE floor_id IN (?)', [floorIds]);
            await conn.query('DELETE FROM indoor_floor_plans WHERE floor_id IN (?)', [floorIds]);
            await conn.query('DELETE FROM indoor_floors WHERE id IN (?)', [floorIds]);
        }
        await conn.query('DELETE FROM map_markers WHERE building_id = ?', [code]);
        await conn.query('DELETE FROM indoor_buildings WHERE id = ?', [id]);
        await conn.commit();
        return { files };
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
}

async function saveFloor(db, input) {
    const id = asInt(input && input.id, 0);
    const buildingPk = asInt(input && input.building_pk, 0);
    const code = asText(input && input.code, 32).toUpperCase();
    if (!buildingPk) throw fail('请选择建筑');
    if (!/^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(code)) throw fail('楼层编号格式不正确');
    const name = asText(input && input.name, 64);
    if (!name) throw fail('楼层名称不能为空');
    const level = asInt(input && input.level, 0);
    const sortOrder = asInt(input && input.sort_order, 0);
    const enabled = asBoolInt(input && input.enabled, 1);

    const [building] = await db.query('SELECT id, code, branch_id FROM indoor_buildings WHERE id = ? LIMIT 1', [buildingPk]);
    if (!building.length) throw fail('建筑不存在');

    const [dup] = await db.query(
        'SELECT id FROM indoor_floors WHERE building_id = ? AND code = ? AND id <> ? LIMIT 1',
        [buildingPk, code, id || 0]
    );
    if (dup.length) throw fail('该建筑下楼层编号已存在');

    if (id) {
        const [exists] = await db.query('SELECT id, building_id, code FROM indoor_floors WHERE id = ? LIMIT 1', [id]);
        if (!exists.length) throw fail('楼层不存在');
        await db.query(
            'UPDATE indoor_floors SET building_id = ?, branch_id = ?, code = ?, name = ?, level = ?, sort_order = ?, enabled = ? WHERE id = ?',
            [buildingPk, building[0].branch_id, code, name, level, sortOrder, enabled, id]
        );
        // 建筑或楼层编号变化时，同步标记上的冗余编号
        if (exists[0].code !== code || Number(exists[0].building_id) !== Number(buildingPk)) {
            const [oldBuilding] = await db.query('SELECT code FROM indoor_buildings WHERE id = ? LIMIT 1', [exists[0].building_id]);
            if (oldBuilding.length) {
                await db.query(
                    'UPDATE map_markers SET building_id = ?, floor_id = ? WHERE building_id = ? AND floor_id = ?',
                    [building[0].code, code, oldBuilding[0].code, exists[0].code]
                );
            }
        }
        return { id, created: false };
    }
    const [result] = await db.query(
        'INSERT INTO indoor_floors (building_id, branch_id, code, name, level, sort_order, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [buildingPk, building[0].branch_id, code, name, level, sortOrder, enabled]
    );
    return { id: result.insertId, created: true };
}

/**
 * 删除楼层：级联删除平面图（含磁盘文件）、标记、区域
 * 存在关联二维码时拒绝，避免已打印二维码失效
 */
async function deleteFloor(db, id) {
    const [floor] = await db.query(
        `SELECT f.id, f.code, b.code AS building_code
           FROM indoor_floors f JOIN indoor_buildings b ON b.id = f.building_id
          WHERE f.id = ? LIMIT 1`,
        [id]
    );
    if (!floor.length) throw fail('楼层不存在');
    const buildingCode = floor[0].building_code;
    const floorCode = floor[0].code;

    const qrCount = await countQrRefs('building_id = ? AND floor_id = ?', [buildingCode, floorCode]);
    if (qrCount > 0) {
        throw fail('该楼层下还有 ' + qrCount + ' 个二维码，请先在「二维码管理」中解除关联或删除二维码');
    }

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [plans] = await conn.query('SELECT image_path FROM indoor_floor_plans WHERE floor_id = ?', [id]);
        const files = plans.map((p) => p.image_path).filter(Boolean);
        await conn.query('DELETE FROM indoor_zones WHERE floor_id = ?', [id]);
        await conn.query('DELETE FROM indoor_floor_plans WHERE floor_id = ?', [id]);
        await conn.query('DELETE FROM map_markers WHERE building_id = ? AND floor_id = ?', [buildingCode, floorCode]);
        await conn.query('DELETE FROM indoor_floors WHERE id = ?', [id]);
        await conn.commit();
        return { files };
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
}

async function getFloor(db, id) {
    const [rows] = await db.query(
        `SELECT f.*, b.code AS building_code FROM indoor_floors f
           JOIN indoor_buildings b ON b.id = f.building_id WHERE f.id = ? LIMIT 1`,
        [id]
    );
    return rows[0] || null;
}

async function listPlans(db, floorId) {
    const [rows] = await db.query(
        'SELECT * FROM indoor_floor_plans WHERE floor_id = ? ORDER BY version DESC, id DESC',
        [floorId]
    );
    return rows.map((r) => ({
        id: Number(r.id),
        floor_id: Number(r.floor_id),
        name: r.name,
        image_url: '/rtls/uploads/floorplans/' + r.image_path,
        image_path: r.image_path,
        width: Number(r.width),
        height: Number(r.height),
        file_type: r.file_type === 'pdf' ? 'pdf' : 'image',
        version: Number(r.version) || 1,
        uploaded_by: r.uploaded_by || '',
        is_active: Number(r.is_active) === 1,
        is_default: Number(r.is_default) === 1,
        created_at: r.created_at
    }));
}

async function createPlan(db, floorId, data) {
    const floor = await getFloor(db, floorId);
    if (!floor) throw fail('楼层不存在');
    const [agg] = await db.query(
        'SELECT COUNT(*) AS n, MAX(version) AS v FROM indoor_floor_plans WHERE floor_id = ?',
        [floorId]
    );
    const version = (Number(agg[0].v) || 0) + 1;
    const isFirst = Number(agg[0].n) === 0;
    const fileType = data.file_type === 'pdf' ? 'pdf' : 'image';
    const [result] = await db.query(
        `INSERT INTO indoor_floor_plans
            (floor_id, branch_id, name, image_path, width, height, file_type, version, uploaded_by, is_default, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
            floorId,
            floor.branch_id == null ? null : Number(floor.branch_id),
            asText(data.name, 128) || '默认平面图',
            data.image_path,
            asInt(data.width, 0),
            asInt(data.height, 0),
            fileType,
            version,
            asText(data.uploaded_by, 64) || null,
            isFirst ? 1 : 0
        ]
    );
    return { id: result.insertId, floor, version, isDefault: isFirst };
}

async function setDefaultPlan(db, planId) {
    const [rows] = await db.query('SELECT id, floor_id FROM indoor_floor_plans WHERE id = ? LIMIT 1', [planId]);
    if (!rows.length) throw fail('平面图不存在');
    await db.query('UPDATE indoor_floor_plans SET is_default = 0 WHERE floor_id = ?', [rows[0].floor_id]);
    await db.query('UPDATE indoor_floor_plans SET is_default = 1, is_active = 1 WHERE id = ?', [planId]);
    return true;
}

async function setPlanEnabled(db, planId, enabled) {
    const [rows] = await db.query(
        'SELECT id, floor_id, is_default FROM indoor_floor_plans WHERE id = ? LIMIT 1',
        [planId]
    );
    if (!rows.length) throw fail('平面图不存在');
    const flag = enabled ? 1 : 0;
    await db.query('UPDATE indoor_floor_plans SET is_active = ? WHERE id = ?', [flag, planId]);
    if (!flag && Number(rows[0].is_default) === 1) {
        // 停用默认图纸时，自动把最新启用的图纸设为默认
        await db.query('UPDATE indoor_floor_plans SET is_default = 0 WHERE id = ?', [planId]);
        const [next] = await db.query(
            'SELECT id FROM indoor_floor_plans WHERE floor_id = ? AND is_active = 1 ORDER BY version DESC, id DESC LIMIT 1',
            [rows[0].floor_id]
        );
        if (next.length) {
            await db.query('UPDATE indoor_floor_plans SET is_default = 1 WHERE id = ?', [next[0].id]);
        }
    }
    return true;
}

/**
 * 删除平面图：级联删除图上的标记与区域
 * 若仍有二维码引用该平面图，则拒绝删除（二维码位置会失效）
 */
async function deletePlan(db, planId) {
    const [rows] = await db.query('SELECT * FROM indoor_floor_plans WHERE id = ? LIMIT 1', [planId]);
    if (!rows.length) throw fail('平面图不存在');

    const planQrCount = await countQrRefs('floor_plan_id = ?', [planId]);
    if (planQrCount > 0) {
        throw fail('该平面图上还有 ' + planQrCount + ' 个二维码，请先在「二维码管理」中重新关联或删除二维码');
    }

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        await conn.query('DELETE FROM map_markers WHERE floor_plan_id = ?', [planId]);
        await conn.query('DELETE FROM indoor_zones WHERE floor_plan_id = ?', [planId]);
        await conn.query('DELETE FROM indoor_floor_plans WHERE id = ?', [planId]);
        if (Number(rows[0].is_default) === 1) {
            const [next] = await conn.query(
                'SELECT id FROM indoor_floor_plans WHERE floor_id = ? AND is_active = 1 ORDER BY version DESC, id DESC LIMIT 1',
                [rows[0].floor_id]
            );
            if (next.length) {
                await conn.query('UPDATE indoor_floor_plans SET is_default = 1 WHERE id = ?', [next[0].id]);
            }
        }
        await conn.commit();
        return { files: rows[0].image_path ? [rows[0].image_path] : [] };
    } catch (err) {
        try { await conn.rollback(); } catch (_) { /* ignore */ }
        throw err;
    } finally {
        conn.release();
    }
}

async function floorBelongsToPlan(db, floorId, planId) {
    const [rows] = await db.query(
        'SELECT id FROM indoor_floor_plans WHERE id = ? AND floor_id = ? LIMIT 1',
        [planId, floorId]
    );
    return rows.length > 0;
}

/* ---------------- 室内区域 ---------------- */

function normalizeZonePolygon(raw) {
    let arr = raw;
    if (typeof raw === 'string') {
        try { arr = JSON.parse(raw); } catch (_) { throw fail('区域轮廓格式不正确'); }
    }
    if (!Array.isArray(arr)) throw fail('区域轮廓必须是点数组');
    if (arr.length < 3 || arr.length > 200) throw fail('区域至少 3 个点、最多 200 个点');
    return arr.map(function (point) {
        const x = Array.isArray(point) ? Number(point[0]) : Number(point && point.x);
        const y = Array.isArray(point) ? Number(point[1]) : Number(point && point.y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
            throw fail('区域坐标必须是 0~1 之间的归一化坐标');
        }
        return [x, y];
    });
}

function zoneToApi(row) {
    let polygon = [];
    try { polygon = JSON.parse(row.polygon_json || '[]'); } catch (_) { polygon = []; }
    return {
        id: Number(row.id),
        branch_id: row.branch_id == null ? null : Number(row.branch_id),
        zone_id: row.zone_id,
        floor_id: Number(row.floor_id),
        floor_plan_id: row.floor_plan_id == null ? null : Number(row.floor_plan_id),
        name: row.name,
        zone_type: row.zone_type || 'custom',
        polygon: polygon,
        centroid_x: row.centroid_x == null ? null : Number(row.centroid_x),
        centroid_y: row.centroid_y == null ? null : Number(row.centroid_y),
        description: row.description || '',
        enabled: Number(row.enabled) === 0 ? 0 : 1
    };
}

async function listZones(db, floorId) {
    const [rows] = await db.query(
        'SELECT * FROM indoor_zones WHERE floor_id = ? ORDER BY id ASC',
        [floorId]
    );
    return rows.map(zoneToApi);
}

async function saveZone(db, input, actor) {
    const id = asInt(input && input.id, 0);
    const floorId = asInt(input && input.floor_id, 0);
    const floor = await getFloor(db, floorId);
    if (!floor) throw fail('楼层不存在');
    const name = asText(input && input.name, 128);
    if (!name) throw fail('区域名称不能为空');
    const zoneType = asText(input && input.zone_type, 32) || 'custom';
    if (!ZONE_TYPES.has(zoneType)) throw fail('区域类型不在允许范围内');
    const polygon = normalizeZonePolygon(input && input.polygon);
    const description = asText(input && input.description, 255) || null;
    const enabled = asBoolInt(input && input.enabled, 1);
    const planId = asInt(input && input.floor_plan_id, 0) || null;
    if (planId && !(await floorBelongsToPlan(db, floorId, planId))) {
        throw fail('平面图不属于该楼层');
    }
    let cx = 0;
    let cy = 0;
    polygon.forEach(function (p) { cx += p[0]; cy += p[1]; });
    cx = cx / polygon.length;
    cy = cy / polygon.length;
    const username = asText(actor && actor.username, 64) || null;

    if (id) {
        const [exists] = await db.query('SELECT id, zone_id FROM indoor_zones WHERE id = ? LIMIT 1', [id]);
        if (!exists.length) throw fail('区域不存在');
        await db.query(
            `UPDATE indoor_zones SET floor_id = ?, branch_id = ?, floor_plan_id = ?, name = ?, zone_type = ?, polygon_json = ?,
                    centroid_x = ?, centroid_y = ?, description = ?, enabled = ?, updated_by = ?
              WHERE id = ?`,
            [floorId, floor.branch_id, planId, name, zoneType, JSON.stringify(polygon), cx, cy, description, enabled, username, id]
        );
        return { id, zone_id: exists[0].zone_id };
    }
    const [result] = await db.query(
        `INSERT INTO indoor_zones
            (zone_id, floor_id, branch_id, floor_plan_id, name, zone_type, polygon_json, centroid_x, centroid_y, description, enabled, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ['TMP-' + crypto.randomBytes(8).toString('hex'), floorId, floor.branch_id, planId, name, zoneType, JSON.stringify(polygon), cx, cy, description, enabled, username, username]
    );
    const zoneCode = 'ZONE-' + String(result.insertId).padStart(4, '0');
    await db.query('UPDATE indoor_zones SET zone_id = ? WHERE id = ?', [zoneCode, result.insertId]);
    return { id: result.insertId, zone_id: zoneCode };
}

async function deleteZone(db, id) {
    const [rows] = await db.query('SELECT id, zone_id FROM indoor_zones WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) throw fail('区域不存在');
    const [markers] = await db.query('SELECT COUNT(*) AS n FROM map_markers WHERE zone_id = ?', [rows[0].zone_id]);
    if (Number(markers[0].n) > 0) throw fail('该区域仍关联 ' + markers[0].n + ' 个标记，请先调整标记');
    const zoneQrCount = await countQrRefs('zone_id = ?', [rows[0].zone_id]);
    if (zoneQrCount > 0) throw fail('该区域仍关联 ' + zoneQrCount + ' 个二维码，请先在「二维码管理」中解除关联');
    await db.query('DELETE FROM indoor_zones WHERE id = ?', [id]);
    return true;
}

async function validateZoneForFloor(db, zoneCode, buildingCode, floorCode) {
    const [rows] = await db.query(
        `SELECT z.zone_id FROM indoor_zones z
           JOIN indoor_floors f ON f.id = z.floor_id
           JOIN indoor_buildings b ON b.id = f.building_id
          WHERE z.zone_id = ? AND b.code = ? AND f.code = ? LIMIT 1`,
        [zoneCode, buildingCode, floorCode]
    );
    return rows.length > 0;
}

module.exports = {
    listBuildings,
    saveBuilding,
    deleteBuilding,
    saveFloor,
    deleteFloor,
    getFloor,
    listPlans,
    createPlan,
    setDefaultPlan,
    setPlanEnabled,
    deletePlan,
    floorBelongsToPlan,
    listZones,
    saveZone,
    deleteZone,
    validateZoneForFloor,
    fail
};
