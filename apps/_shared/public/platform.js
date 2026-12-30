/**
 * 自动识别模块前缀（/rms /rtls /wbgt /inventory），改写模块内 /api 与 socket.io 请求
 * 全局接口（如 /api/session）不改写
 */
(function () {
    var m = location.pathname.match(/^\/(rms|rtls|wbgt|inventory)(?=\/|$)/);
    var base = m ? '/' + m[1] : '';

    /** 根入口提供的全局 API，禁止加模块前缀 */
    var GLOBAL_API = {
        '/api/session': true,
        '/api/runtime-config': true,
        '/api/system-settings': true,
        '/api/auth/refresh': true,
        '/api/auth/logout': true,
        '/api/auth/logout-all': true
    };

    function shouldRewriteApiPath(pathname) {
        if (!base) return false;
        if (GLOBAL_API[pathname]) return false;
        return pathname.indexOf('/api') === 0 || pathname.indexOf('/socket.io') === 0;
    }

    window.Platform = {
        base: base,
        module: m ? m[1] : 'portal',
        api: function (path) {
            if (!path) return path;
            if (shouldRewriteApiPath(path.split('?')[0])) {
                return base + path;
            }
            return path;
        },
        ioOptions: function () {
            return {
                path: base ? base + '/socket.io' : '/socket.io',
                withCredentials: true,
                transports: ['websocket', 'polling']
            };
        }
    };

    var rawFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
        try {
            if (typeof input === 'string') {
                var u = new URL(input, location.origin);
                if (u.origin === location.origin && shouldRewriteApiPath(u.pathname)) {
                    u.pathname = base + u.pathname;
                    input = u.pathname + u.search + u.hash;
                    if (/^https?:/i.test(arguments[0])) input = u.toString();
                }
            }
        } catch (e) { /* ignore */ }
        return rawFetch(input, init);
    };

    /** Access 到期前主动轮换；Web Locks 协调同一浏览器的多个标签页。 */
    function scheduleAuthRefresh(auth) {
        if (!auth || !auth.expires_at) return;
        var expiresAt = Date.parse(auth.expires_at);
        if (!Number.isFinite(expiresAt)) return;
        var delay = Math.max(5000, expiresAt - Date.now() - 60000);
        setTimeout(function () {
            var run = async function () {
                try {
                    var sessionRes = await rawFetch('/api/session', {
                        credentials: 'same-origin', cache: 'no-store'
                    });
                    var session = await sessionRes.json();
                    if (!session || !session.success) return;
                    var exp = session.auth && Date.parse(session.auth.expires_at || '');
                    if (Number.isFinite(exp) && exp - Date.now() > 70000) {
                        scheduleAuthRefresh(session.auth);
                        return;
                    }
                    var res = await rawFetch('/api/auth/refresh', {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                        body: '{}'
                    });
                    var data = await res.json().catch(function () { return null; });
                    if (res.ok && data && data.success) {
                        scheduleAuthRefresh(data);
                    } else {
                        window.dispatchEvent(new CustomEvent('areon-auth-expired'));
                    }
                } catch (_) { /* 下一次页面请求仍会走服务端安全回退 */ }
            };
            if (navigator.locks && navigator.locks.request) {
                navigator.locks.request('areon-auth-refresh', { mode: 'exclusive' }, run);
            } else {
                run();
            }
        }, delay);
    }

    rawFetch('/api/session', { credentials: 'same-origin', cache: 'no-store' })
        .then(function (res) { return res.json(); })
        .then(function (data) {
            if (data && data.success && !data.user.preview) scheduleAuthRefresh(data.auth);
        })
        .catch(function () { /* 匿名页面不需要定时刷新 */ });

    window.addEventListener('areon-auth-expired', function () {
        if (/\/login(?:\.php|\.html)?$/i.test(location.pathname)) return;
        location.href = '/login.php?redirect=' + encodeURIComponent(location.pathname + location.search);
    });
})();
