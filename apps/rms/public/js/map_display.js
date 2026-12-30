/**
 * 独立地图展示页（只读）
 * - 复用 dispatch-map.js 的渲染、图层、室内楼层与事件点位
 * - 只通过只读接口取数，页面上没有任何调度写操作
 */
(function () {
    'use strict';

    var panelOpen = false;
    var selectedApplied = false;
    var selectedTries = 0;
    var SELECTED_EVENT_KEY = 'rms_dispatch_selected_event_v1';

    function $(id) { return document.getElementById(id); }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function isMobile() {
        return window.matchMedia('(max-width: 760px)').matches;
    }

    function pad2(n) { return String(n).padStart(2, '0'); }

    function clockText(value) {
        if (!value) return '';
        var d = new Date(value);
        if (isNaN(d.getTime())) return '';
        return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    }

    function roleLabel(role) {
        var r = String(role || '').trim();
        if (!r || r === 'default') return '未划分';
        return r;
    }

    /* ---------------- 设备栏 ---------------- */

    function setPanel(open) {
        panelOpen = !!open;
        document.body.classList.toggle('md-panel-open', panelOpen);
        var btn = $('md-device-toggle');
        if (btn) btn.setAttribute('aria-expanded', panelOpen ? 'true' : 'false');
        // 设备栏开合后 Leaflet 容器尺寸不变，但抽屉会遮挡一部分，无需重算地图尺寸
    }

    function renderDeviceList(snap) {
        var listEl = $('md-device-list');
        if (!listEl) return;
        var devices = (snap && snap.devices) || [];
        if (!devices.length) {
            listEl.innerHTML = '<div class="md-dev-empty">当前没有设备</div>';
            return;
        }
        var rows = devices.slice().sort(function (a, b) {
            var oa = a && a.isOffline ? 1 : 0;
            var ob = b && b.isOffline ? 1 : 0;
            if (oa !== ob) return oa - ob;
            var na = String((a && (a.nickname || a.device_id)) || '');
            var nb = String((b && (b.nickname || b.device_id)) || '');
            return na.localeCompare(nb, 'zh');
        }).slice(0, 200);

        listEl.innerHTML = rows.map(function (dev) {
            var offline = !!dev.isOffline;
            var name = dev.nickname || dev.device_id || '未命名设备';
            var role = roleLabel(dev.role);
            var bits = [];
            bits.push(offline ? '离线' : '在线');
            var t = clockText(dev.lastUpdate);
            if (t) bits.push((offline ? '最后上报 ' : '更新 ') + t);
            else if (offline) bits.push('无上报记录');
            if (dev.batt != null && dev.batt !== '') bits.push('电量 ' + dev.batt + '%');
            var hasPos = dev.lat != null && dev.lon != null && isFinite(Number(dev.lat)) && isFinite(Number(dev.lon));
            return '<div class="md-dev' + (offline ? ' is-offline' : '') + '"' +
                (hasPos ? ' data-dev-lat="' + Number(dev.lat) + '" data-dev-lng="' + Number(dev.lon) + '" title="点击在地图上居中"' : '') +
                '>' +
                    '<span class="md-dev-dot"></span>' +
                    '<div class="md-dev-main">' +
                        '<div class="md-dev-name">' + escapeHtml(name) +
                            '<span class="md-dev-role">' + escapeHtml(role) + '</span>' +
                        '</div>' +
                        '<div class="md-dev-meta">' + escapeHtml(bits.join(' ')) + '</div>' +
                    '</div>' +
                '</div>';
        }).join('');
    }

    function renderDeviceHeader(snap) {
        var devices = (snap && snap.devices) || [];
        var offline = snap ? Number(snap.offlineCount) || 0 : 0;
        var online = Math.max(0, devices.length - offline);
        var badge = $('md-device-badge');
        if (badge) badge.textContent = String(devices.length);
        var count = $('md-device-count');
        if (count) count.textContent = String(devices.length);
        var sub = $('md-device-sub');
        if (sub) {
            var parts = ['在线 ' + online, '离线 ' + offline];
            if (devices.length) parts.push('刷新 ' + clockText(Date.now()));
            if (snap && snap.mode === 'indoor' && snap.building) {
                parts.push(snap.building.name + (snap.floor ? ' ' + snap.floor.name : ''));
            }
            sub.textContent = parts.join(' ');
        }
    }

    /* ---------------- 数据状态 ---------------- */

    function statusInfo(snap) {
        if (!snap || !snap.ready) return { text: '正在加载地图数据…', kind: '' };
        var f = snap.fetch || {};
        if (f.devices === 'error') {
            return { text: '定位服务异常：无法读取设备位置，地图上的设备可能不是最新状态', kind: 'error' };
        }
        if (f.points === 'error' || f.markers === 'error') {
            var what = f.points === 'error' ? '事件点位' : '地图标记';
            return { text: '数据加载失败：无法读取' + what, kind: 'error' };
        }
        var devices = snap.devices || [];
        var incidents = snap.incidents || [];
        var markers = snap.markers || [];
        if (!devices.length && !incidents.length && !markers.length) {
            return { text: '当前没有需要展示的对象（无事件、无设备、无地图标记）', kind: 'empty' };
        }
        if (devices.length && Number(snap.offlineCount) === devices.length) {
            if (!Number(snap.locatedCount)) {
                return { text: '设备全部离线，且没有任何历史定位坐标可显示', kind: 'warn' };
            }
            return { text: '设备全部离线（' + devices.length + ' 台），地图显示的是最后上报位置', kind: 'warn' };
        }
        return { text: '', kind: '' };
    }

    function renderStatus(snap) {
        var el = $('md-status');
        if (!el) return;
        var info = statusInfo(snap);
        el.textContent = info.text || '';
        el.className = 'md-status' + (info.text ? '' : ' is-hidden') + (info.kind ? ' is-' + info.kind : '');
    }

    /* ---------------- 继承调度台选中的事件 ---------------- */

    function eventForMap(ev) {
        var loc = (ev && ev.location) || {};
        return {
            id: ev && ev.id,
            event_no: ev && ev.event_no,
            title: ev && ev.title,
            report_type: ev && ev.report_type,
            priority: ev && ev.priority,
            reported_at: ev && ev.reported_at,
            location_label: loc.label || '',
            location_type: loc.type || '',
            building_id: loc.building_id || '',
            floor_id: loc.floor_id || '',
            floor_plan_id: loc.floor_plan_id || null,
            zone_id: loc.zone_id || '',
            latitude: loc.latitude,
            longitude: loc.longitude,
            x: loc.x,
            y: loc.y
        };
    }

    function readSelectedEventId() {
        try {
            var id = Number(localStorage.getItem(SELECTED_EVENT_KEY));
            return Number.isFinite(id) && id > 0 ? id : 0;
        } catch (_) { return 0; }
    }

    function applySelectedEvent(snap) {
        if (selectedApplied || !snap || !snap.ready) return;
        if (snap.mode === 'indoor' && !snap.floor) return; // 楼层仍在加载，等下一次通知
        var id = readSelectedEventId();
        if (!id) { selectedApplied = true; return; }
        if (selectedTries >= 3) { selectedApplied = true; return; }
        selectedTries += 1;
        var url = '/rms/api/events/' + encodeURIComponent(id);
        fetch(url, { credentials: 'same-origin', cache: 'no-store' })
            .then(function (res) { return res.ok ? res.json() : null; })
            .then(function (data) {
                if (!data || !data.success || !data.event) return;
                var ev = eventForMap(data.event);
                if (!ev.location_type && ev.latitude == null && !ev.building_id) return;
                var indoorEvent = ev.location_type === 'indoor' || (ev.building_id && ev.floor_id);
                var indoorMode = snap.mode === 'indoor';
                // 不为了展示事件强行切换地图空间；同空间时才联动定位
                if (!!indoorEvent !== indoorMode) return;
                if (indoorEvent && snap.building && ev.building_id && snap.building.code !== ev.building_id) return;
                selectedApplied = true;
                try {
                    window.DispatchMap.focusEvent(ev, { temporary: false });
                } catch (_) { /* ignore */ }
            })
            .catch(function () { /* 事件已删除或读取失败时静默 */ });
    }

    /* ---------------- 渲染入口 ---------------- */

    function render(snap) {
        renderStatus(snap);
        renderDeviceList(snap);
        renderDeviceHeader(snap);
        applySelectedEvent(snap);
    }

    function bind() {
        var toggle = $('md-device-toggle');
        if (toggle) toggle.addEventListener('click', function () { setPanel(!panelOpen); });
        var close = $('md-device-close');
        if (close) close.addEventListener('click', function () { setPanel(false); });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && panelOpen) setPanel(false);
        });
        var listEl = $('md-device-list');
        if (listEl) {
            listEl.addEventListener('click', function (e) {
                var row = e.target.closest('[data-dev-lat]');
                if (!row) return;
                var lat = Number(row.getAttribute('data-dev-lat'));
                var lng = Number(row.getAttribute('data-dev-lng'));
                if (window.DispatchMap && typeof window.DispatchMap.focusLatLng === 'function') {
                    window.DispatchMap.focusLatLng(lat, lng);
                }
            });
        }
    }

    document.addEventListener('DOMContentLoaded', function () {
        bind();
        setPanel(!isMobile());
        if (!window.DispatchMap || typeof window.DispatchMap.onData !== 'function') {
            renderStatus(null);
            renderDeviceList(null);
            var el = $('md-status');
            if (el) {
                el.textContent = '地图组件加载失败，请刷新页面重试';
                el.className = 'md-status is-error';
            }
            return;
        }
        window.DispatchMap.onData(render);
    });
})();
