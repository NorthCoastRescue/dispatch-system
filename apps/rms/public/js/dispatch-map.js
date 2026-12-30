/**
 * 调度台统一地图
 * - 室外：GPS 人员/车辆、手动标记、建筑物、二维码点位、事件
 * - 室内：楼层平面图、室内标记、二维码点位、区域、事件
 * - 数据全部来自现有 RTLS / QR 接口，不复制业务数据
 */
(function () {
    'use strict';

    if (!window.L) {
        console.warn('[dispatch-map] Leaflet 未加载，跳过地图初始化');
        return;
    }

    var OUTDOOR_CENTER = [39.908823, 116.39747];
    var OUTDOOR_ZOOM = 15;
    var LOCATE_ZOOM = 16;
    var LOCATE_KEY = 'dc_last_location';
    // 独立地图展示页可通过 window.DispatchMapConfig 覆盖持久化键与初始化行为，
    // 避免展示页的平移/缩放反向影响调度台视野；不配置时行为与原来完全一致。
    var MAP_CFG = window.DispatchMapConfig || {};
    var VIEW_KEY = MAP_CFG.viewKey || 'rms_dispatch_map_view_v1';
    var CONTEXT_KEY = MAP_CFG.contextKey || 'rms_dispatch_map_context_v1';
    var INHERIT_VIEW_KEY = MAP_CFG.inheritViewKey || '';
    var INHERIT_CONTEXT_KEY = MAP_CFG.inheritContextKey || '';
    var RESTORE_CONTEXT = MAP_CFG.restoreContext === true;
    var AUTO_LOCATE = MAP_CFG.autoLocate !== false;
    var TILE_URL = 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}';

    var LAYERS = [
        ['personnel', '人员', 'outdoor'],
        ['buildings', '建筑物', 'outdoor'],
        ['outdoorMarkers', '标记', 'outdoor'],
        ['qrOutdoor', '二维码上报点', 'outdoor'],
        ['cameras', '监控', 'outdoor'],
        ['bodycams', '执法记录仪', 'outdoor'],
        ['incidents', '事件', 'outdoor'],
        ['zones', '区域', 'indoor'],
        ['indoorMarkers', '室内标记', 'indoor'],
        ['indoorCameras', '摄像头', 'indoor'],
        ['qrIndoor', '二维码点位', 'indoor'],
        ['indoorIncidents', '室内事件', 'indoor']
    ];

    /** 地图点位统一色板：来自共享 map-dots；未加载时回退同一组颜色 */
    function dotColor(type) {
        var dots = window.AREONMapDots;
        if (dots && typeof dots.colorOf === 'function') return dots.colorOf(type);
        var fallback = {
            device: '#2F80ED', formal: '#27AE60', vehicle: '#2F80ED',
            incidentHigh: '#EB5757', incidentMid: '#F2C94C', incidentLow: '#27AE60',
            facility: '#F2994A', alarm: '#EB5757', qr: '#9B51E0', building: '#7F8C8D'
        };
        return fallback[type] || '#2F80ED';
    }

    var ROLE_STYLE = {
        '救护员': { emoji: '🧑', color: '#27AE60', shape: 'circle' },
        '观察员': { emoji: '👁', color: '#27AE60', shape: 'circle' },
        '救护车': { emoji: '🚑', color: '#2F80ED', shape: 'square' },
        'AED': { emoji: '❤', color: '#27AE60', shape: 'circle' }
    };

    var ZONE_COLORS = {
        room: '#0056b3', corridor: '#0ea5e9', seating: '#7c3aed', medical: '#16a34a',
        equipment: '#475569', entrance: '#f59e0b', danger: '#dc2626', custom: '#64748b'
    };

    var state = {
        mode: 'outdoor',
        buildings: [],
        categories: [],
        qrPoints: [],
        incidents: [],
        indoorMarkers: [],
        cameras: [],
        bodycams: [],
        indoorCameras: [],
        markerCats: {},
        layers: {},
        outdoorMap: null,
        indoorMap: null,
        groups: { outdoor: {}, indoor: {} },
        selectedBuilding: null,
        selectedFloor: null,
        indoorSize: null,
        indoorZones: [],
        tempFocus: null,
        programmaticUntil: 0,
        mapUserGesture: false,
        savedContext: null,
        floorToken: 0,
        outdoorView: null,
        indoorViews: {},
        autoLocateCancelled: false,
        highlightMarker: null,
        highlightMap: null,
        highlightEventId: null,
        devices: null,
        markers: [],
        trackLayer: null,
        trackCtl: null,
        refreshing: false,
        ready: false,
        fetch: { devices: '', markers: '', points: '' },
        listeners: [],
        timer: null
    };

    LAYERS.forEach(function (item) { state.layers[item[0]] = true; });

    function $(id) { return document.getElementById(id); }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }


    /* ---------------- 浏览器定位（我的位置） ---------------- */

    /** WGS84 → 高德 GCJ-02，避免定位点相对底图偏移 */
    function wgs84ToGcj02(lng, lat) {
        var pi = 3.14159265358979324;
        var a = 6378245.0;
        var ee = 0.00669342162296594323;
        var x = lng - 105.0;
        var y = lat - 35.0;
        var dLat = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
        dLat += (20.0 * Math.sin(6.0 * x * pi) + 20.0 * Math.sin(2.0 * x * pi)) * 2.0 / 3.0;
        dLat += (20.0 * Math.sin(y * pi) + 40.0 * Math.sin(y / 3.0 * pi)) * 2.0 / 3.0;
        dLat += (160.0 * Math.sin(y / 12.0 * pi) + 320 * Math.sin(y * pi / 30.0)) * 2.0 / 3.0;
        var dLng = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
        dLng += (20.0 * Math.sin(6.0 * x * pi) + 20.0 * Math.sin(2.0 * x * pi)) * 2.0 / 3.0;
        dLng += (20.0 * Math.sin(x * pi) + 40.0 * Math.sin(x / 3.0 * pi)) * 2.0 / 3.0;
        dLng += (150.0 * Math.sin(x / 12.0 * pi) + 300.0 * Math.sin(x / 30.0 * pi)) * 2.0 / 3.0;
        var radLat = lat / 180.0 * pi;
        var magic = Math.sin(radLat);
        magic = 1 - ee * magic * magic;
        var sqrtMagic = Math.sqrt(magic);
        dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sqrtMagic) * pi);
        dLng = (dLng * 180.0) / (a / sqrtMagic * Math.cos(radLat) * pi);
        return [lat + dLat, lng + dLng];
    }

    function readSavedLocation() {
        try {
            var raw = window.localStorage.getItem(LOCATE_KEY);
            if (!raw) return null;
            var arr = JSON.parse(raw);
            if (!Array.isArray(arr) || arr.length !== 2) return null;
            var lat = Number(arr[0]);
            var lng = Number(arr[1]);
            if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
            return [lat, lng];
        } catch (_) {
            return null;
        }
    }

    function saveLocation(point) {
        try { window.localStorage.setItem(LOCATE_KEY, JSON.stringify(point)); } catch (_) { /* 隐私模式忽略 */ }
    }

    /* ---------------- 地图上下文持久化（仅前端，不含凭证） ---------------- */

    function readRaw(key) {
        try {
            var raw = window.localStorage.getItem(key);
            if (!raw) return null;
            var data = JSON.parse(raw);
            return data && typeof data === 'object' ? data : null;
        } catch (_) { return null; }
    }

    function writeRaw(key, data) {
        try { window.localStorage.setItem(key, JSON.stringify(data)); } catch (_) { /* 隐私模式忽略 */ }
    }

    function readViewState() { return readRaw(VIEW_KEY) || {}; }

    function saveOutdoorViewState(view) {
        if (!view || !view.center) return;
        var data = readViewState();
        data.outdoor = { center: [Number(view.center.lat), Number(view.center.lng)], zoom: Number(view.zoom) };
        writeRaw(VIEW_KEY, data);
    }

    function saveIndoorViewState(code, view) {
        if (!code || !view || !view.center) return;
        var data = readViewState();
        data.indoor = data.indoor && typeof data.indoor === 'object' ? data.indoor : {};
        data.indoor[code] = { center: [Number(view.center.lat), Number(view.center.lng)], zoom: Number(view.zoom) };
        writeRaw(VIEW_KEY, data);
    }

    function readContextState() {
        var data = readRaw(CONTEXT_KEY);
        return data && typeof data === 'object' ? data : null;
    }

    function saveContextState() {
        writeRaw(CONTEXT_KEY, {
            layers: state.layers,
            markerCats: state.markerCats,
            building: state.selectedBuilding ? state.selectedBuilding.code : '',
            floor: state.selectedFloor ? state.selectedFloor.code : ''
        });
    }

    function validView(raw) {
        if (!raw || !raw.center) return null;
        var lat = Number(raw.center[0]);
        var lng = Number(raw.center[1]);
        var zoom = Number(raw.zoom);
        if (!isFinite(lat) || !isFinite(lng) || !isFinite(zoom)) return null;
        if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
        return { center: L.latLng(lat, lng), zoom: zoom };
    }

    /** 定位成功后统一切换视图：室内先退回室外，再把视野落到当前位置（不显示定位点） */
    function applyLocate(point) {
        state.outdoorView = { center: point, zoom: LOCATE_ZOOM };
        saveLocation(point);
        saveOutdoorViewState(state.outdoorView);
        if (state.mode === 'indoor') {
            backToOutdoor();
        } else if (state.outdoorMap) {
            state.outdoorMap.setView(point, LOCATE_ZOOM);
        }
    }

    /** 页面加载时默认定位；用户已拖动地图则放弃 */
    function locateSelf() {
        if (!navigator.geolocation) return;
        navigator.geolocation.getCurrentPosition(function (pos) {
            if (state.autoLocateCancelled) return;
            applyLocate(wgs84ToGcj02(pos.coords.longitude, pos.coords.latitude));
        }, function () { /* 定位失败保持默认视野 */ }, {
            enableHighAccuracy: true,
            timeout: 8000,
            maximumAge: 60000
        });
    }

    function getJson(url) {
        return fetch(url, { credentials: 'same-origin' }).then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
        });
    }

    /* ---------------- 设备历史轨迹 ----------------
       轨迹只作为临时图层叠加在室外地图上，切换设备或退出全屏时自动清除。 */

    function clearTrack() {
        if (state.trackCtl) {
            try { state.trackCtl.destroy(); } catch (_) { /* ignore */ }
            state.trackCtl = null;
        }
        var map = state.outdoorMap;
        if (state.trackLayer && map) {
            try { map.removeLayer(state.trackLayer); } catch (_) { /* ignore */ }
        }
        state.trackLayer = null;
    }

    /** points 为已经转换为底图坐标（GCJ-02）的 [[lat,lng], …]（旧调用兼容） */
    function showTrack(points) {
        clearTrack();
        var map = state.outdoorMap;
        if (!map || !points || points.length < 2) return false;
        state.trackLayer = L.polyline(points, {
            color: dotColor('device'),
            weight: 4,
            opacity: 0.9,
            lineJoin: 'round'
        }).addTo(map);
        var start = points[0];
        var end = points[points.length - 1];
        L.circleMarker(start, { radius: 5, color: '#fff', weight: 2, fillColor: dotColor('device'), fillOpacity: 1 })
            .bindTooltip('起点', { permanent: false })
            .addTo(state.trackLayer);
        L.circleMarker(end, { radius: 5, color: '#fff', weight: 2, fillColor: dotColor('facility'), fillOpacity: 1 })
            .bindTooltip('终点', { permanent: false })
            .addTo(state.trackLayer);
        try {
            map.fitBounds(state.trackLayer.getBounds(), { padding: [40, 40], maxZoom: 18 });
        } catch (_) { /* ignore */ }
        return true;
    }

    /**
     * 统一多设备轨迹（WGS84 输入，内部转 GCJ-02）：
     * tracks: [{ device_id, name, color?, points: [{ lat, lon, captured_at, speed, heading, ... }], summary? }]
     * options: { controlsEl, maxPoints, gapSec }
     */
    function showTracks(tracks, options) {
        clearTrack();
        var opts = options || {};
        var map = state.outdoorMap;
        if (!map) return false;
        var list = (tracks || []).filter(function (t) {
            return t && Array.isArray(t.points) && t.points.length > 0;
        });
        if (!list.length) return false;
        if (state.mode !== 'outdoor' && typeof backToOutdoor === 'function') {
            try { backToOutdoor(); map = state.outdoorMap; } catch (_) { /* ignore */ }
        }
        if (!map) return false;
        if (window.AreonPositionTrack && typeof window.AreonPositionTrack.create === 'function') {
            state.trackCtl = window.AreonPositionTrack.create(map, {
                controlsEl: opts.controlsEl || null,
                maxPoints: opts.maxPoints || 2000,
                gapSec: opts.gapSec || 300,
                fit: true
            });
            state.trackCtl.setTracks(list);
            return true;
        }
        return false;
    }

    function isEmptyArray(list) { return !Array.isArray(list) || !list.length; }

    /* ---------------- 图层与图标 ---------------- */

    function categoryInfo(key) {
        for (var i = 0; i < state.categories.length; i++) {
            var c = state.categories[i];
            // 分类接口返回 key；旧结构可能为 category_key，两者都兼容
            if ((c.category_key || c.key) === key) return c;
        }
        return null;
    }

    var DEFAULT_ICON_EMOJI = {
        pin: '📍', aed: '❤️', kit: '🧰', medical: '➕', alarm: '🔔', fire: '🔥',
        exit: '🚪', stairs: '⬆️', elevator: '🏢', flag: '🚩', danger: '⚠️',
        command: '🎯', water: '💧', hospital: '🏥', vehicle: '🚑', info: 'ℹ️'
    };

    function markerEmoji(marker) {
        var cat = categoryInfo(marker.category);
        if (cat && cat.icon && DEFAULT_ICON_EMOJI[cat.icon]) return DEFAULT_ICON_EMOJI[cat.icon];
        return DEFAULT_ICON_EMOJI[marker.icon] || '📍';
    }

    function markerLabel(marker) {
        var cat = categoryInfo(marker.category);
        return (cat && cat.label) || marker.category || '标记';
    }

    /* ---------------- 标记形状语言（shape-v1） ---------------- */
    /**
     * 形状语言：
     *   人员=圆形、车辆=圆角方形、设施=菱形、事件=水滴、危险区=三角、
     *   建筑=面状、二维码=方形
     * 回滚：DispatchMap.setMarkerStyle('legacy') 恢复旧版圆形 emoji 标记。
     */
    var MARKER_STYLE = { shape: true };

    /** 旧图标映射（回滚用，勿删） */
    var LEGACY_ICON = {
        person: '🧑', observer: '👁', vehicle: '🚑', aedPerson: '❤',
        building: '🏢', qr: '🔳', incident: '⚠️', danger: '⚠️'
    };

    function legacyPin(emoji, color, extraClass, size) {
        var px = Number(size) || 30;
        return L.divIcon({
            className: 'dc-map-pin-wrap',
            html: '<div class="dc-map-pin ' + (extraClass || '') + '" style="background:' + color + '">' + emoji + '</div>',
            iconSize: [px, px],
            iconAnchor: [px / 2, px / 2],
            popupAnchor: [0, -14]
        });
    }

    /** 统一标记图标：圆形彩色点（UX 8.4），44px 热区 + 14–18px 视觉圆点 + 可选状态光圈 */
    function pinIcon(opts) {
        var o = opts || {};
        var shape = o.shape || 'circle';
        var extra = o.extraClass || '';
        var badge = o.badge == null || o.badge === '' ? '' : String(o.badge);
        if (!MARKER_STYLE.shape) {
            return legacyPin(o.legacyEmoji || o.glyph || LEGACY_ICON.person, o.color || '#0056b3', extra, o.large ? 44 : 30);
        }
        var dots = window.AREONMapDots;
        if (!dots) return legacyPin(o.legacyEmoji || '•', o.color || '#2F80ED', extra, 30);
        var type = o.type || dotTypeForShape(shape);
        // 颜色统一来自共享色板；事件按等级传入颜色
        var color = o.color || dots.colorOf(type);
        var ring = o.ring || '';
        if (!ring && extra.indexOf('is-offline') !== -1) ring = 'offline';
        if (!ring && (extra.indexOf('is-focus') !== -1 || extra.indexOf('is-selected') !== -1)) ring = 'selected';
        // 状态已通过 ring 表达，避免同一状态在圆点上重复挂类名
        var dotClass = extra.replace(/\bis-(offline|focus|selected)\b/g, '').replace(/\s+/g, ' ').trim();
        return dots.dotIcon(L, {
            type: type,
            shape: o.shape === 'triangle' || shape === 'triangle' ? 'triangle' : 'circle',
            color: color,
            size: o.size,
            ring: ring,
            badge: badge,
            extraClass: dotClass
        });
    }

    /** 形状参数 → 对象类型（保持既有调用点不变） */
    function dotTypeForShape(shape) {
        if (shape === 'area') return 'building';
        if (shape === 'qr') return 'qr';
        if (shape === 'event') return 'incident';
        if (shape === 'square') return 'vehicle';
        if (shape === 'diamond' || shape === 'danger') return 'facility';
        return 'formal';
    }

    /** 名称提示：不常驻；桌面鼠标悬停显示，移动端点击显示 */
    function pinTip() {
        return {
            permanent: false,
            direction: 'top',
            offset: [0, -12],
            className: 'dc-pin-tip',
            opacity: 1
        };
    }

    var openTipMarker = null;

    function closePinTips() {
        if (!openTipMarker) return;
        var marker = openTipMarker;
        openTipMarker = null;
        try { marker.closeTooltip(); } catch (_) { /* ignore */ }
    }

    /** 绑定名称提示：同一时间只保留一个名称浮层 */
    function bindPinTip(marker, label) {
        marker.bindTooltip(label, pinTip());
        marker.on('tooltipopen', function () {
            if (openTipMarker && openTipMarker !== marker) {
                var prev = openTipMarker;
                openTipMarker = marker;
                try { prev.closeTooltip(); } catch (_) { /* ignore */ }
            } else {
                openTipMarker = marker;
            }
        });
        marker.on('tooltipclose', function () {
            if (openTipMarker === marker) openTipMarker = null;
        });
    }

    function shortLabel(text, max) {
        var t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
        var limit = Number(max) || 12;
        return t.length > limit ? (t.slice(0, limit) + '…') : t;
    }

    /** 统一时间格式（P3-6）：优先复用 common.js 的 formatDateTime */
    function fmtClock(ms) {
        if (typeof window.formatDateTime === 'function') {
            return window.formatDateTime(ms, { timeOnly: true });
        }
        var d = new Date(ms);
        if (!d || isNaN(d.getTime())) return '—';
        var p = function (n) { return String(n).padStart(2, '0'); };
        return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }

    function incidentPriority(priority) {
        var n = Number(priority);
        if (n === 1) return { level: '1', text: '高', color: dotColor('incidentHigh') };
        if (n === 2) return { level: '2', text: '中', color: dotColor('incidentMid') };
        return { level: '3', text: '低', color: dotColor('incidentLow') };
    }

    function incidentIcon(inc, extraClass) {
        var meta = incidentPriority(inc && inc.priority);
        return pinIcon({
            type: 'incident',
            shape: 'triangle',
            color: meta.color,
            size: 16,
            badge: meta.level,
            extraClass: 'is-incident' + (extraClass ? ' ' + extraClass : ''),
            legacyEmoji: LEGACY_ICON.incident
        });
    }

    /** 事件标签：等级 + 类型 + 地点，保证不依赖颜色也能读出优先级 */
    function incidentTipText(inc) {
        var meta = incidentPriority(inc && inc.priority);
        var type = String((inc && inc.report_type) || '').replace(/求助$/, '') || '事件';
        var place = (inc && (inc.location_label || inc.title)) || '未标注地点';
        return shortLabel(meta.text + ' ' + type + ' ' + place, 18);
    }

    /** 设施标记形状：危险区=三角，车辆=方形，其余=菱形 */
    function markerShape(marker) {
        var key = String((marker && marker.category) || '');
        if (key === 'danger_area' || key === 'danger') return 'danger';
        if (key === 'vehicle') return 'square';
        return 'diamond';
    }

    /** 危险区用感叹号，避免三角内再套 ⚠️ */
    function markerGlyph(marker) {
        return markerShape(marker) === 'danger' ? '!' : markerEmoji(marker);
    }

    function facilityTipText(marker) {
        return shortLabel(markerLabel(marker) + ' ' + (marker.name || ''), 16);
    }

    function deviceTipText(dev, role) {
        var name = dev.nickname || dev.device_id || '设备';
        var suffix = '';
        if (dev.binding && dev.binding.subject_label) suffix += ' ' + dev.binding.subject_label;
        else if (role === 'AED') suffix = ' AED人员';
        else if (role === '救护车') suffix = ' 车辆';
        if (dev.isOffline) suffix += ' 离线';
        else if (dev.position_valid === false) suffix += ' 定位过期';
        return shortLabel(name + suffix, 18);
    }

    function popupHtml(title, lines, extraHtml) {
        var html = '<div class="dc-map-popup"><b>' + escapeHtml(title) + '</b>';
        (lines || []).forEach(function (line) {
            if (line) html += '<div class="dc-popup-muted">' + escapeHtml(line) + '</div>';
        });
        if (extraHtml) html += extraHtml;
        html += '</div>';
        return html;
    }

    /** 设备详情统一跳转整页（与人员详情同风格，携带来路用于返回） */
    function deviceDetailUrl(deviceNo, extra) {
        var qs = ['from=' + encodeURIComponent(location.pathname + location.search)];
        if (extra) {
            Object.keys(extra).forEach(function (key) {
                var val = extra[key];
                if (val != null && val !== '') qs.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(val)));
            });
        }
        return '/device/devices/detail/' + encodeURIComponent(deviceNo || '') + '?' + qs.join('&');
    }

    /** 绑定到人员（member）的定位设备按人员位置展示；未绑定人员返回 null */
    function boundPerson(binding, person, fallbackName) {
        if (!binding || binding.subject_type !== 'member') return null;
        if (person && (person.id != null || person.name)) return person;
        var label = String(binding.subject_label || '').trim();
        var parts = label.split(/\s+/);
        return {
            id: binding.subject_id,
            name: parts[0] || fallbackName || '',
            agency: parts.slice(1).join(' '),
            badge_number: ''
        };
    }

    function personDisplayName(person, fallback) {
        return (person && (person.name || person.badge_number)) || fallback || '人员';
    }

    /** 人员位置气泡：只展示人名与人员信息，设备档案在人员详情页查看 */
    function personPopup(person, fallbackName) {
        var name = personDisplayName(person, fallbackName);
        var lines = [];
        if (person && person.badge_number) lines.push('人员编号：' + person.badge_number);
        lines.push('所属单位：' + ((person && person.agency) || '未分配单位'));
        var id = Number(person && person.id) || 0;
        var actions = '';
        if (id) {
            var from = location.pathname + location.search;
            actions = '<div class="dc-popup-actions"><a href="/rms/personnel/detail/' + encodeURIComponent(id)
                + '?from=' + encodeURIComponent(from) + '" target="_blank" rel="noopener">人员详情</a></div>';
        }
        return popupHtml(name, lines, actions);
    }

    function groupOf(space, key) {
        return state.groups[space][key] || null;
    }

    /* ---------------- 缩放分级 + 同位置聚合（P2-4 / P3-7） ---------------- */
    /**
     * 缩放分级（对应 icon-system-audit「缩放可识别」）：
     *   远景 dc-zoom-far：只保留形状 + 颜色语义，隐藏内部图形与文字标签；
     *   中景 dc-zoom-mid：显示图形，隐藏文字标签；
     *   近景 dc-zoom-near：图形 + 文字标签全部显示。
     * 聚合：同一屏幕网格内 ≥2 个资源标记时合并为数量点，点击放大展开；
     *       事件标记不参与聚合（事件优先），始终独立可点。
     */
    var CLUSTER_GRID = 40;
    var RESOURCE_KEYS = {
        outdoor: ['personnel', 'outdoorMarkers', 'qrOutdoor', 'cameras', 'bodycams'],
        indoor: ['indoorMarkers', 'qrIndoor', 'indoorCameras']
    };
    var INCIDENT_KEYS = {
        outdoor: ['incidents'],
        indoor: ['indoorIncidents']
    };

    function currentMap() {
        return state.mode === 'indoor' ? state.indoorMap : state.outdoorMap;
    }

    function setMarkerVisible(marker, visible) {
        var el = marker && marker.getElement && marker.getElement();
        if (!el) return;
        el.style.display = visible ? '' : 'none';
    }

    function applyZoomDensity(map, space) {
        var el = map && map.getContainer && map.getContainer();
        if (!el) return;
        var z = map.getZoom();
        var farCut = space === 'indoor' ? -1 : 13;
        var nearCut = space === 'indoor' ? 1 : 15;
        el.classList.toggle('dc-zoom-far', z < farCut);
        el.classList.toggle('dc-zoom-mid', z >= farCut && z < nearCut);
        el.classList.toggle('dc-zoom-near', z >= nearCut);
    }

    function clusterIcon(count) {
        var text = String(count);
        var label = '聚合点，共 ' + text + ' 个对象，点击放大查看';
        return L.divIcon({
            className: 'dc-cluster-wrap',
            html: '<span class="dc-cluster" role="img" aria-label="' + escapeHtml(label) + '">' + escapeHtml(text) + '</span>',
            iconSize: [40, 40],
            iconAnchor: [20, 20],
            tooltipAnchor: [0, -18]
        });
    }

    function applyClusters() {
        var map = currentMap();
        if (!map) return;
        var space = state.mode;
        applyZoomDensity(map, space);

        var buckets = state.groups[space];
        if (!buckets) return;
        var cgroup = buckets.__clusters;
        if (!cgroup) {
            cgroup = L.layerGroup().addTo(map);
            buckets.__clusters = cgroup;
        }
        cgroup.clearLayers();

        // 事件标记优先：始终单独显示，不参与聚合
        (INCIDENT_KEYS[space] || []).forEach(function (key) {
            var g = buckets[key];
            if (!g || !map.hasLayer(g)) return;
            g.eachLayer(function (m) { setMarkerVisible(m, true); });
        });

        var zoom = map.getZoom();
        var clusterOn = space === 'indoor' ? zoom <= 0 : zoom <= 13;
        var grid = {};
        var order = [];

        (RESOURCE_KEYS[space] || []).forEach(function (key) {
            var g = buckets[key];
            if (!g || !map.hasLayer(g)) return;
            g.eachLayer(function (m) {
                if (!m.getLatLng) return;
                setMarkerVisible(m, true);
                if (!clusterOn) return;
                var ll = m.getLatLng();
                var p = map.latLngToContainerPoint(ll);
                var cellKey = Math.floor(p.x / CLUSTER_GRID) + ':' + Math.floor(p.y / CLUSTER_GRID);
                if (!grid[cellKey]) { grid[cellKey] = []; order.push(cellKey); }
                grid[cellKey].push({ marker: m, ll: ll });
            });
        });

        if (!clusterOn) return;

        order.forEach(function (cellKey) {
            var arr = grid[cellKey];
            if (arr.length < 2) return;
            arr.forEach(function (item) { setMarkerVisible(item.marker, false); });
            var lat = 0;
            var lng = 0;
            arr.forEach(function (item) { lat += item.ll.lat; lng += item.ll.lng; });
            var center = [lat / arr.length, lng / arr.length];
            L.marker(center, {
                icon: clusterIcon(arr.length),
                title: '聚合点：' + arr.length + ' 个对象',
                alt: '聚合点，共 ' + arr.length + ' 个对象，按回车放大查看',
                keyboard: true,
                zIndexOffset: 400
            }).on('click', function () {
                map.setView(center, Math.min(map.getZoom() + 2, map.getMaxZoom()));
            }).addTo(cgroup);
        });
    }

    function scheduleClusters() {
        if (scheduleClusters._t) clearTimeout(scheduleClusters._t);
        scheduleClusters._t = setTimeout(function () {
            scheduleClusters._t = null;
            applyClusters();
        }, 60);
    }

    function applyLayerVisibility() {
        var map = state.mode === 'indoor' ? state.indoorMap : state.outdoorMap;
        if (!map) return;
        var space = state.mode;
        LAYERS.forEach(function (item) {
            var key = item[0];
            if (item[2] !== space) return;
            var group = groupOf(space, key);
            if (!group) return;
            var enabled = !!state.layers[key];
            if (enabled && !map.hasLayer(group)) map.addLayer(group);
            if (!enabled && map.hasLayer(group)) map.removeLayer(group);
        });
    }

    function renderLayerPanel() {
        var panel = $('dc-layer-panel');
        if (!panel) return;
        var chips = LAYERS.filter(function (item) { return item[2] === state.mode; });
        var html = chips.map(function (item) {
            var on = !!state.layers[item[0]];
            return '<label class="dc-layer-chip' + (on ? '' : ' is-off') + '">' +
                '<input type="checkbox" data-layer="' + item[0] + '"' + (on ? ' checked' : '') + '>' +
                escapeHtml(item[1]) + '</label>';
        }).join('');
        if (state.mode === 'indoor' && state.indoorMarkers.length) {
            var seen = {};
            var cats = [];
            state.indoorMarkers.forEach(function (marker) {
                if (seen[marker.category]) return;
                seen[marker.category] = true;
                cats.push(marker.category);
            });
            html += '<span class="dc-layer-sub">室内标记分类</span>';
            html += cats.map(function (key) {
                var cat = categoryInfo(key);
                var label = (cat && cat.label) || key;
                var color = dotColor(key === 'alarm_device' ? 'alarm' : 'facility');
                var on = state.markerCats[key] !== false;
                return '<label class="dc-layer-chip' + (on ? '' : ' is-off') + '">' +
                    '<input type="checkbox" data-mcat="' + escapeHtml(key) + '"' + (on ? ' checked' : '') + '>' +
                    '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' + escapeHtml(color) + '"></span>' +
                    escapeHtml(label) + '</label>';
            }).join('');
        }
        panel.innerHTML = html;
    }

    /* ---------------- 室外地图 ---------------- */

    function initOutdoorMap() {
        var map = L.map('dispatch-map', { zoomControl: true, attributionControl: false })
            .setView(state.outdoorView ? state.outdoorView.center : OUTDOOR_CENTER,
                state.outdoorView ? state.outdoorView.zoom : OUTDOOR_ZOOM);
        var tiles = L.tileLayer(TILE_URL, { maxZoom: 19, subdomains: ['1', '2', '3', '4'] });
        // 个别瓦片偶发失败时整体重绘一次（最多两次），避免地图出现局部空白
        var tileRetries = 0;
        var tileRetryTimer = null;
        tiles.on('tileerror', function () {
            if (tileRetries >= 2 || tileRetryTimer) return;
            tileRetryTimer = setTimeout(function () {
                tileRetryTimer = null;
                tileRetries += 1;
                try { tiles.redraw(); } catch (_) { /* ignore */ }
            }, 1200);
        });
        tiles.addTo(map);
        state.outdoorMap = map;
        map.on('zoomend', scheduleClusters);
        map.on('moveend', scheduleClusters);
        map.on('click zoomstart dragstart', closePinTips);
        ['personnel', 'buildings', 'outdoorMarkers', 'qrOutdoor', 'cameras', 'bodycams', 'incidents'].forEach(function (key) {
            state.groups.outdoor[key] = L.layerGroup().addTo(map);
        });
        map.on('moveend', function () {
            var view = { center: map.getCenter(), zoom: map.getZoom() };
            state.outdoorView = view;
            // 程序性聚焦（点击事件/返回详情）只是临时视图，不写入持久化中心点
            if (Date.now() < state.programmaticUntil) return;
            // 用户主动平移/缩放后，临时视图不再回滚
            if (state.mapUserGesture) {
                state.tempFocus = null;
                state.mapUserGesture = false;
            }
            saveOutdoorViewState(view);
        });
        bindUserGesture(map);
        // 用户已手动拖动地图时，放弃首次自动定位，避免视野被抢回去
        map.once('dragstart', function () { state.autoLocateCancelled = true; });
    }

    function buildingCenter(building) {
        if (building.boundary && building.boundary.length >= 3) {
            var lat = 0;
            var lng = 0;
            building.boundary.forEach(function (p) { lat += Number(p[0]); lng += Number(p[1]); });
            return [lat / building.boundary.length, lng / building.boundary.length];
        }
        if (building.lat != null && building.lng != null) return [building.lat, building.lng];
        if (building.entrance_lat != null && building.entrance_lng != null) return [building.entrance_lat, building.entrance_lng];
        return null;
    }

    function renderBuildings() {
        var group = groupOf('outdoor', 'buildings');
        if (!group) return;
        group.clearLayers();
        state.buildings.forEach(function (building) {
            if (Number(building.enabled) === 0) return;
            if (building.boundary && building.boundary.length >= 3) {
                var polygon = L.polygon(building.boundary, {
                    color: dotColor('building'),
                    weight: 2,
                    fillColor: dotColor('building'),
                    fillOpacity: 0.12
                }).addTo(group);
                polygon.bindTooltip(building.code + ' ' + building.name, { sticky: true });
                polygon.on('click', function () { enterBuilding(building.code); });
            }
            var center = buildingCenter(building);
            if (!center) return;
            var marker = L.marker(center, {
                icon: pinIcon({ shape: 'area', color: dotColor('building'), glyph: '🏢', legacyEmoji: LEGACY_ICON.building }),
                title: building.code + ' ' + building.name,
                zIndexOffset: 1000,
                riseOnHover: true
            }).addTo(group);
            bindPinTip(marker, shortLabel(building.name, 14));
            marker.on('click', function () { enterBuilding(building.code); });
        });
    }

    function renderDevices(devices) {
        var personnel = groupOf('outdoor', 'personnel');
        if (!personnel) return;
        personnel.clearLayers();
        (devices || []).forEach(function (dev) {
            if (dev.lat == null || dev.lon == null) return;
            var lat = Number(dev.lat);
            var lon = Number(dev.lon);
            if (!isFinite(lat) || !isFinite(lon)) return;
            if (Number(dev.is_enabled) === 0) return;
            var role = String(dev.role || '').trim();
            var style = ROLE_STYLE[role] || { emoji: '📍', color: '', shape: 'circle' };
            var isVehicle = role === '救护车';
            var person = boundPerson(dev.binding, dev.person, dev.nickname || dev.device_id);
            var isPersonRole = !!person || !!role;
            var stale = dev.position_valid === false;
            var displayName = person
                ? personDisplayName(person, dev.nickname || dev.device_id)
                : (dev.nickname || dev.device_id || '设备');
            var marker = L.marker([lat, lon], {
                icon: pinIcon({
                    type: isVehicle ? 'vehicle' : (isPersonRole ? 'formal' : 'device'),
                    shape: isVehicle ? 'square' : (style.shape || 'circle'),
                    color: style.color,
                    extraClass: (dev.isOffline || stale) ? 'is-offline' : '',
                    legacyEmoji: isVehicle ? LEGACY_ICON.vehicle : style.emoji
                }),
                title: displayName,
                alt: (isVehicle ? '车辆' : '人员') + '：' + displayName
                    + (dev.isOffline || stale ? '（离线或定位过期）' : '') + '，按回车查看详情'
            }).addTo(personnel);
            if (person) {
                marker.bindPopup(personPopup(person, displayName));
                bindPinTip(marker, shortLabel(displayName, 18));
                return;
            }
            // 设备状态只描述设备通信与定位，不代表人员调度状态
            var pos = dev.position || null;
            var posLabel = pos && pos.valid
                ? ('实时 ' + (pos.source_label || '定位') + ' ' + fmtDateTime(pos.at || pos.last_at))
                : (pos && pos.last_at
                    ? ('最后位置（非实时）' + (pos.last_source_label ? ' ' + pos.last_source_label : '') + ' ' + fmtDateTime(pos.last_at))
                    : '无有效定位');
            var lines = ['设备编号：' + (dev.device_id || '—'),
                '设备类型：' + (dev.device_type_label || role || '未划分')];
            if (dev.access_protocol_label) lines.push('接入协议：' + dev.access_protocol_label);
            if (dev.binding && dev.binding.subject_label) lines.push('绑定对象：' + dev.binding.subject_label);
            lines.push('通信状态：' + (dev.isOffline ? '离线' : '在线'));
            lines.push('定位状态：' + posLabel);
            if (dev.lastUpdate) lines.push('最后通信：' + fmtClock(dev.lastUpdate));
            if (dev.batt != null && dev.batt !== '') lines.push('电量：' + dev.batt + '%');
            var actions = canViewDevice()
                ? '<div class="dc-popup-actions"><a href="' + escapeHtml(deviceDetailUrl(dev.device_id)) +
                '" target="_blank" rel="noopener">设备详情</a></div>'
                : '';
            marker.bindPopup(popupHtml(dev.nickname || dev.device_id, lines, actions));
            bindPinTip(marker, deviceTipText(dev, role));
        });
        scheduleClusters();
    }

    function renderOutdoorMarkers(markers) {
        var gManual = groupOf('outdoor', 'outdoorMarkers');
        if (!gManual) return;
        gManual.clearLayers();
        (markers || []).forEach(function (marker) {
            var lat = Number(marker.latitude);
            var lng = Number(marker.longitude);
            if (!isFinite(lat) || !isFinite(lng)) return;
            var markerType = marker.category === 'alarm_device' ? 'alarm' : 'facility';
            var pin = L.marker([lat, lng], {
                icon: pinIcon({
                    type: markerType,
                    shape: markerShape(marker),
                    color: dotColor(markerType),
                    glyph: markerGlyph(marker),
                    legacyEmoji: markerEmoji(marker)
                }),
                title: marker.name,
                alt: markerLabel(marker) + '：' + (marker.name || '') + '，按回车查看详情'
            }).addTo(gManual);
            pin.bindPopup(popupHtml(marker.name, [markerLabel(marker), marker.description || marker.remark || '']));
            bindPinTip(pin, facilityTipText(marker));
        });
        scheduleClusters();
    }

    /* ---------------- 摄像头通道（每个通道独立展示） ---------------- */

    function canViewDevice() {
        if (typeof window.RmsCan === 'function') return window.RmsCan('device.view');
        if (Array.isArray(window.RmsPermissions)) return window.RmsPermissions.indexOf('device.view') !== -1;
        return true;
    }

    function previewUrl(opts) {
        if (window.MediaPreview && typeof window.MediaPreview.href === 'function') return window.MediaPreview.href(opts);
        var qs = new URLSearchParams();
        if (opts.deviceNo) qs.set('device', opts.deviceNo);
        if (opts.channelId) qs.set('channel', opts.channelId);
        if (opts.channelName) qs.set('channel_name', opts.channelName);
        if (opts.deviceName) qs.set('name', opts.deviceName);
        return '/device/player.html' + (qs.toString() ? '?' + qs.toString() : '');
    }

    function openMediaPreview(opts) {
        if (!opts || !opts.deviceNo) return;
        closePinTips();
        if (window.MediaPreview && typeof window.MediaPreview.open === 'function') {
            window.MediaPreview.open(opts);
            return;
        }
        location.href = previewUrl(opts);
    }

    function cameraIcon(cam) {
        return pinIcon({
            type: 'device',
            ring: cam.pending_alarms > 0 ? 'alert' : (cam.is_online ? '' : 'offline'),
            badge: cam.pending_alarms > 0 ? cam.pending_alarms : '',
            size: 16
        });
    }

    function renderCameras() {
        var group = groupOf('outdoor', 'cameras');
        if (!group) return;
        group.clearLayers();
        (state.cameras || []).forEach(function (cam) {
            var lat = Number(cam.latitude);
            var lng = Number(cam.longitude);
            if (!isFinite(lat) || !isFinite(lng)) return;
            // 通道位置按 WGS84 入库；高德底图使用 GCJ-02，显示前统一转换
            var mapPt = wgs84ToGcj02(lng, lat);
            var marker = L.marker([mapPt[0], mapPt[1]], {
                icon: cameraIcon(cam),
                title: cam.channel_name || cam.channel_id,
                alt: '摄像头：' + (cam.channel_name || cam.channel_id) + '，按回车查看详情'
            }).addTo(group);
            bindPinTip(marker, shortLabel(cam.channel_name || cam.channel_id, 16));
            marker.on('click', function (e) {
                if (e && e.originalEvent) L.DomEvent.stopPropagation(e.originalEvent);
                openMediaPreview({
                    deviceNo: cam.device_no,
                    channelId: cam.channel_id,
                    channelName: cam.channel_name || '',
                    deviceName: cam.device_name || cam.name || ''
                });
            });
        });
        scheduleClusters();
    }

    /* ---------------- 执法记录仪（Body Camera，独立设备定位） ---------------- */

    function fmtDateTime(v) {
        if (v == null || v === '') return '—';
        if (typeof window.formatDateTime === 'function') {
            try {
                var out = window.formatDateTime(v);
                if (out && out.indexOf('Invalid') === -1) return out;
            } catch (_) { /* fall through */ }
        }
        return String(v);
    }

    function bodycamOrgText(bc) {
        var parts = [bc.branch_name, bc.site_name, bc.agency_name].filter(Boolean);
        return parts.length ? parts.join(' / ') : '未归属组织';
    }

    function bodycamPopup(bc) {
        var alarm = bc.last_alarm
            ? ('最近 SOS/报警：' + fmtDateTime(bc.last_alarm.alarm_time) + ' '
                + (bc.last_alarm.description || bc.last_alarm.alarm_type || '设备级报警'))
            : '最近 SOS/报警：无';
        var mapPos = wgs84ToGcj02(Number(bc.longitude), Number(bc.latitude));
        var lines = [
            '设备类型：执法记录仪（GB28181 接入）',
            bc.binding && bc.binding.subject_label ? ('绑定对象：' + bc.binding.subject_label) : '绑定对象：未绑定',
            '所属组织：' + bodycamOrgText(bc),
            '定位坐标：' + Number(mapPos[0]).toFixed(6) + ', ' + Number(mapPos[1]).toFixed(6)
                + (bc.accuracy != null ? ('（精度 ' + bc.accuracy + ' 米）') : ''),
            '定位时间：' + fmtDateTime(bc.located_at) + ' 来源：' + (bc.source || 'gb28181'),
            '设备注册：' + (bc.register_status || 'unknown')
                + ' 视频通道：' + (bc.channel_id ? (bc.channel_online ? '在线' : '离线') : '未同步'),
            alarm
        ];
        var actions = '<div class="dc-popup-actions">';
        if (canViewDevice()) {
            if (bc.channel_id) {
                actions += '<a href="' + escapeHtml(previewUrl({
                    deviceNo: bc.device_no,
                    channelId: bc.channel_id,
                    channelName: bc.channel_name || '',
                    deviceName: bc.device_name || bc.device_no
                })) + '" data-media-preview data-device="' + escapeHtml(bc.device_no)
                    + '" data-channel="' + escapeHtml(bc.channel_id)
                    + '" data-channel-name="' + escapeHtml(bc.channel_name || '')
                    + '" data-name="' + escapeHtml(bc.device_name || bc.device_no) + '">实时预览</a>';
            }
            actions += '<a href="' + escapeHtml(deviceDetailUrl(bc.device_no)) + '" target="_blank" rel="noopener">设备详情</a>';
        }
        actions += '</div>';
        return popupHtml(bc.device_name || bc.device_no, lines, actions);
    }

    function renderBodycams() {
        var group = groupOf('outdoor', 'bodycams');
        if (!group) return;
        group.clearLayers();
        (state.bodycams || []).forEach(function (bc) {
            var lat = Number(bc.latitude);
            var lng = Number(bc.longitude);
            if (!isFinite(lat) || !isFinite(lng)) return;
            var mapPt = wgs84ToGcj02(lng, lat);
            var person = boundPerson(bc.binding, bc.person, bc.device_name || bc.device_no);
            var displayName = person
                ? personDisplayName(person, bc.device_name || bc.device_no)
                : (bc.device_name || bc.device_no);
            var marker = L.marker([mapPt[0], mapPt[1]], {
                icon: pinIcon({
                    type: person ? 'formal' : 'device',
                    ring: bc.pending_alarms > 0 ? 'alert' : (bc.register_status === 'registered' ? '' : 'offline'),
                    badge: bc.pending_alarms > 0 ? bc.pending_alarms : '',
                    size: 16
                }),
                title: displayName,
                alt: (person ? '人员：' : '执法记录仪：') + displayName + '，按回车查看详情'
            }).addTo(group);
            bindPinTip(marker, shortLabel(displayName, 16));
            marker.bindPopup(person ? personPopup(person, displayName) : bodycamPopup(bc));
        });
        scheduleClusters();
    }

    function renderIndoorCameras() {
        var group = groupOf('indoor', 'indoorCameras');
        if (!group) return;
        group.clearLayers();
        if (!state.indoorSize) return;
        (state.indoorCameras || []).forEach(function (cam) {
            if (cam.x == null || cam.y == null) return;
            var latlng = [state.indoorSize.h * (1 - Number(cam.y)), state.indoorSize.w * Number(cam.x)];
            var marker = L.marker(latlng, {
                icon: cameraIcon(cam),
                title: cam.channel_name || cam.channel_id,
                alt: '摄像头：' + (cam.channel_name || cam.channel_id) + '，按回车查看详情'
            }).addTo(group);
            bindPinTip(marker, shortLabel(cam.channel_name || cam.channel_id, 16));
            marker.on('click', function (e) {
                if (e && e.originalEvent) L.DomEvent.stopPropagation(e.originalEvent);
                openMediaPreview({
                    deviceNo: cam.device_no,
                    channelId: cam.channel_id,
                    channelName: cam.channel_name || '',
                    deviceName: cam.device_name || cam.name || ''
                });
            });
        });
        applyLayerVisibility();
        scheduleClusters();
    }

    function renderQrOutdoor() {
        var group = groupOf('outdoor', 'qrOutdoor');
        if (!group) return;
        group.clearLayers();
        state.qrPoints.forEach(function (point) {
            if (point.location_type !== 'outdoor') return;
            var lat = Number(point.latitude);
            var lng = Number(point.longitude);
            if (!isFinite(lat) || !isFinite(lng)) return;
            var marker = L.marker([lat, lng], {
                icon: pinIcon({ type: 'qr', shape: 'qr', glyph: '▦', legacyEmoji: LEGACY_ICON.qr }),
                title: point.name,
                alt: '二维码上报点：' + (point.name || '') + '，按回车查看详情'
            }).addTo(group);
            marker.bindPopup(popupHtml(point.name, ['二维码上报点', point.location_label]));
            bindPinTip(marker, shortLabel('二维码 ' + point.name, 16));
        });
        scheduleClusters();
    }

    /**
     * 事件标记点击：进入全屏呼叫详情页（与列表「详情」按钮一致）。
     */
    function bindIncidentMarker(marker, inc) {
        bindPinTip(marker, incidentTipText(inc));
        var id = Number(inc && (inc.event_id != null ? inc.event_id : inc.id));
        if (!id) return;
        marker.on('click', function (e) {
            if (e && e.originalEvent) L.DomEvent.stopPropagation(e.originalEvent);
            if (typeof window.gotoEventDetail === 'function') {
                window.gotoEventDetail(id);
                return;
            }
            var from = location.pathname + location.search;
            location.href = '/rms/event/detail/' + encodeURIComponent(id) + '?from=' + encodeURIComponent(from);
        });
    }

    function renderOutdoorIncidents() {
        var group = groupOf('outdoor', 'incidents');
        if (!group) return;
        group.clearLayers();
        state.incidents.forEach(function (inc) {
            if (inc.location_type !== 'outdoor') return;
            var lat = Number(inc.latitude);
            var lng = Number(inc.longitude);
            if (!isFinite(lat) || !isFinite(lng)) return;
            var marker = L.marker([lat, lng], {
                icon: incidentIcon(inc),
                title: inc.title,
                alt: incidentTipText(inc) + '，按回车打开事件详情'
            }).addTo(group);
            bindIncidentMarker(marker, inc);
        });
        scheduleClusters();
    }

    /* ---------------- 室内地图 ---------------- */

    function initIndoorMap() {
        if (state.indoorMap) return;
        var map = L.map('dispatch-indoor-map', {
            crs: L.CRS.Simple,
            minZoom: -4,
            maxZoom: 3,
            zoomControl: true,
            attributionControl: false
        }).setView([0, 0], 0);
        state.indoorMap = map;
        map.on('zoomend', scheduleClusters);
        map.on('moveend', scheduleClusters);
        map.on('click zoomstart dragstart', closePinTips);
        ['zones', 'indoorMarkers', 'indoorCameras', 'qrIndoor', 'indoorIncidents'].forEach(function (key) {
            state.groups.indoor[key] = L.layerGroup().addTo(map);
        });
        map.on('moveend', function () {
            if (!state.selectedFloor) return;
            var view = { center: map.getCenter(), zoom: map.getZoom() };
            state.indoorViews[state.selectedFloor.code] = view;
            if (Date.now() < state.programmaticUntil) return;
            if (state.mapUserGesture) {
                state.tempFocus = null;
                state.mapUserGesture = false;
            }
            saveIndoorViewState(state.selectedFloor.code, view);
        });
        bindUserGesture(map);
    }

    /** 记录「用户自己动了地图」：只有这类移动才写持久化视野、才结束临时视图 */
    function bindUserGesture(map) {
        var container = map.getContainer();
        var mark = function () { state.mapUserGesture = true; };
        container.addEventListener('pointerdown', mark, { passive: true });
        container.addEventListener('wheel', mark, { passive: true });
        container.addEventListener('touchmove', mark, { passive: true });
    }

    function enabledFloors(building) {
        return ((building && building.floors) || []).filter(function (f) { return Number(f.enabled) !== 0; });
    }

    function findBuilding(code) {
        var found = null;
        state.buildings.forEach(function (b) { if (b.code === code) found = b; });
        return found;
    }

    function findFloor(code) {
        var list = enabledFloors(state.selectedBuilding);
        var found = null;
        list.forEach(function (f) { if (f.code === code) found = f; });
        return found;
    }

    function renderBreadcrumb() {
        var nav = $('dc-breadcrumb');
        if (!nav) return;
        var indoor = state.mode === 'indoor' && state.selectedBuilding;
        var html = '<button type="button" class="dc-crumb' + (indoor ? '' : ' is-current') + '" data-nav="root">地图</button>';
        if (indoor) {
            html += '<span class="dc-crumb-sep">›</span>';
            html += '<button type="button" class="dc-crumb' + (state.selectedFloor ? '' : ' is-current') + '" data-nav="building">' +
                escapeHtml(state.selectedBuilding.name) + '</button>';
            if (state.selectedFloor) {
                html += '<span class="dc-crumb-sep">›</span>';
                html += '<span class="dc-crumb is-current">' + escapeHtml(state.selectedFloor.name) + '</span>';
            }
        }
        nav.innerHTML = html;
    }

    /** 楼层/建筑变化时同步通知只读订阅者（展示页的设备栏与状态） */
    function renderFloorTabs() {
        renderFloorTabsInner();
        notifyData();
    }

    function renderFloorTabsInner() {
        var box = $('dc-floor-tabs');
        if (!box) return;
        if (state.mode !== 'indoor' || !state.selectedBuilding) { box.hidden = true; box.innerHTML = ''; return; }
        var floors = enabledFloors(state.selectedBuilding);
        if (!floors.length) {
            box.hidden = false;
            box.innerHTML = '<span class="dc-crumb-sep">该建筑暂无楼层</span>';
            return;
        }
        box.hidden = false;
        box.innerHTML = floors.map(function (f) {
            var active = state.selectedFloor && state.selectedFloor.code === f.code ? ' is-active' : '';
            var noPlan = !f.active_plan ? ' is-disabled' : '';
            return '<button type="button" class="dc-floor-tab' + active + noPlan + '" data-floor="' + escapeHtml(f.code) + '">' +
                escapeHtml(f.code + ' ' + f.name) + '</button>';
        }).join('');
    }

    function clearIndoorLayers() {
        ['zones', 'indoorMarkers', 'qrIndoor', 'indoorIncidents'].forEach(function (key) {
            var group = groupOf('indoor', key);
            if (group) group.clearLayers();
        });
        if (state.indoorMap) {
            var overlays = [];
            state.indoorMap.eachLayer(function (layer) {
                if (layer instanceof L.ImageOverlay) overlays.push(layer);
            });
            overlays.forEach(function (layer) { state.indoorMap.removeLayer(layer); });
            state.indoorMap.setMaxBounds(null);
        }
        state.indoorSize = null;
    }

    function enterBuilding(code, floorCode) {
        var building = findBuilding(code);
        if (!building) return;
        clearHighlight();
        if (state.outdoorMap) {
            state.outdoorView = { center: state.outdoorMap.getCenter(), zoom: state.outdoorMap.getZoom() };
        }
        state.mode = 'indoor';
        state.selectedBuilding = building;
        state.selectedFloor = null;
        var outdoorEl = $('dispatch-map');
        var indoorEl = $('dispatch-indoor-map');
        if (outdoorEl) outdoorEl.hidden = true;
        if (indoorEl) indoorEl.hidden = false;
        initIndoorMap();
        renderBreadcrumb();
        renderFloorTabs();
        renderLayerPanel();
        setTimeout(function () { if (state.indoorMap) state.indoorMap.invalidateSize({ pan: false, animate: false }); }, 80);
        var floors = enabledFloors(building);
        if (!floors.length) {
            clearIndoorLayers();
            return;
        }
        // 恢复上次在该建筑停留的楼层（上下文保持）
        var wanted = floorCode || '';
        if (!wanted && state.savedContext && state.savedContext.building === building.code) {
            var saved = state.savedContext.floor;
            floors.forEach(function (f) { if (f.code === saved) wanted = saved; });
        }
        return selectFloor(wanted || floors[0].code);
    }

    function backToOutdoor() {
        clearHighlight();
        state.mode = 'outdoor';
        state.selectedBuilding = null;
        state.selectedFloor = null;
        state.floorToken++;
        saveContextState();
        var outdoorEl = $('dispatch-map');
        var indoorEl = $('dispatch-indoor-map');
        if (indoorEl) indoorEl.hidden = true;
        if (outdoorEl) outdoorEl.hidden = false;
        clearIndoorLayers();
        renderBreadcrumb();
        renderFloorTabs();
        renderLayerPanel();
        applyLayerVisibility();
        if (state.outdoorMap) {
            setTimeout(function () {
                state.outdoorMap.invalidateSize();
                if (state.outdoorView) state.outdoorMap.setView(state.outdoorView.center, state.outdoorView.zoom);
            }, 60);
        }
    }

    async function selectFloor(code) {
        var floor = findFloor(code);
        if (!floor) return;
        clearHighlight();
        state.selectedFloor = floor;
        state.floorToken++;
        saveContextState();
        var token = state.floorToken;
        renderBreadcrumb();
        renderFloorTabs();
        clearIndoorLayers();
        if (!floor.active_plan) {
            return;
        }
        if (!window.RtlsPlanRender) {
            return;
        }
        var resolved;
        try {
            resolved = await window.RtlsPlanRender.resolve(floor.active_plan);
        } catch (err) {
            return;
        }
        if (token !== state.floorToken || !state.indoorMap) return;
        if (!resolved || !resolved.width || !resolved.height) {
            return;
        }
        state.indoorSize = { w: resolved.width, h: resolved.height };
        var bounds = [[0, 0], [resolved.height, resolved.width]];
        L.imageOverlay(resolved.url, bounds).addTo(state.indoorMap);
        // 最大边界留 20% 余量，避免视口恰好等于边界时被反复夹取中心，造成切换时斜向抖动
        var padW = resolved.width * 0.2;
        var padH = resolved.height * 0.2;
        state.indoorMap.setMaxBounds([[-padH, -padW], [resolved.height + padH, resolved.width + padW]]);
        // 先按当前容器尺寸校正，再一次性无动画定位，避免从初始 zoom 0 动画过来
        state.indoorMap.invalidateSize({ pan: false, animate: false });
        // 默认进入时以平面图中心为视野中心，并缩放到完整可见
        var fitZoom = state.indoorMap.getBoundsZoom(bounds, false);
        state.indoorMap.setView([resolved.height / 2, resolved.width / 2], fitZoom, { animate: false });
        await Promise.all([
            loadZones(floor, token),
            loadIndoorMarkers(floor, token),
            loadIndoorCameras(floor, token)
        ]);
        renderQrIndoor();
        renderIndoorIncidents();
        applyLayerVisibility();
    }

    async function loadZones(floor, token) {
        var group = groupOf('indoor', 'zones');
        if (!group) return;
        group.clearLayers();
        state.indoorZones = [];
        try {
            var data = await getJson('/rtls/api/indoor/floors/' + floor.id + '/zones');
            if (token !== state.floorToken || !state.indoorSize) return;
            var zones = (data.zones || []).filter(function (zone) {
                return Number(zone.enabled) !== 0 && zone.polygon && zone.polygon.length >= 3;
            });
            state.indoorZones = zones;
            zones.forEach(function (zone) {
                var points = zone.polygon.map(function (p) {
                    return [state.indoorSize.h * (1 - Number(p[1])), state.indoorSize.w * Number(p[0])];
                });
                var color = ZONE_COLORS[zone.zone_type] || ZONE_COLORS.custom;
                var polygon = L.polygon(points, {
                    color: color,
                    weight: 1.5,
                    fillColor: color,
                    fillOpacity: 0.12
                }).addTo(group);
                polygon.bindTooltip(zone.name + '（' + zone.zone_id + '）', { sticky: true });
                polygon.bindPopup(popupHtml(zone.name, [zone.zone_id, zone.description || '']));
            });
        } catch (err) {
        }
    }

    async function loadIndoorMarkers(floor, token) {
        if (!groupOf('indoor', 'indoorMarkers')) return;
        state.indoorMarkers = [];
        renderIndoorMarkerLayer();
        try {
            var url = '/rtls/api/map/markers?location_type=indoor&enabled=1' +
                '&building_id=' + encodeURIComponent(state.selectedBuilding.code) +
                '&floor_id=' + encodeURIComponent(floor.code);
            var data = await getJson(url);
            if (token !== state.floorToken || !state.indoorSize) return;
            state.indoorMarkers = data.markers || [];
            renderIndoorMarkerLayer();
            renderLayerPanel();
        } catch (err) {
        }
    }

    async function loadIndoorCameras(floor, token) {
        if (!groupOf('indoor', 'indoorCameras')) return;
        state.indoorCameras = [];
        renderIndoorCameras();
        try {
            var url = '/device/api/map/cameras?location_type=indoor' +
                '&building_id=' + encodeURIComponent(state.selectedBuilding.code) +
                '&floor_id=' + encodeURIComponent(floor.code);
            var data = await getJson(url);
            if (token !== state.floorToken || !state.indoorSize) return;
            state.indoorCameras = (data && data.data) || [];
            renderIndoorCameras();
        } catch (_) {
            renderIndoorCameras();
        }
    }

    function renderIndoorMarkerLayer() {
        var group = groupOf('indoor', 'indoorMarkers');
        if (!group) return;
        group.clearLayers();
        if (!state.indoorSize) return;
        state.indoorMarkers.forEach(function (marker) {
            if (marker.x == null || marker.y == null) return;
            if (state.markerCats[marker.category] === false) return;
            var latlng = [state.indoorSize.h * (1 - Number(marker.y)), state.indoorSize.w * Number(marker.x)];
            var markerType = marker.category === 'alarm_device' ? 'alarm' : 'facility';
            var pin = L.marker(latlng, {
                icon: pinIcon({
                    type: markerType,
                    shape: markerShape(marker),
                    color: dotColor(markerType),
                    glyph: markerGlyph(marker),
                    legacyEmoji: markerEmoji(marker)
                }),
                title: marker.name,
                alt: markerLabel(marker) + '：' + (marker.name || '') + '，按回车查看详情'
            }).addTo(group);
            bindPinTip(pin, facilityTipText(marker));
            pin.bindPopup(popupHtml(marker.name, [
                markerLabel(marker),
                marker.description || '',
                marker.zone_id ? ('区域：' + marker.zone_id) : ''
            ]));
        });
        applyLayerVisibility();
        scheduleClusters();
    }

    function renderQrIndoor() {
        var group = groupOf('indoor', 'qrIndoor');
        if (!group || !state.selectedBuilding || !state.selectedFloor || !state.indoorSize) return;
        group.clearLayers();
        state.qrPoints.forEach(function (point) {
            if (point.location_type !== 'indoor') return;
            if (point.building_id !== state.selectedBuilding.code) return;
            if (point.floor_id !== state.selectedFloor.code) return;
            if (point.x == null || point.y == null) return;
            var latlng = [state.indoorSize.h * (1 - Number(point.y)), state.indoorSize.w * Number(point.x)];
            var marker = L.marker(latlng, {
                icon: pinIcon({ type: 'qr', shape: 'qr', glyph: '▦', legacyEmoji: LEGACY_ICON.qr }),
                title: point.name,
                alt: '二维码点位：' + (point.name || '') + '，按回车查看详情'
            }).addTo(group);
            marker.bindPopup(popupHtml(point.name, ['二维码点位', point.location_label]));
            bindPinTip(marker, shortLabel('二维码 ' + point.name, 16));
        });
        scheduleClusters();
    }

    function renderIndoorIncidents() {
        var group = groupOf('indoor', 'indoorIncidents');
        if (!group || !state.selectedBuilding || !state.selectedFloor || !state.indoorSize) return;
        group.clearLayers();
        state.incidents.forEach(function (inc) {
            if (inc.location_type !== 'indoor') return;
            if (inc.building_id !== state.selectedBuilding.code) return;
            if (inc.floor_id !== state.selectedFloor.code) return;
            if (inc.x == null || inc.y == null) return;
            var latlng = [state.indoorSize.h * (1 - Number(inc.y)), state.indoorSize.w * Number(inc.x)];
            var marker = L.marker(latlng, {
                icon: incidentIcon(inc),
                title: inc.title,
                alt: incidentTipText(inc) + '，按回车打开事件详情'
            }).addTo(group);
            bindIncidentMarker(marker, inc);
        });
        scheduleClusters();
    }

    /* ---------------- 数据加载 ---------------- */

    async function loadCategories() {
        try {
            var data = await getJson('/rtls/api/map/categories');
            state.categories = data.categories || [];
        } catch (_) {
            state.categories = [];
        }
    }

    async function loadBuildings() {
        try {
            var data = await getJson('/rtls/api/indoor/buildings');
            state.buildings = data.buildings || [];
            renderBuildings();
        } catch (_) {
            state.buildings = [];
        }
    }

    async function refreshOutdoor() {
        if (state.refreshing) return;
        state.refreshing = true;
        try {
            var results = await Promise.allSettled([
                getJson('/rms/api/map/devices'),
                getJson('/rtls/api/map/markers?location_type=outdoor&enabled=1'),
                getJson('/rms/api/map/qr-points'),
                getJson('/device/api/map/cameras?location_type=outdoor'),
                getJson('/device/api/map/bodycams')
            ]);
            state.fetch = {
                devices: results[0].status === 'fulfilled' ? 'ok' : 'error',
                markers: results[1].status === 'fulfilled' ? 'ok' : 'error',
                points: results[2].status === 'fulfilled' ? 'ok' : 'error'
            };
            if (results[0].status === 'fulfilled') {
                var devPayload = results[0].value || {};
                var rawDevices = Array.isArray(devPayload)
                    ? devPayload
                    : (Array.isArray(devPayload.data) ? devPayload.data : []);
                // 服务端统一返回 WGS84；地图内部统一转 GCJ-02，供标记、抽屉定位与展示页共用
                state.devices = rawDevices.map(function (d) {
                    var hasCoord = d.lat != null && d.lon != null
                        && isFinite(Number(d.lat)) && isFinite(Number(d.lon));
                    var rawLat = hasCoord ? Number(d.lat) : null;
                    var rawLon = hasCoord ? Number(d.lon) : null;
                    var pt = hasCoord ? wgs84ToGcj02(rawLon, rawLat) : [null, null];
                    return Object.assign({}, d, {
                        raw_lat: rawLat,
                        raw_lon: rawLon,
                        lat: pt[0],
                        lon: pt[1]
                    });
                });
                renderDevices(state.devices);
            } else {
                state.devices = [];
                renderDevices([]);
            }
            if (results[1].status === 'fulfilled') {
                state.markers = results[1].value.markers || [];
                renderOutdoorMarkers(state.markers);
            }
            if (results[2].status === 'fulfilled') {
                state.qrPoints = results[2].value.qr_points || [];
                state.incidents = results[2].value.incidents || [];
                renderQrOutdoor();
                renderOutdoorIncidents();
                if (state.mode === 'indoor' && state.indoorSize) {
                    renderQrIndoor();
                    renderIndoorIncidents();
                }
                // 事件完结/删除后不再出现在未完成列表：同步清掉定位高亮标点
                if (state.highlightEventId && !isActiveIncident(state.highlightEventId)) {
                    clearHighlight();
                }
            }
            if (results[3].status === 'fulfilled') {
                state.cameras = (results[3].value && results[3].value.data) || [];
            } else {
                state.cameras = [];
            }
            if (results[4] && results[4].status === 'fulfilled') {
                state.bodycams = (results[4].value && results[4].value.data) || [];
            } else {
                state.bodycams = [];
            }
            renderCameras();
            renderBodycams();
            applyLayerVisibility();
        } finally {
            state.refreshing = false;
            state.ready = true;
            notifyData();
        }
    }

    /* ---------------- 交互 ---------------- */

    function bindUi() {
        var crumb = $('dc-breadcrumb');
        if (crumb) {
            crumb.addEventListener('click', function (e) {
                var btn = e.target.closest('button[data-nav]');
                if (!btn) return;
                var nav = btn.getAttribute('data-nav');
                if (nav === 'root') backToOutdoor();
                else if (nav === 'building') {
                    var floors = enabledFloors(state.selectedBuilding);
                    if (floors.length) selectFloor(floors[0].code);
                }
            });
        }

        var floorTabs = $('dc-floor-tabs');
        if (floorTabs) {
            floorTabs.addEventListener('click', function (e) {
                var btn = e.target.closest('button[data-floor]');
                if (btn) selectFloor(btn.getAttribute('data-floor'));
            });
        }

        var layerPanel = $('dc-layer-panel');
        if (layerPanel) {
            layerPanel.addEventListener('change', function (e) {
                var catInput = e.target.closest('input[data-mcat]');
                if (catInput) {
                    state.markerCats[catInput.getAttribute('data-mcat')] = catInput.checked;
                    renderLayerPanel();
                    renderIndoorMarkerLayer();
                    saveContextState();
                    return;
                }
                var input = e.target.closest('input[data-layer]');
                if (!input) return;
                state.layers[input.getAttribute('data-layer')] = input.checked;
                renderLayerPanel();
                applyLayerVisibility();
                saveContextState();
            });
        }

        var layerToggle = $('dc-layer-toggle');
        if (layerToggle) {
            layerToggle.addEventListener('click', function () {
                var panel = $('dc-layer-panel');
                if (!panel) return;
                panel.hidden = !panel.hidden;
                layerToggle.classList.toggle('is-active', !panel.hidden);
                renderLayerPanel();
                scheduleMapResize();
            });
        }

        window.addEventListener('resize', scheduleMapResize);
        document.addEventListener('dc:view', scheduleMapResize);
        // 布局变化（侧栏折叠、卡片高度自适应、字体载入、图层面板展开）后父容器尺寸会变，
        // 必须使用尾随防抖，确保最后一次尺寸一定应用到 Leaflet。
        if (typeof ResizeObserver === 'function') {
            var observer = new ResizeObserver(scheduleMapResize);
            ['dispatch-map', 'dispatch-indoor-map'].forEach(function (id) {
                var el = $(id);
                if (el) observer.observe(el);
            });
            var canvas = document.querySelector('.rg-map-canvas');
            if (canvas) observer.observe(canvas);
        }
    }

    function debounce(fn, wait) {
        var timer = null;
        return function () {
            if (timer) clearTimeout(timer);
            timer = setTimeout(function () {
                timer = null;
                fn();
            }, wait);
        };
    }

    var syncMapSize = debounce(function () {
        if (state.outdoorMap && state.mode === 'outdoor') {
            state.outdoorMap.invalidateSize({ pan: false, animate: false });
        }
        if (state.indoorMap && state.mode === 'indoor') {
            state.indoorMap.invalidateSize({ pan: false, animate: false });
        }
        scheduleClusters();
    }, 100);

    function scheduleMapResize() {
        syncMapSize();
    }

    /* ---------------- 事件与地图联动 ---------------- */

    function clearHighlight() {
        if (state.highlightMap) {
            try { state.highlightMap.closePopup(); } catch (_) { /* ignore */ }
        }
        if (state.highlightMarker && state.highlightMap) {
            try { state.highlightMap.removeLayer(state.highlightMarker); } catch (_) { /* ignore */ }
        }
        state.highlightMarker = null;
        state.highlightMap = null;
        state.highlightEventId = null;
    }

    /** 该事件是否仍在“未完成”列表里；不在则说明已完结或已删除 */
    function isActiveIncident(eventId) {
        var id = Number(eventId);
        if (!id) return false;
        var found = false;
        state.incidents.forEach(function (inc) {
            if (Number(inc.event_id) === id) found = true;
        });
        return found;
    }

    /** 事件完结后：移除地图事件标点，并清掉“查看地图”定位高亮 */
    function syncActiveEvents(ids) {
        var active = {};
        (ids || []).forEach(function (id) {
            if (id != null) active[Number(id)] = true;
        });
        var kept = state.incidents.filter(function (inc) {
            return !!active[Number(inc.event_id)];
        });
        if (kept.length !== state.incidents.length) {
            state.incidents = kept;
            renderOutdoorIncidents();
            if (state.mode === 'indoor' && state.indoorSize) renderIndoorIncidents();
        }
        if (state.highlightEventId && !active[state.highlightEventId]) clearHighlight();
    }

    function focusIcon(event) {
        var meta = incidentPriority(event && event.priority);
        return pinIcon({
            type: 'incident',
            shape: 'triangle',
            color: meta.color,
            size: 20,
            badge: meta.level,
            extraClass: 'is-focus is-incident',
            legacyEmoji: LEGACY_ICON.incident,
            large: true
        });
    }

    function highlightOn(map, latlng, event) {
        if (!map) return;
        clearHighlight();
        var marker = L.marker(latlng, { icon: focusIcon(event), zIndexOffset: 5000 }).addTo(map);
        var title = (event.event_no ? event.event_no + ' ' : '') + (event.title || '事件');
        marker.bindPopup(popupHtml(title, [
            event.report_type || '',
            event.location_label || '',
            event.reported_at ? ('上报 ' + String(event.reported_at).replace('T', ' ').slice(0, 16)) : ''
        ]));
        marker.openPopup();
        state.highlightMarker = marker;
        state.highlightMap = map;
        state.highlightEventId = Number(event.id != null ? event.id : event.event_id) || null;
    }

    /**
     * 从调度台事件列表定位事件：
     * - 室外：回到室外地图并按经纬度定位
     * - 室内：进入对应建筑、楼层并按 x/y 定位
     * 同时补齐人员/车辆或室内设施图层，满足“显示附近资源”。
     * options.avoidDrawer：按事件详情侧栏/底部抽屉的遮挡范围做边界平移
     * options.temporary：默认 true，只作为临时视图，不写入持久化地图中心点
     */
    async function focusEvent(event, options) {
        if (!event) return false;
        var opts = options || {};
        var pad = opts.avoidDrawer ? drawerPadding() : ZERO_PAD;
        if (opts.temporary !== false && !state.tempFocus) state.tempFocus = snapshotView();
        state.mapUserGesture = false;
        var indoor = event.location_type === 'indoor' || (event.building_id && event.floor_id);
        if (indoor) {
            var building = findBuilding(event.building_id);
            if (!building) {
                return false;
            }
            state.layers.indoorMarkers = true;
            state.layers.qrIndoor = true;
            state.layers.zones = true;
            await enterBuilding(building.code, event.floor_id);
            if (state.mode !== 'indoor') return false;
            if (!state.selectedFloor || state.selectedFloor.code !== event.floor_id) {
                var floors = enabledFloors(building);
                var wanted = null;
                floors.forEach(function (f) { if (f.code === event.floor_id) wanted = f; });
                if (wanted) await selectFloor(wanted.code);
            }
            renderLayerPanel();
            applyLayerVisibility();
            if (event.x == null || event.y == null || !state.indoorSize) {
                return true;
            }
            var latlng = [state.indoorSize.h * (1 - Number(event.y)), state.indoorSize.w * Number(event.x)];
            revealPoint(state.indoorMap, L.latLng(latlng[0], latlng[1]), pad, Math.max(1, state.indoorMap.getZoom()));
            highlightOn(state.indoorMap, L.latLng(latlng[0], latlng[1]), event);
            return true;
        }

        if (event.latitude != null && event.longitude != null) {
            state.layers.personnel = true;
            backToOutdoor();
            renderLayerPanel();
            applyLayerVisibility();
            var ll = L.latLng(Number(event.latitude), Number(event.longitude));
            // backToOutdoor 会在约 60ms 后恢复浏览视野，这里延后定位，确保事件位置优先
            await delay(180);
            if (!state.outdoorMap) return false;
            state.outdoorMap.invalidateSize();
            revealPoint(state.outdoorMap, ll, pad, Math.max(state.outdoorMap.getZoom(), 16));
            highlightOn(state.outdoorMap, ll, event);
            return true;
        }

        return false;
    }

    /* ---------------- 视野控制：边界平移与临时视图 ---------------- */

    var ZERO_PAD = { left: 0, top: 0, right: 0, bottom: 0 };

    function delay(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    /** 事件详情侧栏/底部抽屉占用的像素，用于避免标记被遮挡 */
    function drawerPadding() {
        var drawer = $('drawer-event-detail');
        if (!drawer || drawer.classList.contains('hidden')) return ZERO_PAD;
        var panel = drawer.querySelector('.dc-drawer');
        if (!panel) return ZERO_PAD;
        var rect = panel.getBoundingClientRect();
        if (!rect.width || !rect.height) return ZERO_PAD;
        var w = window.innerWidth;
        var h = window.innerHeight;
        if (rect.width >= w * 0.8) {
            return { left: 0, top: 0, right: 0, bottom: Math.max(0, h - rect.top) };
        }
        return { left: 0, top: 0, right: Math.max(0, w - rect.left), bottom: 0 };
    }

    function visibleBox(map, pad) {
        var size = map.getSize();
        var box = {
            left: Math.max(0, pad.left),
            top: Math.max(0, pad.top),
            right: size.x - Math.max(0, pad.right),
            bottom: size.y - Math.max(0, pad.bottom)
        };
        // 遮挡过多时退化为整屏，保证始终有可用视区
        if (box.right - box.left < 120) { box.left = 0; box.right = size.x; }
        if (box.bottom - box.top < 120) { box.top = 0; box.bottom = size.y; }
        return box;
    }

    /** 标记已合适可见则不动；被遮挡或贴边时做最小必要平移 */
    function panMinimalIntoView(map, latlng, pad, margin) {
        var box = visibleBox(map, pad);
        var m = margin == null ? 48 : margin;
        var left = box.left + m;
        var top = box.top + m;
        var right = box.right - m;
        var bottom = box.bottom - m;
        if (right <= left || bottom <= top) {
            left = box.left; top = box.top; right = box.right; bottom = box.bottom;
        }
        var pt = map.latLngToContainerPoint(latlng);
        if (pt.x >= left && pt.x <= right && pt.y >= top && pt.y <= bottom) return false;
        var dx = pt.x < left ? (left - pt.x) : (pt.x > right ? (right - pt.x) : 0);
        var dy = pt.y < top ? (top - pt.y) : (pt.y > bottom ? (bottom - pt.y) : 0);
        var cp = map.latLngToContainerPoint(map.getCenter());
        var next = map.containerPointToLatLng(L.point(cp.x - dx, cp.y - dy));
        state.programmaticUntil = Date.now() + 900;
        map.panTo(next, { animate: true, duration: 0.3 });
        return true;
    }

    /** 视野外：先定位到该点，再把它落到未遮挡区域的可视中心附近 */
    function centerInVisible(map, latlng, pad, zoom) {
        var box = visibleBox(map, pad);
        var target = L.point((box.left + box.right) / 2, (box.top + box.bottom) / 2);
        state.programmaticUntil = Date.now() + 900;
        map.setView(latlng, zoom == null ? map.getZoom() : zoom, { animate: false });
        var pt = map.latLngToContainerPoint(latlng);
        if (Math.abs(pt.x - target.x) < 2 && Math.abs(pt.y - target.y) < 2) return;
        var size = map.getSize();
        var next = map.containerPointToLatLng(L.point(
            size.x / 2 + (pt.x - target.x),
            size.y / 2 + (pt.y - target.y)
        ));
        map.panTo(next, { animate: true, duration: 0.3 });
    }

    function revealPoint(map, latlng, pad, zoom) {
        if (!map || !latlng) return false;
        if (!map.getBounds().contains(latlng)) {
            centerInVisible(map, latlng, pad, zoom);
            return true;
        }
        return panMinimalIntoView(map, latlng, pad, 48);
    }

    function snapshotView() {
        if (state.mode === 'indoor' && state.selectedFloor && state.indoorMap) {
            return {
                mode: 'indoor',
                building: state.selectedBuilding ? state.selectedBuilding.code : '',
                floor: state.selectedFloor.code,
                center: state.indoorMap.getCenter(),
                zoom: state.indoorMap.getZoom()
            };
        }
        if (state.outdoorMap) {
            return { mode: 'outdoor', center: state.outdoorMap.getCenter(), zoom: state.outdoorMap.getZoom() };
        }
        return null;
    }

    /** 结束临时视图，回到用户原来的地图位置（P1-10 上下文保持） */
    async function restoreUserView() {
        var snap = state.tempFocus;
        state.tempFocus = null;
        clearHighlight();
        if (!snap) return false;
        state.programmaticUntil = Date.now() + 900;
        state.mapUserGesture = false;
        if (snap.mode === 'indoor' && snap.building) {
            var samePlace = state.mode === 'indoor' && state.selectedBuilding
                && state.selectedBuilding.code === snap.building
                && state.selectedFloor && state.selectedFloor.code === snap.floor;
            if (!samePlace) {
                await enterBuilding(snap.building, snap.floor);
                await delay(140);
            }
            if (state.indoorMap && snap.center) state.indoorMap.setView(snap.center, snap.zoom, { animate: false });
            return true;
        }
        if (state.mode === 'indoor') {
            backToOutdoor();
            await delay(160);
        }
        if (state.outdoorMap && snap.center) state.outdoorMap.setView(snap.center, snap.zoom, { animate: true });
        return true;
    }

    /** 只读定位到坐标（展示页点击设备行使用）：不写入任何持久化状态 */
    function focusLatLng(lat, lng, zoom) {
        var la = Number(lat);
        var ln = Number(lng);
        if (!isFinite(la) || !isFinite(ln)) return false;
        if (state.mode === 'indoor') backToOutdoor();
        state.programmaticUntil = Date.now() + 900;
        state.mapUserGesture = false;
        setTimeout(function () {
            if (!state.outdoorMap) return;
            state.outdoorMap.invalidateSize();
            state.outdoorMap.setView([la, ln], zoom || Math.max(state.outdoorMap.getZoom(), 16), { animate: true });
        }, 90);
        return true;
    }

    /** 首次进入且无已保存视野时，把视野落到真实对象上，避免固定停在城市中心 */
    function fitToData() {
        if (!state.outdoorMap) return false;
        var pts = [];
        (state.devices || []).forEach(function (d) {
            if (!d || d.lat == null || d.lon == null) return;
            var la = Number(d.lat);
            var ln = Number(d.lon);
            if (isFinite(la) && isFinite(ln)) pts.push([la, ln]);
        });
        (state.buildings || []).forEach(function (b) {
            if (!b || Number(b.enabled) === 0) return;
            var c = buildingCenter(b);
            if (c) pts.push(c);
        });
        if (!pts.length) return false;
        state.programmaticUntil = Date.now() + 900;
        if (pts.length === 1) {
            state.outdoorMap.setView(pts[0], 16, { animate: false });
            return true;
        }
        state.outdoorMap.fitBounds(L.latLngBounds(pts), { padding: [56, 56], maxZoom: 17, animate: false });
        return true;
    }

    /* ---------------- 事件位置选点 ---------------- */

    var pickState = null;

    function isIndoorPick() {
        return state.mode === 'indoor' && !!(state.selectedBuilding && state.selectedFloor)
            && !!state.indoorSize && Number(state.indoorSize.w) > 0 && Number(state.indoorSize.h) > 0;
    }

    /** 归一化坐标点是否落在区域多边形内（射线法） */
    function pointInPolygon(x, y, polygon) {
        var inside = false;
        for (var i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
            var xi = Number(polygon[i][0]);
            var yi = Number(polygon[i][1]);
            var xj = Number(polygon[j][0]);
            var yj = Number(polygon[j][1]);
            var intersect = ((yi > y) !== (yj > y))
                && (x < (xj - xi) * (y - yi) / ((yj - yi) || 1e-12) + xi);
            if (intersect) inside = !inside;
        }
        return inside;
    }

    /** 当前楼层选点所属区域（未命中返回 null） */
    function zoneAt(x, y) {
        var list = state.indoorZones || [];
        for (var i = 0; i < list.length; i++) {
            var zone = list[i];
            if (zone && zone.polygon && pointInPolygon(x, y, zone.polygon)) return zone;
        }
        return null;
    }

    function indoorLocationAt(latlng) {
        var w = Number(state.indoorSize && state.indoorSize.w) || 0;
        var h = Number(state.indoorSize && state.indoorSize.h) || 0;
        if (!w || !h || !state.selectedBuilding || !state.selectedFloor) return null;
        var x = Number(latlng.lng) / w;
        var y = 1 - Number(latlng.lat) / h;
        if (!isFinite(x) || !isFinite(y)) return null;
        // 点在平面图范围外时不取最近边，避免把标点落到错误的墙上
        if (x < 0 || x > 1 || y < 0 || y > 1) return null;
        var plan = state.selectedFloor.active_plan;
        var zone = zoneAt(x, y);
        return {
            location_type: 'indoor',
            building_id: state.selectedBuilding.code,
            floor_id: state.selectedFloor.code,
            floor_plan_id: plan && plan.id ? Number(plan.id) : null,
            x: Number(x.toFixed(6)),
            y: Number(y.toFixed(6)),
            zone_id: zone ? zone.zone_id : null,
            zone_name: zone ? (zone.name || '') : '',
            building_name: state.selectedBuilding.name || '',
            floor_name: state.selectedFloor.name || ''
        };
    }

    function outdoorLocationAt(latlng) {
        return {
            location_type: 'outdoor',
            latitude: Number(Number(latlng.lat).toFixed(6)),
            longitude: Number(Number(latlng.lng).toFixed(6))
        };
    }

    function endPick(location) {
        if (!pickState) return;
        var p = pickState;
        pickState = null;
        try { p.map.off('click', p.onClick); } catch (_) { /* ignore */ }
        try { p.container.classList.remove('is-picking'); } catch (_) { /* ignore */ }
        document.removeEventListener('keydown', p.onKey, true);
        p.resolve(location || null);
    }

    /**
     * 事件位置选点：返回 Promise。
     * - 室外模式：点击地图取经纬度
     * - 室内模式（已选楼层平面图）：点击平面取归一化 x/y
     * 按 Esc 取消，resolve(null)。
     */
    function pickLocation() {
        if (pickState) endPick(null);
        return new Promise(function (resolve) {
            var indoor = isIndoorPick();
            var map = indoor ? state.indoorMap : state.outdoorMap;
            if (!map) { resolve(null); return; }
            try { map.invalidateSize(); } catch (_) { /* ignore */ }
            var container = map.getContainer();
            container.classList.add('is-picking');
            var onKey = function (ev) {
                if (ev.key === 'Escape') {
                    ev.preventDefault();
                    endPick(null);
                }
            };
            pickState = {
                resolve: resolve,
                map: map,
                container: container,
                onKey: onKey,
                onClick: function (e) {
                    var loc = indoor ? indoorLocationAt(e.latlng) : outdoorLocationAt(e.latlng);
                    if (!loc) {
                        return;
                    }
                    endPick(loc);
                }
            };
            map.on('click', pickState.onClick);
            document.addEventListener('keydown', onKey, true);
        });
    }

    /** 取当前地图视野中心作为事件位置 */
    function locationAtCenter() {
        var indoor = isIndoorPick();
        var map = indoor ? state.indoorMap : state.outdoorMap;
        if (!map) return null;
        return indoor ? indoorLocationAt(map.getCenter()) : outdoorLocationAt(map.getCenter());
    }

    function cancelPick() { endPick(null); }

    /**
     * 标记样式回滚开关：'shape'（默认，形状语言）| 'legacy'（旧版圆形 emoji）
     * 仅切换图形，不改事件绑定与权限。
     */
    function setMarkerStyle(mode) {
        var next = String(mode || '').toLowerCase() !== 'legacy';
        if (MARKER_STYLE.shape === next) return getMarkerStyle();
        MARKER_STYLE.shape = next;
        renderBuildings();
        if (state.devices) renderDevices(state.devices);
        renderOutdoorMarkers(state.markers || []);
        renderQrOutdoor();
        renderOutdoorIncidents();
        if (state.mode === 'indoor' && state.indoorSize) {
            renderIndoorMarkerLayer();
            renderQrIndoor();
            renderIndoorIncidents();
        }
        return getMarkerStyle();
    }

    function getMarkerStyle() { return MARKER_STYLE.shape ? 'shape-v1' : 'legacy'; }

    /* ---------------- 对外只读快照（独立地图展示页复用） ---------------- */

    function buildSnapshot() {
        var devices = state.devices || [];
        var offline = 0;
        var located = 0;
        devices.forEach(function (d) {
            if (!d) return;
            if (d.isOffline) offline += 1;
            if (d.lat != null && d.lon != null && isFinite(Number(d.lat)) && isFinite(Number(d.lon))) located += 1;
        });
        return {
            ready: !!state.ready,
            mode: state.mode,
            building: state.selectedBuilding
                ? { code: state.selectedBuilding.code, name: state.selectedBuilding.name } : null,
            floor: state.selectedFloor
                ? { code: state.selectedFloor.code, name: state.selectedFloor.name } : null,
            buildings: state.buildings || [],
            devices: devices,
            offlineCount: offline,
            locatedCount: located,
            incidents: state.incidents || [],
            markers: state.markers || [],
            categories: state.categories || [],
            fetch: state.fetch,
            layers: state.layers
        };
    }

    function notifyData() {
        var snap = buildSnapshot();
        (state.listeners || []).forEach(function (fn) {
            try { fn(snap); } catch (err) { console.warn('[dispatch-map] 数据订阅回调失败', err); }
        });
    }

    /** 只读订阅：供展示页渲染设备栏，不暴露任何写操作 */
    function onData(fn) {
        if (typeof fn !== 'function') return function () {};
        state.listeners.push(fn);
        if (state.ready) {
            try { fn(buildSnapshot()); } catch (_) { /* ignore */ }
        }
        return function () {
            var i = state.listeners.indexOf(fn);
            if (i !== -1) state.listeners.splice(i, 1);
        };
    }

    window.DispatchMap = {
        focusEvent: focusEvent,
        restoreUserView: restoreUserView,
        focusLatLng: focusLatLng,
        enterBuilding: enterBuilding,
        backToOutdoor: backToOutdoor,
        syncActiveEvents: syncActiveEvents,
        pickLocation: pickLocation,
        locationAtCenter: locationAtCenter,
        cancelPick: cancelPick,
        setMarkerStyle: setMarkerStyle,
        getMarkerStyle: getMarkerStyle,
        onData: onData,
        getSnapshot: buildSnapshot,
        toMapPoint: wgs84ToGcj02,
        showTrack: showTrack,
        showTracks: showTracks,
        clearTrack: clearTrack,
        focusDevice: function (lat, lng) { focusLatLng(lat, lng, 17); },
        refresh: function () { return refreshOutdoor(); }
    };

    async function init() {
        if (!$('dispatch-map')) return;
        // 恢复上次的地图视野、楼层与图层（只存前端，不含任何凭证）
        var viewData = readViewState();
        if (!viewData.outdoor && INHERIT_VIEW_KEY) {
            var inheritedView = readRaw(INHERIT_VIEW_KEY);
            if (inheritedView) viewData = inheritedView;
        }
        var outdoorView = validView(viewData.outdoor);
        var saved = readSavedLocation();
        if (outdoorView) {
            state.outdoorView = outdoorView;
        } else if (saved) {
            state.outdoorView = { center: L.latLng(saved[0], saved[1]), zoom: LOCATE_ZOOM };
        }
        if (viewData.indoor && typeof viewData.indoor === 'object') {
            Object.keys(viewData.indoor).forEach(function (code) {
                var v = validView(viewData.indoor[code]);
                if (v) state.indoorViews[code] = v;
            });
        }
        state.savedContext = readContextState();
        if (!state.savedContext && INHERIT_CONTEXT_KEY) {
            state.savedContext = readRaw(INHERIT_CONTEXT_KEY);
        }
        if (state.savedContext && state.savedContext.layers) {
            LAYERS.forEach(function (item) {
                if (typeof state.savedContext.layers[item[0]] === 'boolean') {
                    state.layers[item[0]] = state.savedContext.layers[item[0]];
                }
            });
        }
        if (state.savedContext && state.savedContext.markerCats && typeof state.savedContext.markerCats === 'object') {
            state.markerCats = state.savedContext.markerCats;
        }
        initOutdoorMap();
        bindUi();
        renderLayerPanel();
        renderBreadcrumb();
        await Promise.all([loadCategories(), loadBuildings()]);
        await refreshOutdoor();
        // 首次进入且无历史视野：把视野落到真实对象（展示页使用）
        if (MAP_CFG.fitToData === true && !saved && !outdoorView) fitToData();
        // 展示页需要继承调度台当前的室内楼层；调度台自身保持原行为
        if (RESTORE_CONTEXT && state.savedContext && state.savedContext.building && state.savedContext.floor
            && findBuilding(state.savedContext.building)) {
            try {
                await enterBuilding(state.savedContext.building, state.savedContext.floor);
            } catch (_) { /* 楼层恢复失败不影响室外地图 */ }
        }
        if (AUTO_LOCATE) {
            setTimeout(function () { locateSelf(); }, 400);
        }
        state.timer = setInterval(function () {
            if (!document.hidden) refreshOutdoor();
        }, 10000);
        setTimeout(function () { if (state.outdoorMap) state.outdoorMap.invalidateSize(); }, 150);
    }

    document.addEventListener('DOMContentLoaded', init);
})();
