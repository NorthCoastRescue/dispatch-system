/**
 * 企业微信适配器：把已有 wecom 客户端包成统一渠道。
 * 只负责"取手机号 + 发送 + 错误分类"，不计算接收人、不拼接收人 SQL。
 */
'use strict';

const BLOCK_CODES = ['60020', '60011', '40013', '40001', '41001', '42001', '40014'];

function createWecomAdapter(opts) {
    const o = opts || {};
    const db = o.db;
    const lookupPhone = o.lookupPhone;
    const sendText = o.sendText;

    return {
        code: 'wecom',
        kind: 'external',
        async send(delivery, ctx) {
            const message = (ctx && ctx.message) || {};
            const text = message.text || message.message || '';
            if (!text) return { ok: true, skipped: true, reason: 'empty_message' };
            const phone = await lookupPhone(db, delivery.userId);
            if (!phone) return { ok: true, skipped: true, reason: 'no_phone' };
            const res = await sendText(text, [phone]);
            if (res && res.ok === false) {
                const err = new Error(res.error || '企业微信发送失败');
                err.code = 'wecom_send';
                throw err;
            }
            return {
                ok: true,
                providerMsgId: (res && res.msgid) || null,
                skipped: !!(res && res.skipped),
                reason: (res && res.reason) || undefined
            };
        },
        classifyError(err) {
            const msg = String((err && err.message) || '');
            const blocked = BLOCK_CODES.some((code) => msg.indexOf(code) !== -1);
            return {
                retryable: !blocked,
                code: blocked ? 'wecom_config' : ((err && err.code) || 'wecom_send'),
                message: msg.slice(0, 500)
            };
        }
    };
}

module.exports = { createWecomAdapter };
