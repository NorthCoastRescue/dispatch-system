'use strict';

const test = require('node:test');
const assert = require('node:assert');

const authTokens = require('../../../apps/_shared/authTokens');
const { ensureUnifiedSession } = require('../../../apps/_shared/session');
const permissions = require('../../../apps/_shared/permissions');
const settings = require('../../../apps/_shared/systemSettings');

function response() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
        getHeader(name) { return this.headers[String(name).toLowerCase()]; },
        append(name, value) {
            const key = String(name).toLowerCase();
            if (!this.headers[key]) this.headers[key] = [];
            if (!Array.isArray(this.headers[key])) this.headers[key] = [this.headers[key]];
            this.headers[key].push(value);
        },
        status(code) { this.statusCode = code; return this; },
        json(value) { this.body = value; return this; }
    };
}

function requestFor(sessionId, cookie) {
    return {
        sessionID: sessionId,
        session: { user_id: 7, username: 'tester' },
        body: {},
        path: '/api/auth/refresh',
        headers: cookie ? { cookie } : {}
    };
}

function refreshCookie(setCookie) {
    const values = setCookie || [];
    for (const line of values) {
        const text = String(line);
        if (/^__Host-dispatch\.rt=/.test(text) || /^dispatch\.rt=/.test(text)) {
            return text.split(';')[0];
        }
    }
    return '';
}

test('普通 Session 不能绕过 Access Token 单独认证', () => {
    assert.strictEqual(ensureUnifiedSession({
        session: { user: { id: 7, username: 'tester' }, user_id: 7 }
    }), null);
    const user = ensureUnifiedSession({
        auth: { sub: '7', username: 'tester', role: 'member', member_id: 3 },
        session: {}
    });
    assert.deepStrictEqual(user, {
        id: 7,
        username: 'tester',
        role: 'member',
        member_id: 3
    });
});

test('Refresh Token 每次轮换；旧令牌再次使用会撤销整个令牌族', async () => {
    let replayUser = 0;
    authTokens.configure({
        secret: 'test-secret-at-least-sixteen-characters',
        trustProxy: false,
        onRefreshReplay: async (userId) => { replayUser = userId; }
    });

    const issueReq = requestFor('sid-rotation');
    const issueRes = response();
    const initial = authTokens.issueForUser(issueReq, issueRes, {
        id: 7,
        username: 'tester',
        role: 'member',
        member_id: 3,
        token_version: 0
    }, { includeTokens: true });
    assert.ok(initial && initial.refresh_token);

    const firstReq = requestFor('sid-rotation', 'dispatch.rt=' + encodeURIComponent(initial.refresh_token));
    const firstRes = response();
    await authTokens.refreshHandler(firstReq, firstRes);
    assert.strictEqual(firstRes.statusCode, 200);
    assert.strictEqual(firstRes.body.success, true);
    assert.ok(firstRes.body.expires_in > 0);
    assert.strictEqual(firstRes.body.refresh_token, undefined, 'Cookie 刷新不应把令牌暴露给脚本');
    const nextRefreshCookie = refreshCookie(firstRes.headers['set-cookie']);
    assert.ok(nextRefreshCookie && nextRefreshCookie !== 'dispatch.rt=' + encodeURIComponent(initial.refresh_token));

    const replayReq = requestFor('sid-rotation', 'dispatch.rt=' + encodeURIComponent(initial.refresh_token));
    const replayRes = response();
    await authTokens.refreshHandler(replayReq, replayRes);
    assert.strictEqual(replayRes.statusCode, 401);
    assert.strictEqual(replayUser, 7);

    const familyReq = requestFor('sid-rotation', nextRefreshCookie);
    const familyRes = response();
    await authTokens.refreshHandler(familyReq, familyRes);
    assert.strictEqual(familyRes.statusCode, 401, '同一令牌族应被全部撤销');
});

test('组织范围 SQL 条件覆盖分局、站点、单位和空范围', () => {
    const cols = { branch: 'b', site: 's', agency: 'a' };
    const scope = {
        all: false,
        branches: new Map([
            [1, {
                all: false,
                sites: new Map([[2, { all: false, agencies: new Set([3]) }]]),
                agencies: new Set([4])
            }]
        ])
    };
    const out = permissions.scopeCondition(scope, cols);
    assert.match(out.sql, /b=\?/);
    assert.match(out.sql, /s=\?/);
    assert.match(out.sql, /a=\?/);
    assert.deepStrictEqual(out.params, [1, 2, 3, 1, 4]);
    assert.strictEqual(permissions.scopeCondition({ all: true, branches: new Map() }, cols).sql, '1=1');
    assert.strictEqual(permissions.scopeCondition({ all: false, branches: new Map() }, cols).sql, '(1=0)');
    assert.strictEqual(permissions.scopeAllows(scope, 1, 2, 3), true);
    assert.strictEqual(permissions.scopeAllows(scope, 1, 2, 9), false);
});

test('系统设置响应与公开配置不包含真实密钥', () => {
    const source = {
        branding: { internal_platform_name: 'AREON' },
        rms: {
            wecom_app_secret: 'real-secret-value',
            wecom_api_key: 'real-api-key',
            public_report_token: 'real-public-token',
            sla_warn_minutes: '10'
        }
    };
    const redacted = settings.redactSettingsForClient(source);
    assert.strictEqual(redacted.rms.wecom_app_secret, settings.SECRET_MASK);
    assert.strictEqual(redacted.rms.wecom_api_key, settings.SECRET_MASK);
    assert.strictEqual(redacted.rms.public_report_token, settings.SECRET_MASK);
    assert.strictEqual(JSON.stringify(redacted).includes('real-'), false);

    const publicConfig = settings.publicSettingsForClient(source);
    assert.deepStrictEqual(publicConfig, { branding: { internal_platform_name: 'AREON' } });
    const runtime = settings.runtimeSettingsForClient(source);
    assert.strictEqual(JSON.stringify(runtime).includes('real-'), false);
});

test('认证 Cookie 与 JWT issuer/audience 使用 Dispatch 固定标识', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '..', '..', '..', 'apps', '_shared', 'authTokens.js'), 'utf8');
    assert.match(source, /COOKIE_AT = 'dispatch\.at'/);
    assert.match(source, /COOKIE_RT = 'dispatch\.rt'/);
    assert.match(source, /let issuer = 'areon-dispatch'/);
    assert.match(source, /let audience = 'areon-dispatch-web'/);
    assert.doesNotMatch(source, new RegExp('bei' + 'an', 'i'));

    authTokens.configure({
        secret: 'test-secret-at-least-sixteen-characters',
        trustProxy: false,
        issuer: 'test-issuer',
        audience: 'test-audience'
    });
    const req = requestFor('sid-jwt-contract');
    const issued = authTokens.issueForUser(req, response(), {
        id: 7, username: 'tester', role: 'member', member_id: 3, token_version: 0
    }, { includeTokens: true });
    const claims = JSON.parse(Buffer.from(issued.refresh_token.split('.')[1], 'base64url').toString('utf8'));
    assert.strictEqual(claims.iss, 'test-issuer');
    assert.strictEqual(claims.aud, 'test-audience');
});

test('所有状态变更请求与 Socket 握手共用同源边界', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '..', '..', '..', 'server.js'), 'utf8');
    assert.match(source, /app\.use\(authTokens\.middleware\);[\s\S]{0,500}requireSameOrigin\(req, res, next\)/);
    assert.match(source, /allowRequest:[\s\S]{0,300}isSameOriginRequest\(req, TRUST_PROXY\)/);
    assert.match(source, /cors: \{ origin: false \}/);
});
