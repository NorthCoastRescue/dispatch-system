/**
 * SIP 报文解析/构造、Digest 校验与运行态注册表单元测试。
 * 不连接网络与数据库。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const sip = require('../../../services/gb28181/sip/message');
const { Registry } = require('../../../services/gb28181/sip/registry');
const gb = require('../../../apps/device/lib/gb28181');

const REGISTER = [
    'REGISTER sip:34020000002000000001@3402000000 SIP/2.0',
    'Via: SIP/2.0/UDP 192.168.1.50:5060;rport;branch=z9hG4bK1',
    'From: <sip:34020000001320000001@3402000000>;tag=abc',
    'To: <sip:34020000001320000001@3402000000>',
    'Call-ID: 1@192.168.1.50',
    'CSeq: 1 REGISTER',
    'Contact: <sip:34020000001320000001@192.168.1.50:5060>',
    'Max-Forwards: 70',
    'Expires: 3600',
    'Content-Length: 0',
    '',
    ''
].join('\r\n');

test('解析 REGISTER：方法、设备编号与大小写无关的头部', () => {
    const msg = sip.parseMessage(REGISTER);
    assert.strictEqual(msg.isResponse, false);
    assert.strictEqual(msg.method, 'REGISTER');
    assert.strictEqual(sip.uriUser(sip.getHeader(msg, 'From')), '34020000001320000001');
    assert.strictEqual(sip.getHeader(msg, 'cseq'), '1 REGISTER');
    assert.strictEqual(sip.getHeader(msg, 'expires'), '3600');
});

test('解析紧凑头 f/v 与分片内容长度', () => {
    const raw = [
        'REGISTER sip:34020000002000000001@3402000000 SIP/2.0',
        'v: SIP/2.0/UDP 192.168.1.50:5060;branch=z9hG4bK2',
        'f: <sip:34020000001320000002@3402000000>;tag=x',
        't: <sip:34020000001320000002@3402000000>',
        'i: 2@192.168.1.50',
        'CSeq: 1 REGISTER',
        'Content-Length: 0',
        '',
        ''
    ].join('\r\n');
    const msg = sip.parseMessage(raw);
    assert.strictEqual(sip.uriUser(sip.getHeader(msg, 'from')), '34020000001320000002');
    assert.ok(sip.getHeader(msg, 'via').startsWith('SIP/2.0/UDP'));
});

test('构造 401：回显 Via/From/CSeq，补 To tag，带挑战头', () => {
    const msg = sip.parseMessage(REGISTER);
    const out = sip.buildResponse(msg, 401, 'Unauthorized', [
        { name: 'WWW-Authenticate', value: 'Digest realm="3402000000", nonce="n1", qop="auth"' }
    ]).toString('utf8');
    assert.match(out, /^SIP\/2\.0 401 Unauthorized/);
    assert.match(out, /Via: SIP\/2\.0\/UDP/);
    assert.match(out, /From: <sip:34020000001320000001/);
    assert.match(out, /To: .*;tag=/);
    assert.match(out, /CSeq: 1 REGISTER/);
    assert.match(out, /WWW-Authenticate: Digest/);
    assert.match(out, /Content-Length: 0\r\n\r\n$/);
});

test('Digest：qop=auth 正确响应通过，错误密码/域不通过', () => {
    const username = '34020000001320000001';
    const realm = '3402000000';
    const uri = 'sip:34020000002000000001@3402000000';
    const nonce = 'abcdef';
    const nc = '00000001';
    const cnonce = 'c1';
    const ha1 = sip.ha1(username, realm, 'p@ssw0rd');
    const ha2 = sip.md5('REGISTER:' + uri);
    const response = sip.md5(ha1 + ':' + nonce + ':' + nc + ':' + cnonce + ':auth:' + ha2);

    const ok = sip.verifyDigest(
        { realm, nonce, nc, cnonce, qop: 'auth', uri, response },
        { realm, ha1, method: 'REGISTER' }
    );
    assert.strictEqual(ok.ok, true);

    const bad = sip.verifyDigest(
        { realm, nonce, nc, cnonce, qop: 'auth', uri, response: 'deadbeef' },
        { realm, ha1, method: 'REGISTER' }
    );
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.reason, 'bad_response');

    const wrongRealm = sip.verifyDigest(
        { realm: '9999', nonce, nc, cnonce, qop: 'auth', uri, response },
        { realm, ha1, method: 'REGISTER' }
    );
    assert.strictEqual(wrongRealm.ok, false);
    assert.strictEqual(wrongRealm.reason, 'realm_mismatch');
});

test('Digest：无 qop（RFC2069）也可校验', () => {
    const realm = '3402000000';
    const uri = 'sip:34020000002000000001@3402000000';
    const nonce = 'n2';
    const ha1 = sip.ha1('34020000001320000001', realm, 'pw');
    const ha2 = sip.md5('REGISTER:' + uri);
    const response = sip.md5(ha1 + ':' + nonce + ':' + ha2);
    const out = sip.verifyDigest({ realm, nonce, uri, response }, { realm, ha1, method: 'REGISTER' });
    assert.strictEqual(out.ok, true);
});

test('Keepalive 正文提取 CmdType', () => {
    const body = '<?xml version="1.0"?><Notify><CmdType>Keepalive</CmdType><SN>1</SN></Notify>';
    assert.strictEqual(sip.xmlTag(body, 'CmdType'), 'Keepalive');
    assert.strictEqual(sip.xmlTag(body, 'SN'), '1');
});

test('Nonce 一次性有效期内可用，nc 必须递增', () => {
    const registry = new Registry();
    const nonce = registry.issueNonce('34020000001320000001', '3402000000');
    assert.ok(registry.checkNonce(nonce, '34020000001320000001'));
    assert.strictEqual(registry.checkNonce(nonce, '34020000001320000002'), null);
    assert.strictEqual(registry.consumeNc(nonce, '00000001'), true);
    assert.strictEqual(registry.consumeNc(nonce, '00000001'), false);
    assert.strictEqual(registry.consumeNc(nonce, '00000002'), true);
});

test('Nonce 过期后失效', () => {
    const registry = new Registry({ nonceTtlMs: -1 });
    const nonce = registry.issueNonce('34020000001320000001', '3402000000');
    assert.strictEqual(registry.checkNonce(nonce, '34020000001320000001'), null);
});

test('注册地址在有效期后失效', async () => {
    const registry = new Registry();
    registry.remember('34020000001320000001', {
        ip: '192.168.1.50', port: 5060, transport: 'UDP', expires: 0
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.strictEqual(registry.get('34020000001320000001'), null);
});

test('自定义 SIP 密码只接受 8-32 位字母或数字', () => {
    assert.strictEqual(gb.normalizeSipPassword('Gb28181a2026'), 'Gb28181a2026');
    assert.strictEqual(gb.normalizeSipPassword('  Abcd1234  '), 'Abcd1234');
    assert.strictEqual(gb.normalizeSipPassword('short'), '');
    assert.strictEqual(gb.normalizeSipPassword('Abcd1234!'), '', '不接受特殊字符');
    assert.strictEqual(gb.normalizeSipPassword('A'.repeat(33)), '');
});
