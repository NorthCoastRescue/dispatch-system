'use strict';

/** SIP 侧限流与并发保护（进程内轻量实现；不替代外部网关限流）。 */

function createRateLimiter(opts) {
    const o = opts || {};
    const windowMs = Math.max(1000, Number(o.windowMs) || 60000);
    const max = Math.max(1, Number(o.max) || 600);
    const maxKeys = Math.max(100, Number(o.maxKeys) || 5000);
    const buckets = new Map();
    function allow(key, now) {
        const nowMs = now == null ? Date.now() : Number(now);
        const k = String(key == null ? '' : key).slice(0, 128);
        if (!k) return true;
        let b = buckets.get(k);
        if (!b || nowMs - b.start >= windowMs) {
            b = { start: nowMs, count: 0 };
            buckets.set(k, b);
            if (buckets.size > maxKeys) {
                for (const [bk, bv] of buckets) {
                    if (nowMs - bv.start >= windowMs) buckets.delete(bk);
                    if (buckets.size <= maxKeys) break;
                }
            }
        }
        b.count++;
        return b.count <= max;
    }
    function reset() { buckets.clear(); }
    return { allow, reset, size: () => buckets.size };
}

/** 录像查询：全局总数 + 单设备并发上限，避免设备间相互错误阻塞。 */
function recordQueryLimit(pendingKeys, sipId, maxTotal, maxPerDevice) {
    const keys = Array.from(pendingKeys || []);
    let total = keys.length;
    let device = 0;
    const prefix = String(sipId || '') + ':';
    for (const k of keys) if (String(k).startsWith(prefix)) device++;
    return {
        allowed: total < Number(maxTotal) && device < Number(maxPerDevice),
        total,
        device
    };
}

/** 目录同步：同一设备只允许一个在途任务；不同设备互相独立。 */
function acquireDeviceSlot(slotMap, sipId, key) {
    if (!slotMap || slotMap.has(sipId)) return false;
    slotMap.set(sipId, key);
    return true;
}

function releaseDeviceSlot(slotMap, sipId, key) {
    if (!slotMap) return;
    if (slotMap.get(sipId) === key) slotMap.delete(sipId);
}

function sourceMatches(expectedIp, actualIp) {
    if (!expectedIp || !actualIp) return true;
    return String(expectedIp) === String(actualIp);
}

module.exports = { createRateLimiter, recordQueryLimit, acquireDeviceSlot, releaseDeviceSlot, sourceMatches };
