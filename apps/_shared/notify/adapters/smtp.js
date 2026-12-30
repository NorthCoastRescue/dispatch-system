/**
 * SMTP 邮件渠道：不引入第三方依赖，直接实现最小 SMTP 会话（EHLO / STARTTLS / AUTH LOGIN / DATA）。
 * 收件人来自队员档案邮箱；未填邮箱的人跳过，不影响其他渠道。
 */
'use strict';

const net = require('net');
const tls = require('tls');

function wrap76(b64) {
    const out = [];
    for (let i = 0; i < b64.length; i += 76) out.push(b64.slice(i, i + 76));
    return out.join('\r\n');
}

function defaultPort(mode) {
    if (mode === 'plain') return 25;
    if (mode === 'starttls') return 587;
    return 465;
}

function sendMail(cfg, to, message) {
    const host = String(cfg.host || '').trim();
    const mode = ['ssl', 'starttls', 'plain'].indexOf(String(cfg.secure)) !== -1 ? String(cfg.secure) : 'ssl';
    const port = Number(cfg.port) || defaultPort(mode);
    const user = String(cfg.user || '').trim();
    const pass = String(cfg.password || '');
    const from = String(cfg.from || '').trim() || user;
    const subject = String(message.title || '系统通知').replace(/[\r\n]+/g, ' ');
    const text = String(message.text || message.message || '');

    return new Promise((resolve, reject) => {
        let socket = null;
        let settled = false;
        let buffer = '';
        let current = null;
        const responses = [];
        const waiters = [];

        const fail = (err) => {
            if (settled) return;
            settled = true;
            try { if (socket) socket.destroy(); } catch (_) { /* ignore */ }
            reject(err);
        };
        const finish = () => {
            if (settled) return;
            settled = true;
            try { if (socket) socket.end(); } catch (_) { /* ignore */ }
            resolve();
        };
        const deliver = (resp) => {
            if (waiters.length) waiters.shift()(resp);
            else responses.push(resp);
        };
        const onLine = (line) => {
            const m = /^(\d{3})([ -])(.*)$/.exec(line);
            if (!m) return;
            if (!current) current = { code: m[1], lines: [] };
            current.lines.push(m[3]);
            if (m[2] === '-') return;
            const resp = { code: current.code, text: current.lines.join(' ') };
            current = null;
            deliver(resp);
        };
        const onData = (chunk) => {
            buffer += chunk.toString('utf8');
            let idx;
            while ((idx = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, idx).replace(/\r$/, '');
                buffer = buffer.slice(idx + 1);
                onLine(line);
            }
        };
        const read = () => new Promise((res) => {
            if (responses.length) return res(responses.shift());
            waiters.push(res);
        });
        const expect = (resp) => {
            if (resp.code === '354' || resp.code[0] === '2') return resp;
            const err = new Error('SMTP ' + resp.code + ' ' + resp.text);
            err.code = resp.code === '535' ? 'smtp_auth' : 'smtp_error';
            throw err;
        };
        const send = async (line) => {
            socket.write(line + '\r\n');
            return expect(await read());
        };
        const arm = (s) => {
            s.setEncoding('utf8');
            s.setTimeout(20000, () => fail(Object.assign(new Error('SMTP 连接超时'), { code: 'smtp_timeout' })));
            s.on('data', onData);
            s.on('error', fail);
        };
        const run = async () => {
            try {
                expect(await read());
                await send('EHLO areon.local');
                if (mode === 'starttls') {
                    await send('STARTTLS');
                    socket.removeAllListeners('data');
                    const plain = socket;
                    socket = tls.connect({ socket: plain, servername: host }, () => {});
                    arm(socket);
                    await send('EHLO areon.local');
                }
                if (user) {
                    await send('AUTH LOGIN');
                    await send(Buffer.from(user, 'utf8').toString('base64'));
                    await send(Buffer.from(pass, 'utf8').toString('base64'));
                }
                await send('MAIL FROM:<' + from + '>');
                await send('RCPT TO:<' + to + '>');
                await send('DATA');
                const header = [
                    'From: ' + from,
                    'To: ' + to,
                    'Subject: =?UTF-8?B?' + Buffer.from(subject, 'utf8').toString('base64') + '?=',
                    'MIME-Version: 1.0',
                    'Content-Type: text/plain; charset=utf-8',
                    'Content-Transfer-Encoding: base64',
                    'Date: ' + new Date().toUTCString()
                ].join('\r\n');
                socket.write(header + '\r\n\r\n' + wrap76(Buffer.from(text, 'utf8').toString('base64')) + '\r\n.\r\n');
                expect(await read());
                socket.write('QUIT\r\n');
                finish();
            } catch (err) {
                fail(err);
            }
        };

        if (mode === 'ssl') {
            socket = tls.connect({ host, port, servername: host }, run);
        } else {
            socket = net.connect({ host, port }, run);
        }
        arm(socket);
    });
}

function createSmtpAdapter(opts) {
    const o = opts || {};
    const getConfig = typeof o.getConfig === 'function' ? o.getConfig : async () => ({});

    return {
        code: 'smtp',
        kind: 'external',
        async send(delivery, ctx) {
            const cfg = (await getConfig()) || {};
            if (!String(cfg.host || '').trim()) return { ok: true, skipped: true, reason: 'no_smtp_host' };
            const to = String(delivery.email || '').trim();
            if (!to) return { ok: true, skipped: true, reason: 'no_email' };
            await sendMail(cfg, to, (ctx && ctx.message) || {});
            return { ok: true };
        },
        classifyError(err) {
            return {
                retryable: (err && err.code) !== 'smtp_auth',
                code: (err && err.code) || 'smtp_failed',
                message: String((err && err.message) || '邮件发送失败').slice(0, 500)
            };
        }
    };
}

module.exports = { createSmtpAdapter };
