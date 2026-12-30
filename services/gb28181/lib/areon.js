/**
 * AREON 内部服务客户端。
 *
 * 所有请求携带 GB28181_SERVICE_KEY；网络错误/非 2xx 一律抛出
 * AreonUnavailable，由调用方按“失败关闭”处理，不降级放行。
 */
'use strict';

const { serviceKey, baseUrl } = require('./config');

const API = '/device/api/gb28181';

class AreonUnavailable extends Error {
    constructor(message, status) {
        super(message);
        this.name = 'AreonUnavailable';
        this.status = status || 0;
    }
}

async function call(pathname, opts = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 3000);
    try {
        const res = await fetch(baseUrl + pathname, {
            method: opts.method || 'GET',
            headers: {
                'content-type': 'application/json',
                'x-gb28181-service-key': serviceKey
            },
            body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
            signal: controller.signal
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || json.success === false) {
            throw new AreonUnavailable(json.message || ('AREON ' + res.status), res.status);
        }
        return json;
    } catch (err) {
        if (err instanceof AreonUnavailable) throw err;
        throw new AreonUnavailable(err && err.message ? err.message : String(err), 0);
    } finally {
        clearTimeout(timer);
    }
}

async function getConfig() {
    const json = await call(API + '/config');
    return json.data || {};
}

async function authorize(payload) {
    const json = await call(API + '/sip-authorize', { method: 'POST', body: payload });
    return {
        allowed: !!json.allowed,
        reason: json.reason || '',
        deviceNo: json.device_no || '',
        realm: json.realm || '',
        username: json.username || '',
        ha1: json.ha1 || ''
    };
}

async function event(payload) {
    const json = await call(API + '/events', { method: 'POST', body: payload });
    return json;
}

async function sweep(timeoutSec) {
    return call(API + '/sweep', { method: 'POST', body: { timeout_sec: timeoutSec } });
}

module.exports = { AreonUnavailable, getConfig, authorize, event, sweep };
