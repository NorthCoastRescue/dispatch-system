'use strict';

/**
 * SIP 运行态：Digest nonce 与设备注册地址。
 * 只存内存，不做第二套设备档案；进程重启后设备会重新注册。
 */
class Registry {
    constructor(opts = {}) {
        this.nonceTtlMs = opts.nonceTtlMs || 120000;
        this.nonces = new Map();
        this.devices = new Map();
    }

    issueNonce(sipId, realm) {
        const nonce = require('./message').newNonce();
        this.nonces.set(nonce, {
            sipId,
            realm,
            at: Date.now(),
            lastNc: -1
        });
        return nonce;
    }

    checkNonce(nonce, sipId, realm) {
        const entry = this.nonces.get(nonce);
        if (!entry) return null;
        if (entry.sipId !== sipId) return null;
        if (realm && entry.realm && String(entry.realm) !== String(realm)) return null;
        if (Date.now() - entry.at > this.nonceTtlMs) {
            this.nonces.delete(nonce);
            return null;
        }
        return entry;
    }

    /** 防重放：qop=auth 下必须携带 nc 且严格递增；缺失 nc 一律拒绝。 */
    consumeNc(nonce, nc) {
        const entry = this.nonces.get(nonce);
        if (!entry) return false;
        if (!nc) return false;
        const value = parseInt(nc, 16);
        if (!Number.isFinite(value)) return false;
        if (value <= entry.lastNc) return false;
        entry.lastNc = value;
        return true;
    }

    updateEndpoint(sipId, info) {
        const item = this.devices.get(sipId);
        if (!item) return false;
        const i = info || {};
        if (i.ip) item.ip = String(i.ip);
        if (i.port) item.port = Number(i.port) || item.port;
        if (i.transport) item.transport = String(i.transport).toUpperCase();
        if (i.deviceNo) item.deviceNo = String(i.deviceNo);
        return true;
    }

    remember(sipId, info) {
        const expires = Math.max(0, Number(info.expires) || 0);
        this.devices.set(sipId, {
            sipId,
            deviceNo: info.deviceNo || '',
            ip: info.ip || '',
            port: Number(info.port) || 0,
            transport: info.transport || 'UDP',
            registeredAt: Date.now(),
            expiresAt: Date.now() + expires * 1000
        });
    }

    forget(sipId) {
        this.devices.delete(sipId);
    }

    /** 心跳续期：进程重启后设备可通过心跳恢复注册态。 */
    touch(sipId, expires) {
        const item = this.devices.get(sipId);
        if (!item) return false;
        item.expiresAt = Date.now() + Math.max(60, Number(expires) || 0) * 1000;
        return true;
    }

    get(sipId) {
        const item = this.devices.get(sipId);
        if (!item) return null;
        if (item.expiresAt && item.expiresAt < Date.now()) {
            this.devices.delete(sipId);
            return null;
        }
        return item;
    }

    size() {
        return this.devices.size;
    }

    prune() {
        const now = Date.now();
        for (const [nonce, entry] of this.nonces) {
            if (now - entry.at > this.nonceTtlMs) this.nonces.delete(nonce);
        }
        for (const [sipId, item] of this.devices) {
            if (item.expiresAt && item.expiresAt < now) this.devices.delete(sipId);
        }
    }
}

module.exports = { Registry };
