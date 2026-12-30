/**
 * 平台统一主题（亮色 / 暗色 / 跟随系统）
 * localStorage.rms_theme = light | dark | system
 * 未设置时用 <html data-theme-default="light|dark">
 * html[data-theme=light|dark] 为最终生效主题；html[data-theme-mode] 记录用户选择
 */
(function () {
    if (window.__PLATFORM_THEME__) return;
    window.__PLATFORM_THEME__ = true;

    var KEY = 'rms_theme';
    var MODES = ['light', 'dark', 'system'];
    var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

    function pageDefault() {
        var d = document.documentElement.getAttribute('data-theme-default');
        return d === 'dark' ? 'dark' : 'light';
    }

    /** 读取用户选择：light | dark | system */
    function readMode() {
        try {
            var t = localStorage.getItem(KEY);
            if (MODES.indexOf(t) !== -1) return t;
        } catch (e) { /* ignore */ }
        return pageDefault();
    }

    /** 选择 → 最终生效主题 */
    function resolve(mode) {
        if (mode === 'system') return (media && media.matches) ? 'dark' : 'light';
        return mode === 'dark' ? 'dark' : 'light';
    }

    function iconMarkup(mode) {
        var name = mode === 'dark' ? 'moon' : (mode === 'system' ? 'monitor' : 'sun');
        if (window.AppIcon && typeof window.AppIcon.has === 'function' && window.AppIcon.has(name)) {
            return window.AppIcon.svg(name, { size: 14 });
        }
        var body;
        if (mode === 'dark') {
            body = '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>';
        } else if (mode === 'system') {
            body = '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/>';
        } else {
            body = '<circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M19.1 4.9l-1.8 1.8M6.7 17.3l-1.8 1.8"/>';
        }
        return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + body + '</svg>';
    }

    function modeLabel(mode) {
        if (mode === 'dark') return '暗色';
        if (mode === 'system') return '跟随系统';
        return '亮色';
    }

    function nextMode(mode) {
        var i = MODES.indexOf(mode);
        return MODES[(i === -1 ? 0 : i + 1) % MODES.length];
    }

    /** 应用主题：mode 为用户选择，最终落到 data-theme */
    function applyTheme(mode) {
        var m = MODES.indexOf(mode) === -1 ? pageDefault() : mode;
        var t = resolve(m);
        document.documentElement.setAttribute('data-theme', t);
        document.documentElement.setAttribute('data-theme-mode', m);
        document.documentElement.classList.add('platform-themed');
        if (document.body) {
            document.body.setAttribute('data-theme', t);
            document.body.setAttribute('data-theme-mode', m);
        }
        document.querySelectorAll('[data-rms-theme-toggle]').forEach(function (btn) {
            btn.setAttribute('aria-pressed', t === 'dark' ? 'true' : 'false');
            btn.setAttribute('data-theme-mode', m);
            btn.title = '当前：' + modeLabel(m) + '（点击切换为' + modeLabel(nextMode(m)) + '）';
            var label = btn.querySelector('[data-rms-theme-label]');
            if (label) label.textContent = modeLabel(m);
            var ico = btn.querySelector('[data-rms-theme-icon]');
            if (ico) ico.innerHTML = iconMarkup(m);
        });
        // 账号下拉内的三选一主题菜单
        document.querySelectorAll('[data-theme-menu] [data-theme-set]').forEach(function (item) {
            var on = item.getAttribute('data-theme-set') === m;
            item.classList.toggle('is-active', on);
            item.setAttribute('aria-checked', on ? 'true' : 'false');
            var check = item.querySelector('.ptn-theme-check');
            if (check) check.textContent = on ? '✓' : '';
        });
        try {
            window.dispatchEvent(new CustomEvent('platform-theme-change', { detail: { theme: t, mode: m } }));
        } catch (e) { /* ignore */ }
    }

    function saveTheme(mode) {
        try { localStorage.setItem(KEY, mode); } catch (e) { /* ignore */ }
    }

    function toggleTheme() {
        var next = nextMode(readMode());
        saveTheme(next);
        applyTheme(next);
    }

    // 跟随系统：系统主题变化时立即生效（仅 system 模式）
    if (media) {
        var onChange = function () {
            if (readMode() === 'system') applyTheme('system');
        };
        if (typeof media.addEventListener === 'function') media.addEventListener('change', onChange);
        else if (typeof media.addListener === 'function') media.addListener(onChange);
    }

    /** 三选一主题菜单（放进账号下拉，避免占用工具栏） */
    function themeMenuHtml() {
        return '<div class="ptn-menu-block" data-theme-menu="1">' +
            '<div class="ptn-menu-label">主题</div>' +
            MODES.map(function (m) {
                return '<button type="button" class="ptn-menu-item ptn-theme-item" role="menuitemradio" aria-checked="false" data-theme-set="' + m + '">' +
                    '<span>' + modeLabel(m) + '</span><span class="ptn-theme-check" aria-hidden="true"></span></button>';
            }).join('') +
            '<div class="ptn-menu-divider"></div></div>';
    }

    function bindThemeMenu(box, dropdown) {
        if (!box || box.getAttribute('data-theme-bound')) return;
        box.setAttribute('data-theme-bound', '1');
        box.addEventListener('click', function (e) {
            var btn = e.target.closest('[data-theme-set]');
            if (!btn) return;
            e.stopPropagation();
            var m = btn.getAttribute('data-theme-set');
            saveTheme(m);
            applyTheme(m);
            // 选完收起下拉，保持原有账号菜单交互
            if (dropdown && dropdown.classList && dropdown.classList.contains('hidden') === false) {
                dropdown.classList.add('hidden');
            }
        });
    }

    function ensureThemeMenu() {
        // 门户：<li class="dropdown-theme">
        var li = document.querySelector('.dropdown-theme');
        if (li) {
            if (!li.querySelector('[data-theme-menu]')) li.innerHTML = themeMenuHtml();
            bindThemeMenu(li.querySelector('[data-theme-menu]'), li.closest('.dropdown') || li.closest('ul'));
            return true;
        }
        // RMS：<div id="user-dropdown">
        var dd = document.getElementById('user-dropdown');
        if (dd) {
            var box = dd.querySelector('[data-theme-menu]');
            if (!box) {
                var holder = document.createElement('div');
                holder.innerHTML = themeMenuHtml();
                box = holder.firstChild;
                var logout = dd.querySelector('#logout-btn');
                if (logout) dd.insertBefore(box, logout);
                else dd.appendChild(box);
            }
            bindThemeMenu(box, dd);
            return true;
        }
        return false;
    }

    function ensureToggle() {
        // 优先把三选一主题菜单放进账号下拉（门户 / RMS 调度台 / 响应终端 / 展示页）
        if (ensureThemeMenu()) return;
        if (document.getElementById('rms-theme-toggle')) return;

        var btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'rms-theme-toggle';
        btn.className = 'rms-theme-toggle';
        btn.setAttribute('data-rms-theme-toggle', '1');
        btn.innerHTML = '<span class="rms-theme-toggle-ico" data-rms-theme-icon aria-hidden="true"></span><span data-rms-theme-label>主题</span>';
        btn.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            toggleTheme();
        });

        var slot = document.querySelector('[data-rms-theme-slot]');
        if (slot) {
            slot.appendChild(btn);
            return;
        }

        var userBtn = document.getElementById('username-btn');
        if (userBtn && userBtn.parentElement) {
            var wrap = document.createElement('div');
            wrap.className = 'rms-theme-toggle-wrap';
            wrap.setAttribute('data-rms-theme-slot', '1');
            wrap.appendChild(btn);
            userBtn.parentElement.insertBefore(wrap, userBtn);
            return;
        }

        document.body.appendChild(btn);
    }

    function boot() {
        // 先创建切换按钮再应用主题，保证首次加载时按钮标签/图标与已生效主题一致
        ensureToggle();
        applyTheme(readMode());
    }

    // 尽早应用，减少闪烁（HTML 头里也应有内联脚本）
    applyTheme(readMode());

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }

    window.PlatformTheme = {
        MODES: MODES,
        getMode: readMode,
        get: function () { return resolve(readMode()); },
        setMode: function (m) { saveTheme(m); applyTheme(m); },
        toggle: toggleTheme
    };
})();
