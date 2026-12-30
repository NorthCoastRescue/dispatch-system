/**
 * 统一返回与页面状态
 *
 * 返回目标解析顺序：data-pn-from → 同源 referrer → 本会话访问轨迹 → data-pn-fallback。
 * 只有来源确认是站内上一页时才 history.back()，以保留浏览器前进/后退和滚动恢复；
 * 直接访问、刷新、新标签打开时按兜底地址跳转，不会退到登录页或站外。
 *
 * 页面状态只写入 sessionStorage，仅存放筛选、分页、展开项、滚动位置等临时状态，
 * 不保存密码、证件号、联系方式等敏感字段。
 */
(function () {
    'use strict';
    if (window.PlatformNav && window.PlatformNav.__ready) return;

    var TRAIL_KEY = 'pn_trail_v1';
    var TRAIL_MAX = 40;
    var STATE_PREFIX = 'pn_state:';

    function currentUrl() {
        return location.pathname + location.search;
    }

    /** 只接受同源地址；空值、跨域、与当前页完全相同的地址一律丢弃 */
    function sameOriginUrl(raw) {
        if (!raw) return '';
        try {
            var u = new URL(raw, location.origin);
            if (u.origin !== location.origin) return '';
            if (u.pathname === location.pathname && u.search === location.search && !u.hash) return '';
            return u.pathname + u.search + (u.hash || '');
        } catch (e) {
            return '';
        }
    }

    function readTrail() {
        try {
            var list = JSON.parse(sessionStorage.getItem(TRAIL_KEY) || '[]');
            return Array.isArray(list) ? list : [];
        } catch (e) {
            return [];
        }
    }

    function writeTrail(list) {
        try {
            sessionStorage.setItem(TRAIL_KEY, JSON.stringify(list.slice(-TRAIL_MAX)));
        } catch (e) { /* 隐私模式下忽略 */ }
    }

    function record() {
        var here = currentUrl();
        var trail = readTrail();
        if (trail[trail.length - 1] === here) return;
        trail.push(here);
        writeTrail(trail);
    }

    function previousTrail() {
        var here = currentUrl();
        var trail = readTrail();
        for (var i = trail.length - 2; i >= 0; i--) {
            if (trail[i] && trail[i] !== here) return trail[i];
        }
        return '';
    }

    function referrerTarget() {
        if (!document.referrer) return '';
        return sameOriginUrl(document.referrer);
    }

    function resolve(el) {
        var explicit = sameOriginUrl(el && el.getAttribute('data-pn-from'));
        if (explicit) return explicit;
        var ref = referrerTarget();
        if (ref) return ref;
        var prev = previousTrail();
        if (prev) return prev;
        return sameOriginUrl(el && el.getAttribute('data-pn-fallback')) || '/dashboard.php';
    }

    function back(el) {
        var explicit = sameOriginUrl(el && el.getAttribute('data-pn-from'));
        if (explicit) {
            location.assign(explicit);
            return;
        }
        // referrer 是站内其他页面时，后退比 assign 更能恢复列表滚动与筛选；
        // 新标签打开时 history 只有当前一条，退不动，改为显式跳转
        if (referrerTarget() && history.length > 1) {
            history.back();
            return;
        }
        location.assign(resolve(el));
    }

    function remember(key, value) {
        if (!key) return;
        try {
            sessionStorage.setItem(STATE_PREFIX + key, JSON.stringify({ value: value, at: Date.now() }));
        } catch (e) { /* 隐私模式下忽略 */ }
    }

    function recall(key, fallback) {
        if (!key) return fallback;
        try {
            var raw = sessionStorage.getItem(STATE_PREFIX + key);
            if (!raw) return fallback;
            var box = JSON.parse(raw);
            return box && Object.prototype.hasOwnProperty.call(box, 'value') ? box.value : fallback;
        } catch (e) {
            return fallback;
        }
    }

    function forget(key) {
        try {
            sessionStorage.removeItem(STATE_PREFIX + key);
        } catch (e) { /* 隐私模式下忽略 */ }
    }

    function scrollHost(target) {
        return target || document.scrollingElement || document.documentElement;
    }

    function saveScroll(key, target) {
        var host = scrollHost(target);
        remember(key + ':scroll', host ? (host.scrollTop || 0) : 0);
    }

    function restoreScroll(key, target) {
        var y = recall(key + ':scroll', null);
        if (y == null) return false;
        var apply = function () {
            try {
                var host = scrollHost(target);
                if (host) host.scrollTop = Number(y) || 0;
            } catch (e) { /* ignore */ }
        };
        if (window.requestAnimationFrame) requestAnimationFrame(apply);
        else setTimeout(apply, 0);
        return true;
    }

    function bind() {
        var nodes = document.querySelectorAll('[data-pn-back]');
        Array.prototype.forEach.call(nodes, function (el) {
            if (el.__pnBackBound) return;
            el.__pnBackBound = true;
            el.addEventListener('click', function (ev) {
                // 允许在新标签/中键打开 href，仅拦截普通左键
                if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
                ev.preventDefault();
                back(el);
            });
        });
        guardForms();
    }

    /** form[data-pn-guard]：离开未保存的表单时由浏览器提示，提交后自动解除 */
    var dirtyForms = [];
    function guardForms() {
        Array.prototype.forEach.call(document.querySelectorAll('form[data-pn-guard]'), function (form) {
            if (form.__pnGuardBound) return;
            form.__pnGuardBound = true;
            form.addEventListener('input', function () { form.__pnDirty = true; });
            form.addEventListener('change', function () { form.__pnDirty = true; });
            form.addEventListener('submit', function () { form.__pnDirty = false; });
            dirtyForms.push(form);
        });
    }

    function markClean(form) {
        if (form) {
            form.__pnDirty = false;
            return;
        }
        dirtyForms.forEach(function (item) { item.__pnDirty = false; });
    }

    window.addEventListener('beforeunload', function (ev) {
        for (var i = 0; i < dirtyForms.length; i++) {
            if (dirtyForms[i].__pnDirty) {
                ev.preventDefault();
                ev.returnValue = '';
                return '';
            }
        }
        return undefined;
    });

    record();
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
    else bind();

    window.PlatformNav = {
        __ready: true,
        back: back,
        resolve: resolve,
        remember: remember,
        recall: recall,
        forget: forget,
        saveScroll: saveScroll,
        restoreScroll: restoreScroll,
        markClean: markClean,
        bind: bind,
        trail: readTrail
    };
})();
