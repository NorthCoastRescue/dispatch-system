/**
 * 账号失效事件总线（进程内）
 *
 * 权限/状态变更后：server.js 订阅并把该账号已建立的 Socket 主动断开，
 * 同时清理 token_version 缓存，使旧 HTTP 令牌立即失效。
 */
'use strict';

const { EventEmitter } = require('events');

const bus = new EventEmitter();
bus.setMaxListeners(50);

/** 订阅：fn(userIds: number[], reason: string) */
function onUserInvalidated(fn) {
    if (typeof fn === 'function') bus.on('invalidate', fn);
}

/** 发布账号失效（同进程内同步触发） */
function emitUserInvalidated(userIds, reason) {
    const ids = Array.from(new Set((userIds || []).map(Number).filter((n) => n > 0)));
    if (!ids.length) return;
    bus.emit('invalidate', ids, reason || 'invalidated');
}

module.exports = { onUserInvalidated, emitUserInvalidated };
