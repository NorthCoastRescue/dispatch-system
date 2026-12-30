/**
 * GB28181 最终收尾整改针对性测试（不连接数据库）：
 * 限流/并发、SIP 防重放、RTP 校验、报警忽略保护、PTZ 能力与看门狗顺序、迁移安全。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');
const guard = require('../../../services/gb28181/sip/guard');
const { Registry } = require('../../../services/gb28181/sip/registry');
const rtpGuard = require('../../../services/gb28181/media/guard');
const alarms = require('../../../apps/device/lib/alarms');
const gb = require('../../../apps/device/lib/gb28181');
const safety = require('../gb28181_safety');

test('SIP 限流：窗口内超限拒绝，窗口后恢复', () => {
    const limiter = guard.createRateLimiter({ windowMs: 1000, max: 2 });
    assert.equal(limiter.allow('ip1', 1000), true);
    assert.equal(limiter.allow('ip1', 1100), true);
    assert.equal(limiter.allow('ip1', 1200), false);
    assert.equal(limiter.allow('ip2', 1200), true, '不同来源互不影响');
    assert.equal(limiter.allow('ip1', 2100), true, '新窗口恢复');
});

test('录像查询并发：区分设备且受总数与单设备上限约束', () => {
    const keys = ['devA:ch1:1', 'devA:ch1:2', 'devB:ch1:3'];
    assert.equal(guard.recordQueryLimit(keys, 'devA', 10, 2).allowed, false);
    assert.equal(guard.recordQueryLimit(keys, 'devB', 10, 2).allowed, true);
    assert.equal(guard.recordQueryLimit(keys, 'devC', 3, 2).allowed, false, '全局上限生效');
    assert.equal(guard.recordQueryLimit(keys, 'devC', 4, 2).allowed, true);
});

test('SIP MESSAGE 来源 IP 必须与注册地址一致', () => {
    assert.equal(guard.sourceMatches('192.168.1.9', '192.168.1.9'), true);
    assert.equal(guard.sourceMatches('192.168.1.9', '10.0.0.9'), false);
    assert.equal(guard.sourceMatches('', '10.0.0.9'), true);
});

test('目录并发槽：同设备互斥，不同设备独立，释放后可再次占用', () => {
    const slots = new Map();
    assert.equal(guard.acquireDeviceSlot(slots, 'devA', 'k1'), true);
    assert.equal(guard.acquireDeviceSlot(slots, 'devA', 'k2'), false);
    assert.equal(guard.acquireDeviceSlot(slots, 'devB', 'k3'), true);
    guard.releaseDeviceSlot(slots, 'devA', 'k1');
    assert.equal(guard.acquireDeviceSlot(slots, 'devA', 'k4'), true);
    guard.releaseDeviceSlot(slots, 'devA', 'k1');
    assert.equal(slots.get('devA'), 'k4', '旧任务释放不能误删新任务');
});

test('SIP Nonce：缺少 nc 拒绝、nc 递增、重放拒绝、realm 校验', () => {
    const reg = new Registry({ nonceTtlMs: 60000 });
    const nonce = reg.issueNonce('34020000001320000001', '3402000000');
    assert.ok(reg.checkNonce(nonce, '34020000001320000002', '3402000000') === null);
    assert.ok(reg.checkNonce(nonce, '34020000001320000001', 'wrong-realm') === null);
    assert.ok(reg.checkNonce(nonce, '34020000001320000001', '3402000000') !== null);
    assert.equal(reg.consumeNc(nonce, ''), false, '缺少 nc 必须拒绝');
    assert.equal(reg.consumeNc(nonce, '00000001'), true);
    assert.equal(reg.consumeNc(nonce, '00000001'), false, '重复 nc 必须拒绝');
    assert.equal(reg.consumeNc(nonce, '00000002'), true);
    reg.remember('devA', { deviceNo: 'D1', ip: '1.2.3.4', port: 5060, transport: 'UDP', expires: 60 });
    reg.updateEndpoint('devA', { ip: '1.2.3.5', port: 5061, transport: 'TCP' });
    const dev = reg.get('devA');
    assert.equal(dev.ip, '1.2.3.5');
    assert.equal(dev.port, 5061);
    assert.equal(dev.transport, 'TCP');
});

test('RTP 校验：允许注册/协商 IP 与端口变化，拒绝其他来源/SSRC/PayloadType', () => {
    const s = { remote_ip: '192.168.1.9', negotiated_ip: '10.0.0.5', ssrc: 0, expected_ssrc: '', expected_payload_type: null };
    assert.equal(rtpGuard.checkSource(s, { address: '192.168.1.9', port: 5555 }).ok, true, '同 IP 端口变化（NAT）允许');
    assert.equal(rtpGuard.checkSource(s, { address: '10.0.0.5', port: 6000 }).ok, true, 'SDP 协商地址允许');
    assert.equal(rtpGuard.checkSource(s, { address: '10.0.0.6', port: 5060 }).ok, false, '无关来源拒绝');
    assert.equal(rtpGuard.checkRtp({ ssrc: 0, expected_ssrc: '' }, { ssrc: 123, payloadType: 96 }).ok, true);
    assert.equal(rtpGuard.checkRtp({ ssrc: 123, expected_ssrc: '' }, { ssrc: 456, payloadType: 96 }).ok, false, '已绑定 SSRC 变化拒绝');
    assert.equal(rtpGuard.checkRtp({ ssrc: 0, expected_ssrc: '08032' }, { ssrc: 8032, payloadType: 96 }).ok, true, 'SSRC 数值相等（忽略前导 0）');
    const mismatched = rtpGuard.checkRtp({ ssrc: 0, expected_ssrc: '8032' }, { ssrc: 8033, payloadType: 96 });
    assert.equal(mismatched.ok, true, '未锁定时允许首个实际 SSRC 建立绑定（兼容海康）');
    assert.equal(mismatched.ssrc_mismatch, true);
    assert.equal(rtpGuard.checkRtp({ ssrc: 8033, expected_ssrc: '8032' }, { ssrc: 8033, payloadType: 96 }).ok, true, '已锁定的实际 SSRC 稳定允许');
    assert.equal(rtpGuard.checkRtp({ ssrc: 8033, expected_ssrc: '8032' }, { ssrc: 8034, payloadType: 96 }).ok, false, '锁定后 SSRC 变化拒绝');
    assert.equal(rtpGuard.checkRtp({ ssrc: 0, expected_ssrc: '8032', expected_payload_type: 96 }, { ssrc: 8032, payloadType: 97 }).ok, false);
    assert.equal(rtpGuard.checkRtp({ ssrc: 0, expected_ssrc: '8032', expected_payload_type: 96 }, { ssrc: 8032, payloadType: 96 }).ok, true);
    assert.equal(rtpGuard.maskIp('192.168.1.9'), '192.168.1.*');
});

function alarmsDb(row) {
    const calls = [];
    return {
        calls,
        async query(sql, params) {
            sql = String(sql);
            calls.push({ sql, params: params || [] });
            if (/SELECT a\.\*,/.test(sql)) return [[row]];
            if (/^\s*UPDATE device_gb28181_alarms/.test(sql)) return [{ affectedRows: 1 }];
            if (/INSERT INTO device_admin_logs/.test(sql)) return [{ insertId: 1 }];
            throw new Error('unexpected sql: ' + sql);
        }
    };
}

test('报警处理：已关联事件的报警不可被忽略（409，不写库）', async () => {
    const db = alarmsDb({ id: 10, event_id: 85, handled_status: 'linked', device_no: 'D1', channel_id: '34020000001320000001' });
    await assert.rejects(
        () => alarms.markHandled(db, 10, 'ignored', { id: 143, username: 'perm_org_a' }, {}),
        (err) => err && err.status === 409
    );
    assert.equal(db.calls.some((c) => /^\s*UPDATE device_gb28181_alarms/.test(c.sql)), false);
});

test('报警处理：未关联报警可正常忽略并写审计', async () => {
    const db = alarmsDb({ id: 11, event_id: null, handled_status: 'new', device_no: 'D1', channel_id: '34020000001320000001' });
    const out = await alarms.markHandled(db, 11, 'ignored', { id: 143, username: 'perm_org_a' }, { ip: '127.0.0.1' });
    assert.equal(out.handled_status, 'ignored');
    assert.equal(db.calls.some((c) => /^\s*UPDATE device_gb28181_alarms/.test(c.sql)), true);
    assert.equal(db.calls.some((c) => /INSERT INTO device_admin_logs/.test(c.sql)), true);
});

function ptzDb(row) {
    const audits = [];
    return {
        audits,
        async query(sql, params) {
            sql = String(sql);
            params = params || [];
            if (/SELECT 1 FROM device_gb28181 LIMIT 1/.test(sql)) return [[]];
            if (/FROM device_gb28181 g/.test(sql)) return [[Object.assign({}, row)]];
            if (/INSERT INTO device_admin_logs/.test(sql)) { audits.push(params); return [{ insertId: 1 }]; }
            throw new Error('unexpected sql: ' + sql);
        }
    };
}

function channelRow(extra) {
    return Object.assign({
        device_id: 896, device_no: 'TEST-MAP-NVR-01', device_name: 'NVR', device_status: 'enabled',
        is_stale: 0, is_shared: 0, branch_id: 1, site_id: null, agency_id: null,
        sip_device_id: '34020000001320000077', channel_id: '34020000001320000078',
        ptz_type: null, ptz_capable: 0, register_status: 'registered'
    }, extra || {});
}

const ptzActor = { id: 143, username: 'perm_org_a' };
const ptzCtx = { ip: '127.0.0.1', device: 'test', userAgent: 'node' };

test('PTZ：服务端拒绝无云台能力通道的控制（不调用 SIP）', async () => {
    const originalFetch = global.fetch;
    let fetched = false;
    global.fetch = async () => { fetched = true; throw new Error('should not call fetch'); };
    try {
        const db = ptzDb(channelRow({ ptz_capable: 0 }));
        await assert.rejects(
            () => gb.ptzControl(db, 'TEST-MAP-NVR-01', '34020000001320000078', { command: 'up' }, ptzActor, ptzCtx),
            (err) => err && err.status === 409
        );
        assert.equal(fetched, false);
    } finally {
        global.fetch = originalFetch;
    }
});

test('PTZ：stop 发送失败保留看门狗，成功后清理看门狗', async () => {
    const originalFetch = global.fetch;
    const originalSet = global.setTimeout;
    const originalClear = global.clearTimeout;
    const timers = new Map();
    let seq = 0;
    global.setTimeout = (fn, ms) => {
        const id = { __timer: true, ms };
        timers.set(id, fn);
        return id;
    };
    global.clearTimeout = (id) => {
        if (id && id.__timer) timers.delete(id);
        else originalClear(id);
    };
    try {
        const db = ptzDb(channelRow({ ptz_capable: 1, ptz_type: '1' }));
        global.fetch = async () => ({
            ok: true, status: 200,
            json: async () => ({ success: true, data: { ptz_cmd: 'A50F0108001F00DC' } })
        });
        await gb.ptzControl(db, 'TEST-MAP-NVR-01', '34020000001320000078', { command: 'up' }, ptzActor, ptzCtx);
        assert.equal(timers.size, 1, '运动指令成功后应创建看门狗');

        global.fetch = async () => ({
            ok: false, status: 502,
            json: async () => ({ success: false, message: 'SIP 不可用' })
        });
        await assert.rejects(
            () => gb.ptzControl(db, 'TEST-MAP-NVR-01', '34020000001320000078', { command: 'stop' }, ptzActor, ptzCtx),
            (err) => err && err.status === 502
        );
        assert.equal(timers.size, 1, 'stop 发送失败必须保留看门狗');

        global.fetch = async () => ({
            ok: true, status: 200,
            json: async () => ({ success: true, data: { ptz_cmd: 'A50F0100000000B5' } })
        });
        await gb.ptzControl(db, 'TEST-MAP-NVR-01', '34020000001320000078', { command: 'stop' }, ptzActor, ptzCtx);
        assert.equal(timers.size, 0, 'stop 成功后应清理看门狗');
    } finally {
        global.fetch = originalFetch;
        global.setTimeout = originalSet;
        global.clearTimeout = originalClear;
    }
});

test('迁移 70–78：接入统一安全保护，拒绝非测试库目标', () => {
    for (const file of ['70_gb28181.js', '71_gb28181_catalog.js', '72_gb28181_g5_g7.js', '73_gb28181_channel_map.js', '74_gb28181_history_protect.js', '75_device_positions.js', '76_device_json_parsers.js', '78_device_protocol_cleanup.js']) {
        const src = fs.readFileSync(path.join(ROOT, 'scripts/migrate', file), 'utf8');
        assert.match(src, /require\('\.\/gb28181_safety'\)/, file + ' 未接入统一迁移安全模块');
        assert.match(src, /safety\.assertTarget/, file + ' 未校验目标数据库');
    }
    const hist = fs.readFileSync(path.join(ROOT, 'scripts/migrate/74_gb28181_history_protect.js'), 'utf8');
    assert.match(hist, /DROP FOREIGN KEY/);
    assert.match(hist, /device_no_snapshot/);
    const pos = fs.readFileSync(path.join(ROOT, 'scripts/migrate/75_device_positions.js'), 'utf8');
    assert.match(pos, /CREATE TABLE IF NOT EXISTS \\`device_positions\\`/);
    assert.match(pos, /is_valid/);
    assert.match(pos, /fk_device_positions_device/);
    const parserMigration = fs.readFileSync(path.join(ROOT, 'scripts/migrate/76_device_json_parsers.js'), 'utf8');
    assert.match(parserMigration, /device_parsers/);
    assert.match(parserMigration, /device_parser_bindings/);
    assert.match(parserMigration, /device_data_points/);
    assert.match(parserMigration, /raw_json/);
    assert.match(parserMigration, /captured_at_source/);
    const cleanupMigration = fs.readFileSync(path.join(ROOT, 'scripts/migrate/78_device_protocol_cleanup.js'), 'utf8');
    assert.match(cleanupMigration, /access_protocol/);
    assert.match(cleanupMigration, /DROP TABLE IF EXISTS device_discoveries/);
    assert.match(cleanupMigration, /DROP TABLE IF EXISTS device_scan_tasks/);
    assert.throws(() => safety.assertTarget('beian', true, 'beian'), /白名单/);
    assert.throws(() => safety.assertTarget('areon_test', true, 'beian'), /confirm-db/);
    assert.doesNotThrow(() => safety.assertTarget('areon_test', true, 'areon_test'));
});

test('播放启动：统一脱敏 SDP；INVITE 路由复用 startMedia 配额与脱敏', () => {
    const src = fs.readFileSync(path.join(ROOT, 'apps/device/lib/gb28181.js'), 'utf8');
    assert.match(src, /json\.data\.sdp_answer = sanitizeSdp\(json\.data\.sdp_answer\)/);
    const start = src.indexOf('async function startMedia');
    const end = src.indexOf('async function stopMedia');
    const block = src.slice(start, end);
    assert.match(block, /activeMediaSessions\(now\)/);
    assert.match(block, /并发播放会话已达上限/);
    const stopBlock = src.slice(end, src.indexOf('/* ---------------- G5'));
    assert.match(stopBlock, /sip_device_id: binds\[0\]\.sip_device_id/);
});

test('流媒体播放：令牌到期不中断在途播放，页面隐藏不主动停止', () => {
    const gbSrc = fs.readFileSync(path.join(ROOT, 'apps/device/lib/gb28181.js'), 'utf8');
    const reaper = gbSrc.slice(gbSrc.indexOf('function startPlayReaper'), gbSrc.indexOf('/** 设备级报警摘要'));
    assert.match(reaper, /if \(rec\.clients > 0\) continue;/);
    assert.match(reaper, /const detached = rec\.lastDetachedAt && now - rec\.lastDetachedAt > 15000;/);
    // 同设备同通道直播会话复用，避免重复 INVITE 导致“请求处理失败”
    assert.match(gbSrc, /async function findReusableLiveSession/);
    assert.match(gbSrc, /if \(reuse\) \{/);
    assert.match(gbSrc, /if \(!reuse && active\.filter\(\(r\) => r\.deviceNo === no\)\.length >= limits\.perDevice\)/);
    assert.match(gbSrc, /getPlayToken\(token, user && user\.id, true\)/);
    const appSrc = fs.readFileSync(path.join(ROOT, 'apps/device/app.js'), 'utf8');
    const streamBlock = appSrc.slice(appSrc.indexOf("app.get('/api/play/stream'"), appSrc.indexOf("app.post('/api/play/stop'"));
    assert.doesNotMatch(streamBlock, /rec\.exp/);
    for (const rel of ['apps/device/public/media-preview.js', 'apps/device/public/player.js', 'apps/device/public/devices.js']) {
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        assert.doesNotMatch(src, /visibilitychange/, rel + ' 不应在页面隐藏时停止播放');
    }
});
