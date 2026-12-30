/**
 * RTLS 管理端操作审计：设备配置 / 空间结构
 *
 * 背景：设备配置、建筑/楼层/平面图/区域的变更此前没有任何审计记录，
 * 只有标记（map_markers）有 map_marker_logs。
 * 本模块以「响应成功即记录」的中间件方式补审计，不改变任何业务流程：
 *   - 写入 rtls.device_admin_logs / rtls.space_admin_logs
 *   - 空间结构变更后顺带刷新 org.space_refs 镜像（跨库校验用）
 * 任何失败只输出日志，不影响请求结果。
 */
'use strict';

const { getOrgPool } = require('../../_shared/orgDb');

const SPACE_ROUTES = [
    { re: /^\/api\/indoor\/buildings(?:\/(\d+))?/, type: 'building' },
    { re: /^\/api\/indoor\/floors(?:\/(\d+))?/, type: 'floor' },
    { re: /^\/api\/indoor\/floor-plans(?:\/(\d+))?/, type: 'floor_plan' },
    { re: /^\/api\/indoor\/zones(?:\/(\d+))?/, type: 'zone' }
];

function actionOf(method) {
    if (method === 'POST') return 'create';
    if (method === 'PUT' || method === 'PATCH') return 'update';
    if (method === 'DELETE') return 'delete';
    return 'change';
}

function trimBody(body) {
    if (!body || typeof body !== 'object') return null;
    const out = {};
    Object.keys(body).forEach(function (k) {
        const v = body[k];
        if (v == null) { out[k] = v; return; }
        if (typeof v === 'string') { out[k] = v.length > 500 ? v.slice(0, 500) + '…' : v; return; }
        if (typeof v === 'object') { out[k] = '[object]'; return; }
        out[k] = v;
    });
    return out;
}

async function writeDeviceLog(db, entry) {
    try {
        await db.query(
            `INSERT INTO device_admin_logs
                (device_id, action, actor_user_id, actor_username, before_json, after_json, ip, device, user_agent)
             VALUES (?, ?, ?, ?, CAST(? AS JSON), CAST(? AS JSON), ?, ?, ?)`,
            [
                entry.deviceId, entry.action,
                entry.actorUserId != null ? entry.actorUserId : null,
                entry.actorUsername || null,
                entry.before ? JSON.stringify(entry.before) : null,
                entry.after ? JSON.stringify(entry.after) : null,
                entry.ip || null, entry.device || null, entry.userAgent || null
            ]
        );
    } catch (err) {
        console.error('[device_admin_logs]', err && err.message ? err.message : err);
    }
}

async function writeSpaceLog(db, entry) {
    try {
        await db.query(
            `INSERT INTO space_admin_logs
                (entity_type, entity_id, entity_code, action, actor_user_id, actor_username,
                 before_json, after_json, ip)
             VALUES (?, ?, ?, ?, ?, ?, CAST(? AS JSON), CAST(? AS JSON), ?)`,
            [
                entry.entityType, entry.entityId != null ? entry.entityId : null, entry.entityCode || null,
                entry.action,
                entry.actorUserId != null ? entry.actorUserId : null, entry.actorUsername || null,
                entry.before ? JSON.stringify(entry.before) : null,
                entry.after ? JSON.stringify(entry.after) : null,
                entry.ip || null
            ]
        );
    } catch (err) {
        console.error('[space_admin_logs]', err && err.message ? err.message : err);
    }
}

/** 读回单条空间实体并刷新 org.space_refs 镜像 */
async function refreshSpaceRef(db, type, id) {
    try {
        const org = getOrgPool();
        let row = null;
        let code = null;
        let parent = null;
        if (type === 'building') {
            const [r] = await db.query('SELECT id, code, name FROM indoor_buildings WHERE id = ? LIMIT 1', [id]);
            if (!r.length) { await org.query('DELETE FROM space_refs WHERE space_kind=? AND rtls_id=?', [type, id]); return; }
            row = r[0]; code = row.code;
        } else if (type === 'floor') {
            const [r] = await db.query(
                'SELECT f.id, f.code, f.name, b.code AS bc FROM indoor_floors f JOIN indoor_buildings b ON b.id=f.building_id WHERE f.id=? LIMIT 1',
                [id]
            );
            if (!r.length) { await org.query('DELETE FROM space_refs WHERE space_kind=? AND rtls_id=?', [type, id]); return; }
            row = r[0]; code = row.code; parent = row.bc;
        } else if (type === 'floor_plan') {
            const [r] = await db.query(
                'SELECT p.id, p.name, f.code AS fc, f.id AS fid FROM indoor_floor_plans p JOIN indoor_floors f ON f.id=p.floor_id WHERE p.id=? LIMIT 1',
                [id]
            );
            if (!r.length) { await org.query('DELETE FROM space_refs WHERE space_kind=? AND rtls_id=?', [type, id]); return; }
            row = r[0]; code = 'PLAN-' + row.id; parent = row.fc;
        } else if (type === 'zone') {
            const [r] = await db.query(
                'SELECT z.id, z.zone_id, z.name, f.code AS fc FROM indoor_zones z JOIN indoor_floors f ON f.id=z.floor_id WHERE z.id=? LIMIT 1',
                [id]
            );
            if (!r.length) { await org.query('DELETE FROM space_refs WHERE space_kind=? AND rtls_id=?', [type, id]); return; }
            row = r[0]; code = row.zone_id; parent = row.fc;
        }
        if (!row || !code) return;
        const display = row.name || code;
        await org.query(
            `INSERT INTO space_refs (space_code, space_kind, parent_code, display_name, rtls_id, synced_at)
             VALUES (?, ?, ?, ?, ?, NOW())
             ON DUPLICATE KEY UPDATE display_name = ?, parent_code = ?, rtls_id = ?, synced_at = NOW()`,
            [code, type, parent, display, row.id, display, parent, row.id]
        );
    } catch (err) {
        console.error('[space_refs sync]', err && err.message ? err.message : err);
    }
}

/**
 * 挂载审计中间件。需在任何业务路由之前调用。
 */
function mount(app, options) {
    const db = options && options.db;
    const actorOf = (options && options.actorOf) || function () { return {}; };
    const reqIp = (options && options.reqIp) || function () { return ''; };
    if (!db) return;

    app.use(function (req, res, next) {
        if (req.method === 'GET' || req.method === 'OPTIONS' || req.method === 'HEAD') return next();
        const url = String(req.originalUrl || req.url || '').split('?')[0];
        const deviceMatch = url.indexOf('/api/devices') === 0 || url.indexOf('/api/admin/update-device') === 0;
        const spaceMatch = SPACE_ROUTES.map(function (r) { return { r: r, m: url.match(r.re) }; }).find(function (x) { return !!x.m; });
        if (!deviceMatch && !spaceMatch) return next();

        const originalJson = res.json.bind(res);
        res.json = function (body) {
            const okBody = body && body.success !== false;
            if (okBody) {
                const actor = actorOf(req) || {};
                const ip = reqIp(req);
                if (deviceMatch) {
                    const deviceId = String(
                        (req.body && req.body.device_id) || (req.query && req.query.device_id) || ''
                    ).slice(0, 100);
                    const action = (req.body && req.body.actionType) || actionOf(req.method);
                    if (deviceId) {
                        writeDeviceLog(db, {
                            deviceId: deviceId,
                            action: String(action).slice(0, 32),
                            actorUserId: actor.id,
                            actorUsername: actor.username,
                            after: trimBody(req.body),
                            ip: ip
                        });
                    }
                } else if (spaceMatch) {
                    const idFromPath = spaceMatch.m[1] ? parseInt(spaceMatch.m[1], 10) : null;
                    const id = idFromPath || (body && body.id) || null;
                    writeSpaceLog(db, {
                        entityType: spaceMatch.r.type,
                        entityId: id,
                        action: actionOf(req.method),
                        actorUserId: actor.id,
                        actorUsername: actor.username,
                        after: trimBody(req.body),
                        ip: ip
                    });
                    if (id) {
                        refreshSpaceRef(db, spaceMatch.r.type, id).catch(function () { /* ignore */ });
                    }
                }
            }
            return originalJson(body);
        };
        next();
    });
}

module.exports = { mount, writeDeviceLog, writeSpaceLog, refreshSpaceRef };
