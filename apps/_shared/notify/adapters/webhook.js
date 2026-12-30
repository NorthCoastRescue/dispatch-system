/**
 * Webhook 渠道：把通知以 JSON POST 到管理员配置的外部地址。
 * 只负责发送与错误分类；地址/密钥每次发送前重新读取，改完即时生效。
 */
'use strict';

function createWebhookAdapter(opts) {
    const o = opts || {};
    const getConfig = typeof o.getConfig === 'function' ? o.getConfig : async () => ({});

    return {
        code: 'webhook',
        kind: 'external',
        async send(delivery, ctx) {
            const cfg = (await getConfig()) || {};
            const url = String(cfg.url || '').trim();
            if (!url) return { ok: true, skipped: true, reason: 'no_webhook_url' };
            const message = (ctx && ctx.message) || {};
            const ev = (ctx && ctx.event) || {};
            const headers = { 'content-type': 'application/json' };
            if (cfg.secret) headers['x-notify-secret'] = String(cfg.secret);
            // shortcut: 地址由管理员在设置页填写，未做私网白名单；若将来开放给非管理员需补 SSRF 防护
            const res = await fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    eventKey: ev.eventKey || '',
                    eventId: (ctx && ctx.eventId) || null,
                    title: message.title || '',
                    message: message.message || '',
                    text: message.text || '',
                    link: message.link || '',
                    level: message.level || 'info',
                    at: new Date().toISOString()
                })
            });
            const body = await res.text().catch(() => '');
            if (!res.ok) {
                const err = new Error('Webhook 返回 ' + res.status + (body ? '：' + body.slice(0, 200) : ''));
                err.code = res.status >= 500 ? 'webhook_server' : 'webhook_bad_request';
                throw err;
            }
            return { ok: true };
        },
        classifyError(err) {
            const code = (err && err.code) || '';
            return {
                retryable: code !== 'webhook_bad_request',
                code: code || 'webhook_failed',
                message: String((err && err.message) || 'Webhook 发送失败').slice(0, 500)
            };
        }
    };
}

module.exports = { createWebhookAdapter };
