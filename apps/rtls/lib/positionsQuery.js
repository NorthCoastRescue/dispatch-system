/**
 * 定位查询与保留策略（RTLS 统一实时位置 / 历史轨迹）。
 *
 * 位置来源：各接入方式 → apps/_shared/positionStore.record → positions_latest / positions_samples；
 * GB28181 最新位置沿用 device_positions（历史同样写入 positions_samples）；
 * 坐标约定：库内为 WGS84 原值；出图由前端/DispatchMap 统一转 GCJ-02。
 *
 * 时效口径（apps/_shared/positionStandard.js 唯一来源）：
 *   实时定位 ≤ MAX_AGE_SEC（默认 300 秒）；超过为“最后已知位置”；无记录为“无有效定位”；
 *   最近一次上报不合法为“定位异常”。
 */
'use strict';

const standard = require('../../_shared/positionStandard');

const ONLINE_MS = standard.FRESH_SEC * 1000;
const EXPIRE_MS = standard.STALE_SEC * 1000;
const RETENTION_DAYS = Number(process.env.POSITION_RETENTION_DAYS || 30);

const POINT_COLUMNS = `id, device_id, lat, lon, batt, speed, heading, captured_at, origin,
    building_code, floor_code, zone_code, accuracy, altitude, positioning_source, received_at`;
const POINT_COLUMNS_LEGACY = `id, device_id, lat, lon, batt, speed, heading, captured_at, origin,
    building_code, floor_code, zone_code, NULL AS accuracy, NULL AS altitude,
    'mqtt' AS positioning_source, NULL AS received_at`;

function ageOf(capturedAt) {
    if (!capturedAt) return null;
    const t = new Date(capturedAt).getTime();
    if (!Number.isFinite(t)) return null;
    return Date.now() - t;
}

/** 定位时效：fresh / stale / expired / none（阈值统一来自 positionStandard） */
function freshness(capturedAt) {
    return standard.positionMeta(capturedAt).freshness;
}

/**
 * 设备卡片状态（在线/离线/低电/故障/停用）
 * 与设备列表口径一致，前端只做展示不做判断。
 */
function deviceStatus(dev, pos) {
    const flags = [];
    if (Number(dev.is_enabled) === 0) flags.push('disabled');
    if (dev.health_state === 'fault') flags.push('fault');
    const fresh = pos ? freshness(pos.captured_at) : 'none';
    if (fresh === 'fresh') flags.push('online');
    else flags.push('offline');
    if (fresh === 'stale' || fresh === 'expired') flags.push('stale');
    const batt = pos && pos.batt != null ? Number(pos.batt) : (dev.batt != null ? Number(dev.batt) : null);
    if (batt != null && batt >= 0 && batt <= 20) flags.push('low_battery');
    return { flags, freshness: fresh, age_ms: ageOf(pos && pos.captured_at), batt };
}

function toNumOrNull(v) {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function sourceLabelOf(source) {
    return standard.SOURCE_LABELS[source] || source || '未知来源';
}

function mapCurrentRow(r) {
    const isFlag = r.is_valid === undefined || r.is_valid === null ? 1 : Number(r.is_valid);
    const meta = standard.positionMeta(r.captured_at, { is_valid: isFlag });
    const source = String(r.positioning_source || r.source || 'mqtt').slice(0, 32);
    const hasCoords = isFlag === 1 && r.lat != null && r.lon != null;
    const st = deviceStatus({
        is_enabled: r.is_enabled == null ? 1 : r.is_enabled,
        health_state: r.health_state || 'ok',
        batt: r.batt
    }, r);
    const valid = meta.state === 'realtime';
    return {
        device_id: r.device_id,
        branch_id: r.branch_id == null ? null : Number(r.branch_id),
        nickname: r.nickname || r.name || r.device_id,
        role: r.role || 'default',
        icon_type: r.icon_type || null,
        lat: hasCoords ? Number(r.lat) : null,
        lon: hasCoords ? Number(r.lon) : null,
        batt: st.batt,
        speed: toNumOrNull(r.speed),
        heading: toNumOrNull(r.heading),
        accuracy: toNumOrNull(r.accuracy),
        altitude: toNumOrNull(r.altitude),
        source,
        source_label: sourceLabelOf(source),
        origin: r.origin || 'gps',
        positioning_source: source,
        building_code: r.building_code || null,
        floor_code: r.floor_code || null,
        zone_code: r.zone_code || null,
        captured_at: r.captured_at || null,
        received_at: r.received_at || null,
        updated_at: r.updated_at || r.received_at || null,
        last_update: r.last_update == null ? null : Number(r.last_update),
        status: st.flags,
        freshness: meta.freshness,
        age_ms: meta.age_ms,
        is_valid: isFlag === 1,
        valid,
        state: meta.state,
        state_label: meta.state_label,
        max_age_sec: standard.MAX_AGE_SEC,
        binding: null
    };
}

async function queryCurrentRows(db, where, params) {
    const base = `SELECT p.device_id, p.branch_id, p.lat, p.lon, p.batt, p.speed, p.heading,
                p.source, p.origin, p.building_code, p.floor_code, p.zone_code, p.captured_at, p.updated_at,
                d.nickname, d.role, d.icon_type, d.is_enabled, d.health_state, d.health_note, d.last_update,
                d.branch_id AS config_branch_id`;
    try {
        const [rows] = await db.query(
            `${base}, p.accuracy, p.altitude, p.positioning_source, p.received_at, p.is_valid
               FROM positions_latest p
               LEFT JOIN device_config d ON d.device_id COLLATE utf8mb4_unicode_ci = p.device_id
              WHERE ${where}
              ORDER BY p.updated_at DESC`,
            params
        );
        return rows;
    } catch (err) {
        if (!err || err.code !== 'ER_BAD_FIELD_ERROR') throw err;
        const [rows] = await db.query(
            `${base}, NULL AS accuracy, NULL AS altitude, NULL AS positioning_source, NULL AS received_at, 1 AS is_valid
               FROM positions_latest p
               LEFT JOIN device_config d ON d.device_id COLLATE utf8mb4_unicode_ci = p.device_id
              WHERE ${where}
              ORDER BY p.updated_at DESC`,
            params
        );
        return rows;
    }
}

async function listBindings(deviceId) {
    const { getOrgPool } = require('../../_shared/orgDb');
    try {
        const org = getOrgPool();
        const params = [];
        let where = 'is_active=1 AND valid_to IS NULL AND (valid_from IS NULL OR valid_from <= NOW())';
        if (deviceId) { where += ' AND device_id=?'; params.push(String(deviceId)); }
        const [rows] = await org.query(
            `SELECT device_id, subject_type, subject_id, subject_label FROM device_bindings WHERE ${where}`,
            params
        );
        return rows || [];
    } catch (err) {
        console.error('[bindings]', err && err.message ? err.message : err);
        return [];
    }
}

/** 当前定位（含设备名、定位来源、实时状态、绑定对象）；合并 positions_latest 与 GB28181 device_positions */
async function current(db, opts) {
    const o = opts || {};
    let where = '1=1';
    const params = [];
    if (o.device_id) { where += ' AND p.device_id = ?'; params.push(String(o.device_id)); }
    if (o.building_code) { where += ' AND p.building_code = ?'; params.push(String(o.building_code)); }
    if (o.floor_code) { where += ' AND p.floor_code = ?'; params.push(String(o.floor_code)); }
    // device_config.device_id 是 utf8mb4_0900_ai_ci，positions 是 unicode_ci，必须显式 COLLATE
    const rows = await queryCurrentRows(db, where, params);
    const bindings = await listBindings(o.device_id || null);
    const byDevice = {};
    bindings.forEach((b) => { byDevice[String(b.device_id).toLowerCase()] = b; });

    const items = new Map();
    rows.forEach((r) => {
        const item = mapCurrentRow(r);
        if (item.branch_id == null && r.config_branch_id != null) item.branch_id = Number(r.config_branch_id);
        const bind = byDevice[String(item.device_id).toLowerCase()] || null;
        item.binding = bind ? {
            subject_type: bind.subject_type,
            subject_id: bind.subject_id,
            subject_label: bind.subject_label
        } : null;
        item.sources = [{
            type: item.positioning_source,
            source: item.positioning_source,
            source_label: item.source_label,
            latitude: item.lat,
            longitude: item.lon,
            at: item.captured_at,
            received_at: item.received_at,
            accuracy: item.accuracy,
            speed: item.speed,
            heading: item.heading,
            altitude: item.altitude,
            is_valid: item.is_valid,
            state: item.state,
            valid: item.valid
        }];
        items.set(String(item.device_id).toLowerCase(), item);
    });

    // GB28181 最新定位（device_positions）合并进统一实时结果；未迁移/分库缺表时跳过
    try {
        const gbParams = [];
        let gbWhere = '1=1';
        if (o.device_id) { gbWhere += ' AND d.device_no = ?'; gbParams.push(String(o.device_id)); }
        const [gbRows] = await db.query(
            `SELECT d.device_no, d.name, d.branch_id, d.is_shared,
                    p.latitude AS lat, p.longitude AS lon, p.accuracy, p.altitude,
                    p.speed, p.direction AS heading, p.source, p.located_at AS captured_at,
                    p.received_at, p.is_valid
               FROM device_positions p
               JOIN devices d ON d.id = p.device_id
              WHERE ${gbWhere}
              ORDER BY p.located_at DESC`,
            gbParams
        );
        (gbRows || []).forEach((r) => {
            const pseudo = {
                device_id: r.device_no,
                branch_id: r.branch_id,
                nickname: r.name || r.device_no,
                name: r.name || r.device_no,
                role: 'default',
                lat: r.lat,
                lon: r.lon,
                speed: r.speed,
                heading: r.heading,
                accuracy: r.accuracy,
                altitude: r.altitude,
                source: r.source || 'gb28181',
                positioning_source: r.source || 'gb28181',
                origin: 'gps',
                captured_at: r.captured_at,
                received_at: r.received_at,
                updated_at: r.received_at,
                is_valid: r.is_valid,
                is_enabled: 1,
                health_state: 'ok',
                batt: null
            };
            const gbItem = mapCurrentRow(pseudo);
            const key = String(gbItem.device_id).toLowerCase();
            const existing = items.get(key);
            const gbSource = {
                type: gbItem.positioning_source,
                source: gbItem.positioning_source,
                source_label: gbItem.source_label,
                latitude: gbItem.lat,
                longitude: gbItem.lon,
                at: gbItem.captured_at,
                received_at: gbItem.received_at,
                accuracy: gbItem.accuracy,
                speed: gbItem.speed,
                heading: gbItem.heading,
                altitude: gbItem.altitude,
                is_valid: gbItem.is_valid,
                state: gbItem.state,
                valid: gbItem.valid
            };
            if (!existing) {
                gbItem.binding = null;
                gbItem.sources = [gbSource];
                items.set(key, gbItem);
                return;
            }
            const existingSources = existing.sources || [];
            if (!existingSources.some((s) => s.type === gbSource.type && s.at === gbSource.at)) {
                existingSources.push(gbSource);
            }
            existing.sources = existingSources;
            const existingMs = standard.timeMs(existing.captured_at);
            const gbMs = standard.timeMs(gbItem.captured_at);
            const gbNewer = (gbMs || 0) > (existingMs || 0);
            if (gbNewer || (!existing.valid && gbItem.valid)) {
                // 保留 positions 侧的绑定对象与设备显示字段，坐标/状态改用更新的 GB 来源
                const keepBinding = existing.binding;
                Object.assign(existing, gbItem, { binding: keepBinding, sources: existingSources });
            }
        });
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') {
            console.warn('[positions] merge gb:', err && err.message ? err.message : err);
        }
    }
    return Array.from(items.values());
}

async function selectPoints(db, where, params, tail) {
    try {
        const [rows] = await db.query(
            `SELECT ${POINT_COLUMNS} FROM positions_samples WHERE ${where} ${tail}`, params);
        return rows || [];
    } catch (err) {
        if (!err || err.code !== 'ER_BAD_FIELD_ERROR') throw err;
        if (/\bpositioning_source\b/.test(where)) {
            throw standard.httpError(400, '当前数据库尚未完成位置表结构迁移，暂不支持按定位来源筛选');
        }
        const [rows] = await db.query(
            `SELECT ${POINT_COLUMNS_LEGACY} FROM positions_samples WHERE ${where} ${tail}`, params);
        return rows || [];
    }
}

function mapPoint(r) {
    const lat = toNumOrNull(r.lat);
    const lon = toNumOrNull(r.lon);
    const source = String(r.positioning_source || 'mqtt').slice(0, 32);
    return {
        id: r.id == null ? null : Number(r.id),
        device_id: r.device_id,
        lat,
        lon,
        latitude: lat,
        longitude: lon,
        batt: toNumOrNull(r.batt),
        speed: toNumOrNull(r.speed),
        heading: toNumOrNull(r.heading),
        accuracy: toNumOrNull(r.accuracy),
        altitude: toNumOrNull(r.altitude),
        positioning_source: source,
        source_label: sourceLabelOf(source),
        captured_at: r.captured_at || null,
        received_at: r.received_at || null,
        origin: r.origin || 'gps',
        building_code: r.building_code || null,
        floor_code: r.floor_code || null,
        zone_code: r.zone_code || null
    };
}

function clampInt(v, fallback, min, max) {
    const n = parseInt(v, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(Math.max(n, min), max || Number.MAX_SAFE_INTEGER);
}

async function queryOneTrack(db, deviceId, win, opts) {
    const o = opts || {};
    let where = 'device_id = ? AND captured_at >= ? AND captured_at <= ?';
    const params = [deviceId, win.fromDate, win.toDate];
    if (o.source) {
        where += ' AND positioning_source = ?';
        params.push(o.source);
    }
    let agg;
    try {
        const [rows] = await db.query(
            `SELECT COUNT(*) total, MIN(captured_at) first_at, MAX(captured_at) last_at
               FROM positions_samples WHERE ${where}`, params);
        agg = rows[0] || {};
    } catch (err) {
        if (err && err.code === 'ER_BAD_FIELD_ERROR') {
            if (o.source) throw standard.httpError(400, '当前数据库尚未完成位置表结构迁移，暂不支持按定位来源筛选');
            const [rows] = await db.query(
                `SELECT COUNT(*) total, MIN(captured_at) first_at, MAX(captured_at) last_at
                   FROM positions_samples WHERE ${where}`, params);
            agg = rows[0] || {};
        } else throw err;
    }
    const total = Number(agg.total) || 0;
    if (!total) {
        return {
            device_id: deviceId,
            points: [],
            pagination: {
                total: 0,
                page: 1,
                page_size: o.thin ? clampInt(o.max_points, 2000, 100, standard.MAX_PAGE_SIZE) : o.page_size,
                has_more: false
            },
            raw_count: 0,
            thinned: false,
            summary: standard.summarizeTrack([])
        };
    }
    if (o.thin) {
        const maxPoints = clampInt(o.max_points, 2000, 100, standard.MAX_PAGE_SIZE);
        const rows = await selectPoints(db, where, params,
            `ORDER BY captured_at ASC, id ASC LIMIT ${standard.STATS_MAX_ROWS}`);
        const mapped = rows.map(mapPoint);
        const thinned = standard.thinPoints(mapped, maxPoints);
        const summary = standard.summarizeTrack(mapped, { partial: total > mapped.length });
        return {
            device_id: deviceId,
            points: thinned,
            pagination: {
                total,
                page: 1,
                page_size: thinned.length,
                has_more: total > mapped.length,
                thinned: true,
                raw_count: mapped.length
            },
            raw_count: mapped.length,
            thinned: mapped.length > thinned.length,
            summary
        };
    }
    const page = clampInt(o.page, 1, 1, 100000);
    const pageSize = clampInt(o.page_size, 1000, 1, standard.MAX_PAGE_SIZE);
    const offset = (page - 1) * pageSize;
    let points = [];
    let summary;
    if (page === 1 && total <= pageSize) {
        const rows = await selectPoints(db, where, params,
            `ORDER BY captured_at ASC, id ASC LIMIT ${pageSize}`);
        points = rows.map(mapPoint);
        summary = standard.summarizeTrack(points);
    } else {
        const statRows = await selectPoints(db, where, params,
            `ORDER BY captured_at ASC, id ASC LIMIT ${standard.STATS_MAX_ROWS}`);
        summary = standard.summarizeTrack(statRows.map(mapPoint), { partial: total > statRows.length });
        const pageRows = await selectPoints(db, where, params,
            `ORDER BY captured_at ASC, id ASC LIMIT ${pageSize} OFFSET ${offset}`);
        points = pageRows.map(mapPoint);
    }
    return {
        device_id: deviceId,
        points,
        pagination: {
            total,
            page,
            page_size: pageSize,
            has_more: page * pageSize < total
        },
        raw_count: total,
        thinned: false,
        summary
    };
}

/**
 * 统一历史轨迹查询（单/多设备，时间范围、来源筛选、分页或抽稀）。
 * opts: { device_ids: string[], from, to, source, page, page_size, limit, thin, max_points }
 */
async function tracks(db, opts) {
    const o = opts || {};
    const ids = Array.isArray(o.device_ids) ? o.device_ids.map((x) => String(x).trim()).filter(Boolean) : [];
    if (!ids.length) throw standard.httpError(400, '缺少 device_id');
    if (ids.length > standard.MAX_TRACK_DEVICES) {
        throw standard.httpError(400, '单次最多查询 ' + standard.MAX_TRACK_DEVICES + ' 台设备');
    }
    const uniqueIds = Array.from(new Set(ids));
    const source = o.source == null ? '' : String(o.source).trim().toLowerCase();
    if (source && !/^[a-z0-9_\-]{1,32}$/.test(source)) throw standard.httpError(400, '定位来源参数无效');
    const win = standard.parseTimeWindow(o.from, o.to);
    const thin = o.thin === true || o.thin === '1' || o.thin === 'true';
    const queryOpts = {
        source: source || null,
        thin,
        max_points: o.max_points,
        page: o.page,
        page_size: o.page_size != null ? o.page_size : o.limit
    };
    const out = [];
    for (const id of uniqueIds) {
        out.push(await queryOneTrack(db, id, win, queryOpts));
    }
    return {
        window: { from: win.from, to: win.to, range_days: win.range_days },
        source: source || null,
        tracks: out
    };
}

/**
 * 人员历史位置：按 device_bindings 历史记录的绑定有效期归集，
 * 仅返回“当时有效绑定”区间内的设备定位；解绑后不归属给其他人员。
 */
async function personTracks(db, opts) {
    const o = opts || {};
    const memberId = parseInt(o.memberId, 10) || 0;
    if (!memberId) throw standard.httpError(400, '人员编号无效');
    const source = o.source == null ? '' : String(o.source).trim().toLowerCase();
    if (source && !/^[a-z0-9_\-]{1,32}$/.test(source)) throw standard.httpError(400, '定位来源参数无效');
    const win = standard.parseTimeWindow(o.from, o.to);
    let bindings = [];
    try {
        const [rows] = await db.query(
            `SELECT id, device_id, subject_label, valid_from, valid_to, is_active, created_at, released_at
               FROM device_bindings
              WHERE subject_type='member' AND subject_id=?
              ORDER BY id ASC`,
            [memberId]
        );
        bindings = rows || [];
    } catch (err) {
        if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
    const outTracks = [];
    const usedBindings = [];
    for (const b of bindings) {
        const deviceId = String(b.device_id || '').trim();
        if (!deviceId) continue;
        const bStart = standard.parseTimeValue(b.valid_from || b.created_at) || new Date(0);
        const active = Number(b.is_active) === 1 && !b.valid_to;
        const bEndRaw = standard.parseTimeValue(b.valid_to || b.released_at);
        const bEnd = active ? win.toDate : (bEndRaw || standard.parseTimeValue(b.created_at) || win.toDate);
        const fromDate = new Date(Math.max(win.fromDate.getTime(), bStart.getTime()));
        const toDate = new Date(Math.min(win.toDate.getTime(), bEnd.getTime()));
        if (fromDate.getTime() > toDate.getTime()) continue;
        const subWin = {
            fromDate,
            toDate,
            from: standard.formatLocal(fromDate),
            to: standard.formatLocal(toDate)
        };
        const track = await queryOneTrack(db, deviceId, subWin, {
            source: source || null,
            thin: true,
            max_points: o.max_points
        });
        usedBindings.push({
            binding_id: Number(b.id),
            device_id: deviceId,
            subject_label: b.subject_label || '',
            valid_from: standard.formatLocal(bStart),
            valid_to: active ? null : standard.formatLocal(bEnd),
            is_active: active
        });
        outTracks.push({
            source_kind: 'personnel_bound_device',
            member_id: memberId,
            binding_id: Number(b.id),
            binding_valid_from: standard.formatLocal(fromDate),
            binding_valid_to: standard.formatLocal(toDate),
            device_id: deviceId,
            points: track.points,
            pagination: track.pagination,
            raw_count: track.raw_count,
            thinned: track.thinned,
            summary: track.summary
        });
    }
    return {
        member_id: memberId,
        window: { from: win.from, to: win.to, range_days: win.range_days },
        source: source || null,
        source_kind: 'personnel_bound_device',
        note: '人员轨迹按绑定有效期内的设备定位归集，与设备轨迹分别查询；解绑后的设备定位不归属给其他人员',
        bindings: usedBindings,
        tracks: outTracks,
        total_points: outTracks.reduce((n, t) => n + (t.points || []).length, 0)
    };
}

/** 轨迹导出（CSV 用；受单次最大行数限制，不删除任何原始记录） */
async function exportRows(db, opts) {
    const o = opts || {};
    const ids = Array.isArray(o.device_ids) ? o.device_ids.map((x) => String(x).trim()).filter(Boolean) : [];
    if (!ids.length) throw standard.httpError(400, '缺少 device_id');
    const source = o.source == null ? '' : String(o.source).trim().toLowerCase();
    if (source && !/^[a-z0-9_\-]{1,32}$/.test(source)) throw standard.httpError(400, '定位来源参数无效');
    const win = standard.parseTimeWindow(o.from, o.to);
    const placeholders = ids.map(() => '?').join(',');
    let where = `device_id IN (${placeholders}) AND captured_at >= ? AND captured_at <= ?`;
    const params = ids.concat([win.fromDate, win.toDate]);
    if (source) { where += ' AND positioning_source = ?'; params.push(source); }
    let total = 0;
    try {
        const [agg] = await db.query(`SELECT COUNT(*) total FROM positions_samples WHERE ${where}`, params);
        total = Number(agg[0] && agg[0].total) || 0;
    } catch (err) {
        if (err && err.code === 'ER_BAD_FIELD_ERROR') {
            if (source) throw standard.httpError(400, '当前数据库尚未完成位置表结构迁移，暂不支持按定位来源导出');
        } else throw err;
    }
    if (total > standard.EXPORT_MAX_ROWS) {
        throw standard.httpError(400, '导出数据量超过 ' + standard.EXPORT_MAX_ROWS + ' 条，请缩小时间范围后重试');
    }
    const rows = await selectPoints(db, where, params,
        `ORDER BY device_id ASC, captured_at ASC, id ASC LIMIT ${standard.EXPORT_MAX_ROWS}`);
    return {
        window: { from: win.from, to: win.to, range_days: win.range_days },
        points: rows.map(mapPoint)
    };
}

/** 历史轨迹（旧接口兼容：按时间升序返回样点） */
async function history(db, opts) {
    const deviceId = String((opts && opts.device_id) || '').trim();
    if (!deviceId) { const e = new Error('缺少 device_id'); e.expose = true; throw e; }
    const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 500, 1), 5000);
    const params = [deviceId];
    let where = 'device_id = ?';
    if (opts.from) { where += ' AND captured_at >= ?'; params.push(new Date(opts.from)); }
    if (opts.to) { where += ' AND captured_at <= ?'; params.push(new Date(opts.to)); }
    return selectPoints(db, where, params, `ORDER BY captured_at ASC, id ASC LIMIT ${limit}`);
}

/** 保留策略：按天清理历史采样，保留最新位置表（仅系统设置显式配置或管理员手动触发） */
async function purge(db, days) {
    const d = Math.min(Math.max(parseInt(days, 10) || RETENTION_DAYS, 1), 3650);
    const [r] = await db.query(
        'DELETE FROM positions_samples WHERE captured_at < DATE_SUB(NOW(), INTERVAL ? DAY) LIMIT 50000', [d]);
    return { deleted: r.affectedRows || 0, days: d };
}

module.exports = {
    ONLINE_MS,
    EXPIRE_MS,
    RETENTION_DAYS,
    freshness,
    deviceStatus,
    current,
    history,
    tracks,
    personTracks,
    exportRows,
    purge
};
