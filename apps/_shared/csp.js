'use strict';

/**
 * CSP 构建：
 * - 服务端渲染页面（EJS）使用每请求 nonce；
 * - 静态 HTML 页面使用启动时计算的内联脚本 sha256 哈希；
 * - 不再放行 'unsafe-inline' / 'unsafe-eval'（style 仍保留 unsafe-inline，页面有大量内联样式）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCRIPT_HOSTS = [
    'https://cdn.tailwindcss.com',
    'https://cdnjs.cloudflare.com',
    'https://cdn.socket.io',
    'https://unpkg.com'
];

const STYLE_HOSTS = [
    'https://cdn.tailwindcss.com',
    'https://unpkg.com',
    'https://fonts.googleapis.com',
    'https://cdnjs.cloudflare.com'
];

const CONNECT_HOSTS = [
    'https://api.open-meteo.com',
    'https://cdn.socket.io',
    'https://cdn.tailwindcss.com',
    'https://cdnjs.cloudflare.com',
    'https://unpkg.com'
];

let scriptHashes = [];
let initialized = false;

function collectHtmlFiles(root, out) {
    let stat;
    try {
        stat = fs.statSync(root);
    } catch (_) {
        return;
    }
    if (stat.isFile()) {
        if (/\.html?$/i.test(root)) out.push(root);
        return;
    }
    let list = [];
    try {
        list = fs.readdirSync(root, { withFileTypes: true });
    } catch (_) {
        return;
    }
    for (const ent of list) {
        if (ent.name === 'node_modules' || ent.name === 'vendor') continue;
        const full = path.join(root, ent.name);
        if (ent.isDirectory()) collectHtmlFiles(full, out);
        else if (/\.html?$/i.test(ent.name)) out.push(full);
    }
}

function hashInlineScripts(file, out) {
    let html = '';
    try {
        html = fs.readFileSync(file, 'utf8');
    } catch (_) {
        return;
    }
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
        const attrs = m[1] || '';
        if (/\bsrc\s*=/i.test(attrs)) continue;
        const body = m[2] || '';
        if (!body.trim()) continue;
        // 浏览器解析 HTML 时会把 CRLF 归一化为 LF 再计算内联脚本哈希；
        // Windows 上文件是 CRLF，必须先归一化，否则哈希必然失配、内联脚本被拦截。
        const normalized = body.replace(/\r\n?/g, '\n');
        const hash = crypto.createHash('sha256').update(normalized, 'utf8').digest('base64');
        if (out.indexOf(hash) === -1) out.push(hash);
    }
}

/** 启动时调用一次；文件变更后需重启生效 */
function init(roots) {
    if (initialized) return scriptHashes.slice();
    initialized = true;
    const files = [];
    (roots || []).forEach((root) => collectHtmlFiles(root, files));
    const hashes = [];
    files.forEach((file) => hashInlineScripts(file, hashes));
    scriptHashes = hashes;
    return scriptHashes.slice();
}

function build(nonce) {
    const scriptSrc = [
        "'self'",
        nonce ? "'nonce-" + nonce + "'" : '',
        ...scriptHashes.map((h) => "'sha256-" + h + "'"),
        ...SCRIPT_HOSTS
    ].filter(Boolean).join(' ');

    return [
        "default-src 'self'",
        'script-src ' + scriptSrc,
        "style-src 'self' 'unsafe-inline' " + STYLE_HOSTS.join(' '),
        "style-src-attr 'unsafe-inline'",
        "font-src 'self' data: https://fonts.gstatic.com",
        "img-src 'self' data: blob: https:",
        "connect-src 'self' ws: wss: " + CONNECT_HOSTS.join(' '),
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'self'"
    ].join('; ');
}

module.exports = { init, build, getScriptHashes: () => scriptHashes.slice() };
