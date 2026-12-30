/**
 * 跨组织权限专项整改测试（P1 事件关联报警 / P2 通道位置审计）。
 * 不连接数据库：通过权限桩与假 db 校验查询层过滤、越权拒绝、条件更新与审计载荷。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');

/* ---------- 权限桩：与真实 permissions/scope 接口一致，范围由用例定义 ---------- */
function branchScope(branchId) {
    return {
        all: false,
        branches: new Map([[branchId, { all: true, sites: new Map(), agencies: new Set() }]])
    };
}

const fakePermissions = {
    hasPermission(user, code) {
        if (!user) return false;
        if (user.superadmin) return true;
        return (user.perms || []).indexOf(code) !== -1;
    },
    allowedScopes(user, code) {
        if (!user) return { all: false, branches: new Map() };
        if (user.superadmin) return { all: true, branches: new Map() };
        return (user.scopes && user.scopes[code]) || { all: false, branches: new Map() };
    },
    hasPermissionIn(user, code, branchId, agencyId, siteId) {
        if (!user) return false;
        if (user.superadmin) return true;
        if (!(user.perms || []).includes(code)) return false;
        const scope = (user.scopes && user.scopes[code]) || { all: false, branches: new Map() };
        if (scope.all) return true;
        const b = Number(branchId) || 0;
        const branch = scope.branches.get(b);
        if (!branch) return false;
        if (branch.all) return true;
        const s = Number(siteId) || 0;
        const a = Number(agencyId) || 0;
        if (s) {
            const site = branch.sites.get(s);
            if (!site) return false;
            return site.all || (!!a && site.agencies.has(a));
        }
        return !!(a && branch.agencies.has(a));
    },
    isSuperAdmin(user) { return !!(user && user.superadmin); }
};

const permPath = require.resolve('../../../apps/_shared/permissions');
require.cache[permPath] = {
    id: permPath, filename: permPath, loaded: true, exports: fakePermissions
};

const eventAlarms = require('../../../apps/rms/lib/eventAlarms');
const gb = require('../../../apps/device/lib/gb28181');

function makeUser(id, username, perms, branchId) {
    const scopes = {};
    perms.forEach((code) => { scopes[code] = branchScope(branchId); });
    return { id, username, perms, scopes };
}

const userA = makeUser(143, 'perm_org_a', ['dispatch.view', 'dispatch.event.update', 'device.view'], 1);
const userB = makeUser(144, 'perm_org_b', ['dispatch.view', 'device.view'], 13);
const userDispatchNoDevice = makeUser(199, 'perm_dispatch_nodevice_a', ['dispatch.view', 'dispatch.event.update'], 1);

/* ---------- 假事件关联报警表 ---------- */
function makeAlarmRows() {
    return [
        { id: 10, event_id: 85, branch_id: 1, site_id: null, agency_id: null, is_shared: 0,
          device_no: 'TEST-MAP-NVR-01', device_name: '地图测试NVR', channel_id: '34020000001320000078',
          alarm_time: '2026-12-16 10:02:00', alarm_priority: '1', alarm_method: '2', alarm_type: '5',
          description: '组织A报警1', alarm_status: '1', handled_status: 'linked' },
        { id: 11, event_id: 85, branch_id: 1, site_id: null, agency_id: null, is_shared: 0,
          device_no: 'TEST-MAP-NVR-01', device_name: '地图测试NVR', channel_id: '34020000001320000078',
          alarm_time: '2026-12-16 10:01:00', alarm_priority: '1', alarm_method: '2', alarm_type: '5',
          description: '组织A报警2', alarm_status: '1', handled_status: 'linked' },
        { id: 12, event_id: 85, branch_id: 1, site_id: null, agency_id: null, is_shared: 0,
          device_no: 'TEST-MAP-NVR-01', device_name: '地图测试NVR', channel_id: '34020000001320000078',
          alarm_time: '2026-12-16 10:00:00', alarm_priority: '1', alarm_method: '2', alarm_type: '5',
          description: '组织A报警3', alarm_status: '1', handled_status: 'linked' },
        { id: 13, event_id: 85, branch_id: 13, site_id: null, agency_id: null, is_shared: 0,
          device_no: 'PERM-B-CAM-01', device_name: '组织B权限测试摄像机', channel_id: '34020000001320009998',
          alarm_time: '2026-12-16 10:05:00', alarm_priority: '1', alarm_method: '1', alarm_type: '1',
          description: '组织B报警', alarm_status: '1', handled_status: 'linked' }
    ];
}

function makeListDb(rows) {
    const calls = [];
    return {
        calls,
        async query(sql, params) {
            sql = String(sql);
            params = params || [];
            calls.push({ sql, params });
            let filtered = rows.filter((r) => Number(r.event_id) === Number(params[0]));
            if (/COALESCE\(d\.branch_id, a\.branch_id_snapshot\)\s*=\s*\?/.test(sql)) {
                const branchId = Number(params[1]);
                filtered = filtered.filter((r) => Number(r.branch_id) === branchId || Number(r.is_shared) === 1);
            }
            filtered = filtered.slice().sort((a, b) =>
                String(b.alarm_time).localeCompare(String(a.alarm_time)) || Number(b.id) - Number(a.id));
            if (/COUNT\(\*\)/i.test(sql)) return [[{ total: filtered.length }]];
            const size = Number(params[params.length - 2]);
            const offset = Number(params[params.length - 1]);
            return [filtered.slice(offset, offset + size)];
        }
    };
}

/* ---------- P1 GET 事件关联报警 ---------- */

test('P1 GET：组织A事件只返回组织A报警，组织B报警被 SQL 范围过滤', async () => {
    const db = makeListDb(makeAlarmRows());
    const result = await eventAlarms.listForEvent(db, userA, 85, { page: '1', size: '10' });
    assert.equal(result.total, 3);
    assert.equal(result.items.length, 3);
    assert.ok(result.items.every((r) => r.device_no === 'TEST-MAP-NVR-01'));
    assert.ok(!result.items.some((r) => r.device_no === 'PERM-B-CAM-01'));
    assert.ok(db.calls.some((c) => /COALESCE\(d\.branch_id, a\.branch_id_snapshot\)\s*=\s*\?/.test(c.sql) && c.params[1] === 1),
        '列表与总数查询都应包含设备组织范围条件（含历史快照回退）');
    assert.equal(db.calls.filter((c) => /COUNT\(\*\)/i.test(c.sql)).length, 1);
});

test('P1 GET：分页 total 基于权限过滤后的结果计算', async () => {
    const db = makeListDb(makeAlarmRows());
    const p1 = await eventAlarms.listForEvent(db, userA, 85, { page: '1', size: '2' });
    assert.equal(p1.total, 3);
    assert.equal(p1.items.length, 2);
    const p2 = await eventAlarms.listForEvent(db, userA, 85, { page: '2', size: '2' });
    assert.equal(p2.total, 3);
    assert.equal(p2.items.length, 1);
    const p3 = await eventAlarms.listForEvent(db, userA, 85, { page: '3', size: '2' });
    assert.equal(p3.total, 3);
    assert.equal(p3.items.length, 0);
});

test('P1 GET：组织B用户查询同一事件只返回组织B报警', async () => {
    const db = makeListDb(makeAlarmRows());
    const result = await eventAlarms.listForEvent(db, userB, 85, {});
    assert.equal(result.total, 1);
    assert.equal(result.items[0].device_no, 'PERM-B-CAM-01');
});

test('P1 GET：仅有事件权限但没有 device.view 时拒绝且不查询报警表', async () => {
    const db = makeListDb(makeAlarmRows());
    await assert.rejects(
        () => eventAlarms.listForEvent(db, userDispatchNoDevice, 85, {}),
        (err) => err && err.status === 403 && /device\.view/.test(err.message)
    );
    assert.equal(db.calls.length, 0, '无 device.view 不应访问报警数据');
});

test('P1 GET：路由保留 dispatch.view 与事件组织校验，再执行设备范围查询', () => {
    const src = fs.readFileSync(path.join(ROOT, 'apps/rms/index.js'), 'utf8');
    const start = src.indexOf("app.get('/api/events/:id/alarms'");
    const end = src.indexOf("app.post('/api/events/:id/alarms'");
    assert.ok(start > -1 && end > start);
    const block = src.slice(start, end);
    assert.match(block, /requireAnyPerm\(\['dispatch\.view'\]/);
    assert.match(block, /eventOrgGuard\(req, res, 'dispatch\.view', eventId\)/);
    assert.match(block, /eventAlarms\.listForEvent\(db, user, eventId, req\.query\)/);
    assert.match(block, /total: result\.total/);
});

/* ---------- P1 DELETE 解除关联 ---------- */

function makeUnlinkDb(rows, opts) {
    const o = opts || {};
    const state = { rows, updates: [], queries: [] };
    return {
        state,
        async query(sql, params) {
            sql = String(sql);
            params = params || [];
            state.queries.push({ sql, params });
            if (/SELECT a\.\*,/.test(sql)) {
                const row = state.rows.find((r) => r.id === Number(params[0]));
                return [row ? [Object.assign({}, row)] : []];
            }
            if (/UPDATE device_gb28181_alarms/.test(sql)) {
                assert.match(sql, /WHERE id=\? AND event_id=\?/, '解除关联必须使用条件更新');
                const actor = params[0];
                const id = Number(params[1]);
                const eventId = Number(params[2]);
                state.updates.push({ actor, id, eventId });
                if (o.race) return [{ affectedRows: 0 }];
                const row = state.rows.find((r) => r.id === id && Number(r.event_id) === eventId);
                if (!row) return [{ affectedRows: 0 }];
                row.event_id = null;
                row.handled_status = 'new';
                row.handled_by = actor;
                return [{ affectedRows: 1 }];
            }
            throw new Error('unexpected sql: ' + sql);
        }
    };
}

test('P1 DELETE：有事件权限和设备权限可正常解除关联', async () => {
    const rows = makeAlarmRows();
    const db = makeUnlinkDb(rows);
    const alarm = await eventAlarms.unlinkFromEvent(db, userA, 85, 10, { actorUsername: 'perm_org_a' });
    assert.equal(alarm.id, 10);
    assert.equal(db.state.updates.length, 1);
    assert.deepEqual(db.state.updates[0], { actor: 'perm_org_a', id: 10, eventId: 85 });
    const row = rows.find((r) => r.id === 10);
    assert.equal(row.event_id, null);
    assert.equal(row.handled_status, 'new');
    assert.equal(row.handled_by, 'perm_org_a');
});

test('P1 DELETE：有事件权限但没有 device.view 返回 403，关联不变', async () => {
    const rows = makeAlarmRows();
    const db = makeUnlinkDb(rows);
    await assert.rejects(
        () => eventAlarms.unlinkFromEvent(db, userDispatchNoDevice, 85, 10, { actorUsername: 'perm_dispatch_nodevice_a' }),
        (err) => err && err.status === 403
    );
    assert.equal(db.state.updates.length, 0);
    assert.equal(rows.find((r) => r.id === 10).event_id, 85);
});

test('P1 DELETE：组织A用户解除组织B报警关联返回 403，关联不变', async () => {
    const rows = makeAlarmRows();
    const db = makeUnlinkDb(rows);
    await assert.rejects(
        () => eventAlarms.unlinkFromEvent(db, userA, 85, 13, { actorUsername: 'perm_org_a' }),
        (err) => err && err.status === 403
    );
    assert.equal(db.state.updates.length, 0);
    assert.equal(rows.find((r) => r.id === 13).event_id, 85);
});

test('P1 DELETE：报警不属于指定事件返回 409，不修改其他关联', async () => {
    const rows = makeAlarmRows();
    rows.push({
        id: 14, event_id: 86, branch_id: 1, site_id: null, agency_id: null, is_shared: 0,
        device_no: 'TEST-MAP-NVR-01', device_name: '地图测试NVR', channel_id: '34020000001320000078',
        alarm_time: '2026-12-16 10:06:00', alarm_priority: '1', alarm_method: '2', alarm_type: '5',
        description: '其他事件报警', alarm_status: '1', handled_status: 'linked'
    });
    const db = makeUnlinkDb(rows);
    await assert.rejects(
        () => eventAlarms.unlinkFromEvent(db, userA, 85, 14, { actorUsername: 'perm_org_a' }),
        (err) => err && err.status === 409
    );
    assert.equal(db.state.updates.length, 0);
    assert.equal(rows.find((r) => r.id === 14).event_id, 86);
});

test('P1 DELETE：并发导致关联变化时条件更新失败并返回 409', async () => {
    const rows = makeAlarmRows();
    const db = makeUnlinkDb(rows, { race: true });
    await assert.rejects(
        () => eventAlarms.unlinkFromEvent(db, userA, 85, 10, { actorUsername: 'perm_org_a' }),
        (err) => err && err.status === 409
    );
    assert.equal(db.state.updates.length, 1);
});

test('P1 DELETE：路由仅在权限与解除成功后写事件日志', () => {
    const src = fs.readFileSync(path.join(ROOT, 'apps/rms/index.js'), 'utf8');
    const start = src.indexOf("app.delete('/api/events/:id/alarms/:alarmId'");
    const end = src.indexOf('/* ---------------- 任务与指派', start);
    assert.ok(start > -1 && end > start);
    const block = src.slice(start, end);
    const unlinkIdx = block.indexOf('eventAlarms.unlinkFromEvent');
    const logIdx = block.indexOf('writeEventLog');
    assert.ok(unlinkIdx > -1 && logIdx > unlinkIdx, 'writeEventLog 必须在 unlinkFromEvent 成功之后');
    assert.match(block, /if \(eventAlarmError\(res, err, '解除关联失败'\)\) return;/);
});

/* ---------- P2 通道位置审计 ---------- */

function makeSaveDb(rowsByChannel) {
    const auditInserts = [];
    const updates = [];
    return {
        auditInserts,
        updates,
        async query(sql, params) {
            sql = String(sql);
            params = params || [];
            if (/SELECT 1 FROM device_gb28181 LIMIT 1/.test(sql)) return [[]];
            if (/FROM device_gb28181 g/.test(sql)) {
                const row = rowsByChannel[params[0]] || null;
                return [row ? [Object.assign({}, row)] : []];
            }
            if (/UPDATE device_gb28181_channels/.test(sql)) {
                updates.push({ sql, params });
                return [{ affectedRows: 1 }];
            }
            if (/INSERT INTO device_admin_logs/.test(sql)) {
                auditInserts.push(params);
                return [{ insertId: 1 }];
            }
            throw new Error('unexpected sql: ' + sql);
        }
    };
}

function channelRow(channelId, extra) {
    return Object.assign({
        device_id: 896, device_no: 'TEST-MAP-NVR-01', device_name: '地图测试NVR',
        device_status: 'enabled', is_stale: 0, is_shared: 0,
        branch_id: 1, site_id: null, agency_id: null,
        channel_id: channelId,
        map_location_type: 'outdoor', map_lat: 30.5, map_lng: 104.0,
        map_building_id: null, map_floor_id: null, map_floor_plan_id: null,
        map_x: null, map_y: null, map_zone_id: null, map_location_desc: '旧位置',
        map_updated_at: '2026-12-16 10:00:00', map_updated_by: 'perm-fixture'
    }, extra || {});
}

const actorA = {
    id: 143, username: 'perm_org_a', perms: ['device.view', 'device.manage'],
    scopes: { 'device.view': branchScope(1), 'device.manage': branchScope(1) }
};
test('P2 审计：修改位置后 before/after 含 channel_id、组织快照并保留原有字段', async () => {
    const ch = '34020000001320000078';
    const db = makeSaveDb({ [ch]: channelRow(ch) });
    await gb.saveChannelMapLocation(db, 'TEST-MAP-NVR-01', ch, {
        location_type: 'outdoor', latitude: 30.5728, longitude: 104.0668, location_desc: '新位置'
    }, actorA, { ip: '127.0.0.1', device: '桌面端', userAgent: 'UA-test' });

    assert.equal(db.updates.length, 1);
    assert.equal(db.auditInserts.length, 1);
    const p = db.auditInserts[0];
    assert.equal(p[0], 'TEST-MAP-NVR-01');
    assert.equal(p[1], 'gb28181.channel.location');
    assert.equal(p[2], 143);
    assert.equal(p[3], 'perm_org_a');
    assert.equal(p[6], '127.0.0.1');
    assert.equal(p[7], '桌面端');
    assert.equal(p[8], 'UA-test');
    const before = JSON.parse(p[4]);
    const after = JSON.parse(p[5]);
    assert.equal(before.channel_id, ch);
    assert.equal(after.channel_id, ch);
    assert.deepEqual(before.device_org, { branch_id: 1, site_id: null, agency_id: null });
    assert.deepEqual(after.device_org, { branch_id: 1, site_id: null, agency_id: null });
    assert.equal(before.map_lat, 30.5);
    assert.equal(before.map_location_desc, '旧位置');
    assert.equal(after.map_lat, 30.5728);
    assert.equal(after.map_lng, 104.0668);
    assert.equal(after.map_location_desc, '新位置');
});

test('P2 审计：多通道 NVR 的不同通道可准确区分', async () => {
    const ch1 = '34020000001320000078';
    const ch2 = '34020000001320000079';
    const db = makeSaveDb({ [ch1]: channelRow(ch1), [ch2]: channelRow(ch2) });
    await gb.saveChannelMapLocation(db, 'TEST-MAP-NVR-01', ch1,
        { location_type: 'outdoor', latitude: 30.1, longitude: 104.1 }, actorA, { ip: '127.0.0.1' });
    await gb.saveChannelMapLocation(db, 'TEST-MAP-NVR-01', ch2,
        { location_type: 'outdoor', latitude: 30.2, longitude: 104.2 }, actorA, { ip: '127.0.0.1' });
    assert.equal(db.auditInserts.length, 2);
    const a1 = JSON.parse(db.auditInserts[0][4]);
    const a2 = JSON.parse(db.auditInserts[1][4]);
    assert.equal(a1.channel_id, ch1);
    assert.equal(a2.channel_id, ch2);
    assert.deepEqual(a1.device_org, a2.device_org);
    assert.equal(JSON.parse(db.auditInserts[0][5]).channel_id, ch1);
    assert.equal(JSON.parse(db.auditInserts[1][5]).channel_id, ch2);
});

test('P2 审计：设备超出操作者组织范围时拒绝且不写审计', async () => {
    const ch = '34020000001320009998';
    const db = makeSaveDb({ [ch]: channelRow(ch, { branch_id: 13, device_no: 'PERM-B-CAM-01' }) });
    await assert.rejects(
        () => gb.saveChannelMapLocation(db, 'PERM-B-CAM-01', ch,
            { location_type: 'outdoor', latitude: 31.2, longitude: 121.4 }, actorA, { ip: '127.0.0.1' }),
        (err) => err && err.status === 403
    );
    assert.equal(db.updates.length, 0);
    assert.equal(db.auditInserts.length, 0);
});
