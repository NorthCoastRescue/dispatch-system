/**
 * 统一标记数据（室外 + 室内）
 *
 * 室外坐标：latitude / longitude（数据库 lat / lng）
 * 室内坐标：building_id / floor_id / floor_plan_id + x / y（0~1）
 * 两套坐标严格分离，接口层不接受“室内 x/y 当经纬度”的写法。
 */
'use strict';

const indoor = require('./indoor');

const ICONS = new Set([
    'pin', 'aed', 'kit', 'medical', 'alarm', 'fire', 'exit', 'stairs',
    'elevator', 'flag', 'danger', 'command', 'water', 'hospital', 'vehicle', 'info'
]);

const CATEGORY_KEY_RE = /^[a-z][a-z0-9_]{1,31}$/;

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
    if (s === '1' || s === 'true' || s === 'on' || s === 'yes') return 1;
    if (s === '0' || s === 'false' || s === 'off' || s === 'no') return 0;
    return fallback;
}

function asNumber(value) {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function fail(message) {
    const err = new Error(message);
    err.expose = true;
    return err;
}

function markerToApi(row) {
    return {
        id: Number(row.id),
        branch_id: row.branch_id == null ? null : Number(row.branch_id),
        location_type: row.location_type === 'indoor' ? 'indoor' : 'outdoor',
        name: row.name,
        category: row.category || 'custom',
        icon: row.icon || 'pin',
        description: row.description || '',
        remark: row.remark || '',
        enabled: Number(row.enabled) === 0 ? 0 : 1,
        sort_order: Number(row.sort_order) || 0,
        latitude: row.lat == null ? null : Number(row.lat),
        longitude: row.lng == null ? null : Number(row.lng),
        building_id: row.building_id || null,
        floor_id: row.floor_id || null,
        floor_plan_id: row.floor_plan_id == null ? null : Number(row.floor_plan_id),
        x: row.x == null ? null : Number(row.x),
        y: row.y == null ? null : Number(row.y),
        zone_id: row.zone_id || null,
        created_by: row.created_by || null,
        updated_by: row.updated_by || null,
        created_at: row.created_at || null,
        updated_at: row.updated_at || null,
        // 兼容旧前端
        type: row.category || 'custom'
    };
}

async function listCategories(db, includeDisabled) {
    const [rows] = await db.query(
        `SELECT category_key, label, icon, color, sort_order, is_system, enabled
           FROM marker_categories
          ${includeDisabled ? '' : 'WHERE enabled = 1'}
          ORDER BY sort_order ASC, category_key ASC`
    );
    return rows.map((r) => ({
        key: r.category_key,
        label: r.label,
        icon: r.icon,
        color: r.color,
        sort_order: Number(r.sort_order) || 0,
        is_system: Number(r.is_system) === 1,
        enabled: Number(r.enabled) === 1
    }));
}

async function getCategory(db, key) {
    const [rows] = await db.query(
        'SELECT category_key, label, icon, color, sort_order, is_system, enabled FROM marker_categories WHERE category_key = ? LIMIT 1',
        [key]
    );
    return rows[0] || null;
}

async function saveCategory(db, input, opts = {}) {
    const key = asText(input && (input.key || input.category_key), 32).toLowerCase();
    if (!CATEGORY_KEY_RE.test(key)) throw fail('分类标识只能是 2~32 位小写字母、数字或下划线');
    const label = asText(input && input.label, 64);
    if (!label) throw fail('分类名称不能为空');
    const icon = asText(input && input.icon, 32) || 'pin';
    if (!ICONS.has(icon)) throw fail('图标不在允许范围内');
    const rawColor = asText(input && input.color, 16) || '#0056b3';
    if (!/^#[0-9a-fA-F]{6}$/.test(rawColor)) throw fail('颜色必须是 #RRGGBB');
    const sortOrder = asInt(input && input.sort_order, 100);
    if (sortOrder < 0 || sortOrder > 9999) throw fail('排序值需在 0~9999');
    const enabled = asBoolInt(input && input.enabled, 1);

    const existing = await getCategory(db, key);
    if (existing && Number(existing.is_system) === 1 && opts.allowSystem !== true) {
        // 系统预置分类只允许改名称/图标/颜色/排序，不允许改标识
        await db.query(
            'UPDATE marker_categories SET label = ?, icon = ?, color = ?, sort_order = ?, enabled = ? WHERE category_key = ?',
            [label, icon, rawColor, sortOrder, enabled, key]
        );
        return { key, created: false };
    }
    await db.query(
        `INSERT INTO marker_categories (category_key, label, icon, color, sort_order, is_system, enabled)
         VALUES (?, ?, ?, ?, ?, 0, ?)
         ON DUPLICATE KEY UPDATE label = VALUES(label), icon = VALUES(icon), color = VALUES(color),
                                 sort_order = VALUES(sort_order), enabled = VALUES(enabled)`,
        [key, label, icon, rawColor, sortOrder, enabled]
    );
    return { key, created: !existing };
}

async function deleteCategory(db, key) {
    const category = await getCategory(db, key);
    if (!category) throw fail('分类不存在');
    // 默认分类被新标记兜底使用，删除会导致新建标记无分类可选
    if (key === 'custom') throw fail('默认分类不能删除，可取消「启用」隐藏');
    const [used] = await db.query('SELECT COUNT(*) AS n FROM map_markers WHERE category = ?', [key]);
    if (Number(used[0].n) > 0) throw fail('该分类下仍有标记，请先调整标记分类');
    await db.query('DELETE FROM marker_categories WHERE category_key = ?', [key]);
    return true;
}

async function resolveIndoor(db, input) {
    const buildingId = asText(input.building_id, 32);
    const floorId = asText(input.floor_id, 32);
    const planId = asInt(input.floor_plan_id, 0);
    const x = asNumber(input.x);
    const y = asNumber(input.y);
    if (!buildingId) throw fail('室内标记缺少 building_id');
    if (!floorId) throw fail('室内标记缺少 floor_id');
    if (!planId) throw fail('室内标记缺少 floor_plan_id');
    if (x == null || y == null) throw fail('室内标记缺少归一化坐标 x/y');
    if (x < 0 || x > 1 || y < 0 || y > 1) throw fail('室内坐标 x/y 必须在 0~1 之间');

    const [buildings] = await db.query(
        'SELECT id, code, branch_id FROM indoor_buildings WHERE code = ? LIMIT 1',
        [buildingId]
    );
    if (!buildings.length) throw fail('建筑不存在');
    const [floors] = await db.query(
        'SELECT id, code FROM indoor_floors WHERE building_id = ? AND code = ? LIMIT 1',
        [buildings[0].id, floorId]
    );
    if (!floors.length) throw fail('楼层不存在或不属于该建筑');
    const [plans] = await db.query(
        'SELECT id FROM indoor_floor_plans WHERE id = ? AND floor_id = ? LIMIT 1',
        [planId, floors[0].id]
    );
    if (!plans.length) throw fail('平面图不存在或不属于该楼层');

    return {
        building_id: buildingId,
        branch_id: buildings[0].branch_id == null ? null : Number(buildings[0].branch_id),
        floor_id: floorId,
        floor_plan_id: planId,
        x,
        y
    };
}

async function normalizeMarker(db, input, existing) {
    const body = input && typeof input === 'object' ? input : {};
    const locationTypeRaw = asText(body.location_type, 16) || (existing && existing.location_type) || 'outdoor';
    const locationType = locationTypeRaw === 'indoor' ? 'indoor' : 'outdoor';

    const name = asText(body.name !== undefined ? body.name : (existing && existing.name), 80);
    if (!name) throw fail('标记名称不能为空');

    const categoryRaw = asText(body.category !== undefined ? body.category : (body.type !== undefined ? body.type : (existing && existing.category)), 32).toLowerCase();
    const categoryKey = categoryRaw || 'custom';
    const category = await getCategory(db, categoryKey);
    if (!category) throw fail('分类不存在，请先在分类管理中创建');

    const icon = asText(body.icon !== undefined ? body.icon : (existing && existing.icon), 32) || category.icon || 'pin';
    if (!ICONS.has(icon)) throw fail('图标不在允许范围内');

    const description = asText(body.description !== undefined ? body.description : (existing && existing.description), 255);
    const remark = asText(body.remark !== undefined ? body.remark : (existing && existing.remark), 255);
    const enabled = asBoolInt(body.enabled, existing ? (Number(existing.enabled) === 0 ? 0 : 1) : 1);
    const sortOrder = asInt(body.sort_order, existing ? Number(existing.sort_order) || 0 : 0);
    if (sortOrder < 0 || sortOrder > 9999) throw fail('排序值需在 0~9999');

    const result = {
        name,
        category: categoryKey,
        icon,
        description: description || null,
        remark: remark || null,
        enabled,
        sort_order: sortOrder,
        location_type: locationType,
        lat: null,
        lng: null,
        building_id: null,
        floor_id: null,
        floor_plan_id: null,
        x: null,
        y: null,
        zone_id: null
    };
    result.branch_id = input && input.branch_id != null && String(input.branch_id) !== ''
        ? Number(input.branch_id) || null : (existing && existing.branch_id != null ? Number(existing.branch_id) : null);

    if (locationType === 'indoor') {
        const indoorValue = await resolveIndoor(db, { ...(existing || {}), ...body });
        Object.assign(result, indoorValue);
        const zoneId = asText(
            body.zone_id !== undefined ? body.zone_id : (existing && existing.zone_id),
            32
        ) || null;
        if (zoneId) {
            const ok = await indoor.validateZoneForFloor(db, zoneId, result.building_id, result.floor_id);
            if (!ok) throw fail('区域不存在或不属于该楼层');
        }
        result.zone_id = zoneId;
    } else {
        const lat = asNumber(body.latitude !== undefined ? body.latitude : (body.lat !== undefined ? body.lat : (existing && existing.lat)));
        const lng = asNumber(body.longitude !== undefined ? body.longitude : (body.lng !== undefined ? body.lng : (existing && existing.lng)));
        if (lat == null || lng == null) throw fail('室外标记缺少经纬度');
        if (lat < -90 || lat > 90) throw fail('纬度需在 -90~90');
        if (lng < -180 || lng > 180) throw fail('经度需在 -180~180');
        result.lat = lat;
        result.lng = lng;
    }

    return result;
}

async function writeLog(db, markerId, action, actor, ip, before, after) {
    const trim = (obj) => {
        if (obj == null) return null;
        const s = JSON.stringify(obj);
        return s.length > 8000 ? s.slice(0, 8000) : s;
    };
    await db.query(
        `INSERT INTO map_marker_logs (marker_id, action, actor_user_id, actor_username, before_json, after_json, ip)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
            markerId,
            asText(action, 32),
            actor && actor.id ? Number(actor.id) : null,
            asText(actor && actor.username, 64) || null,
            trim(before),
            trim(after),
            asText(ip, 64) || null
        ]
    );
}

async function listMarkers(db, filter = {}) {
    const where = [];
    const params = [];
    const locationType = asText(filter.location_type, 16);
    if (locationType === 'outdoor' || locationType === 'indoor') {
        where.push('location_type = ?');
        params.push(locationType);
    }
    const buildingId = asText(filter.building_id, 32);
    if (buildingId) {
        where.push('building_id = ?');
        params.push(buildingId);
    }
    const floorId = asText(filter.floor_id, 32);
    if (floorId) {
        where.push('floor_id = ?');
        params.push(floorId);
    }
    const planId = asInt(filter.floor_plan_id, 0);
    if (planId) {
        where.push('floor_plan_id = ?');
        params.push(planId);
    }
    const category = asText(filter.category, 32);
    if (category) {
        where.push('category = ?');
        params.push(category);
    }
    const zoneId = asText(filter.zone_id, 32);
    if (zoneId) {
        where.push('zone_id = ?');
        params.push(zoneId);
    }
    if (filter.enabled === '1' || filter.enabled === 1 || filter.enabled === true) {
        where.push('enabled = 1');
    } else if (filter.enabled === '0' || filter.enabled === 0 || filter.enabled === false) {
        where.push('enabled = 0');
    }
    const sql = `SELECT * FROM map_markers ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY sort_order ASC, id ASC`;
    const [rows] = await db.query(sql, params);
    return rows.map(markerToApi);
}

async function getMarker(db, id) {
    const [rows] = await db.query('SELECT * FROM map_markers WHERE id = ? LIMIT 1', [id]);
    return rows[0] || null;
}

async function createMarker(db, input, actor, ip) {
    const value = await normalizeMarker(db, input, null);
    const [result] = await db.query(
        `INSERT INTO map_markers
            (branch_id, name, type, lat, lng, remark, location_type, building_id, floor_id, floor_plan_id, x, y,
             category, icon, description, enabled, sort_order, zone_id, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
        [
            value.branch_id, value.name, value.category, value.lat, value.lng, value.remark,
            value.location_type, value.building_id, value.floor_id, value.floor_plan_id, value.x, value.y,
            value.category, value.icon, value.description, value.enabled, value.sort_order, value.zone_id,
            actor && actor.username ? asText(actor.username, 64) : null,
            actor && actor.username ? asText(actor.username, 64) : null
        ]
    );
    const created = await getMarker(db, result.insertId);
    await writeLog(db, result.insertId, 'create', actor, ip, null, markerToApi(created));
    return markerToApi(created);
}

async function updateMarker(db, id, input, actor, ip) {
    const existing = await getMarker(db, id);
    if (!existing) throw fail('标记不存在');
    const value = await normalizeMarker(db, input, existing);
    await db.query(
        `UPDATE map_markers
            SET branch_id = ?, name = ?, type = ?, lat = ?, lng = ?, remark = ?, location_type = ?,
                building_id = ?, floor_id = ?, floor_plan_id = ?, x = ?, y = ?,
                category = ?, icon = ?, description = ?, enabled = ?, sort_order = ?, zone_id = ?,
                updated_by = ?, updated_at = NOW()
          WHERE id = ?`,
        [
            value.branch_id, value.name, value.category, value.lat, value.lng, value.remark, value.location_type,
            value.building_id, value.floor_id, value.floor_plan_id, value.x, value.y,
            value.category, value.icon, value.description, value.enabled, value.sort_order, value.zone_id,
            actor && actor.username ? asText(actor.username, 64) : null,
            id
        ]
    );
    const updated = await getMarker(db, id);
    await writeLog(db, id, 'update', actor, ip, markerToApi(existing), markerToApi(updated));
    return markerToApi(updated);
}

async function moveMarker(db, id, input, actor, ip) {
    const existing = await getMarker(db, id);
    if (!existing) throw fail('标记不存在');
    if (existing.location_type === 'indoor') {
        const x = asNumber(input.x);
        const y = asNumber(input.y);
        if (x == null || y == null) throw fail('缺少室内坐标 x/y');
        if (x < 0 || x > 1 || y < 0 || y > 1) throw fail('室内坐标 x/y 必须在 0~1 之间');
        await db.query('UPDATE map_markers SET x = ?, y = ?, updated_by = ?, updated_at = NOW() WHERE id = ?',
            [x, y, actor && actor.username ? asText(actor.username, 64) : null, id]);
    } else {
        const lat = asNumber(input.latitude !== undefined ? input.latitude : input.lat);
        const lng = asNumber(input.longitude !== undefined ? input.longitude : input.lng);
        if (lat == null || lng == null) throw fail('缺少经纬度');
        if (lat < -90 || lat > 90) throw fail('纬度需在 -90~90');
        if (lng < -180 || lng > 180) throw fail('经度需在 -180~180');
        await db.query('UPDATE map_markers SET lat = ?, lng = ?, updated_by = ?, updated_at = NOW() WHERE id = ?',
            [lat, lng, actor && actor.username ? asText(actor.username, 64) : null, id]);
    }
    const updated = await getMarker(db, id);
    await writeLog(db, id, 'move', actor, ip, markerToApi(existing), markerToApi(updated));
    return markerToApi(updated);
}

async function deleteMarker(db, id, actor, ip) {
    const existing = await getMarker(db, id);
    if (!existing) throw fail('标记不存在');
    await db.query('DELETE FROM map_markers WHERE id = ?', [id]);
    await writeLog(db, id, 'delete', actor, ip, markerToApi(existing), null);
    return true;
}

async function batchVisibility(db, ids, enabled, actor, ip) {
    const list = (Array.isArray(ids) ? ids : []).map((v) => parseInt(v, 10)).filter((n) => n > 0);
    if (!list.length) throw fail('请选择要操作的标记');
    if (list.length > 200) throw fail('单次最多操作 200 个标记');
    const placeholders = list.map(() => '?').join(',');
    const [rows] = await db.query(`SELECT * FROM map_markers WHERE id IN (${placeholders})`, list);
    const flag = enabled ? 1 : 0;
    await db.query(`UPDATE map_markers SET enabled = ?, updated_by = ?, updated_at = NOW() WHERE id IN (${placeholders})`,
        [flag, actor && actor.username ? asText(actor.username, 64) : null, ...list]);
    for (const row of rows) {
        await writeLog(db, row.id, flag ? 'enable' : 'disable', actor, ip, markerToApi(row), { ...markerToApi(row), enabled: flag });
    }
    return rows.length;
}

async function listLogs(db, markerId, limit) {
    const n = Math.min(200, Math.max(1, asInt(limit, 50)));
    const [rows] = await db.query(
        `SELECT id, action, actor_username, before_json, after_json, ip, created_at
           FROM map_marker_logs WHERE marker_id = ? ORDER BY id DESC LIMIT ?`,
        [markerId, n]
    );
    return rows.map((r) => ({
        id: Number(r.id),
        action: r.action,
        actor: r.actor_username || '',
        ip: r.ip || '',
        created_at: r.created_at,
        before: r.before_json ? JSON.parse(r.before_json) : null,
        after: r.after_json ? JSON.parse(r.after_json) : null
    }));
}

module.exports = {
    ICONS,
    listCategories,
    getCategory,
    saveCategory,
    deleteCategory,
    listMarkers,
    createMarker,
    updateMarker,
    moveMarker,
    deleteMarker,
    batchVisibility,
    listLogs,
    markerToApi,
    fail
};
