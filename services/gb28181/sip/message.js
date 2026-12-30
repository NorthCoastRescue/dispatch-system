/**
 * 最小可用 SIP 报文解析/构造与 Digest 计算（GB/T 28181 注册与心跳所需子集）。
 *
 * 只覆盖：REGISTER、MESSAGE(Keepalive)、OPTIONS 与对应响应。
 * INVITE/BYE 等媒体信令在 G4 扩展，不在本模块伪造。
 */
'use strict';

const crypto = require('crypto');

const COMPACT = {
    v: 'via',
    f: 'from',
    t: 'to',
    i: 'call-id',
    m: 'contact',
    l: 'content-length',
    c: 'content-type',
    s: 'subject',
    k: 'supported',
    e: 'content-encoding'
};

function md5(text) {
    return crypto.createHash('md5').update(String(text), 'utf8').digest('hex');
}

function headerName(name) {
    const key = String(name || '').trim().toLowerCase();
    return COMPACT[key] || key;
}

function parseMessage(raw) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw == null ? '' : raw), 'utf8');
    const text = buf.toString('utf8');
    const split = text.indexOf('\r\n\r\n');
    const head = split >= 0 ? text.slice(0, split) : text;
    const body = split >= 0 ? text.slice(split + 4) : '';
    const bodyBuffer = split >= 0 ? buf.subarray(split + 4) : Buffer.alloc(0);
    const lines = head.split(/\r\n|\n/);
    const startLine = String(lines.shift() || '').trim();
    const headers = [];
    for (const line of lines) {
        if (!line) continue;
        if (/^[ \t]/.test(line) && headers.length) {
            headers[headers.length - 1].value += ' ' + line.trim();
            continue;
        }
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        headers.push({ name: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() });
    }
    const isResponse = /^SIP\/2\.0\s+\d{3}/.test(startLine);
    let method = '';
    let statusCode = 0;
    let reason = '';
    if (isResponse) {
        const m = startLine.match(/^SIP\/2\.0\s+(\d{3})\s*(.*)$/);
        statusCode = m ? Number(m[1]) : 0;
        reason = m ? m[2] : '';
    } else {
        method = startLine.split(/\s+/)[0].toUpperCase();
    }
    return { raw: text, startLine, isResponse, method, statusCode, reason, headers, body, bodyBuffer };
}

function headerValues(msg, name) {
    const target = headerName(name);
    return msg.headers.filter((h) => headerName(h.name) === target).map((h) => h.value);
}

function getHeader(msg, name) {
    const values = headerValues(msg, name);
    return values.length ? values[0] : '';
}

/** 从 From/To 的 SIP URI 中取用户部分（设备国标编号）。 */
function uriUser(headerValue) {
    const m = String(headerValue || '').match(/sip:([^@;>\s]+)/i);
    return m ? m[1].trim() : '';
}

function buildResponse(req, statusCode, reason, extraHeaders = [], body = '') {
    const lines = ['SIP/2.0 ' + statusCode + ' ' + reason];
    for (const via of headerValues(req, 'via')) lines.push('Via: ' + via);
    lines.push('From: ' + getHeader(req, 'from'));
    let to = getHeader(req, 'to');
    if (to && !/;tag=/i.test(to)) to += ';tag=' + crypto.randomBytes(6).toString('hex');
    lines.push('To: ' + to);
    lines.push('Call-ID: ' + getHeader(req, 'call-id'));
    lines.push('CSeq: ' + getHeader(req, 'cseq'));
    for (const h of extraHeaders) {
        if (h && h.name && h.value != null) lines.push(h.name + ': ' + h.value);
    }
    const payload = Buffer.from(String(body || ''), 'utf8');
    lines.push('Content-Length: ' + payload.length);
    return Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'utf8'), payload]);
}

function newNonce() {
    return crypto.randomBytes(16).toString('hex');
}

function parseDigest(raw) {
    const text = String(raw || '').replace(/^Digest\s+/i, '');
    const out = {};
    const re = /([a-zA-Z0-9_-]+)\s*=\s*("([^"]*)"|[^,\s]+)/g;
    let m;
    while ((m = re.exec(text))) {
        out[m[1].toLowerCase()] = m[3] !== undefined ? m[3] : m[2];
    }
    return out;
}

function ha1(username, realm, password) {
    return md5(String(username) + ':' + String(realm) + ':' + String(password));
}

/**
 * 校验 Authorization。
 * @returns {{ok:boolean, reason:string}}
 */
function verifyDigest(auth, opts) {
    if (!auth || !auth.response) return { ok: false, reason: 'missing_response' };
    if (!auth.nonce) return { ok: false, reason: 'missing_nonce' };
    if (!auth.uri) return { ok: false, reason: 'missing_uri' };
    if (String(auth.realm || '') !== String(opts.realm || '')) return { ok: false, reason: 'realm_mismatch' };
    const qop = String(auth.qop || '').toLowerCase();
    const ha2 = md5(opts.method + ':' + auth.uri);
    let expected;
    if (qop) {
        if (qop !== 'auth') return { ok: false, reason: 'unsupported_qop' };
        if (!auth.nc || !auth.cnonce) return { ok: false, reason: 'missing_nc' };
        expected = md5(opts.ha1 + ':' + auth.nonce + ':' + auth.nc + ':' + auth.cnonce + ':' + qop + ':' + ha2);
    } else {
        expected = md5(opts.ha1 + ':' + auth.nonce + ':' + ha2);
    }
    const given = String(auth.response || '').toLowerCase();
    const left = Buffer.from(expected);
    const right = Buffer.from(given);
    if (left.length !== right.length) return { ok: false, reason: 'bad_response' };
    return crypto.timingSafeEqual(left, right)
        ? { ok: true, reason: 'ok' }
        : { ok: false, reason: 'bad_response' };
}

/** 构造 Authorization 头（qop=auth）。 */
function buildDigestAuthorization(opts) {
    const qop = String(opts.qop || '').toLowerCase();
    const uri = String(opts.uri || '');
    const ha2 = md5(opts.method + ':' + uri);
    const cnonce = opts.cnonce || crypto.randomBytes(8).toString('hex');
    const nc = opts.nc || '00000001';
    const response = qop
        ? md5(String(opts.ha1) + ':' + opts.nonce + ':' + nc + ':' + cnonce + ':' + qop + ':' + ha2)
        : md5(String(opts.ha1) + ':' + opts.nonce + ':' + ha2);
    let header = 'Digest username="' + opts.username + '", realm="' + opts.realm
        + '", nonce="' + opts.nonce + '", uri="' + uri + '", response="' + response
        + '", algorithm=' + (opts.algorithm || 'MD5');
    if (qop) header += ', qop=' + qop + ', nc=' + nc + ', cnonce="' + cnonce + '"';
    return header;
}

/** 从 SIP 报文正文提取 XML 节点文本（仅用于 CmdType / SN 等简单字段）。 */
function xmlTag(body, tag) {
    const m = String(body || '').match(new RegExp('<' + tag + '>([\\s\\S]*?)<\\/' + tag + '>', 'i'));
    return m ? m[1].trim() : '';
}

module.exports = {
    md5,
    parseMessage,
    getHeader,
    headerValues,
    uriUser,
    buildResponse,
    newNonce,
    parseDigest,
    ha1,
    verifyDigest,
    buildDigestAuthorization,
    xmlTag
};
