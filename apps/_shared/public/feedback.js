/**
 * 全系统统一反馈层
 * ------------------------------------------------------------
 * 一套出口同时管理：Toast、页面内提示、确认框、持续状态、通知中心。
 * 设计约束：
 * - 同一事件只产生一次用户反馈：Toast 按 key 去重并排队，最多同屏 3 条。
 * - 持续状态（断线、离线、SLA）走状态区，不重复弹 Toast；状态变化只在通知中心记一条。
 * - 确认框复用平台既有 UI.confirm（dialog 唯一实现），不新建第二套弹窗。
 * - 不依赖任何第三方库，不改变既有业务数据流。
 *
 * 用法：
 *   Feed.success('人员信息已保存');
 *   Feed.error('保存失败：' + msg, { key: 'person:12:save' });
 *   Feed.inline('#form-error', { type: 'error', message: '请填写事件地点' });
 *   if (!(await Feed.confirm({ title: '删除人员', message: '…', danger: true }))) return;
 *   Feed.status('realtime', { type: 'warning', message: '实时连接已断开，正在轮询' });
 *   Feed.notify({ key: 'sla:57:warn', level: 'warning', title: 'SLA 预告', message: '…', href: '/rms/event/detail/57' });
 */
(function () {
    'use strict';
    if (window.Feed && window.Feed.__ready) return;

    var MAX_TOASTS = 3;
    var TOAST_TIMEOUT = { success: 2600, info: 3200, warning: 4200, error: 5200 };
    var RECENT_SUPPRESS_MS = 1200;
    var NC_KEY = 'beian_feed_notifications_v1';
    var NC_MAX = 120;
    var LEVEL_TITLE = { success: '操作成功', info: '提示', warning: '注意', error: '操作失败' };
    var LEVELS = { success: 1, info: 1, warning: 1, error: 1 };

    var ICONS = {
        success: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
        info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/></svg>',
        warning: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 2 20h20L12 3Z"/><path d="M12 9v5"/><path d="M12 17h.01"/></svg>',
        error: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>'
    };

    function $(sel, root) { return (root || document).querySelector(sel); }

    function esc(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function normLevel(level) {
        var lv = String(level || 'info');
        if (lv === 'warn') lv = 'warning';
        if (lv === 'danger' || lv === 'failed') lv = 'error';
        if (lv === 'ok' || lv === 'done') lv = 'success';
        return LEVELS[lv] ? lv : 'info';
    }

    function relativeTime(ts) {
        var diff = Date.now() - Number(ts || 0);
        if (!isFinite(diff) || diff < 0) return '';
        var min = Math.floor(diff / 60000);
        if (min < 1) return '刚刚';
        if (min < 60) return min + ' 分钟前';
        var hour = Math.floor(min / 60);
        if (hour < 24) return hour + ' 小时前';
        var d = new Date(Number(ts));
        return (d.getMonth() + 1) + '/' + d.getDate() + ' ' +
            String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }

    /* ================= 容器 ================= */

    var root = null;
    var stack = null;
    var statusBar = null;
    var ncPanel = null;
    var ncListEl = null;
    var ncFiltersEl = null;
    var ncCountEl = null;
    var bellBtn = null;
    var bellBadge = null;
    var ncFilter = 'all';
    var ncCategory = 'all';

    function ensureRoot() {
        if (root && document.body && document.body.contains(root)) return root;
        root = document.createElement('div');
        root.id = 'feed-root';

        statusBar = document.createElement('div');
        statusBar.className = 'feed-status-bar';
        statusBar.setAttribute('role', 'status');
        statusBar.setAttribute('aria-live', 'polite');

        stack = document.createElement('div');
        stack.className = 'feed-toast-stack';
        stack.setAttribute('role', 'status');
        stack.setAttribute('aria-live', 'polite');

        root.appendChild(statusBar);
        root.appendChild(stack);
        document.body.appendChild(root);
        return root;
    }

    /* ================= Toast ================= */

    var activeToasts = {};  // key -> { el, timer }
    var toastQueue = [];
    var recentKeys = {};    // key -> timestamp
    var toastSeq = 0;

    function toastCount() { return Object.keys(activeToasts).length; }

    /** 小屏最多同屏 2 条，避免遮挡底部导航与主操作 */
    function maxToasts() {
        return (window.matchMedia && window.matchMedia('(max-width: 640px)').matches) ? 2 : MAX_TOASTS;
    }

    function buildToast(key, text, level, opts) {
        var el = document.createElement('div');
        el.className = 'feed-toast is-' + level;
        el.setAttribute('data-feed-toast', key);
        el.setAttribute('role', level === 'error' ? 'alert' : 'status');

        var html = '<span class="feed-toast__icon">' + ICONS[level] + '</span><div class="feed-toast__body">';
        if (opts.title) html += '<div class="feed-toast__title">' + esc(opts.title) + '</div>';
        html += '<div class="feed-toast__msg"></div></div>';
        if (opts.action && opts.action.label) {
            html += '<button type="button" class="feed-toast__action">' + esc(opts.action.label) + '</button>';
        }
        if (opts.closable !== false) {
            html += '<button type="button" class="feed-toast__close" aria-label="关闭提示">×</button>';
        }
        el.innerHTML = html;
        el.querySelector('.feed-toast__msg').textContent = text;

        var actionBtn = el.querySelector('.feed-toast__action');
        if (actionBtn) {
            actionBtn.addEventListener('click', function () {
                closeToast(key);
                try { opts.action.run(); } catch (e) { console.error(e); }
            });
        }
        var closeBtn = el.querySelector('.feed-toast__close');
        if (closeBtn) closeBtn.addEventListener('click', function () { closeToast(key); });
        return el;
    }

    function scheduleToast(key, level, opts) {
        var rec = activeToasts[key];
        if (!rec) return;
        clearTimeout(rec.timer);
        var ms = opts.timeout == null ? TOAST_TIMEOUT[level] : Number(opts.timeout);
        if (!isFinite(ms) || ms <= 0) return; // <=0 表示常驻，需用户关闭
        rec.timer = setTimeout(function () { closeToast(key); }, ms);
    }

    function showToast(key, text, level, opts) {
        ensureRoot();
        var el = buildToast(key, text, level, opts);
        stack.appendChild(el);
        activeToasts[key] = { el: el, timer: null, opts: opts };
        scheduleToast(key, level, opts);
    }

    function updateToast(key, text, level, opts) {
        var rec = activeToasts[key];
        if (!rec) return;
        var msgEl = rec.el.querySelector('.feed-toast__msg');
        if (msgEl) msgEl.textContent = text;
        rec.el.className = 'feed-toast is-' + level;
        rec.opts = opts;
        scheduleToast(key, level, opts);
        // 同 key 再次触发：轻微强调，但不新增第二条
        rec.el.style.animation = 'none';
        void rec.el.offsetWidth;
        rec.el.style.animation = '';
    }

    function closeToast(key) {
        var rec = activeToasts[key];
        if (!rec) return;
        clearTimeout(rec.timer);
        delete activeToasts[key];
        recentKeys[key] = Date.now();
        // 去重表只保留近 30 秒的记录，避免长时间运行后无限增长
        Object.keys(recentKeys).forEach(function (k) {
            if (Date.now() - recentKeys[k] > 30000) delete recentKeys[k];
        });
        var el = rec.el;
        el.classList.add('is-leaving');
        setTimeout(function () {
            if (el.parentNode) el.parentNode.removeChild(el);
            drainQueue();
        }, 150);
    }

    function drainQueue() {
        while (toastQueue.length && toastCount() < maxToasts()) {
            var next = toastQueue.shift();
            showToast(next.key, next.text, next.level, next.opts);
        }
    }

    /**
     * 轻量全局反馈。
     * opts: { type, title, key, timeout, action:{label, run}, closable }
     */
    function toast(message, opts) {
        var o = typeof opts === 'string' ? { type: opts } : (opts || {});
        var text = String(message == null ? '' : message).trim();
        if (!text) return null;
        var level = normLevel(o.type);
        var key = String(o.key || (level + '|' + text));

        ensureRoot();
        if (activeToasts[key]) {
            updateToast(key, text, level, o);
            return key;
        }
        var last = recentKeys[key];
        if (last && Date.now() - last < RECENT_SUPPRESS_MS) return key;
        if (toastCount() >= maxToasts()) {
            // 队列内同 key 只保留最新一条
            toastQueue = toastQueue.filter(function (item) { return item.key !== key; });
            toastQueue.push({ key: key, text: text, level: level, opts: o });
            return key;
        }
        showToast(key, text, level, o);
        return key;
    }

    /* ================= 页面内提示 ================= */

    function resolveTarget(target) {
        if (!target) return null;
        if (typeof target === 'string') return $(target);
        return target.nodeType === 1 ? target : null;
    }

    function inlineKeySelector(key) {
        return '[data-feed-inline="' + String(key).replace(/"/g, '\\"') + '"]';
    }

    /**
     * 在当前页面局部位置显示提示（不升级为全局弹窗）。
     * opts: { type, title, message, key, closable }
     */
    function inline(target, opts) {
        var host = resolveTarget(target);
        if (!host) return null;
        var o = opts || {};
        var level = normLevel(o.type);
        var key = String(o.key || 'default');
        var prev = host.querySelector(inlineKeySelector(key));
        if (prev) prev.parentNode.removeChild(prev);

        var el = document.createElement('div');
        el.className = 'feed-inline is-' + level;
        el.setAttribute('data-feed-inline', key);
        el.setAttribute('role', level === 'error' ? 'alert' : 'status');
        el.innerHTML = '<span class="feed-inline__icon">' + ICONS[level] + '</span>' +
            '<div class="feed-inline__body">' +
            (o.title ? '<div class="feed-inline__title">' + esc(o.title) + '</div>' : '') +
            '<div class="feed-inline__msg"></div></div>' +
            (o.closable === false ? '' : '<button type="button" class="feed-toast__close" aria-label="关闭提示">×</button>');
        el.querySelector('.feed-inline__msg').textContent = String(o.message == null ? '' : o.message);
        var closeBtn = el.querySelector('.feed-toast__close');
        if (closeBtn) closeBtn.addEventListener('click', function () { el.parentNode && el.parentNode.removeChild(el); });

        host.insertBefore(el, host.firstChild);
        return el;
    }

    function clearInline(target, key) {
        var host = resolveTarget(target);
        if (!host) return;
        var list = host.querySelectorAll(key ? inlineKeySelector(key) : '[data-feed-inline]');
        Array.prototype.forEach.call(list, function (el) { el.parentNode && el.parentNode.removeChild(el); });
    }

    /* ================= 确认框（复用 UI 对话唯一实现） ================= */

    function confirmDialog(opts) {
        var o = typeof opts === 'string' ? { message: opts } : (opts || {});
        if (window.UI && typeof window.UI.confirm === 'function') return window.UI.confirm(o);
        return Promise.resolve(window.confirm(o.message || '请确认'));
    }

    function confirmDanger(title, message, confirmText) {
        return confirmDialog({ title: title, message: message, danger: true, confirmText: confirmText || '确定' });
    }

    /* ================= 持续状态 ================= */

    var statuses = {};

    function renderStatus() {
        ensureRoot();
        statusBar.innerHTML = '';
        Object.keys(statuses).forEach(function (key) {
            var st = statuses[key];
            var el = document.createElement('div');
            el.className = 'feed-status is-' + st.type;
            el.setAttribute('data-feed-status', key);
            el.innerHTML = '<span class="feed-status__dot" aria-hidden="true"></span>' +
                '<span class="feed-status__text"></span>';
            el.querySelector('.feed-status__text').textContent = st.message;
            if (st.action && st.action.label) {
                var btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'feed-status__link';
                btn.textContent = st.action.label;
                btn.addEventListener('click', function () {
                    try { st.action.run(); } catch (e) { console.error(e); }
                });
                el.appendChild(btn);
            }
            statusBar.appendChild(el);
        });
    }

    /**
     * 持续问题用状态区，不反复弹窗。
     * opts: { type, message, action, notify, title }；传 null 表示解除。
     */
    function status(key, opts) {
        var k = String(key || 'default');
        if (opts == null || opts === false) {
            if (!statuses[k]) return;
            delete statuses[k];
            renderStatus();
            return;
        }
        var o = typeof opts === 'string' ? { message: opts } : (opts || {});
        var prev = statuses[k];
        var level = normLevel(o.type);
        var message = String(o.message == null ? '' : o.message);
        if (prev && prev.type === level && prev.message === message) {
            prev.action = o.action || prev.action;
            return;
        }
        statuses[k] = { type: level, message: message, action: o.action || null };
        renderStatus();
        if (o.notify !== false) {
            notify({
                key: 'status:' + k + ':' + level,
                level: level,
                category: o.category || '系统状态',
                title: o.title || (level === 'error' ? '连接异常' : level === 'warning' ? '状态提醒' : '状态恢复'),
                message: message
            });
        }
    }

    function clearStatus(key) { status(key, null); }

    /* ================= 通知中心 ================= */
    /*
     * 数据源：服务端 user_notifications（按接收人存，已读状态在服务端）。
     * - 只在「新到达」时弹 Toast；历史未读加载不弹，已读不再弹。
     * - 本地条目（SLA 预告、连接状态等）只做补充，仍存 localStorage。
     */

    var NOTIFY_API = '/rms/api/notifications';
    var serverItems = [];
    var serverUnread = 0;
    var localItems = [];
    var items = [];
    var runtimeActions = {};
    var notifySocket = null;
    var refreshTimer = null;
    var lastRefreshAt = 0;

    function requestJson(url, opts) {
        var init = Object.assign({
            credentials: 'same-origin',
            headers: { 'Accept': 'application/json' }
        }, opts || {});
        if (init.body) init.headers['Content-Type'] = 'application/json';
        return fetch(url, init).then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
        });
    }

    function normServerItem(n) {
        if (!n || n.id == null) return null;
        var ts = Date.parse(n.at || '');
        return {
            id: Number(n.id),
            key: 'srv:' + Number(n.id),
            server: true,
            kind: String(n.kind || ''),
            level: normLevel(n.level),
            category: String(n.category || ''),
            categoryLabel: String(n.categoryLabel || ''),
            title: String(n.title || '通知'),
            message: String(n.message || ''),
            ts: isFinite(ts) ? ts : Date.now(),
            read: !!n.read,
            href: n.href || '',
            actionLabel: '',
            count: 1
        };
    }

    function loadLocalItems() {
        try {
            var raw = localStorage.getItem(NC_KEY);
            var arr = raw ? JSON.parse(raw) : [];
            var before = Array.isArray(arr) ? arr.length : 0;
            // 旧版调度台把"实时连接断开/恢复"写进通知中心，已废弃，读取时直接清掉
            localItems = Array.isArray(arr) ? arr.filter(function (it) {
                if (!it || !it.key) return false;
                if (String(it.key).indexOf('realtime') === 0) return false;
                return !/实时连接/.test(String(it.title || ''));
            }) : [];
            if (localItems.length !== before) persistLocalItems();
        } catch (e) { localItems = []; }
        localItems.forEach(function (it) {
            it.server = false;
            it.level = normLevel(it.level);
            it.ts = Number(it.ts) || 0;
            it.count = Number(it.count) || 1;
        });
    }

    function persistLocalItems() {
        try { localStorage.setItem(NC_KEY, JSON.stringify(localItems.slice(0, NC_MAX))); } catch (e) { /* 隐私模式忽略 */ }
    }

    function mergeItems() {
        items = serverItems.concat(localItems)
            .sort(function (a, b) { return b.ts - a.ts; })
            .slice(0, NC_MAX);
    }

    /** 拉取服务端通知；未登录 / 网络异常时保持现状，不打断页面 */
    function refresh() {
        lastRefreshAt = Date.now();
        return requestJson(NOTIFY_API).then(function (data) {
            if (!data || !data.success) return;
            serverItems = (Array.isArray(data.items) ? data.items : []).map(normServerItem).filter(Boolean);
            serverUnread = Number(data.unread) || 0;
            mergeItems();
            renderBadge();
            renderPanel();
        }).catch(function () { /* ignore */ });
    }

    function markServerRead(ids) {
        var list = (ids || []).filter(function (id) { return Number(id) > 0; });
        if (!list.length) return;
        requestJson(NOTIFY_API + '/read', {
            method: 'POST',
            body: JSON.stringify({ ids: list })
        }).then(function (data) {
            if (data && data.success) { serverUnread = Number(data.unread) || 0; renderBadge(); }
        }).catch(function () { /* ignore */ });
    }

    function markItemRead(it) {
        if (!it || it.read) return;
        it.read = true;
        if (it.server) {
            serverUnread = Math.max(0, serverUnread - 1);
            markServerRead([it.id]);
        } else {
            persistLocalItems();
        }
        renderBadge();
        renderPanel();
    }

    /** 本地补充通知（SLA、连接状态等）：不进服务端表 */
    function notify(item) {
        var o = item || {};
        if (!o.title && !o.message) return null;
        var level = normLevel(o.level || o.type);
        var key = String(o.key || (level + '|' + (o.title || '') + '|' + (o.message || '')));
        var now = Date.now();
        var found = null;
        for (var i = 0; i < localItems.length; i++) {
            if (localItems[i].key === key) { found = localItems[i]; break; }
        }
        if (found) {
            found.level = level;
            found.title = o.title || found.title;
            found.message = o.message || found.message;
            found.category = o.category || found.category;
            found.ts = now;
            found.read = false;
            found.count = (Number(found.count) || 1) + 1;
            if (o.href) found.href = o.href;
            if (o.action) found.actionLabel = o.action.label || found.actionLabel;
            localItems.splice(localItems.indexOf(found), 1);
            localItems.unshift(found);
        } else {
            localItems.unshift({
                id: 'n' + now + Math.random().toString(36).slice(2, 7),
                key: key,
                server: false,
                level: level,
                title: String(o.title || ''),
                message: String(o.message || ''),
                category: String(o.category || ''),
                ts: now,
                read: false,
                count: 1,
                href: o.href || '',
                actionLabel: o.action && o.action.label ? o.action.label : ''
            });
        }
        if (o.action && typeof o.action.run === 'function') runtimeActions[key] = o.action.run;
        localItems = localItems.slice(0, NC_MAX);
        persistLocalItems();
        mergeItems();
        renderBadge();
        renderPanel();
        return key;
    }

    function unreadCount() {
        var localUnread = localItems.filter(function (it) { return !it.read; }).length;
        return serverUnread + localUnread;
    }

    function markAllRead() {
        serverUnread = 0;
        serverItems.forEach(function (it) { it.read = true; });
        localItems.forEach(function (it) { it.read = true; });
        persistLocalItems();
        requestJson(NOTIFY_API + '/read-all', {
            method: 'POST',
            body: JSON.stringify({})
        }).catch(function () { /* ignore */ });
        renderBadge();
        renderPanel();
    }

    /** 清空本地补充条目；服务端通知按保留策略自动过期 */
    function clearAll() {
        localItems = [];
        runtimeActions = {};
        persistLocalItems();
        mergeItems();
        renderBadge();
        renderPanel();
    }

    function followItem(it) {
        if (!it) return;
        markItemRead(it);
        closeCenter();
        var run = runtimeActions[it.key];
        if (typeof run === 'function') {
            try { run(); } catch (e) { console.error(e); }
            return;
        }
        if (it.href) window.location.href = it.href;
    }

    function renderBadge() {
        if (!bellBadge) return;
        var n = unreadCount();
        bellBadge.textContent = n > 99 ? '99+' : String(n);
        bellBadge.hidden = n <= 0;
        if (bellBtn) bellBtn.setAttribute('aria-label', n > 0 ? ('通知中心，' + n + ' 条未读') : '通知中心');
    }

    function renderPanel() {
        if (!ncPanel || ncPanel.hidden) return;
        if (ncCountEl) ncCountEl.textContent = unreadCount() + ' 条未读 / 共 ' + items.length + ' 条';

        if (ncFiltersEl) {
            var unreadTotal = items.filter(function (it) { return !it.read; }).length;
            // 已读 / 未读分开放：全部、未读、已读三个按钮各自独立筛选
            var segs = [
                { key: 'all', label: '全部', n: items.length },
                { key: 'unread', label: '未读', n: unreadTotal },
                { key: 'read', label: '已读', n: items.length - unreadTotal }
            ];
            var cats = [];
            items.forEach(function (it) {
                var label = String(it.categoryLabel || '');
                if (label && cats.indexOf(label) === -1) cats.push(label);
            });
            if (ncCategory !== 'all' && cats.indexOf(ncCategory) === -1) ncCategory = 'all';
            ncFiltersEl.innerHTML = '<div class="feed-nc__seg">' + segs.map(function (seg) {
                return '<button type="button" class="feed-nc__seg-btn' + (ncFilter === seg.key ? ' is-active' : '') +
                    '" data-feed-nc-seg="' + seg.key + '">' + esc(seg.label) +
                    '<span class="feed-nc__seg-n">' + seg.n + '</span></button>';
            }).join('') + '</div>'
                + (cats.length > 1 || (cats.length === 1 && cats[0] !== '系统通知') ? '<div class="feed-nc__seg feed-nc__seg--wrap">'
                    + '<button type="button" class="feed-nc__seg-btn' + (ncCategory === 'all' ? ' is-active' : '') +
                    '" data-feed-nc-cat="all">全部</button>'
                    + cats.map(function (label) {
                        return '<button type="button" class="feed-nc__seg-btn' + (ncCategory === label ? ' is-active' : '') +
                            '" data-feed-nc-cat="' + esc(label) + '">' + esc(label) + '</button>';
                    }).join('') + '</div>' : '');
            Array.prototype.forEach.call(ncFiltersEl.querySelectorAll('[data-feed-nc-seg]'), function (btn) {
                btn.addEventListener('click', function () {
                    ncFilter = btn.getAttribute('data-feed-nc-seg') || 'all';
                    renderPanel();
                });
            });
            Array.prototype.forEach.call(ncFiltersEl.querySelectorAll('[data-feed-nc-cat]'), function (btn) {
                btn.addEventListener('click', function () {
                    ncCategory = btn.getAttribute('data-feed-nc-cat') || 'all';
                    renderPanel();
                });
            });
        }

        var list = items.filter(function (it) {
            if (ncFilter === 'unread' && it.read) return false;
            if (ncFilter === 'read' && !it.read) return false;
            if (ncCategory !== 'all' && String(it.categoryLabel || '') !== ncCategory) return false;
            return true;
        });
        if (!list.length) {
            var emptyText = ncFilter === 'unread' ? '没有未读通知'
                : (ncFilter === 'read' ? '还没有已读通知' : '暂无通知');
            ncListEl.innerHTML = '<div class="feed-nc__empty">' + emptyText + '</div>';
            return;
        }
        ncListEl.innerHTML = '';
        list.forEach(function (it) {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'feed-nc__item is-' + normLevel(it.level) + (it.read ? ' is-read' : ' is-unread');
            btn.innerHTML = '<span class="feed-nc__dot" aria-hidden="true"></span><span class="feed-nc__main">' +
                '<span class="feed-nc__line"><span class="feed-nc__item-title"></span>' +
                '<span class="feed-nc__time"></span></span>' +
                '<span class="feed-nc__item-msg"></span>' +
                '<span class="feed-nc__item-meta"></span></span>';
            btn.querySelector('.feed-nc__item-title').textContent = it.title || '通知';
            btn.querySelector('.feed-nc__time').textContent = relativeTime(it.ts);
            btn.querySelector('.feed-nc__item-msg').textContent = it.message || '';
            var meta = [];
            if (it.categoryLabel) meta.push('<span class="feed-nc__tag">' + esc(it.categoryLabel) + '</span>');
            if (it.category) meta.push('<span class="feed-nc__tag">' + esc(it.category) + '</span>');
            if (Number(it.count) > 1) meta.push('<span>×' + Number(it.count) + '</span>');
            if (it.href || it.actionLabel) meta.push('<span>' + esc(it.actionLabel || '查看') + '</span>');
            btn.querySelector('.feed-nc__item-meta').innerHTML = meta.join('');
            btn.addEventListener('click', function () { followItem(it); });
            ncListEl.appendChild(btn);
        });
    }

    /** 新到达通知：紧急呼救常驻不自动消失，其余按等级自动收起 */
    function arrivalToast(it, opts) {
        var o = opts || {};
        var isEmergency = it.kind === 'emergency';
        toast(it.message || it.title, {
            type: it.level,
            title: it.title,
            key: 'arrive:' + it.key,
            timeout: isEmergency ? 0 : undefined,
            closable: true,
            action: it.href ? {
                label: '查看',
                run: function () {
                    markItemRead(it);
                    window.location.href = it.href;
                }
            } : null
        });
    }

    /**
     * 绑定模块 Socket：只对服务端新插入的通知弹提醒（历史已读/未读不弹）。
     * opts: { suppressKinds: ['event'], timeout }
     */
    function bindSocket(socket, opts) {
        if (!socket || typeof socket.on !== 'function' || socket.__feedBound) return;
        socket.__feedBound = true;
        notifySocket = socket;
        var o = opts || {};
        var suppressed = {};
        (o.suppressKinds || []).forEach(function (k) { suppressed[String(k)] = 1; });
        socket.on('notification', function (payload) {
            var it = normServerItem(payload);
            if (!it) return;
            var exists = serverItems.some(function (x) { return x.id === it.id; });
            if (exists) return;
            serverItems.unshift(it);
            serverUnread += 1;
            mergeItems();
            renderBadge();
            renderPanel();
            if (!suppressed[it.kind]) arrivalToast(it, o);
        });
        socket.on('notification_unread', function (payload) {
            var n = parseInt(payload && payload.unread, 10);
            if (isFinite(n) && n >= 0) {
                serverUnread = n;
                renderBadge();
                renderPanel();
            }
        });
        socket.on('connect', function () { refresh(); });
        refresh();
    }

    function startRefreshLoop() {
        if (refreshTimer) return;
        refreshTimer = setInterval(function () {
            if (document.hidden) return;
            refresh();
        }, 60000);
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden && Date.now() - lastRefreshAt > 20000) refresh();
        });
        window.addEventListener('focus', function () {
            if (Date.now() - lastRefreshAt > 20000) refresh();
        });
    }

    function ensurePanel() {
        if (ncPanel) return ncPanel;
        ensureRoot();
        ncPanel = document.createElement('div');
        ncPanel.className = 'feed-nc';
        ncPanel.setAttribute('role', 'dialog');
        ncPanel.setAttribute('aria-label', '通知中心');
        ncPanel.hidden = true;
        ncPanel.innerHTML = '<div class="feed-nc__hd">' +
            '<span class="feed-nc__title">通知中心</span>' +
            '<span class="feed-nc__count" id="feed-nc-count"></span>' +
            '<span class="feed-nc__hd-actions">' +
            '<button type="button" class="feed-nc__mini" data-feed-nc-readall>全部已读</button>' +
            '<button type="button" class="feed-nc__mini" data-feed-nc-close aria-label="关闭通知中心">×</button>' +
            '</span></div>' +
            '<div class="feed-nc__filters" id="feed-nc-filters"></div>' +
            '<div class="feed-nc__list" id="feed-nc-list"></div>';
        root.appendChild(ncPanel);
        ncCountEl = $('#feed-nc-count', ncPanel);
        ncFiltersEl = $('#feed-nc-filters', ncPanel);
        ncListEl = $('#feed-nc-list', ncPanel);
        ncPanel.querySelector('[data-feed-nc-close]').addEventListener('click', closeCenter);
        ncPanel.querySelector('[data-feed-nc-readall]').addEventListener('click', markAllRead);
        return ncPanel;
    }

    function openCenter() {
        ensurePanel();
        ncPanel.hidden = false;
        renderPanel();
        if (bellBtn) bellBtn.setAttribute('aria-expanded', 'true');
    }

    function closeCenter() {
        if (ncPanel) ncPanel.hidden = true;
        if (bellBtn) bellBtn.setAttribute('aria-expanded', 'false');
    }

    function toggleCenter() {
        ensurePanel();
        if (ncPanel.hidden) openCenter(); else closeCenter();
    }

    function mountBell(host) {
        var target = resolveTarget(host) || document.querySelector('[data-feed-bell]');
        if (!target || bellBtn) return bellBtn;
        ensureRoot();
        bellBtn = document.createElement('button');
        bellBtn.type = 'button';
        bellBtn.className = 'feed-bell';
        bellBtn.setAttribute('data-feed-bell-btn', '1');
        bellBtn.setAttribute('aria-haspopup', 'dialog');
        bellBtn.setAttribute('aria-expanded', 'false');
        bellBtn.setAttribute('aria-label', '通知中心');
        bellBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M18 8a6 6 0 1 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>' +
            '<span class="feed-bell__badge" hidden></span>';
        bellBadge = bellBtn.querySelector('.feed-bell__badge');
        bellBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            toggleCenter();
        });
        target.appendChild(bellBtn);
        renderBadge();
        return bellBtn;
    }

    /* ================= 全局错误兜底 ================= */

    function messageOf(err) {
        if (!err) return '';
        if (typeof err === 'string') return err;
        return String(err.message || err.reason || '');
    }

    function reportError(message, key) {
        var msg = String(message || '').trim();
        if (!msg) return;
        toast(msg, { type: 'error', key: key || ('exception|' + msg), title: '发生错误', timeout: 6000 });
    }

    window.addEventListener('error', function (e) {
        // 跨域脚本只报 Script error.，无法定位，避免噪声
        var msg = e && e.message ? String(e.message) : '';
        if (!msg || msg === 'Script error.') return;
        reportError('页面异常：' + msg, 'exception|' + msg);
    });

    window.addEventListener('unhandledrejection', function (e) {
        var reason = e && e.reason;
        if (!reason) return;
        var msg = messageOf(reason);
        if (!msg || /abort|AbortError|cancell?ed/i.test(msg)) return;
        reportError('请求失败：' + msg, 'rejection|' + msg);
    });

    /* ================= data-feed-confirm 统一确认 ================= */

    function parseAttrs(el, prefix, fallback) {
        var v = el.getAttribute(prefix);
        return v == null ? fallback : v;
    }

    document.addEventListener('click', function (e) {
        var el = e.target && e.target.closest ? e.target.closest('[data-feed-confirm]') : null;
        if (!el || el.__feedConfirmed) return;
        if (el.tagName === 'FORM') return; // 表单走 submit
        e.preventDefault();
        e.stopPropagation();
        var message = el.getAttribute('data-feed-confirm') || '确定执行该操作？';
        confirmDialog({
            title: parseAttrs(el, 'data-feed-confirm-title', '请确认'),
            message: message,
            danger: parseAttrs(el, 'data-feed-confirm-danger', '1') !== '0',
            confirmText: parseAttrs(el, 'data-feed-confirm-ok', '确定')
        }).then(function (ok) {
            if (!ok) return;
            el.__feedConfirmed = true;
            if (el.tagName === 'A' && el.getAttribute('href')) {
                window.location.href = el.getAttribute('href');
                return;
            }
            el.click();
        });
    }, true);

    document.addEventListener('submit', function (e) {
        var form = e.target;
        if (!form || !form.getAttribute || !form.hasAttribute('data-feed-confirm')) return;
        if (form.__feedConfirmed) return;
        e.preventDefault();
        // requestSubmit() 不带 submitter 时不会提交按钮的 name/value，
        // 会让后端依赖 unit_delete / branch_delete 等字段的操作失效。
        var submitter = e.submitter || null;
        var message = form.getAttribute('data-feed-confirm') || '确定提交？';
        confirmDialog({
            title: parseAttrs(form, 'data-feed-confirm-title', '请确认'),
            message: message,
            danger: parseAttrs(form, 'data-feed-confirm-danger', '1') !== '0',
            confirmText: parseAttrs(form, 'data-feed-confirm-ok', '确定')
        }).then(function (ok) {
            if (!ok) return;
            form.__feedConfirmed = true;
            if (typeof form.requestSubmit === 'function') {
                if (submitter && submitter.name) form.requestSubmit(submitter);
                else form.requestSubmit();
                return;
            }
            if (submitter && submitter.name) {
                var hidden = document.createElement('input');
                hidden.type = 'hidden';
                hidden.name = submitter.name;
                hidden.value = submitter.value;
                form.appendChild(hidden);
            }
            form.submit();
        });
    }, true);

    /* ================= 启动 ================= */

    function boot() {
        loadLocalItems();
        mergeItems();
        ensureRoot();
        var host = document.querySelector('[data-feed-bell]');
        if (!host) host = document.querySelector('body.dispatch-console .rg-topbar-actions');
        function connect(el) {
            mountBell(el);
            startRefreshLoop();
            refresh();
        }
        if (host) connect(host);
        else if (window.MutationObserver) {
            var ob = new MutationObserver(function () {
                var el = document.querySelector('[data-feed-bell]');
                if (!el) return;
                ob.disconnect();
                connect(el);
            });
            ob.observe(document.body, { childList: true, subtree: true });
        }
        renderBadge();
        document.addEventListener('click', function (e) {
            if (!ncPanel || ncPanel.hidden) return;
            // 点击筛选项会立即重渲染面板，原按钮已脱离文档；此时不应判定为“点了外部”而收起
            if (!e.target || e.target.isConnected === false) return;
            if (ncPanel.contains(e.target)) return;
            if (bellBtn && bellBtn.contains(e.target)) return;
            closeCenter();
        });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') closeCenter();
        });
    }

    window.Feed = {
        __ready: true,
        toast: toast,
        success: function (message, opts) { return toast(message, Object.assign({}, opts, { type: 'success' })); },
        info: function (message, opts) { return toast(message, Object.assign({}, opts, { type: 'info' })); },
        warn: function (message, opts) { return toast(message, Object.assign({}, opts, { type: 'warning' })); },
        warning: function (message, opts) { return toast(message, Object.assign({}, opts, { type: 'warning' })); },
        error: function (message, opts) { return toast(message, Object.assign({}, opts, { type: 'error' })); },
        dismiss: closeToast,
        inline: inline,
        clearInline: clearInline,
        confirm: confirmDialog,
        confirmDanger: confirmDanger,
        status: status,
        clearStatus: clearStatus,
        notify: notify,
        refreshNotifications: refresh,
        bindSocket: bindSocket,
        openCenter: openCenter,
        closeCenter: closeCenter,
        markAllRead: markAllRead,
        clearAll: clearAll,
        mountBell: mountBell,
        unreadCount: unreadCount
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
