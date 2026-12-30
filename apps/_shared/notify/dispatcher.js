/**
 * 投递调度：异步队列、单次尝试记录、失败重试、超时与幂等保护（P1）。
 *
 * - 主记录 notify_deliveries 只描述"当前状态"；
 * - 每次实际发送写一条 notify_delivery_attempts（只追加）；
 * - 只有 adapter.classifyError().retryable === true 才重试；
 * - 投递失败不影响调用方业务。
 */
'use strict';

function defaultClassify(err) {
    const code = String((err && err.code) || '');
    return {
        retryable: !!code && !/^(invalid|auth|config)/i.test(code),
        code: code || 'send_failed',
        message: String((err && err.message) || err || '发送失败').slice(0, 500)
    };
}

function createDispatcher(opts) {
    const o = opts || {};
    const db = o.db || null;
    const store = o.store;
    const adapters = o.adapters || {};
    const maxAttempts = Math.max(1, Number(o.maxAttempts) || 4);
    const backoffMs = Array.isArray(o.backoffMs) && o.backoffMs.length
        ? o.backoffMs : [60000, 300000, 900000, 3600000];
    const wait = o.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const now = o.now || (() => new Date());
    const logger = o.logger || console;
    const timeoutMs = Math.max(1000, Number(o.timeoutMs) || 15000);
    const queue = [];
    let active = false;
    let draining = null;

    function withTimeout(promise) {
        let timer = null;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
                const err = new Error('投递超时');
                err.code = 'timeout';
                reject(err);
            }, timeoutMs);
        });
        return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    }

    async function run(delivery, ctx) {
        const channel = String(delivery.channelCode || delivery.channel_code || '');
        const adapter = adapters[channel];
        const startedBase = Number(delivery.attempt_count || delivery.attemptCount || delivery.attempts || 0);
        if (!adapter) {
            await store.updateDelivery(db, delivery.id, { status: 'skipped', last_error: 'no_adapter:' + channel });
            await store.insertAttempt(db, {
                deliveryId: delivery.id,
                attemptNo: startedBase + 1,
                startedAt: now(),
                finishedAt: now(),
                result: 'skipped',
                errorCode: 'no_adapter',
                errorMessage: '渠道适配器未注册',
                durationMs: 0
            });
            return { status: 'skipped', reason: 'no_adapter' };
        }

        for (let i = 0; i < maxAttempts; i += 1) {
            const attemptNo = startedBase + i + 1;
            const startedAt = now();
            await store.updateDelivery(db, delivery.id, { status: 'sending' });
            try {
                const res = await withTimeout(Promise.resolve(adapter.send(delivery, ctx || {})));
                const finishedAt = now();
                const skipped = !!(res && res.skipped);
                await store.insertAttempt(db, {
                    deliveryId: delivery.id,
                    attemptNo,
                    startedAt,
                    finishedAt,
                    result: skipped ? 'skipped' : 'success',
                    providerMsgId: res && (res.providerMsgId || res.requestId),
                    errorCode: skipped ? String(res.reason || 'skipped').slice(0, 64) : null,
                    errorMessage: skipped ? String(res.reason || 'skipped').slice(0, 500) : null,
                    durationMs: finishedAt.getTime() - startedAt.getTime()
                });
                await store.updateDelivery(db, delivery.id, {
                    status: res && res.skipped ? 'skipped' : 'delivered',
                    attempt_count: attemptNo,
                    provider_msg_id: (res && (res.providerMsgId || res.requestId)) || null,
                    delivered_at: finishedAt,
                    // 跳过也要留下原因（如 no_webhook_url/no_phone/no_smtp_host），便于排查“渠道未配置”
                    last_error: res && res.skipped ? String(res.reason || 'skipped').slice(0, 500) : null
                });
                return { status: 'delivered', attemptNo };
            } catch (err) {
                const finishedAt = now();
                const classify = typeof adapter.classifyError === 'function' ? adapter.classifyError(err) : defaultClassify(err);
                const retryable = !!classify.retryable;
                const finalAttempt = !retryable || i === maxAttempts - 1;
                await store.insertAttempt(db, {
                    deliveryId: delivery.id,
                    attemptNo,
                    startedAt,
                    finishedAt,
                    result: finalAttempt ? 'final_error' : 'retryable_error',
                    errorCode: classify.code || 'send_failed',
                    errorMessage: classify.message || '发送失败',
                    durationMs: finishedAt.getTime() - startedAt.getTime()
                });
                await store.updateDelivery(db, delivery.id, {
                    status: finalAttempt ? 'failed' : 'pending',
                    attempt_count: attemptNo,
                    last_error: String(classify.message || '发送失败').slice(0, 500),
                    next_attempt_at: finalAttempt ? null : new Date(finishedAt.getTime() + (backoffMs[i] || backoffMs[backoffMs.length - 1]))
                });
                if (finalAttempt) return { status: 'failed', attemptNo, code: classify.code };
                await wait(backoffMs[i] || backoffMs[backoffMs.length - 1]);
            }
        }
        return { status: 'failed', reason: 'exhausted' };
    }

    async function pump() {
        if (active) return;
        active = true;
        try {
            while (queue.length) {
                const task = queue.shift();
                try {
                    const result = await run(task.delivery, task.ctx);
                    if (task.resolve) task.resolve(result);
                } catch (err) {
                    logger.warn('[notify] 投递任务异常:', err && err.message ? err.message : err);
                    if (task.reject) task.reject(err);
                }
            }
        } finally {
            active = false;
            if (draining && !queue.length) {
                const done = draining;
                draining = null;
                done();
            }
        }
    }

    function enqueue(delivery, ctx) {
        return new Promise((resolve, reject) => {
            queue.push({ delivery, ctx, resolve, reject });
            pump();
        });
    }

    function drain() {
        if (!active && !queue.length) return Promise.resolve();
        return new Promise((resolve) => { draining = resolve; });
    }

    return { enqueue, drain, run, size: () => queue.length };
}

module.exports = { createDispatcher, defaultClassify };
