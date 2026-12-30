/**
 * 调度控制台外壳（Resgrid Dispatch Console 结构）
 * - 统计条：进行中呼叫 / 待命人员 / 在线人员
 * - 左栏：进行中呼叫、单位（队伍 + 定位设备）
 * - 中栏：地图
 * - 右栏：人员、已完成呼叫（由 admin.js 渲染）
 * - 设备详情统一跳转设备详情整页；地图全屏（同一页面切换）
 *
 * 数据来源：DispatchMap.onData 只读快照、/rtls 既有接口、admin.js 发布的 RmsRoster。
 */
(function () {
    'use strict';

    var devices = [];
    var roster = [];
    var activity = [];
    var activitySeq = 0;
    // null | { eventId } | { userId, eventIds }
    var activityFilter = null;
    var offlineSeen = null;

    function $(id) { return document.getElementById(id); }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function secondText(ms) {
        var t = Number(ms);
        if (!isFinite(t) || t <= 0) return '';
        var d = new Date(t);
        return String(d.getHours()).padStart(2, '0') + ':' +
            String(d.getMinutes()).padStart(2, '0') + ':' +
            String(d.getSeconds()).padStart(2, '0');
    }

    function deviceName(dev) {
        return (dev && (dev.nickname || dev.device_id)) || '未命名设备';
    }

    /* ---------------- 单位 / 队伍 ---------------- */

    function buildTeams(rows) {
        var map = {};
        (rows || []).forEach(function (row) {
            if (!row) return;
            var name = String(row.agency || '').trim() || '未分配单位';
            if (!map[name]) {
                map[name] = { name: name, total: 0, available: 0, responding: 0, offline: 0 };
            }
            var team = map[name];
            team.total += 1;
            if (row.status === 1) team.available += 1;
            else if (row.status === 3 || row.status === 4 || row.status === 5) team.responding += 1;
            else team.offline += 1;
        });
        return Object.keys(map).map(function (key) { return map[key]; })
            .sort(function (a, b) {
                if (a.name === '未分区') return 1;
                if (b.name === '未分区') return -1;
                if (b.total !== a.total) return b.total - a.total;
                return a.name.localeCompare(b.name, 'zh-Hans-CN');
            });
    }

    function teamRowHtml(team) {
        var statusCls = team.available > 0 ? 'is-available' : (team.responding > 0 ? 'is-responding' : 'is-unavailable');
        var label = team.available > 0 ? '可用' : (team.responding > 0 ? '出动中' : '不可用');
        var bits = [team.total + ' 人'];
        if (team.available) bits.push('待命 ' + team.available);
        if (team.responding) bits.push('响应 ' + team.responding);
        if (team.offline) bits.push('离线 ' + team.offline);
        return '<div class="rg-unit is-unit" data-team="' + escapeHtml(team.name) + '" role="button" tabindex="0" title="查看该单位的单位成员">' +
            '<span class="rg-unit-icon" aria-hidden="true">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9.5" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg></span>' +
            '<div class="rg-unit-main">' +
            '<div class="rg-unit-name">' + escapeHtml(team.name) + '</div>' +
            '<div class="rg-unit-sub">' + escapeHtml(bits.join(' ')) + '</div>' +
            '</div>' +
            '<div class="rg-unit-right">' +
            '<span class="rg-unit-status ' + statusCls + '"><i aria-hidden="true"></i>' + label + '</span>' +
            '</div>' +
            '</div>';
    }

    function renderUnits() {
        var q = String(($('device-search') && $('device-search').value) || '').trim().toLowerCase();
        var teams = buildTeams(roster).filter(function (team) {
            if (!q) return true;
            return team.name.toLowerCase().indexOf(q) !== -1;
        });
        var teamBox = $('rg-teams-list');
        if (teamBox) {
            teamBox.innerHTML = teams.length
                ? teams.map(teamRowHtml).join('')
                : '<div class="rg-empty">' + (q ? '没有匹配的单位' : '还没有单位，给人员档案填上所属单位后会出现在这里') + '</div>';
        }
        var teamCount = $('units-team-count');
        if (teamCount) teamCount.textContent = String(teams.length);
        var totalEl = $('units-count');
        if (totalEl) totalEl.textContent = String(teams.length);
    }

    function findDevice(id) {
        var target = String(id);
        for (var i = 0; i < devices.length; i += 1) {
            if (devices[i] && String(devices[i].device_id) === target) return devices[i];
        }
        return null;
    }

    /* ---------------- 设备详情（整页跳转） ---------------- */

    function openDevice(id) {
        if (!id) return;
        var from = location.pathname + location.search;
        location.href = '/device/devices/detail/' + encodeURIComponent(id) + '?from=' + encodeURIComponent(from);
    }

    /* ---------------- 实时动态 ---------------- */

    function trimActivity() {
        if (activity.length > 80) activity.length = 80;
    }

    /** 同一人 60 秒内的连续状态动态只保留最新一条（列表已按时间倒序） */
    function collapseStatusActivity() {
        var lastByUser = {};
        activity = activity.filter(function (item) {
            if (item.kind !== 'status' || !item.userId) return true;
            var key = String(item.userId);
            var prev = lastByUser[key];
            if (prev && prev.ts >= item.ts && (prev.ts - item.ts) <= 60000) return false;
            lastByUser[key] = item;
            return true;
        });
    }

    function normalizeActivityItem(raw) {
        if (!raw) return null;
        var at = raw.at ? Date.parse(raw.at) : Number(raw.ts);
        if (!isFinite(at) || at <= 0) at = Date.now();
        return {
            id: String(raw.id || ('x' + at + '-' + Math.random().toString(36).slice(2, 8))),
            kind: String(raw.kind || 'system'),
            text: String(raw.text || ''),
            ts: at,
            eventId: raw.eventId != null ? Number(raw.eventId) : null,
            userId: raw.userId != null ? Number(raw.userId) : null
        };
    }

    function pushActivity(kind, text) {
        if (kind && typeof kind === 'object') { mergeActivity([kind]); return; }
        if (!text) return;
        activity.unshift({
            id: 'l' + (++activitySeq),
            kind: kind || 'system',
            text: text,
            ts: Date.now(),
            eventId: null,
            userId: null
        });
        trimActivity();
        renderActivity();
    }

    /** 合并服务端推送的动态（按 id 去重，时间倒序，可选按过滤条件刷新） */
    function mergeActivity(items) {
        var list = Array.isArray(items) ? items : [];
        if (!list.length) return;
        var seen = {};
        activity.forEach(function (a) { seen[a.id] = true; });
        var added = false;
        list.forEach(function (raw) {
            var item = normalizeActivityItem(raw);
            if (!item || seen[item.id]) return;
            seen[item.id] = true;
            activity.push(item);
            added = true;
        });
        if (!added) return;
        activity.sort(function (a, b) { return b.ts - a.ts; });
        collapseStatusActivity();
        trimActivity();
        renderActivity();
    }

    function activityVisible(item) {
        if (!activityFilter) return true;
        if (activityFilter.eventId != null) {
            return item.eventId != null && Number(item.eventId) === Number(activityFilter.eventId);
        }
        if (activityFilter.userId != null) {
            if (item.userId != null && Number(item.userId) === Number(activityFilter.userId)) return true;
            var ids = activityFilter.eventIds || [];
            var lifecycle = item.kind === 'event' || item.kind === 'complete' || item.kind === 'reopen';
            return lifecycle && item.eventId != null && ids.indexOf(Number(item.eventId)) !== -1;
        }
        return true;
    }

    /** 总览过滤联动：null 取消过滤；{ eventId } 只看该事件；{ userId, eventIds } 只看该人员 */
    function setActivityFilter(filter) {
        activityFilter = filter || null;
        renderActivity();
    }

    function renderActivity() {
        var box = $('rg-activity-list');
        var count = $('rg-activity-count');
        var visible = activity.filter(activityVisible);
        if (count) count.textContent = String(visible.length);
        if (!box) return;
        if (!visible.length) {
            box.innerHTML = '<div class="rg-empty">' + (activityFilter ? '这个筛选下没有动态' : '还没有动态，有新呼叫、派发或状态变化时会显示在这里') + '</div>';
            return;
        }
        box.innerHTML = visible.map(function (item) {
            return '<div class="rg-act is-' + escapeHtml(item.kind) + '"' +
                (item.eventId != null ? ' data-event-id="' + item.eventId + '"' : '') +
                (item.userId != null ? ' data-user-id="' + item.userId + '"' : '') + '>' +
                '<span class="rg-act-time">' + secondText(item.ts) + '</span>' +
                '<i class="rg-act-dot" aria-hidden="true"></i>' +
                '<span class="rg-act-text">' + escapeHtml(item.text) + '</span>' +
                '</div>';
        }).join('');
    }

    /* ---------------- 侧边栏页面切换 ---------------- */

    var VIEW_KEY = 'rms_dc_view';
    var RAIL_KEY = 'rms_dc_rail';
    var VIEW_TITLES = {
        dashboard: ['事件调度台', '总览'],
        overview: ['事件调度台', '呼叫列表'],
        archive: ['归档呼叫', '归档呼叫'],
        new: ['新建呼叫', '新建呼叫'],
        map: ['地图', '地图'],
        personnel: ['人员与设备', '人员与设备'],
        units: ['调度单位', '调度单位'],
        unit: ['单位详情', '调度单位'],
        activity: ['实时动态', '实时动态']
    };
    var currentView = 'overview';
    // <768px 走抽屉式导航，≥768px 走推挤式侧边栏
    var MOBILE_RAIL = window.matchMedia('(max-width: 767px)');

    function applyView(view, opts) {
        var shell = document.querySelector('.rg-shell');
        var rail = $('rg-rail');
        if (!shell || !rail) return;
        if (!Object.prototype.hasOwnProperty.call(VIEW_TITLES, view)) view = 'overview';
        currentView = view;
        shell.setAttribute('data-rg-view', view);
        $('rg-page-title').textContent = VIEW_TITLES[view][0];
        $('rg-location').textContent = VIEW_TITLES[view][1];
        $('rg-main').scrollTop = 0;
        var activeView = view === 'unit' ? 'units' : view;
        rail.querySelectorAll('.rg-rail-item[data-rg-view]').forEach(function (button) {
            var isActive = button.getAttribute('data-rg-view') === activeView;
            button.classList.toggle('is-active', isActive);
            if (isActive) button.setAttribute('aria-current', 'page');
            else button.removeAttribute('aria-current');
        });
        if (view !== 'new' && (!opts || opts.persist !== false)) {
            try { localStorage.setItem(VIEW_KEY, activeView); } catch (_) {}
        }
        document.dispatchEvent(new CustomEvent('dc:view', { detail: { view: view } }));
        if (view === 'map' || view === 'dashboard') requestAnimationFrame(function () { window.dispatchEvent(new Event('resize')); });
    }

    function applyRail(open, opts) {
        var shell = document.querySelector('.rg-shell');
        var btn = $('rg-rail-toggle');
        if (!shell) return;
        var mobile = MOBILE_RAIL.matches;
        shell.setAttribute('data-rail', open ? 'open' : 'closed');
        if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        // 遮罩与背景锁滚动只在移动端抽屉模式下生效
        var mask = $('rg-rail-mask');
        if (mask) mask.hidden = !(mobile && open);
        document.body.classList.toggle('dc-rail-drawer-open', mobile && open);
        // 桌面端记住展开/收起偏好；移动端抽屉默认隐藏，不写入偏好
        if (!mobile && (!opts || opts.persist !== false)) {
            try { localStorage.setItem(RAIL_KEY, open ? 'open' : 'closed'); } catch (_) { /* ignore */ }
        }
        // 侧边栏推挤工作区，宽度变化后让 Leaflet 重算
        setTimeout(function () { window.dispatchEvent(new Event('resize')); }, 230);
    }

    function railOpen() {
        var shell = document.querySelector('.rg-shell');
        return !!shell && shell.getAttribute('data-rail') !== 'closed';
    }

    function savedRailOpen() {
        var saved = 'open';
        try { saved = localStorage.getItem(RAIL_KEY) || 'open'; } catch (_) { /* ignore */ }
        return saved !== 'closed';
    }

    /** ≥768px 推挤式；<768px 抽屉式（默认隐藏、点击遮罩关闭） */
    function initRailToggle() {
        var btn = $('rg-rail-toggle');
        var shell = document.querySelector('.rg-shell');
        if (!btn || !shell) return;
        btn.addEventListener('click', function () {
            applyRail(!railOpen());
        });
        var mask = $('rg-rail-mask');
        if (mask) {
            mask.addEventListener('click', function () { applyRail(false); });
        }
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && MOBILE_RAIL.matches && railOpen()) applyRail(false);
        });
        var sync = function () {
            applyRail(MOBILE_RAIL.matches ? false : savedRailOpen(), { persist: false });
        };
        sync();
        if (MOBILE_RAIL.addEventListener) MOBILE_RAIL.addEventListener('change', sync);
        else if (MOBILE_RAIL.addListener) MOBILE_RAIL.addListener(sync);
    }

    function initViewNav() {
        var rail = $('rg-rail');
        if (!rail) return;
        rail.addEventListener('click', function (event) {
            var button = event.target.closest('.rg-rail-item[data-rg-view]');
            if (!button) return;
            applyView(button.getAttribute('data-rg-view'));
            if (MOBILE_RAIL.matches) {
                applyRail(false);
                $('rg-rail-toggle').focus();
            }
        });
        var saved = 'overview';
        try { saved = localStorage.getItem(VIEW_KEY) || 'overview'; } catch (_) {}
        applyView(saved === 'new' ? 'overview' : saved, { persist: false });
    }

    function bindUi() {
        var teamBox = $('rg-teams-list');
        if (teamBox) {
            var openUnitRow = function (row) {
                var name = row.getAttribute('data-team');
                if (!name) return;
                document.dispatchEvent(new CustomEvent('dc:unit-open', { detail: { name: name } }));
            };
            teamBox.addEventListener('click', function (e) {
                var row = e.target.closest('.rg-unit[data-team]');
                if (row) openUnitRow(row);
            });
            teamBox.addEventListener('keydown', function (e) {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                var row = e.target.closest('.rg-unit[data-team]');
                if (!row) return;
                e.preventDefault();
                openUnitRow(row);
            });
        }

        var search = $('device-search');
        if (search) search.addEventListener('input', renderUnits);
        var refreshBtn = $('device-panel-refresh');
        if (refreshBtn) refreshBtn.addEventListener('click', function () {
            if (window.DispatchMap) window.DispatchMap.refresh();
            pushActivity('system', '已请求刷新单位与设备位置');
        });


        document.addEventListener('dc:roster', function (e) {
            roster = (e.detail && e.detail.rows) || [];
            renderUnits();
        });
    }

    function onSnapshot(snap) {
        devices = (snap && snap.devices) || [];
        renderUnits();
        // 人员/GPS独立设备/单位详情需要同一份设备快照
        try {
            document.dispatchEvent(new CustomEvent('dc:devices', { detail: { devices: devices } }));
        } catch (_) { /* ignore */ }
        // 设备离线/恢复：写入实时动态，避免只能盯列表才能发现
        var nowOffline = {};
        devices.forEach(function (dev) {
            if (dev && dev.isOffline) nowOffline[String(dev.device_id)] = true;
        });
        if (offlineSeen) {
            Object.keys(nowOffline).forEach(function (id) {
                if (!offlineSeen[id]) {
                    var dev = findDevice(id);
                    pushActivity('unit', '设备离线：' + deviceName(dev));
                }
            });
            Object.keys(offlineSeen).forEach(function (id) {
                if (!nowOffline[id]) {
                    var dev = findDevice(id);
                    pushActivity('unit', '设备恢复在线：' + deviceName(dev));
                }
            });
        }
        offlineSeen = nowOffline;
    }

    /* ---------------- 历史轨迹查询面板（调度台地图） ---------------- */
    function trackPad(n) { return String(n).padStart(2, '0'); }
    function trackInputValue(ms) {
        var d = new Date(ms);
        return d.getFullYear() + '-' + trackPad(d.getMonth() + 1) + '-' + trackPad(d.getDate())
            + 'T' + trackPad(d.getHours()) + ':' + trackPad(d.getMinutes());
    }
    function trackServerTime(v) {
        var s = String(v || '').trim();
        if (!s) return '';
        return s.replace('T', ' ') + (s.length === 16 ? ':00' : '');
    }
    function trackDeviceName(id) {
        var dev = findDevice(id);
        return (dev && (dev.nickname || dev.device_no || dev.device_id)) || id;
    }
    function fillTrackDevices() {
        var sel = $('dc-track-devices');
        if (!sel || sel.getAttribute('data-loaded') === '1') return;
        fetch('/rtls/api/positions/devices', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
            .then(function (res) { return res.json().then(function (data) { return { ok: res.ok, data: data }; }); })
            .then(function (x) {
                var msg = $('dc-track-msg');
                if (!x.ok || !x.data || !x.data.success) {
                    if (msg) msg.textContent = (x.data && x.data.message) || '无法读取可查询设备';
                    return;
                }
                var devices = x.data.devices || [];
                sel.innerHTML = devices.map(function (dev) {
                    var label = (dev.name || dev.device_no) + '（' + dev.device_no + '）' +
                        (dev.enabled ? '' : ' [停用]');
                    return '<option value="' + escapeHtml(dev.device_no) + '">' + escapeHtml(label) + '</option>';
                }).join('');
                sel.setAttribute('data-loaded', '1');
                if (!devices.length && msg) msg.textContent = '当前组织范围内没有可查询设备';
            })
            .catch(function () {
                var msg = $('dc-track-msg');
                if (msg) msg.textContent = '读取可查询设备失败';
            });
    }
    function renderTrackLegend(tracks, palette) {
        var box = $('dc-track-legend');
        if (!box) return;
        if (!tracks || !tracks.length) { box.innerHTML = ''; return; }
        box.innerHTML = tracks.map(function (t, i) {
            var s = t.summary || {};
            var bits = [Number(s.total || 0) + ' 条'];
            if (s.break_count) bits.push('中断 ' + s.break_count + ' 处');
            if (s.thinned) bits.push('抽稀显示');
            return '<span class="dc-track-legend-item"><i style="background:' + palette[i % palette.length] + '"></i>'
                + escapeHtml(t.name || t.device_id) + ' <em>' + escapeHtml(bits.join(' · ')) + '</em></span>';
        }).join('');
    }
    function clearDispatchTrack() {
        if (window.DispatchMap && typeof window.DispatchMap.clearTrack === 'function') {
            window.DispatchMap.clearTrack();
        }
        renderTrackLegend([], []);
        var msg = $('dc-track-msg');
        if (msg) msg.textContent = '';
    }
    function queryDispatchTrack() {
        if (!window.DispatchMap || typeof window.DispatchMap.showTracks !== 'function') return;
        var sel = $('dc-track-devices');
        var ids = sel ? Array.prototype.slice.call(sel.selectedOptions || []).map(function (o) { return o.value; }) : [];
        var msg = $('dc-track-msg');
        if (!ids.length) {
            if (msg) msg.textContent = '请至少选择一台设备';
            return;
        }
        var from = trackServerTime(($('dc-track-from') || {}).value);
        var to = trackServerTime(($('dc-track-to') || {}).value);
        if (!from || !to) {
            if (msg) msg.textContent = '请选择开始时间和结束时间';
            return;
        }
        var qs = new URLSearchParams({
            device_ids: ids.join(','), from: from, to: to, thin: '1', max_points: '1500'
        });
        var source = ($('dc-track-source') || {}).value || '';
        if (source) qs.set('source', source);
        if (msg) msg.textContent = '正在查询历史轨迹…';
        fetch('/rtls/api/positions/history?' + qs.toString(), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
            .then(function (res) { return res.json().then(function (data) { return { ok: res.ok, data: data }; }); })
            .then(function (x) {
                if (!x.ok || !x.data || !x.data.success) {
                    if (msg) msg.textContent = (x.data && x.data.message) || '读取历史轨迹失败';
                    return;
                }
                var tracks = x.data.tracks || [];
                var drawable = tracks.filter(function (t) { return t && t.points && t.points.length; });
                var list = drawable.map(function (t) {
                    return {
                        device_id: t.device_id || (t.track && t.track.device_id) || '',
                        name: trackDeviceName(t.device_id),
                        points: t.points,
                        summary: Object.assign({}, t.summary || {}, { thinned: !!t.thinned })
                    };
                });
                if (!list.length) {
                    clearDispatchTrack();
                    if (msg) msg.textContent = '该时间范围内无定位记录';
                    return;
                }
                var palette = (window.AreonPositionTrack && window.AreonPositionTrack.COLORS) || ['#2F80ED'];
                var ok = window.DispatchMap.showTracks(list, {
                    controlsEl: $('dc-track-controls'),
                    maxPoints: 1500,
                    gapSec: 300
                });
                renderTrackLegend(list, palette);
                if (msg) msg.textContent = ok ? '已绘制 ' + list.length + ' 台设备轨迹，可在地图下方控件回放'
                    : '无法在地图上绘制轨迹';
            })
            .catch(function () {
                if (msg) msg.textContent = '读取历史轨迹失败';
            });
    }
    function initTrackPanel() {
        var toggle = $('dc-track-toggle');
        var panel = $('dc-track-panel');
        var close = $('dc-track-close');
        if (!toggle || !panel) return;
        var now = Date.now();
        var fromEl = $('dc-track-from');
        var toEl = $('dc-track-to');
        if (fromEl && !fromEl.value) fromEl.value = trackInputValue(now - 24 * 3600 * 1000);
        if (toEl && !toEl.value) toEl.value = trackInputValue(now + 60 * 1000);
        function setOpen(open) {
            panel.hidden = !open;
            toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
            if (open) fillTrackDevices();
        }
        toggle.addEventListener('click', function () { setOpen(panel.hidden); });
        if (close) close.addEventListener('click', function () { setOpen(false); });
        var form = $('dc-track-form');
        if (form) form.addEventListener('submit', function (ev) { ev.preventDefault(); queryDispatchTrack(); });
        var clearBtn = $('dc-track-clear');
        if (clearBtn) clearBtn.addEventListener('click', clearDispatchTrack);
    }

    function boot() {
        initRailToggle();
        initViewNav();
        bindUi();
        initTrackPanel();
        roster = Array.isArray(window.RmsRoster) ? window.RmsRoster : [];
        renderUnits();
        renderActivity();
        if (window.DispatchMap && typeof window.DispatchMap.onData === 'function') {
            window.DispatchMap.onData(onSnapshot);
        }
    }

    window.DispatchConsole = {
        pushActivity: pushActivity,
        mergeActivity: mergeActivity,
        setActivityFilter: setActivityFilter,
        openDevice: openDevice,
        getDevices: function () { return devices.slice(); },
        showView: function (view) { applyView(view); },
        getView: function () { return currentView; }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
