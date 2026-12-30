/**
 * P0 通知安全修复的回归测试（不依赖数据库）。
 * 覆盖：深链回跳、Secret 输入类型、运行配置不下发企业微信凭据、
 *      指挥官/紧急接收人过滤、schema 合同与迁移脚本落地。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const authGuard = require('../../../apps/_shared/authGuard');
const settings = require('../../../apps/_shared/systemSettings');
const notifyFilter = require('../../../apps/rms/lib/notifyFilter');

const ROOT = path.join(__dirname, '..', '..', '..');

function fakeRes() {
    return {
        statusCode: 0,
        location: '',
        body: null,
        status(code) { this.statusCode = code; return this; },
        redirect(url) { this.statusCode = 302; this.location = String(url); return this; },
        json(value) { this.body = value; return this; },
        send(value) { this.body = value; return this; }
    };
}

function fakeReq(url) {
    return { originalUrl: url, path: String(url || '').split('?')[0], headers: {} };
}

test('未登录访问业务深链时，登录后回到原地址而不是固定首页', () => {
    const res = fakeRes();
    authGuard.deny(fakeReq('/rms/event/detail/1?tab=log'), res, 401, '未登录', { fallbackPath: '/rms/dispatch.html' });
    assert.strictEqual(res.statusCode, 302);
    assert.ok(res.location.startsWith('/login.php?redirect='));
    assert.strictEqual(decodeURIComponent(res.location.split('redirect=')[1]), '/rms/event/detail/1?tab=log');
});

test('原地址无效或指向登录页时回落到调用方首页', () => {
    const cases = ['/login.php?redirect=%2Frms', '', null];
    for (const url of cases) {
        const res = fakeRes();
        authGuard.deny(fakeReq(url), res, 401, '未登录', { fallbackPath: '/rms/dispatch.html' });
        assert.strictEqual(decodeURIComponent(res.location.split('redirect=')[1]), '/rms/dispatch.html');
    }
    const res = fakeRes();
    authGuard.deny(fakeReq('//evil.example.com/x'), res, 401, '未登录', { fallbackPath: '/rms' });
    assert.strictEqual(decodeURIComponent(res.location.split('redirect=')[1]), '/rms');
});

test('企业微信 Secret / 反代密钥 / 上报凭证使用密码框', () => {
    const sections = settings.CATEGORY_DEFS.rms.sections;
    const wecom = sections.wecom.fields;
    assert.strictEqual(wecom.wecom_app_secret.type, 'password');
    assert.strictEqual(wecom.wecom_api_key.type, 'password');
    assert.strictEqual(wecom.wecom_webhook_url.type, 'password');
    assert.strictEqual(sections.public_report.fields.public_report_token.type, 'password');
});

test('运行配置不下发企业微信凭据，但保留其他 rms 配置', () => {
    const payload = settings.runtimeSettingsForClient({
        rms: {
            wecom_app_corp_id: 'corp',
            wecom_app_agent_id: '100001',
            wecom_app_secret: 'secret',
            wecom_api_base: 'https://proxy.example.com',
            wecom_api_key: 'key',
            wecom_webhook_url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x',
            public_report_enabled: '1'
        },
        branding: { app_name: 'AREON' }
    });
    assert.strictEqual(payload.branding.app_name, 'AREON');
    assert.strictEqual(payload.rms.public_report_enabled, '1');
    for (const key of ['wecom_app_corp_id', 'wecom_app_agent_id', 'wecom_app_secret',
        'wecom_api_base', 'wecom_api_key', 'wecom_webhook_url']) {
        assert.strictEqual(Object.prototype.hasOwnProperty.call(payload.rms, key), false, key);
    }
});

test('指挥官接收人过滤：停用/离职/越范围/无权限一律排除', () => {
    const allowAll = () => true;
    const denyAll = () => false;
    const base = {
        id: 9, role: 'member', disabled: 0, member_id: 3, member_status: 'active',
        branch_id: 2, site_id: 5, agency_id: 7
    };
    assert.strictEqual(notifyFilter.commanderAllowed(base, { branchId: 2, siteId: 5, agencyId: 7 }, allowAll), true);
    assert.strictEqual(notifyFilter.commanderAllowed({ ...base, disabled: 1 }, { branchId: 2 }, allowAll), false);
    assert.strictEqual(notifyFilter.commanderAllowed({ ...base, member_status: 'inactive' }, { branchId: 2 }, allowAll), false);
    assert.strictEqual(notifyFilter.commanderAllowed({ ...base, member_id: null }, { branchId: 2 }, allowAll), false);
    assert.strictEqual(notifyFilter.commanderAllowed({ ...base, branch_id: 3 }, { branchId: 2 }, allowAll), false);
    assert.strictEqual(notifyFilter.commanderAllowed({ ...base, agency_id: 8 }, { branchId: 2, agencyId: 7 }, allowAll), false);
    assert.strictEqual(notifyFilter.commanderAllowed(base, { branchId: 2 }, denyAll), false);
    assert.strictEqual(notifyFilter.commanderAllowed(base, { branchId: 0 }, allowAll), false);
});

test('schema.sql 已包含 user_notifications 且 kind 枚举含 emergency', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'apps', '_shared', 'sql', 'schema.sql'), 'utf8');
    assert.ok(/CREATE TABLE IF NOT EXISTS `user_notifications`/.test(sql));
    assert.ok(/uk_un_user_dedupe/.test(sql));
    assert.ok(/`kind` enum\('unicast','broadcast','emergency'\)/.test(sql));
});

test('结构合同包含 user_notifications 校验项，迁移脚本存在且幂等标记齐全', () => {
    const contract = fs.readFileSync(path.join(ROOT, 'apps', '_shared', 'schemaContract.js'), 'utf8');
    assert.ok(contract.includes("'user_notifications.user_id'"));
    assert.ok(contract.includes("'user_notifications.uk_un_user_dedupe'"));

    const migration = fs.readFileSync(path.join(ROOT, 'scripts', 'migrate', '63_notify_p0_contract.js'), 'utf8');
    assert.ok(migration.includes("20261209-notify-p0-contract"));
    assert.ok(migration.includes('CREATE TABLE IF NOT EXISTS user_notifications'));
    assert.ok(migration.includes('--confirm-db='));
    assert.ok(!/DROP\s+(TABLE|COLUMN)/i.test(migration));
});

test('代码中已移除“指挥官不可达就通知全体”的兜底', () => {
    const src = fs.readFileSync(path.join(ROOT, 'apps', 'rms', 'index.js'), 'utf8');
    assert.ok(!src.includes('改为通知全体非离线成员'));
    assert.ok(!src.includes('return await notifyAllMembers(db, content, opts)'));
    assert.ok(src.includes('no_reachable_commander'));
    assert.ok(src.includes('notify_skip'));
});
