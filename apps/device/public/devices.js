(function () {
    'use strict';

    var state = {
        page: 1,
        size: 20,
        total: 0,
        items: [],
        category: '',
        current: null,
        org: { branches: [], sites: [], agencies: [] },
        orgLoaded: false,
        mqttHint: null,
        permissions: []
    };

    var DETAIL_NO = '';
    try {
        var detailMatch = location.pathname.match(/\/devices\/detail\/([^/]+)\/?$/);
        DETAIL_NO = detailMatch ? decodeURIComponent(detailMatch[1]) : '';
    } catch (_) { DETAIL_NO = ''; }
    var DETAIL_MODE = !!DETAIL_NO;
    var NEW_MODE = /\/devices\/new\/?$/.test(location.pathname);

    function isPhoneViewport() {
        return !!(window.matchMedia && window.matchMedia('(max-width: 640px)').matches);
    }

    function enterEditPage() {
        document.body.classList.add('dev-edit-route');
        var list = $('dev-list-page');
        if (list) list.hidden = true;
        document.title = '登记设备';
        var section = document.querySelector('.workbar-section');
        if (section) section.textContent = '设备管理 / 登记设备';
        var back = $('dev-detail-back');
        if (back) {
            back.hidden = false;
            back.addEventListener('click', function () { location.assign('/device/devices.html'); });
        }
    }

    function deviceDetailUrl(deviceNo, from) {
        var base = '/device/devices/detail/' + encodeURIComponent(deviceNo || '');
        return from ? (base + '?from=' + encodeURIComponent(from)) : base;
    }

    function readFrom() {
        var from = new URLSearchParams(location.search).get('from') || '';
        if (!from) return '';
        try {
            var url = new URL(from, location.origin);
            if (url.origin !== location.origin) return '';
            if (url.pathname === location.pathname) return '';
            return url.pathname + url.search;
        } catch (_) { return ''; }
    }

    function goBack() {
        var btn = $('dev-detail-back');
        var from = readFrom();
        if (btn) {
            if (from) btn.setAttribute('data-pn-from', from);
            else btn.removeAttribute('data-pn-from');
            btn.setAttribute('data-pn-fallback', '/device/devices.html');
        }
        if (window.PlatformNav) { PlatformNav.back(btn); return; }
        if (from) { location.assign(from); return; }
        location.assign('/device/devices.html');
    }

    function hasPerm(code) {
        return state.permissions.indexOf(code) !== -1;
    }

    async function loadSession() {
        try {
            var res = await api('/api/session');
            state.permissions = (res && res.permissions) || [];
        } catch (_) {
            state.permissions = [];
        }
        var nav = $('nav-parsers');
        if (nav) nav.hidden = !hasPerm('device.parser.manage');
        var addBtn = $('btn-add');
        if (addBtn) addBtn.hidden = !hasPerm('device.manage');
    }

    var CATEGORY_LABELS = {
        '': '全部设备',
        location: '定位设备',
        av: '音视频设备',
        sensor_button: '传感器与按钮',
        other: '其他'
    };
    var TYPE_LABELS = {
        gps: '定位设备',
        camera: '摄像机',
        bodycam: '执法记录仪',
        sensor: '传感器/按钮',
        other: '其他设备'
    };

    function $(id) { return document.getElementById(id); }

    function typeLabel(value) {
        return TYPE_LABELS[value] || value || '其他设备';
    }

    function esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function toast(message, isError) {
        if (window.Feed && window.Feed.toast) {
            window.Feed.toast(message, { type: isError ? 'error' : 'success' });
        } else {
            console[isError ? 'error' : 'log'](message);
        }
    }

    async function api(url, options) {
        var opts = options || {};
        var init = {
            method: opts.method || 'GET',
            credentials: 'same-origin',
            headers: { 'Accept': 'application/json' }
        };
        if (opts.body !== undefined) {
            init.headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(opts.body);
        }
        var res = await fetch(url, init);
        var data = null;
        try { data = await res.json(); } catch (_) { data = null; }
        if (!res.ok || (data && data.success === false)) {
            var err = new Error((data && data.message) || ('请求失败（' + res.status + '）'));
            err.status = res.status;
            throw err;
        }
        return data;
    }

    function fmt(value) {
        if (!value) return '—';
        var d = new Date(value);
        if (isNaN(d.getTime())) return String(value);
        function p(n) { return String(n).padStart(2, '0'); }
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
            ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function statusTag(status) {
        var map = {
            enabled: ['启用', 'ok'],
            disabled: ['停用', 'warn'],
            retired: ['退役', 'muted']
        };
        var v = map[status] || [status || '未知', 'muted'];
        return '<span class="dev-tag ' + v[1] + '">' + esc(v[0]) + '</span>';
    }

    var PROTOCOL_LABELS = { mqtt: 'MQTT', gb28181: 'GB28181', rs232: 'RS232' };

    function protocolLabel(value) {
        return PROTOCOL_LABELS[value] || value || '—';
    }

    function deviceProtocol(d) {
        if (d && d.access_protocol) return d.access_protocol;
        if (d && d._gb && d._gb.bound) return 'gb28181';
        var t = d && d.service_type;
        if (t === 'gps_mqtt' || t === 'mqtt') return 'mqtt';
        return t === 'gb28181' || t === 'rs232' ? t : '';
    }

    function serviceTag(d) {
        var protocol = deviceProtocol(d);
        if (!protocol) return '<span class="dev-tag muted">未配置</span>';
        var enabled = !d.service_type || d.service_enabled === true;
        return '<span class="dev-tag ' + (enabled ? 'ok' : 'muted') + '">' + esc(protocolLabel(protocol)) + '</span>';
    }

    function orgPlainText(d) {
        if (!d) return '';
        if (d.is_shared) return '共享设备';
        if (!d.branch_id) return '未归属';
        var parts = [d.branch_name || ('分局 #' + d.branch_id)];
        if (d.site_id) parts.push(d.site_name || ('站点 #' + d.site_id));
        if (d.agency_id) parts.push(d.agency_name || ('单位 #' + d.agency_id));
        return parts.join(' / ');
    }

    function orgText(d) {
        if (d.is_shared || !d.branch_id) return '<span class="dev-empty-inline">' + esc(orgPlainText(d)) + '</span>';
        return esc(orgPlainText(d));
    }

    function closeModal(id) {
        var el = $(id);
        if (el) el.hidden = true;
    }

    function openModal(id) {
        var el = $(id);
        if (el) el.hidden = false;
    }

    async function confirmAction(opts) {
        if (window.UI && window.UI.confirm) return window.UI.confirm(opts);
        return window.confirm((opts.title || '请确认') + '\n' + (opts.message || ''));
    }

    async function promptInput(opts) {
        if (window.UI && window.UI.prompt) return window.UI.prompt(opts);
        return window.prompt((opts.title ? opts.title + '\n' : '') + (opts.message || ''), opts.value || '');
    }

    /* ---------------- 列表 ---------------- */
    function setEmpty(text, showRetry) {
        $('dev-empty-text').textContent = text;
        $('dev-retry').hidden = !showRetry;
    }

    function setSideOpen(open) {
        var side = $('dev-side');
        var toggle = $('dev-side-toggle');
        if (!side || !toggle) return;
        side.classList.toggle('is-open', open);
        toggle.setAttribute('aria-expanded', String(open));
    }

    function renderCounts(counts) {
        var c = counts || null;
        document.querySelectorAll('#dev-cats [data-count]').forEach(function (el) {
            var key = el.getAttribute('data-count');
            if (!c || c[key] == null) { el.textContent = '—'; return; }
            el.textContent = String(Number(c[key]) || 0);
        });
    }

    function setCategory(category) {
        state.category = category || '';
        state.page = 1;
        $('dev-side-current').textContent = CATEGORY_LABELS[state.category] || state.category;
        document.querySelectorAll('#dev-cats .dev-cat').forEach(function (btn) {
            btn.setAttribute('aria-pressed', String(btn.getAttribute('data-category') === state.category));
        });
        if (window.matchMedia && window.matchMedia('(max-width: 900px)').matches) setSideOpen(false);
        loadDevices();
    }

    async function loadDevices() {
        var empty = $('dev-empty');
        var table = $('dev-table');
        empty.hidden = false;
        setEmpty('正在读取设备…', false);
        var params = new URLSearchParams({
            page: String(state.page), size: String(state.size)
        });
        var q = $('dev-search').value.trim();
        if (q) params.set('q', q);
        var status = $('dev-status-filter').value;
        if (status) params.set('status', status);
        var type = $('dev-type-filter').value;
        if (type) params.set('type', type);
        var protocol = $('dev-protocol-filter').value;
        if (protocol) params.set('protocol', protocol);
        if (state.category) params.set('category', state.category);
        try {
            var res = await api('/device/api/devices?' + params.toString());
            state.items = (res.data && res.data.items) || [];
            state.total = (res.data && res.data.total) || 0;
            renderCounts(res.data && res.data.counts);
            renderTable();
        } catch (err) {
            state.items = [];
            state.total = 0;
            renderCounts(null);
            $('dev-count').textContent = '0 台';
            $('dev-pager').hidden = true;
            table.hidden = true;
            empty.hidden = false;
            setEmpty(err.message || '读取设备失败', true);
        }
    }

    function runtimeTag(d) {
        var state = d.online_state || (d.online ? 'online' : (d.status === 'enabled' ? 'unknown' : 'disabled'));
        if (state === 'online') return '<span class="dev-tag ok">在线</span>';
        if (state === 'disabled') return '<span class="dev-tag muted">停用</span>';
        if (state === 'offline') return '<span class="dev-tag muted">离线</span>';
        return '<span class="dev-tag muted">未知</span>';
    }

    function findDeviceItem(deviceNo) {
        return (state.items || []).filter(function (x) {
            return String(x.device_no) === String(deviceNo);
        })[0] || null;
    }

    function hasAlarmEntry(d) {
        var alarm = d.alarm || {};
        return !!((d.capabilities && d.capabilities.alarm) || alarm.last_alarm || Number(alarm.pending_alarms) > 0);
    }

    function positionStateText(pos) {
        if (!pos) return '无有效定位';
        if (pos.position_state_label) return pos.position_state_label;
        if (pos.valid || pos.position_state === 'realtime') return '实时定位';
        if (pos.state === 'disabled' || pos.position_state === 'disabled') return '设备停用';
        if (pos.state === 'invalid' || pos.position_state === 'invalid') return '定位异常';
        if (pos.last_at || pos.last_latitude != null || (pos.sources && pos.sources.length)) return '最后已知位置';
        return '无有效定位';
    }

    function onlineStateText(d) {
        var runtime = d.runtime || {};
        var s = d.online_state || runtime.online_state || '';
        if (s === 'online') return '在线';
        if (s === 'offline') return '离线';
        if (s === 'disabled') return '停用';
        if (s === 'unknown' || !s) return '未知';
        return s;
    }

    function posTagClass(state) {
        if (state === 'realtime') return 'ok';
        if (state === 'invalid') return 'warn';
        return 'muted';
    }

    function renderPositionSection(d) {
        var runtime = d.runtime || {};
        var pos = runtime.position || d.position || null;
        var gbPos = d._gb && d._gb.position ? d._gb.position : null;
        if (!pos && gbPos) {
            pos = {
                valid: !!gbPos.valid,
                state: gbPos.valid ? 'fresh' : (gbPos.state === 'invalid' ? 'invalid' : 'expired'),
                position_state: gbPos.state || (gbPos.valid ? 'realtime' : (gbPos.fresh ? 'invalid' : 'last_known')),
                position_state_label: gbPos.state_label,
                latitude: gbPos.latitude, longitude: gbPos.longitude, at: gbPos.located_at,
                received_at: gbPos.received_at,
                source_label: 'GB28181 定位', accuracy: gbPos.accuracy, sources: []
            };
        }
        var caps = d.capabilities || runtime.capabilities || {};
        var hasPositionData = !!(pos && ((pos.sources && pos.sources.length) || pos.at || pos.last_at));
        var positioningCapable = !!caps.position || d.device_type === 'gps' || d.device_type === 'bodycam';
        if (!positioningCapable && !hasPositionData) return '';
        var html = '<div class="dev-section dev-position-section" id="dev-position-section"><h4>实时位置</h4>';
        if (!pos) {
            html += '<p class="dev-empty-inline">无有效定位。</p>';
        } else {
            var state = pos.position_state || (pos.valid ? 'realtime' : (pos.state === 'invalid' ? 'invalid'
                : ((pos.last_at || pos.last_latitude != null || (pos.sources && pos.sources.length)) ? 'last_known' : 'none')));
            var stateLabel = positionStateText(pos);
            var valid = !!pos.valid && state === 'realtime';
            html += '<div class="dev-inline">' +
                '<span class="dev-tag ' + posTagClass(state) + '">' + esc(stateLabel) + '</span>' +
                (pos.source_label ? '<span class="dev-tag muted">' + esc(pos.source_label) + '</span>' : '') +
                (runtimeTag(d) || '') +
                '</div><div class="dev-grid">';
            if (valid && pos.latitude != null && pos.longitude != null) {
                html += kv('当前坐标', Number(pos.latitude).toFixed(6) + ', ' + Number(pos.longitude).toFixed(6));
            } else if (pos.last_latitude != null && pos.last_longitude != null) {
                html += kv('最后已知坐标', Number(pos.last_latitude).toFixed(6) + ', ' + Number(pos.last_longitude).toFixed(6));
            } else {
                html += kv('当前坐标', '—');
            }
            html += kv('定位状态', stateLabel);
            html += kv('最后定位时间', fmt(pos.at || pos.last_at));
            html += kv('定位来源', pos.source_label || pos.last_source_label || '—');
            if (pos.accuracy != null) html += kv('定位精度', Number(pos.accuracy) + ' 米');
            if (pos.speed != null) html += kv('速度', Number(pos.speed));
            if (pos.direction != null) html += kv('方向', Number(pos.direction) + '°');
            html += kv('设备在线状态', onlineStateText(d));
            html += kv('位置更新时间', fmt(pos.received_at || pos.updated_at || pos.at));
            html += '</div>';
            var sources = pos.sources || [];
            if (sources.length > 1) {
                html += '<ul class="dev-list">' + sources.map(function (s) {
                    var sState = s.valid ? 'realtime' : (s.state === 'invalid' ? 'invalid'
                        : (s.latitude != null && s.longitude != null ? 'last_known' : 'none'));
                    var sLabel = s.state_label || (sState === 'realtime' ? '实时定位' : (sState === 'invalid' ? '定位异常' : (sState === 'last_known' ? '最后已知位置' : '无有效定位')));
                    return '<li>' + esc(s.source_label || s.type) +
                        ' <span class="meta">' + esc(sLabel + (s.at ? ' ' + fmt(s.at) : '')) + '</span>' +
                        (s.latitude != null && s.longitude != null
                            ? ' <span class="meta">' + Number(s.latitude).toFixed(6) + ', ' + Number(s.longitude).toFixed(6) + '</span>' : '') +
                        '</li>';
                }).join('') + '</ul>';
            }
            if (valid && pos.latitude != null && pos.longitude != null) {
                html += '<div class="dev-live-map" id="dev-live-map" aria-label="设备实时位置地图"></div>' +
                    '<p class="dev-note">设备定位数据来自统一 RTLS 位置体系；坐标系：库内与接口统一 WGS84，地图按高德 GCJ-02 底图转换显示；状态判定以服务端统一时效阈值为准。</p>';
            } else {
                html += '<p class="dev-note">' + (state === 'invalid' ? '最近一次上报的位置数据无效或不合法，已隔离，不作为有效位置。'
                    : (state === 'last_known' ? '当前没有时效范围内的新定位，上方展示的是最后已知位置，不标记为实时位置。'
                        : '暂无有效定位记录。')) + '</p>';
            }
        }
        html += '</div>';
        return html;
    }

    function toLocalInputValue(ms) {
        var d = new Date(ms);
        function p(n) { return String(n).padStart(2, '0'); }
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
            + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function inputToServerTime(value) {
        var v = String(value || '').trim();
        if (!v) return '';
        return v.replace('T', ' ') + (v.length === 16 ? ':00' : '');
    }

    function fmtDateTime(value) {
        if (!value) return '—';
        var d = new Date(value);
        if (isNaN(d.getTime())) return String(value);
        function p(n) { return String(n).padStart(2, '0'); }
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
            + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }

    function deviceHasPositionContext(d) {
        var runtime = d.runtime || {};
        var caps = d.capabilities || runtime.capabilities || {};
        if (caps.position || d.device_type === 'gps' || d.device_type === 'bodycam') return true;
        var pos = runtime.position || d.position || null;
        if (pos && ((pos.sources && pos.sources.length) || pos.at || pos.last_at)) return true;
        if (pos && pos.latitude != null && pos.longitude != null) return true;
        return !!(d._gb && d._gb.position);
    }

    function renderTrackSection(d) {
        if (!hasPerm('rtls.history.view')) return '';
        if (!deviceHasPositionContext(d)) return '';
        var now = Date.now();
        var fromVal = toLocalInputValue(now - 24 * 3600 * 1000);
        // 结束时间取到下一分钟，避免当前分钟内的最新定位被截断
        var toVal = toLocalInputValue(now + 60 * 1000);
        var sources = [
            ['', '全部来源'], ['mqtt', 'MQTT 定位'], ['rs232', 'RS232 定位'],
            ['gb28181', 'GB28181 定位'], ['client', '设备客户端定位']
        ].map(function (it) {
            return '<option value="' + it[0] + '">' + esc(it[1]) + '</option>';
        }).join('');
        return '<div class="dev-section dev-track-section" id="dev-track-section">' +
            '<h4>历史轨迹</h4>' +
            '<p class="dev-note">按时间范围查询设备历史位置并在现有地图组件上绘制、查看节点与回放；查询范围最长 90 天，地图抽稀显示不删除原始记录。</p>' +
            '<form id="dev-track-form" class="dev-track-form" novalidate>' +
            '<div class="field-grid dev-track-grid">' +
            '<div class="field"><label for="dev-track-from">开始时间</label>' +
            '<input class="work-field" type="datetime-local" id="dev-track-from" value="' + esc(fromVal) + '"></div>' +
            '<div class="field"><label for="dev-track-to">结束时间</label>' +
            '<input class="work-field" type="datetime-local" id="dev-track-to" value="' + esc(toVal) + '"></div>' +
            '<div class="field"><label for="dev-track-source">定位来源</label>' +
            '<select class="work-field" id="dev-track-source">' + sources + '</select></div>' +
            '</div>' +
            '<div class="dev-inline dev-track-actions">' +
            '<button type="submit" class="work-button primary small" id="dev-track-query">查询轨迹</button>' +
            '<button type="button" class="work-button small" id="dev-track-clear">清除</button>' +
            '<button type="button" class="work-button small" id="dev-track-export">导出 CSV</button>' +
            '</div></form>' +
            '<p class="dev-form-msg" id="dev-track-msg" role="status"></p>' +
            '<div class="dev-track-summary" id="dev-track-summary" hidden></div>' +
            '<div class="dev-track-map" id="dev-track-map" aria-label="历史轨迹地图" hidden></div>' +
            '<div class="dev-track-controls" id="dev-track-controls"></div>' +
            '</div>';
    }

    function trackSummaryHtml(summary, extra) {
        var s = summary || {};
        var dist = s.distance_m == null ? '—（数据不足）'
            : (Number(s.distance_m) >= 1000 ? (Number(s.distance_m) / 1000).toFixed(2) + ' 公里' : Number(s.distance_m).toFixed(0) + ' 米');
        var avg = s.avg_speed_kmh == null ? '—（数据不足）' : Number(s.avg_speed_kmh).toFixed(2) + ' km/h';
        var max = s.max_speed_kmh == null ? '—（数据不足）' : Number(s.max_speed_kmh).toFixed(2) + ' km/h';
        var start = s.start && s.start.latitude != null
            ? Number(s.start.latitude).toFixed(6) + ', ' + Number(s.start.longitude).toFixed(6) : '—';
        var end = s.end && s.end.latitude != null
            ? Number(s.end.latitude).toFixed(6) + ', ' + Number(s.end.longitude).toFixed(6) : '—';
        var integrity = s.integrity || {};
        var tips = [];
        if (integrity.note) tips.push(integrity.note);
        else if (!s.total) tips.push('时间范围内无定位记录');
        else if (integrity.has_breaks) tips.push('存在 ' + integrity.break_count + ' 处定位中断，断点区间不参与距离计算');
        else tips.push('轨迹连续，无定位中断');
        if (extra && extra.thinned) {
            tips.push('地图显示 ' + extra.displayed + ' 个节点（抽稀显示，原始记录共 ' + extra.raw_count + ' 条，未删除）');
        }
        return '<dl class="dev-track-dl">' +
            '<div><dt>轨迹记录总数</dt><dd>' + esc(s.total == null ? 0 : s.total) + ' 条</dd></div>' +
            '<div><dt>首次定位时间</dt><dd>' + esc(fmtDateTime(s.first_positioning_time)) + '</dd></div>' +
            '<div><dt>最后定位时间</dt><dd>' + esc(fmtDateTime(s.last_positioning_time)) + '</dd></div>' +
            '<div><dt>起点（WGS84）</dt><dd>' + esc(start) + '</dd></div>' +
            '<div><dt>终点（WGS84）</dt><dd>' + esc(end) + '</dd></div>' +
            '<div><dt>轨迹总距离</dt><dd>' + esc(dist) + '</dd></div>' +
            '<div><dt>平均速度</dt><dd>' + esc(avg) + '</dd></div>' +
            '<div><dt>最高速度</dt><dd>' + esc(max) + '</dd></div>' +
            '<div class="is-wide"><dt>轨迹完整性</dt><dd>' + esc(tips.join('；')) + '</dd></div>' +
            '</dl>';
    }

    function renderAlarmSection(d) {
        var runtime = d.runtime || {};
        var alarm = runtime.alarm || d.alarm || {};
        var last = alarm.last_alarm || (d._gb && d._gb.last_alarm) || null;
        var pending = Number(alarm.pending_alarms || (d._gb && d._gb.pending_alarms) || 0);
        if (!last && !pending && !hasAlarmEntry(d)) return '';
        var title = d.device_type === 'bodycam' ? '执法记录仪 SOS 报警' : '设备报警';
        var html = '<div class="dev-section"><h4>' + title + '</h4>';
        if (last) {
            html += '<p class="dev-kv"><span>最近报警</span>' +
                esc(last.description || last.alarm_type || '设备级报警') +
                ' <span class="meta">' + fmt(last.alarm_time) + '</span>' +
                (last.handled_status === 'new' ? ' <span class="dev-tag warn">待处理</span>' : '') +
                '</p>';
        } else {
            html += '<p class="dev-empty-inline">暂无设备级报警记录。</p>';
        }
        if (pending > 0) html += '<p class="dev-empty-inline">待处理报警：' + esc(pending) + '</p>';
        html += '</div>';
        return html;
    }

    var SERIAL_STATUS_LABELS = {
        connected: '已连接',
        connecting: '连接中',
        disconnected: '已断开',
        stopped: '未连接',
        error: '连接错误',
        port_busy: '端口占用',
        port_missing: '端口不存在',
        invalid_port: '端口无效',
        unsupported: '当前环境不支持',
        global_disabled: '全局未启用',
        device_disabled: '设备停用',
        disabled: '已停用',
        protocol_mismatch: '协议不是 RS232',
        unknown: '未知'
    };
    var SERIAL_LOG_STATUS_LABELS = {
        ingested: '已入库',
        sent: '已发送',
        rejected: '已拒绝',
        parse_failed: '解析失败',
        parser_unbound: '未绑定模板',
        parser_disabled: '模板停用',
        device_not_enabled: '设备未启用',
        unknown_device: '未知设备',
        too_large: '超长丢弃',
        noise_discarded: '丢弃噪声',
        incomplete_frame: '不完整帧',
        invalid_frame: '非法帧',
        rate_limited: '限流丢弃'
    };

    function serialStatusClass(status) {
        if (status === 'connected') return 'ok';
        if (['connecting', 'error', 'port_busy', 'port_missing', 'invalid_port', 'disconnected'].indexOf(status) !== -1) return 'warn';
        return 'muted';
    }

    function serialSelect(id, options, current) {
        return '<select class="work-field" id="' + id + '">' + options.map(function (opt) {
            var value = typeof opt === 'object' ? String(opt.value) : String(opt);
            var label = typeof opt === 'object' ? opt.label : opt;
            return '<option value="' + esc(value) + '"' + (String(current) === value ? ' selected' : '') + '>' + esc(label) + '</option>';
        }).join('') + '</select>';
    }

    function renderSerialSection(d) {
        var info = d._serial || null;
        var protocol = deviceProtocol(d);
        var config = info ? info.config : null;
        if (protocol !== 'rs232') return '';
        var canManage = hasPerm('device.manage');
        var canData = hasPerm('device.data.view');
        var isClient = !!(config && config.mode === 'client');
        var runtime = (info && info.runtime) || {};
        var effective = runtime.status && runtime.status !== 'stopped'
            ? runtime.status : ((config && config.last_status) || runtime.status || 'unknown');
        var params = (config && config.params) || (info && info.defaults) || {};
        var html = '<div class="dev-section"><h4>RS232 串口接入</h4>';
        if (isClient) {
            html += '<p class="dev-note">串口方式：现场客户端（' + esc(config.client_no || '') + ' · 实例 ' + esc(config.instance_id || '') +
                '）；端口与通信参数由客户端本地配置并上报。</p>';
        } else if (info && info.platform) {
            html += '<p class="dev-note">运行平台：' + esc(info.platform.platform || '') +
                '；串口方式：服务端原生串口；同一物理端口只允许一个设备连接。</p>';
            if (!info.platform.supported) {
                html += '<p class="dev-form-msg err">' + esc(info.platform.reason || '当前运行环境不支持串口') + '</p>';
            }
        }
        if (info && info.global_enabled === false) {
            html += '<p class="dev-note">系统设置未启用 RS232 串口接入；启用后才会建立连接。</p>';
        }
        html += '<div class="dev-inline">' +
            '<span class="dev-tag ' + serialStatusClass(effective) + '">' +
            esc(SERIAL_STATUS_LABELS[effective] || effective || '未知') + '</span>' +
            (config ? '<span class="dev-tag muted">' + esc(config.port_name) + '</span>' : '<span class="dev-tag muted">未配置</span>') +
            ((runtime.error || (config && config.last_error))
                ? '<span class="meta">' + esc(runtime.error || config.last_error) + '</span>' : '') +
            '</div>';
        if (config || (runtime.status && runtime.status !== 'stopped')) {
            html += '<div class="dev-grid dev-readonly-grid">';
            if (runtime.connected_at || (config && config.last_connected_at)) {
                html += kv('最近连接', fmt(runtime.connected_at || config.last_connected_at));
            }
            if (runtime.last_data_at || (config && config.last_seen_at)) {
                html += kv('最近数据', fmt(runtime.last_data_at || config.last_seen_at));
            }
            if (runtime.reconnects) html += kv('重连次数', String(runtime.reconnects));
            html += '</div>';
        }
        if (protocol === 'rs232') {
            if (isClient) {
                html += '<div class="dev-grid dev-readonly-grid">';
                html += kv('现场客户端', config.client_no || '—');
                html += kv('串口实例', config.instance_id || '—');
                html += kv('串口端口', config.port_name || '—');
                html += kv('通信参数', params.baud_rate + ' / ' + params.data_bits + ' / ' + params.stop_bits + ' / ' + params.parity + ' / ' + params.flow_control);
                html += kv('接收超时 / 写入超时', (params.receive_timeout_ms || '—') + ' ms / ' + (params.write_timeout_ms || '—') + ' ms');
                html += kv('绑定状态', config.enabled ? '启用' : '停用');
                html += kv('场景 / 作业类型', [config.scene, config.job_type].filter(Boolean).join(' / ') || '—');
                html += '</div>';
            } else if (canManage) {
                var portList = (d._serialPorts || []).map(function (p) {
                    var label = p.path + (p.manufacturer ? ' ' + p.manufacturer : '') +
                        (p.occupied_by ? '（占用：' + p.occupied_by + '）' : '') +
                        (p.accessible === false ? '（不可访问）' : '');
                    return '<option value="' + esc(p.path) + '" label="' + esc(label) + '"></option>';
                }).join('');
                html += '<form id="dev-serial-form" class="work-form" novalidate>';
                html += '<datalist id="serial-port-list">' + portList + '</datalist>';
                html += '<div class="field-grid">';
                html += '<div class="field"><label for="d-serial-port">串口端口 <span class="req">*</span></label>' +
                    '<input class="work-field" id="d-serial-port" list="serial-port-list" maxlength="128" ' +
                    'value="' + esc(config ? config.port_name : '') + '" placeholder="如 COM3 或 /dev/ttyUSB0"></div>';
                html += '<div class="field"><label for="d-serial-baud">波特率</label>' +
                    serialSelect('d-serial-baud', [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600], params.baud_rate) + '</div>';
                html += '</div>';
                html += '<div class="field-grid">';
                html += '<div class="field"><label for="d-serial-databits">数据位</label>' + serialSelect('d-serial-databits', [5, 6, 7, 8], params.data_bits) + '</div>';
                html += '<div class="field"><label for="d-serial-stopbits">停止位</label>' + serialSelect('d-serial-stopbits', [1, 1.5, 2], params.stop_bits) + '</div>';
                html += '</div>';
                html += '<div class="field-grid">';
                html += '<div class="field"><label for="d-serial-parity">校验位</label>' +
                    serialSelect('d-serial-parity', ['none', 'even', 'odd', 'mark', 'space'], params.parity) + '</div>';
                html += '<div class="field"><label for="d-serial-flow">流控制</label>' +
                    serialSelect('d-serial-flow', ['none', 'hardware', 'software'], params.flow_control) + '</div>';
                html += '</div>';
                html += '<div class="field-grid">';
                html += '<div class="field"><label for="d-serial-timeout">接收超时（毫秒）</label>' +
                    '<input class="work-field" type="number" id="d-serial-timeout" min="10" max="60000" value="' + esc(params.receive_timeout_ms) + '"></div>';
                html += '<div class="field"><label for="d-serial-reconnect-interval">重连间隔（毫秒）</label>' +
                    '<input class="work-field" type="number" id="d-serial-reconnect-interval" min="200" max="600000" value="' + esc(params.reconnect_interval_ms) + '"></div>';
                html += '</div>';
                html += '<div class="field-grid">';
                html += '<div class="field"><label for="d-serial-reconnect">自动重连</label>' +
                    serialSelect('d-serial-reconnect', [{ value: '1', label: '开启' }, { value: '0', label: '关闭' }], params.auto_reconnect === false ? '0' : '1') + '</div>';
                html += '<div class="field"><label for="d-serial-enabled">启用串口连接</label>' +
                    serialSelect('d-serial-enabled', [{ value: '1', label: '启用' }, { value: '0', label: '停用' }], config && !config.enabled ? '0' : '1') + '</div>';
                html += '</div>';
                html += '<div class="dev-inline">';
                html += '<button type="submit" class="work-button primary">保存串口配置</button>';
                html += '<button type="button" class="work-button small" data-act="serial-test" data-no="' + esc(d.device_no) + '">测试打开</button>';
                if (config) {
                    html += '<button type="button" class="work-button small" data-act="serial-reconnect" data-no="' + esc(d.device_no) + '">重新连接</button>';
                    html += '<button type="button" class="work-button small danger" data-act="serial-remove" data-no="' + esc(d.device_no) + '">解除串口配置</button>';
                }
                html += '</div></form>';
            } else {
                html += '<div class="dev-grid dev-readonly-grid">';
                html += kv('串口端口', config ? config.port_name : '未配置');
                html += kv('通信参数', params.baud_rate + ' / ' + params.data_bits + ' / ' + params.stop_bits + ' / ' + params.parity + ' / ' + params.flow_control);
                html += kv('接收超时 / 重连', params.receive_timeout_ms + ' ms / ' + (params.auto_reconnect ? '开启' : '关闭') + ' ' + params.reconnect_interval_ms + ' ms');
                html += kv('启用状态', config ? (config.enabled ? '启用' : '停用') : '未配置');
                html += '</div>';
            }
        }
        if (canManage && config && !isClient) {
            html += '<div class="dev-inline">' +
                '<select class="work-field dev-select-inline" id="d-serial-send-encoding" aria-label="发送编码">' +
                '<option value="text">文本</option><option value="hex">十六进制</option></select>' +
                '<input class="work-field dev-select-inline" id="d-serial-send-data" maxlength="2048" placeholder="发送内容（十六进制示例：AA 55 01）" aria-label="串口发送内容">' +
                '<button type="button" class="work-button small" data-act="serial-send" data-no="' + esc(d.device_no) + '">发送</button>' +
                '</div>';
        }
        if (canData) {
            var logs = d._serialLogs;
            if (!logs || !logs.items || !logs.items.length) {
                html += '<p class="dev-empty-inline">暂无串口原始日志。</p>';
            } else {
                html += '<p class="dev-empty-inline">串口原始日志（最近 ' + esc(logs.items.length) + ' 条，共 ' + esc(logs.total) + ' 条）</p>' +
                    '<div class="work-table-wrap"><table class="work-table dev-table"><thead><tr>' +
                    '<th>时间</th><th>方向</th><th>状态</th><th>字节</th><th>原始数据</th></tr></thead><tbody>' +
                    logs.items.map(function (log) {
                        var st = SERIAL_LOG_STATUS_LABELS[log.status] || log.status || '—';
                        if (log.reason && log.reason !== log.status) st += ' ' + log.reason;
                        return '<tr><td>' + fmt(log.created_at) + '</td>' +
                            '<td>' + (log.direction === 'tx' ? '发送' : '接收') + '</td>' +
                            '<td>' + esc(st) + '</td><td>' + esc(log.byte_length) + '</td>' +
                            '<td><details class="dev-raw"><summary>查看</summary><pre>' +
                            esc(log.raw_hex || log.raw_text || '') + '</pre></details>' +
                            (log.points_inserted ? ' <span class="meta">' + esc(log.points_inserted) + ' 指标</span>' : '') +
                            '</td></tr>';
                    }).join('') + '</tbody></table></div>';
            }
        }
        html += '</div>';
        return html;
    }

    var MQTT_LOG_STATUS_LABELS = {
        ingested: '已入库',
        parse_failed: '解析失败',
        rejected: '已拒绝',
        publish_failed: '发布失败',
        published: '已发布'
    };

    function renderMqttSection(d) {
        var info = d._mqtt || null;
        var protocol = deviceProtocol(d);
        if (protocol !== 'mqtt' || !info) return '';
        var canManage = hasPerm('device.manage');
        var canData = hasPerm('device.data.view');
        var service = info.service;
        var parser = info.parser;
        var logs = info.logs;
        var points = info.recent_points || [];
        var statusLabel = '待检查';
        var statusCls = 'warn';
        if (info.downlink_authorized) {
            statusLabel = '接入就绪';
            statusCls = 'ok';
        } else if (info.device_status !== 'enabled') {
            statusLabel = '设备未启用';
        } else if (!service || !service.enabled) {
            statusLabel = '接入服务未启用';
        } else if (!(info.active_credentials > 0)) {
            statusLabel = '缺少有效凭据';
        }
        var html = '<div class="dev-section"><h4>MQTT 接入</h4>';
        html += '<div class="dev-inline">' +
            '<span class="dev-tag ' + statusCls + '">' + esc(statusLabel) + '</span>' +
            (service
                ? '<span class="dev-tag ' + (service.enabled ? 'ok' : 'muted') + '">接入服务 ' + (service.enabled ? '启用' : '停用') + '</span>'
                : '<span class="dev-tag muted">未配置接入服务</span>') +
            '<span class="dev-tag muted">' + esc(protocolLabel(info.access_protocol || protocol) || '未设置协议') + '</span>' +
            (info.active_credentials > 0
                ? '<span class="dev-tag ok">有效凭据 ' + esc(info.active_credentials) + ' 个</span>'
                : '<span class="dev-tag warn">无有效凭据</span>') +
            '</div>';
        html += '<div class="dev-grid dev-readonly-grid">';
        html += kv('最近消息', fmt(info.last_message_at));
        html += kv('上行 Topic', info.topics && info.topics.up ? info.topics.up : '—');
        html += kv('下行 Topic', info.topics && info.topics.down ? info.topics.down : '—');
        html += kv('当前解析模板', parser ? (parser.parser_key + ' v' + parser.version + (parser.name ? ' ' + parser.name : '')) : '未绑定');
        html += '</div>';
        if (canData) {
            var recent = logs && logs.items && logs.items.length ? logs.items[0] : null;
            var lastResult = '—';
            if (recent) {
                lastResult = (MQTT_LOG_STATUS_LABELS[recent.status] || recent.status || '—') +
                    (recent.direction === 'down' ? '（下行）' : '（上行）') +
                    (recent.reason ? ' ' + recent.reason : '') +
                    ' · ' + fmt(recent.created_at) +
                    (recent.points_inserted ? ' · ' + recent.points_inserted + ' 指标' : '');
            }
            html += '<div class="dev-grid dev-readonly-grid">';
            html += kv('最近解析结果', lastResult);
            html += kv('数据接收（24 小时 / 累计）',
                (info.receive_count_24h == null ? '—' : String(info.receive_count_24h)) + ' / ' +
                (logs && logs.available ? String(logs.total) : '—'));
            if (points.length) {
                var pt = points[0];
                html += kv('最近标准化数据', pt.metric_code + ' = ' +
                    (pt.value_text == null ? '—' : pt.value_text) + (pt.unit ? ' ' + pt.unit : '') +
                    ' @ ' + fmt(pt.captured_at));
            }
            html += '</div>';
            if (info.last_error) {
                html += '<p class="dev-empty-inline">设备接入异常：' +
                    esc((MQTT_LOG_STATUS_LABELS[info.last_error.status] || info.last_error.status) +
                        (info.last_error.reason ? ' ' + info.last_error.reason : '') +
                        ' · ' + fmt(info.last_error.created_at)) + '</p>';
            }
            if (logs && logs.available === false) {
                html += '<p class="dev-empty-inline">MQTT 日志表尚未迁移（device_mqtt_logs），暂无法展示收发日志。</p>';
            } else if (logs && logs.items && logs.items.length) {
                html += '<p class="dev-empty-inline">MQTT 收发日志（最近 ' + esc(logs.items.length) + ' 条，共 ' + esc(logs.total) + ' 条）</p>' +
                    '<div class="work-table-wrap"><table class="work-table dev-table"><thead><tr>' +
                    '<th>时间</th><th>方向</th><th>QoS</th><th>状态</th><th>Topic</th><th>原始消息</th></tr></thead><tbody>' +
                    logs.items.map(function (log) {
                        var st = MQTT_LOG_STATUS_LABELS[log.status] || log.status || '—';
                        if (log.reason && log.reason !== log.status) st += ' ' + log.reason;
                        return '<tr><td>' + fmt(log.created_at) + '</td>' +
                            '<td>' + (log.direction === 'down' ? '下行' : '上行') + '</td>' +
                            '<td>' + esc(log.qos) + '</td>' +
                            '<td>' + esc(st) + '</td>' +
                            '<td>' + esc(log.topic) + '</td>' +
                            '<td><details class="dev-raw"><summary>' + esc(log.byte_length) + ' 字节</summary><pre>' +
                            esc(log.raw_text || '') + '</pre></details>' +
                            (log.raw_truncated ? ' <span class="meta">已截断</span>' : '') +
                            (log.points_inserted ? ' <span class="meta">' + esc(log.points_inserted) + ' 指标</span>' : '') +
                            '</td></tr>';
                    }).join('') + '</tbody></table></div>';
            } else {
                html += '<p class="dev-empty-inline">暂无 MQTT 收发日志。</p>';
            }
        }
        if (canManage) {
            if (info.downlink_authorized) {
                html += '<form id="dev-mqtt-downlink-form" class="work-form" novalidate>' +
                    '<div class="field"><label for="d-mqtt-downlink-payload">下行消息内容（发布到 ' +
                    esc(info.topics && info.topics.down || '') + '）</label>' +
                    '<textarea class="work-field" id="d-mqtt-downlink-payload" rows="3" maxlength="4096" ' +
                    'placeholder=\'{"cmd":"reboot"}\'></textarea></div>' +
                    '<div class="field-grid">' +
                    '<div class="field"><label for="d-mqtt-downlink-qos">QoS</label>' +
                    serialSelect('d-mqtt-downlink-qos', [
                        { value: '0', label: '0（最多一次）' },
                        { value: '1', label: '1（至少一次）' },
                        { value: '2', label: '2（恰好一次）' }
                    ], '1') + '</div>' +
                    '<div class="field"><label>&nbsp;</label>' +
                    '<button type="button" class="work-button primary" data-act="mqtt-downlink" data-no="' +
                    esc(d.device_no) + '">发布下行消息</button></div>' +
                    '</div></form>';
            }
        }
        html += '</div>';
        return html;
    }

    function renderTable() {
        var tbody = $('dev-table').querySelector('tbody');
        var empty = $('dev-empty');
        var table = $('dev-table');
        $('dev-count').textContent = state.total + ' 台';
        if (!state.items.length) {
            table.hidden = true;
            empty.hidden = false;
            setEmpty('没有符合条件的设备。', false);
        } else {
            empty.hidden = true;
            table.hidden = false;
            tbody.innerHTML = state.items.map(function (d) {
                var statusBtn = '';
                if (hasPerm('device.manage')) {
                    if (d.status === 'enabled') {
                        statusBtn = '<button type="button" class="work-button small" data-act="status" data-status="disabled" data-no="' +
                            esc(d.device_no) + '">禁用</button>';
                    } else if (d.status === 'disabled' || d.status === 'retired') {
                        statusBtn = '<button type="button" class="work-button small" data-act="status" data-status="enabled" data-no="' +
                            esc(d.device_no) + '">启用</button>';
                    }
                }
                var actions = '<a class="work-button small dev-op-btn" href="' +
                    esc(deviceDetailUrl(d.device_no, location.pathname + location.search)) + '">操作</a>' + statusBtn;
                return '<tr>' +
                    '<td data-label="设备名称"><strong>' + esc(d.name || d.nickname || '—') + '</strong></td>' +
                    '<td data-label="设备编号"><span class="dev-code">' + esc(d.device_no) + '</span></td>' +
                    '<td data-label="类型">' + esc(typeLabel(d.device_type)) + '</td>' +
                    '<td data-label="组织归属">' + orgText(d) + '</td>' +
                    '<td data-label="状态"><span class="dev-tags">' + statusTag(d.status) + runtimeTag(d) + '</span></td>' +
                    '<td data-label="接入">' + serviceTag(d) + '</td>' +
                    '<td data-label="操作"><div class="dev-actions">' + actions + '</div></td></tr>';
            }).join('');
        }
        renderPager();
    }

    function renderPager() {
        var pager = $('dev-pager');
        var pages = Math.max(Math.ceil(state.total / state.size), 1);
        pager.hidden = state.total <= state.size;
        $('dev-page-info').textContent = '第 ' + state.page + ' / ' + pages + ' 页';
        $('btn-prev').disabled = state.page <= 1;
        $('btn-next').disabled = state.page >= pages;
    }

    /* ---------------- 详情（独立整页，不使用弹窗） ---------------- */
    async function openDetail(deviceNo) {
        if (!DETAIL_MODE) {
            location.assign(deviceDetailUrl(deviceNo, location.pathname + location.search));
            return;
        }
        if (!state.current && $('dev-detail-body')) {
            $('dev-detail-body').innerHTML = '<p class="dev-empty">正在读取设备…</p>';
        }
        try {
            var baseTask = api('/device/api/devices/' + encodeURIComponent(deviceNo));
            var orgTask = hasPerm('device.manage') ? loadOrgOptions() : Promise.resolve();
            var res = hasPerm('device.manage')
                ? (await Promise.all([baseTask, orgTask]))[0]
                : await baseTask;
            var protocol = deviceProtocol(res.data);
            res.data._gb = null;
            res.data._parser = null;
            res.data._parserOptions = [];
            res.data._dataPoints = null;
            res.data._serial = null;
            res.data._serialPorts = [];
            res.data._serialLogs = null;
            res.data._mqtt = null;
            var tasks = [];
            var enc = encodeURIComponent(deviceNo);
            if (protocol === 'gb28181' || !protocol) {
                tasks.push(api('/device/api/devices/' + enc + '/gb28181')
                    .then(function (g) { res.data._gb = g.data || null; })
                    .catch(function () { res.data._gb = null; }));
            }
            if (protocol !== 'gb28181') {
                if (hasPerm('device.parser.manage') || hasPerm('device.data.view')) {
                    tasks.push(api('/device/api/devices/' + enc + '/parser')
                        .then(function (pr) { res.data._parser = pr.data || null; })
                        .catch(function () { res.data._parser = null; }));
                }
                if (hasPerm('device.parser.manage')) {
                    tasks.push(api('/device/api/parsers?for_device=' + enc + '&status=active&size=100')
                        .then(function (opts) { res.data._parserOptions = (opts.data && opts.data.items) || []; })
                        .catch(function () { res.data._parserOptions = []; }));
                }
                if (hasPerm('device.data.view')) {
                    tasks.push(api('/device/api/devices/' + enc + '/data-points?size=20')
                        .then(function (dp) { res.data._dataPoints = dp.data || null; })
                        .catch(function () { res.data._dataPoints = null; }));
                }
            }
            if (protocol === 'rs232') {
                tasks.push(api('/device/api/devices/' + enc + '/serial')
                    .then(function (ser) { res.data._serial = ser.data || null; })
                    .catch(function () { res.data._serial = null; }));
                if (hasPerm('device.manage')) {
                    tasks.push(api('/device/api/serial/ports')
                        .then(function (portsRes) { res.data._serialPorts = (portsRes.data && portsRes.data.ports) || []; })
                        .catch(function () { res.data._serialPorts = []; }));
                }
                if (hasPerm('device.data.view')) {
                    tasks.push(api('/device/api/devices/' + enc + '/serial/logs?size=10')
                        .then(function (logsRes) { res.data._serialLogs = logsRes.data || null; })
                        .catch(function () { res.data._serialLogs = null; }));
                }
            }
            if (protocol === 'mqtt') {
                tasks.push(api('/device/api/devices/' + enc + '/mqtt')
                    .then(function (mq) { res.data._mqtt = mq.data || null; })
                    .catch(function () { res.data._mqtt = null; }));
            }
            var ownerId = res.data.binding && res.data.binding.subject_type === 'member' ? res.data.binding.subject_id : '';
            await Promise.all(tasks);
            if (protocol === 'rs232' && res.data._serial && hasPerm('device.manage')
                && res.data._serial.config && res.data._serial.config.mode === 'client') {
                res.data._serialPorts = [];
            }
            state.current = res.data;
            renderDetail(res.data);
            if (hasPerm('device.manage')) await loadOwnerOptions(ownerId, 'd-owner');
            document.title = (res.data.name || res.data.device_no) + ' 设备详情';
        } catch (err) {
            toast(err.message, true);
            if (DETAIL_MODE) {
                $('dev-detail-title').textContent = '设备详情';
                $('dev-detail-body').innerHTML = '<p class="dev-empty">' + esc(err.message || '读取设备失败') + '</p>';
            }
        }
    }

    function gbStateLabel(v) {
        var map = { registered: '已注册', offline: '离线', rejected: '已拒绝', unknown: '未注册' };
        return map[v] || (v || '未注册');
    }

    function parserStatusTag(status) {
        var map = {
            draft: ['草稿', 'muted'],
            active: ['已发布', 'ok'],
            disabled: ['已停用', 'warn']
        };
        var v = map[status] || [status || '未知', 'muted'];
        return '<span class="dev-tag ' + v[1] + '">' + esc(v[0]) + '</span>';
    }

    function prettyRaw(text) {
        if (text == null) return '';
        try { return JSON.stringify(JSON.parse(String(text)), null, 2); } catch (_) { return String(text); }
    }

    function renderParserSection(d) {
        if (deviceProtocol(d) === 'gb28181') return '';
        var canParser = hasPerm('device.parser.manage');
        var canData = hasPerm('device.data.view');
        if (!canParser && !canData) return '';
        var info = d._parser || {};
        var binding = info.binding || null;
        var html = '<div class="dev-section"><h4>解析模板与标准化数据</h4>';
        if (canParser || binding) {
            if (binding) {
                html += '<div class="dev-grid">';
                html += kv('当前模板', binding.parser_key + ' v' + binding.version + (binding.name ? ' ' + binding.name : ''));
                html += '<div class="dev-kv"><span>模板状态</span>' + parserStatusTag(binding.status) + '</div>';
                html += kv('绑定时间 / 操作者', fmt(binding.binding_created_at) + ' / ' + (binding.binding_created_by || '—'));
                html += '</div>';
            } else {
                html += '<p class="dev-empty-inline">未绑定解析模板</p>';
            }
            if (canParser) {
                var options = d._parserOptions || [];
                var optsHtml = '<option value="">选择生效模板版本</option>' + options.map(function (p) {
                    return '<option value="' + esc(p.id) + '"' +
                        (binding && Number(binding.parser_id) === Number(p.id) ? ' selected' : '') + '>' +
                        esc(p.parser_key + ' v' + p.version + (p.name ? ' ' + p.name : '')) + '</option>';
                }).join('');
                html += '<div class="dev-inline parser-bind-row">' +
                    '<select class="work-field dev-select-inline" id="dev-parser-select" aria-label="选择解析模板版本">' + optsHtml + '</select>' +
                    '<button type="button" class="work-button small" data-act="parser-bind" data-no="' + esc(d.device_no) + '">' +
                    (binding ? '更换模板' : '绑定模板') + '</button>' +
                    (binding ? '<button type="button" class="work-button small danger" data-act="parser-unbind" data-no="' + esc(d.device_no) + '">解绑模板</button>' : '') +
                    '</div>';
                if (!options.length) {
                    html += '<p class="dev-empty-inline">暂无可绑定模板</p>';
                }
            }
        }
        if (canData) {
            var dp = d._dataPoints;
            if (!dp || !dp.items || !dp.items.length) {
                html += '<p class="dev-empty-inline">暂无标准化数据。</p>';
            } else {
                html += '<p class="dev-empty-inline">最近标准化数据（共 ' + esc(dp.total) + ' 条）</p>' +
                    '<div class="work-table-wrap"><table class="work-table dev-table parser-data-table"><thead><tr>' +
                    '<th>指标</th><th>值</th><th>捕获时间</th><th>来源</th><th>模板</th><th>原始消息</th>' +
                    '</tr></thead><tbody>' + dp.items.map(function (pt) {
                        var val = pt.value_text == null ? '—' : pt.value_text;
                        if (pt.unit) val += ' ' + pt.unit;
                        return '<tr><td>' + esc(pt.metric_code) + '</td><td>' + esc(val) + '</td>' +
                            '<td>' + fmt(pt.captured_at) + (pt.captured_at_source === 'device' ? '' : ' <span class="meta">接收</span>') + '</td>' +
                            '<td>' + esc(pt.source || '—') + '</td>' +
                            '<td>' + esc((pt.parser_key || '—') + (pt.parser_version ? ' v' + pt.parser_version : '')) + '</td>' +
                            '<td><details class="dev-raw"><summary>查看</summary><pre>' + esc(prettyRaw(pt.raw_json)) + '</pre></details></td></tr>';
                    }).join('') + '</tbody></table></div>';
            }
        }
        html += '</div>';
        return html;
    }

    function renderDetail(d) {
        $('dev-detail-title').textContent = d.name || d.device_no;
        var protocol = deviceProtocol(d);
        var runtime = d.runtime || {};
        var caps = d.capabilities || runtime.capabilities || {};
        var formProtocol = protocol || 'mqtt';
        var canManage = hasPerm('device.manage');
        var canCred = hasPerm('device.credential.manage');
        var canDelete = hasPerm('device.delete');
        var typeOpts = ['gps', 'camera', 'bodycam', 'sensor', 'other'].map(function (key) {
            return '<option value="' + key + '"' + (d.device_type === key ? ' selected' : '') + '>' + esc(TYPE_LABELS[key]) + '</option>';
        }).join('');
        var protocolOpts = ['mqtt', 'gb28181', 'rs232'].map(function (key) {
            return '<option value="' + key + '"' + (formProtocol === key ? ' selected' : '') + '>' + esc(PROTOCOL_LABELS[key]) + '</option>';
        }).join('');
        var html = '';
        html += '<div class="dev-section">';
        html += '<h4>基本信息</h4>';
        html += '<div class="dev-inline">' + statusTag(d.status) + runtimeTag(d) +
            (caps.video ? '<span class="dev-tag ok">视频</span>' : '') +
            (caps.position ? '<span class="dev-tag ok">定位</span>' : '') +
            (caps.alarm ? '<span class="dev-tag ok">报警</span>' : '') +
            '</div>';
        html += '<div class="dev-grid dev-readonly-grid">';
        if (runtime.last_seen_at) html += kv('最近通信', fmt(runtime.last_seen_at));
        html += kv('创建 / 更新', fmt(d.created_at) + ' / ' + fmt(d.updated_at));
        html += '</div>';
        if (canManage) {
            html += '<form id="dev-detail-form" class="work-form dev-archive-form" data-device-no="' + esc(d.device_no) + '" novalidate>';
            html += '<div class="field-grid">';
            html += '<div class="field"><label for="d-no">设备编号</label><input class="work-field" id="d-no" value="' + esc(d.device_no) + '" readonly></div>';
            html += '<div class="field"><label for="d-name">设备名称</label><input class="work-field" id="d-name" maxlength="255" value="' + esc(d.name || d.nickname || '') + '"></div>';
            html += '</div>';
            html += '<div class="field-grid">';
            html += '<div class="field"><label for="d-type">设备类型</label><select class="work-field" id="d-type">' + typeOpts + '</select></div>';
            html += '<div class="field"><label for="d-protocol">接入协议</label><select class="work-field" id="d-protocol">' + protocolOpts + '</select></div>';
            html += '</div>';
            html += '<div class="field-grid">';
            html += '<div class="field"><label for="d-vendor">厂商</label><input class="work-field" id="d-vendor" maxlength="64" value="' + esc(d.vendor || '') + '"></div>';
            html += '<div class="field"><label for="d-model">型号</label><input class="work-field" id="d-model" maxlength="64" value="' + esc(d.model || '') + '"></div>';
            html += '</div>';
            html += '<div class="field-grid dev-org-grid">';
            html += '<div class="field"><label for="d-branch">分局</label><select class="work-field" id="d-branch"><option value="">未归属</option></select></div>';
            html += '<div class="field"><label for="d-site">站点</label><select class="work-field" id="d-site"><option value="">未选择</option></select></div>';
            html += '<div class="field"><label for="d-agency">单位</label><select class="work-field" id="d-agency"><option value="">未选择</option></select></div>';
            html += '</div>';
            html += '<div class="field-grid">';
            html += '<div class="field"><label for="d-owner">归属人员</label><select class="work-field" id="d-owner"><option value="">未指定</option></select></div>';
            html += '<div class="field"><label for="d-shared">共享设备</label><label class="dev-check dev-check-field"><input type="checkbox" id="d-shared"' + (d.is_shared ? ' checked' : '') + '> 共享基础设施设备</label></div>';
            html += '</div>';
            html += '<div class="field"><label for="d-remark">备注</label><textarea class="work-field" id="d-remark" rows="3" maxlength="255">' + esc(d.remark || '') + '</textarea></div>';
            html += '<p class="dev-form-msg" id="d-form-msg" role="status"></p>';
            html += '<div class="dev-inline dev-archive-actions">';
            html += '<button type="submit" class="work-button primary">保存基础信息</button>';
            html += '</div></form>';
        } else {
            html += '<div class="dev-grid dev-readonly-grid">';
            html += kv('设备编号', d.device_no);
            html += kv('设备名称', d.name || d.nickname || '—');
            html += kv('设备类型', typeLabel(d.device_type));
            html += kv('接入协议', protocolLabel(formProtocol));
            html += kv('厂商', d.vendor || '—');
            html += kv('型号', d.model || '—');
            html += kv('组织归属', d.is_shared ? '共享设备' : orgPlainText(d));
            html += kv('共享设备', d.is_shared ? '是' : '否');
            html += kv('备注', d.remark || '—');
            html += '</div>';
        }
        html += '</div>';

        html += '<div class="dev-section"><h4>业务绑定</h4>';
        if (d.binding) {
            var bindLabel = esc(d.binding.subject_label || d.binding.subject_type);
            if (d.binding.subject_type === 'member' && d.binding.subject_id) {
                bindLabel = '<a class="dev-link" href="/rms/personnel/detail/' + encodeURIComponent(d.binding.subject_id) + '" target="_blank" rel="noopener">' + bindLabel + '</a>';
            }
            html += '<p class="dev-kv">当前绑定：' + bindLabel +
                ' <span class="meta">(' + esc(d.binding.subject_type === 'member' ? '人员' : '单位') + ' #' + esc(d.binding.subject_id || '') + ')</span> ' +
                '<span class="dev-tag ok">绑定有效</span></p>';
            if (canManage) {
                html += '<button type="button" class="work-button small" data-act="unbind" data-no="' + esc(d.device_no) + '">解除绑定</button>';
            }
        } else {
            html += '<p class="dev-empty-inline">未绑定</p>';
            if (canManage) {
                html += '<button type="button" class="work-button small" data-act="bind" data-no="' + esc(d.device_no) + '">绑定人员/单位</button>';
            }
        }
        if (d.bindings && d.bindings.length) {
            html += '<ul class="dev-list">' + d.bindings.slice(0, 8).map(function (b) {
                return '<li>' + esc(b.subject_label || b.subject_type) +
                    ' <span class="meta">' + fmt(b.valid_from) + ' → ' + (b.is_active && !b.valid_to ? '有效' : fmt(b.valid_to)) + '</span></li>';
            }).join('') + '</ul>';
        }
        html += '</div>';

        var dnPrefs = d.notify_prefs || { alarm_enabled: true, offline_enabled: true };
        if (canManage) {
            html += '<div class="dev-section"><h4>通知设置</h4>' +
                '<p class="dev-empty-inline">关闭后仍会记录设备告警，只是不再发送通知。</p>' +
                '<label class="dev-check dev-check-field"><input type="checkbox" id="dn-alarm"' +
                (dnPrefs.alarm_enabled !== false ? ' checked' : '') + '> 设备告警（低电量、故障、视频报警、告警恢复）</label>' +
                '<label class="dev-check dev-check-field"><input type="checkbox" id="dn-offline"' +
                (dnPrefs.offline_enabled !== false ? ' checked' : '') + '> 设备离线（含离线恢复）</label>' +
                '<div class="dev-inline"><button type="button" class="work-button small" data-act="notify-prefs" data-no="' +
                esc(d.device_no) + '">保存通知设置</button></div></div>';
        }
        html += renderPositionSection(d);
        html += renderTrackSection(d);
        html += renderAlarmSection(d);
        html += renderSerialSection(d);
        html += renderMqttSection(d);

        if (protocol === 'mqtt' && d.services && d.services.length) {
            html += '<div class="dev-section"><h4>接入服务</h4>';
            html += '<ul class="dev-list">' + d.services.map(function (s) {
                return '<li>' + esc(s.service_type) + ' <span class="meta">' +
                    (s.enabled ? '启用' : '停用') + ' ' + esc(s.status || 'unknown') +
                    ' 最近 ' + fmt(s.last_seen_at) + (s.last_error ? ' ' + esc(s.last_error) : '') + '</span>' +
                    (canManage
                        ? ' <button type="button" class="work-button small" data-act="toggle-service" data-no="' + esc(d.device_no) +
                          '" data-service="' + esc(s.service_type) + '" data-enabled="' + (s.enabled ? '1' : '0') + '">' +
                          (s.enabled ? '停用' : '启用') + '</button>' : '') +
                    '</li>';
            }).join('') + '</ul>';
            html += '</div>';
        }

        if (protocol === 'gb28181') {
            var gb = d._gb || { bound: false };
            html += '<div class="dev-section"><h4>GB28181 接入</h4>';
            html += '<p class="dev-kv"><span>服务状态</span>' +
                (gb.service_configured ? '已配置' : '<span class="dev-tag muted">未配置</span>') + '</p>';
            if (!gb.bound) {
                html += '<p class="dev-empty-inline">未绑定 SIP</p>';
                if (canManage) {
                    html += '<div class="dev-inline"><button type="button" class="work-button small" data-act="gb" data-no="' + esc(d.device_no) + '">绑定 SIP 编号</button></div>';
                }
            } else {
                html += '<div class="dev-grid">';
                html += kv('SIP 设备编号', gb.sip_device_id);
                html += kv('注册域 / 传输', (gb.sip_realm || '—') + ' / ' + (gb.transport || 'UDP'));
                var regLabel = gbStateLabel(gb.register_status);
                if (gb.register_status === 'registered' && runtime.gb28181 && runtime.gb28181.registered === false) {
                    regLabel = '已注册（心跳已过期）';
                }
                html += kv('注册状态', regLabel);
                html += kv('最近注册 / 心跳', fmt(gb.last_register_at) + ' / ' + fmt(gb.last_heartbeat_at));
                html += kv('通道总数 / 在线', String(gb.channel_count == null ? 0 : gb.channel_count)
                    + ' / ' + String(gb.online_channel_count == null ? 0 : gb.online_channel_count));
                html += kv('最近目录同步', fmt(gb.last_catalog_at));
                html += '</div>';
                if (gb.last_catalog_error) {
                    html += '<p class="dev-empty-inline">同步失败：' + esc(gb.last_catalog_error) + '</p>';
                }
                var gbActions = [];
                if (canManage) {
                    gbActions.push('<button type="button" class="work-button small" data-act="gb-sync" data-no="' + esc(d.device_no) + '">同步目录</button>');
                    gbActions.push('<button type="button" class="work-button small" data-act="gb" data-no="' + esc(d.device_no) + '">编辑 SIP 身份</button>');
                }
                if (canCred) {
                    gbActions.push('<button type="button" class="work-button small" data-act="gb-cred" data-no="' + esc(d.device_no) + '">生成/轮换 SIP 密码</button>');
                }
                if (canManage) {
                    gbActions.push('<button type="button" class="work-button small danger" data-act="gb-unbind" data-no="' + esc(d.device_no) + '">解绑</button>');
                }
                if (gbActions.length) {
                    html += '<div class="dev-inline">' + gbActions.join('') + '</div>';
                }
                if (gb.channels && gb.channels.length) {
                    html += '<ul class="dev-list">' + gb.channels.map(function (c) {
                        var tags = [];
                        tags.push(c.is_online
                            ? '<span class="dev-tag ok">在线</span>'
                            : '<span class="dev-tag muted">离线</span>');
                        if (Number(c.is_stale) === 1) tags.push('<span class="dev-tag muted">已失效</span>');
                        return '<li><span class="dev-code">' + esc(c.channel_id) + '</span> ' + esc(c.name || '未命名') + ' ' + tags.join(' ') +
                            ' <span class="meta">' + esc(c.status || 'unknown') +
                            (c.ptz_type ? ' PTZ ' + esc(c.ptz_type) : '') +
                            (c.manufacturer ? ' ' + esc(c.manufacturer) : '') +
                            ' 同步 ' + fmt(c.last_sync_at) + '</span>' +
                            (Number(c.is_stale) === 1 ? '' :
                                ' <button type="button" class="work-button small" data-act="video" data-no="' +
                                esc(d.device_no) + '" data-ch="' + esc(c.channel_id) + '">播放</button>' +
                                (d.device_type === 'camera' && canManage ?
                                    ' <button type="button" class="work-button small" data-act="gb-map" data-no="' +
                                    esc(d.device_no) + '" data-ch="' + esc(c.channel_id) + '" data-name="' +
                                    esc(c.name || '') + '">地图选址</button>' +
                                    ' <select class="work-field dev-select-inline" data-act="gb-ptz" data-no="' + esc(d.device_no) +
                                    '" data-ch="' + esc(c.channel_id) + '" aria-label="云台能力">' +
                                    '<option value=""' + (c.ptz_capable == null ? ' selected' : '') + '>云台:自动</option>' +
                                    '<option value="1"' + (Number(c.ptz_capable) === 1 ? ' selected' : '') + '>云台:支持</option>' +
                                    '<option value="0"' + (Number(c.ptz_capable) === 0 ? ' selected' : '') + '>云台:不支持</option>' +
                                    '</select>' : '')) +
                            '</li>';
                    }).join('') + '</ul>';
                } else {
                    html += '<p class="dev-empty-inline">暂无通道目录</p>';
                }
                if (gb.credentials && gb.credentials.length) {
                    html += '<ul class="dev-list">' + gb.credentials.map(function (c) {
                        return '<li>SIP v' + esc(c.version) + ' ' + esc(c.username || '—') +
                            ' <span class="dev-tag ok">生效</span>' +
                            (canCred
                                ? ' <button type="button" class="work-button small danger" data-act="gb-revoke-cred" data-id="' +
                                  esc(c.id) + '" data-no="' + esc(d.device_no) + '">撤销</button>' : '') +
                            '</li>';
                    }).join('') + '</ul>';
                }
            }
            html += '</div>';
        }

        if (protocol === 'mqtt') {
            html += '<div class="dev-section"><h4>MQTT 接入凭据</h4>';
            if (d.credential_error) {
                html += '<p class="dev-empty-inline">' + esc(d.credential_error) + '</p>';
            } else {
                if (canCred) {
                    html += '<div class="dev-inline"><button type="button" class="work-button small" data-act="gen-cred" data-no="' + esc(d.device_no) + '">生成/轮换凭据</button></div>';
                }
                if (!d.credentials || !d.credentials.length) {
                    html += '<p class="dev-empty-inline">暂无凭据</p>';
                } else {
                    html += '<ul class="dev-list">' + d.credentials.map(function (c) {
                        return '<li>v' + esc(c.version) + ' ' + esc(c.username || '—') +
                            ' <span class="dev-tag ok">生效</span>' +
                            ' <span class="meta">创建 ' + fmt(c.created_at) + '</span>' +
                            (canCred
                                ? ' <button type="button" class="work-button small danger" data-act="revoke-cred" data-id="' +
                                  esc(c.id) + '" data-no="' + esc(d.device_no) + '">撤销</button>' : '') +
                            '</li>';
                    }).join('') + '</ul>';
                }
            }
            html += '</div>';
        }

        html += '<div class="dev-section"><h4>设备日志</h4>' +
            '<div class="dev-inline"><a class="work-button small" href="/login_logs.php?kind=device&q=' +
            encodeURIComponent(d.device_no) + '">查看该设备日志</a></div></div>';

        html += renderParserSection(d);

        if (canDelete) {
            html += '<div class="dev-section dev-danger-section">' +
                '<h4>危险操作</h4>' +
                '<div class="dev-danger-row">' +
                '<div><strong>物理删除设备</strong>' +
                '<p>永久删除设备档案并撤销授权，历史定位、报警与日志保留，删除后不能恢复。</p></div>' +
                '<button type="button" class="work-button danger" data-act="delete" data-no="' + esc(d.device_no) + '">物理删除</button>' +
                '</div></div>';
        }

        $('dev-detail-body').innerHTML = html;
        bindDetailArchive(d);
        initPositionPanels(d);
    }

    function bindDetailArchive(d) {
        var form = $('dev-detail-form');
        if (!form) return;
        fillSelect('d-branch', state.org.branches, '未归属');
        if (d && d.branch_id) $('d-branch').value = String(d.branch_id);
        filterSites(d && d.branch_id ? String(d.branch_id) : '', 'd');
        if (d && d.site_id) $('d-site').value = String(d.site_id);
        filterAgencies(d && d.site_id ? String(d.site_id) : '', 'd');
        if (d && d.agency_id) $('d-agency').value = String(d.agency_id);
        $('d-branch').addEventListener('change', function () {
            filterSites(this.value, 'd');
            fillSelect('d-agency', [], '未选择');
        });
        $('d-site').addEventListener('change', function () {
            filterAgencies(this.value, 'd');
        });
        form.addEventListener('submit', saveDetailDevice);
        var serialForm = $('dev-serial-form');
        if (serialForm) serialForm.addEventListener('submit', saveSerialConfig);
    }

    function collectSerialForm() {
        return {
            port_name: $('d-serial-port').value.trim(),
            baud_rate: Number($('d-serial-baud').value),
            data_bits: Number($('d-serial-databits').value),
            stop_bits: Number($('d-serial-stopbits').value),
            parity: $('d-serial-parity').value,
            flow_control: $('d-serial-flow').value,
            receive_timeout_ms: Number($('d-serial-timeout').value),
            auto_reconnect: $('d-serial-reconnect').value === '1',
            reconnect_interval_ms: Number($('d-serial-reconnect-interval').value),
            enabled: $('d-serial-enabled').value === '1'
        };
    }

    async function saveSerialConfig(e) {
        e.preventDefault();
        var deviceNo = state.current && state.current.device_no;
        if (!deviceNo) return;
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/serial', {
                method: 'PUT', body: collectSerialForm()
            });
            toast('串口配置已保存');
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    async function serialTest(deviceNo) {
        if (!deviceNo) return;
        var body = $('dev-serial-form') ? collectSerialForm() : {};
        try {
            var res = await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/serial/test', {
                method: 'POST', body: body
            });
            var r = res.data || {};
            toast(r.ok ? '串口可正常打开' : (r.message || '测试失败'), !r.ok);
        } catch (err) { toast(err.message, true); }
    }

    async function serialReconnect(deviceNo) {
        if (!deviceNo) return;
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/serial/reconnect', { method: 'POST', body: {} });
            toast('已触发重新连接');
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    async function serialRemove(deviceNo) {
        if (!deviceNo) return;
        var ok = await confirmAction({
            title: '解除串口配置', message: '解除后该设备不再连接串口，历史原始日志与标准化数据保留。',
            danger: true, confirmText: '解除'
        });
        if (!ok) return;
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/serial', { method: 'DELETE' });
            toast('串口配置已解除');
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    async function serialSend(deviceNo) {
        if (!deviceNo) return;
        var input = $('d-serial-send-data');
        var data = input ? input.value.trim() : '';
        if (!data) { toast('请输入发送内容', true); return; }
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/serial/send', {
                method: 'POST', body: { data: data, encoding: $('d-serial-send-encoding').value }
            });
            toast('串口数据已发送');
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    async function mqttDownlink(deviceNo) {
        if (!deviceNo) return;
        var input = $('d-mqtt-downlink-payload');
        var qosEl = $('d-mqtt-downlink-qos');
        var payload = input ? input.value.trim() : '';
        if (!payload) { toast('请输入下行消息内容', true); return; }
        var ok = await confirmAction({
            title: '发布 MQTT 下行消息',
            message: '将向设备 ' + deviceNo + ' 的 down Topic 发布消息，操作会记录审计日志。',
            confirmText: '发布'
        });
        if (!ok) return;
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/mqtt/downlink', {
                method: 'POST', body: { payload: payload, qos: Number(qosEl ? qosEl.value : 1) }
            });
            toast('MQTT 下行消息已发布');
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    async function saveDetailDevice(e) {
        e.preventDefault();
        var form = $('dev-detail-form');
        var msg = $('d-form-msg');
        var no = form ? form.dataset.deviceNo : '';
        if (!no || !msg) return;
        msg.className = 'dev-form-msg';
        msg.textContent = '保存中…';
        var payload = {
            name: $('d-name').value.trim(),
            device_type: $('d-type').value,
            access_protocol: $('d-protocol').value,
            vendor: $('d-vendor').value.trim(),
            model: $('d-model').value.trim(),
            branch_id: $('d-branch').value,
            site_id: $('d-site').value,
            agency_id: $('d-agency').value,
            owner_member_id: $('d-owner').value || null,
            is_shared: $('d-shared').checked,
            remark: $('d-remark').value.trim()
        };
        try {
            await api('/device/api/devices/' + encodeURIComponent(no), { method: 'PUT', body: payload });
            toast('设备档案已保存');
            await loadDevices();
            await openDetail(no);
            var freshMsg = $('d-form-msg');
            if (freshMsg) {
                freshMsg.className = 'dev-form-msg ok';
                freshMsg.textContent = '已保存';
            }
        } catch (err) {
            msg.className = 'dev-form-msg err';
            msg.textContent = err.message || '保存失败';
        }
    }

    function kv(label, value) {
        return '<div class="dev-kv"><span>' + esc(label) + '</span>' + esc(value == null ? '—' : value) + '</div>';
    }

    /* ---------------- 组织选项 ---------------- */
    async function loadOrgOptions() {
        if (state.orgLoaded) return;
        try {
            var res = await api('/device/api/org-options');
            state.org = res.data || { branches: [], sites: [], agencies: [] };
            state.orgLoaded = true;
        } catch (_) {
            state.org = { branches: [], sites: [], agencies: [] };
        }
        fillSelect('f-branch', state.org.branches, '未归属');
        fillSelect('f-site', [], '未选择');
        fillSelect('f-agency', [], '未选择');
    }

    function fillSelect(id, items, placeholder) {
        var el = $(id);
        if (!el) return;
        el.innerHTML = '<option value="">' + esc(placeholder) + '</option>' + (items || []).map(function (x) {
            return '<option value="' + esc(x.id) + '">' + esc(x.name || x.label || ('#' + x.id)) + '</option>';
        }).join('');
    }

    function filterSites(branchId, prefix) {
        var p = prefix || 'f';
        var rows = branchId
            ? (state.org.sites || []).filter(function (s) { return String(s.branch_id) === String(branchId); })
            : [];
        fillSelect(p + '-site', rows, '未选择');
    }

    function filterAgencies(siteId, prefix) {
        var p = prefix || 'f';
        var rows = (state.org.agencies || []).filter(function (a) { return !siteId || String(a.site_id) === String(siteId); });
        fillSelect(p + '-agency', rows, '未选择');
    }

    async function loadOwnerOptions(selectedId, selectId) {
        var el = $(selectId || 'f-owner');
        if (!el) return;
        try {
            var res = await api('/device/api/subjects?type=member');
            var items = (res.data && res.data.items) || [];
            el.innerHTML = '<option value="">未指定</option>' + items.map(function (x) {
                return '<option value="' + esc(x.id) + '">' + esc(x.label) + (x.meta ? '（' + esc(x.meta) + '）' : '') + '</option>';
            }).join('');
        } catch (_) {
            el.innerHTML = '<option value="">未指定</option>';
        }
        if (selectedId && !el.querySelector('option[value="' + String(selectedId) + '"]')) {
            el.innerHTML += '<option value="' + esc(selectedId) + '">当前绑定人员</option>';
        }
        el.value = selectedId ? String(selectedId) : '';
    }

    /* ---------------- 登记设备 ---------------- */
    var MQTT_SAMPLE_PRESETS = {
        gps: { ts: '2026-01-01T12:00:00+08:00', lat: 31.2304, lng: 121.4737, speed: 0, battery_level: 86 },
        sensor: { ts: '2026-01-01T12:00:00+08:00', temperature: 26.5, humidity: 65, wbgt: 28.4 },
        generic: { ts: '2026-01-01T12:00:00+08:00', status: 'ok', value: 1 }
    };

    function mqttPresetForType(type) {
        if (type === 'gps') return 'gps';
        if (type === 'sensor') return 'sensor';
        return 'generic';
    }

    function mqttTopicInfo() {
        var branch = $('f-branch') ? ($('f-branch').value || '0') : '0';
        var deviceNo = $('f-device-no') ? ($('f-device-no').value.trim() || '<设备编号>') : '<设备编号>';
        var base = 'areon/' + branch + '/devices/' + deviceNo;
        return { branch: branch, deviceNo: deviceNo, up: base + '/up', down: base + '/down' };
    }

    function renderMqttHint() {
        var box = $('f-mqtt-params');
        if (!box) return;
        var broker = (state.mqttHint && state.mqttHint.broker) || {};
        var topic = mqttTopicInfo();
        var qos = broker.qos == null ? 1 : broker.qos;
        box.innerHTML =
            kv('Broker 地址', broker.url || '未配置（请先到系统设置 → 设备接入 → MQTT 配置）') +
            kv('Vhost', broker.vhost || '/') +
            kv('QoS', String(qos)) +
            kv('Client ID', topic.deviceNo) +
            kv('上行 Topic', topic.up) +
            kv('下行 Topic', topic.down) +
            kv('设备凭据', '保存后在设备详情生成用户名/密码');
    }

    function resetMqttSample() {
        var preset = ($('f-mqtt-preset') && $('f-mqtt-preset').value) || 'gps';
        var data = MQTT_SAMPLE_PRESETS[preset] || MQTT_SAMPLE_PRESETS.generic;
        if ($('f-mqtt-sample')) $('f-mqtt-sample').value = JSON.stringify(data, null, 2);
        validateMqttSample();
    }

    function validateMqttSample() {
        var input = $('f-mqtt-sample');
        var msg = $('f-mqtt-msg');
        if (!input || !msg) return true;
        var text = input.value.trim();
        if (!text) {
            msg.className = 'dev-form-msg err';
            msg.textContent = '上报示例不能为空';
            return false;
        }
        try {
            JSON.parse(text);
            msg.className = 'dev-form-msg ok';
            msg.textContent = 'JSON 格式有效';
            return true;
        } catch (err) {
            msg.className = 'dev-form-msg err';
            msg.textContent = 'JSON 格式错误：' + (err && err.message ? err.message : '无法解析');
            return false;
        }
    }

    async function loadMqttHint() {
        try {
            var res = await api('/device/api/mqtt/connection-hint');
            state.mqttHint = res.data || null;
        } catch (_) { state.mqttHint = null; }
    }

    function buildMqttParamsText() {
        var broker = (state.mqttHint && state.mqttHint.broker) || {};
        var topic = mqttTopicInfo();
        var lines = [
            'Broker 地址: ' + (broker.url || '未配置'),
            'Vhost: ' + (broker.vhost || '/'),
            'QoS: ' + (broker.qos == null ? 1 : broker.qos),
            'Client ID: ' + topic.deviceNo,
            '上行 Topic: ' + topic.up,
            '下行 Topic: ' + topic.down,
            '设备凭据: 保存后在设备详情生成用户名/密码',
            '上报示例 JSON:',
            ($('f-mqtt-sample') ? $('f-mqtt-sample').value : '')
        ];
        return lines.join('\n');
    }

    async function copyMqttParams() {
        var text = buildMqttParamsText();
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text);
            } else {
                var ta = document.createElement('textarea');
                ta.value = text;
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                var ok = document.execCommand('copy');
                document.body.removeChild(ta);
                if (!ok) throw new Error('copy failed');
            }
            toast('接入参数已复制');
        } catch (_) {
            toast('复制失败，请手动选择文本复制', true);
        }
    }

    function syncProtocolFields() {
        var protocol = $('f-protocol').value;
        var wrap = $('f-rs232-wrap');
        if (wrap) wrap.hidden = protocol !== 'rs232';
        var mqttWrap = $('f-mqtt-wrap');
        if (mqttWrap) mqttWrap.hidden = protocol !== 'mqtt';
        if (protocol === 'mqtt') renderMqttHint();
    }

    function collectNewSerialForm() {
        return {
            port_name: $('f-serial-port').value.trim(),
            baud_rate: Number($('f-serial-baud').value),
            data_bits: Number($('f-serial-databits').value),
            stop_bits: Number($('f-serial-stopbits').value),
            parity: $('f-serial-parity').value,
            flow_control: $('f-serial-flow').value,
            receive_timeout_ms: Number($('f-serial-timeout').value),
            auto_reconnect: $('f-serial-reconnect').value === '1',
            reconnect_interval_ms: Number($('f-serial-reconnect-interval').value),
            enabled: $('f-serial-enabled').value === '1'
        };
    }

    async function openEdit() {
        await loadOrgOptions();
        await loadMqttHint();
        $('dev-form-msg').textContent = '';
        $('dev-form-msg').className = 'dev-form-msg';
        await loadOwnerOptions('');
        $('dev-edit-title').textContent = '登记设备';
        $('f-device-no').value = '';
        $('f-device-no').readOnly = false;
        $('f-name').value = '';
        $('f-type').value = 'gps';
        $('f-protocol').value = 'mqtt';
        $('f-status').value = 'enabled';
        $('f-status-wrap').hidden = false;
        $('f-vendor').value = '';
        $('f-model').value = '';
        $('f-remark').value = '';
        $('f-shared').checked = false;
        $('f-mqtt-preset').value = 'gps';
        resetMqttSample();
        $('f-serial-port').value = '';
        $('f-serial-baud').value = '9600';
        $('f-serial-databits').value = '8';
        $('f-serial-stopbits').value = '1';
        $('f-serial-parity').value = 'none';
        $('f-serial-flow').value = 'none';
        $('f-serial-enabled').value = '1';
        $('f-serial-timeout').value = '200';
        $('f-serial-reconnect-interval').value = '5000';
        $('f-serial-reconnect').value = '1';
        syncProtocolFields();
        fillSelect('f-branch', state.org.branches, '未归属');
        $('f-branch').value = '';
        filterSites('');
        filterAgencies('');
        renderMqttHint();
        openModal('dev-edit-modal');
    }

    async function saveDevice(e) {
        e.preventDefault();
        var msg = $('dev-form-msg');
        msg.className = 'dev-form-msg';
        msg.textContent = '保存中…';
        var payload = {
            device_no: $('f-device-no').value.trim(),
            name: $('f-name').value.trim(),
            device_type: $('f-type').value,
            access_protocol: $('f-protocol').value,
            status: $('f-status').value,
            vendor: $('f-vendor').value.trim(),
            model: $('f-model').value.trim(),
            branch_id: $('f-branch').value,
            site_id: $('f-site').value,
            agency_id: $('f-agency').value,
            owner_member_id: $('f-owner').value || null,
            is_shared: $('f-shared').checked,
            remark: $('f-remark').value.trim()
        };
        try {
            await api('/device/api/devices', { method: 'POST', body: payload });
            var serialErr = '';
            var serialBody = payload.access_protocol === 'rs232' ? collectNewSerialForm() : null;
            if (serialBody && serialBody.port_name) {
                try {
                    await api('/device/api/devices/' + encodeURIComponent(payload.device_no) + '/serial', {
                        method: 'PUT', body: serialBody
                    });
                } catch (err) { serialErr = err.message || '串口配置保存失败'; }
            }
            msg.className = 'dev-form-msg ok';
            msg.textContent = '已保存';
            if (NEW_MODE) {
                location.assign('/device/devices.html');
                return;
            }
            closeModal('dev-edit-modal');
            await loadDevices();
            if (serialErr) toast('设备已登记，串口配置保存失败：' + serialErr, true);
        } catch (err) {
            msg.className = 'dev-form-msg err';
            msg.textContent = err.message || '保存失败';
        }
    }

    /* ---------------- 绑定 ---------------- */
    async function openBind(deviceNo) {
        $('bind-msg').textContent = '';
        $('bind-form').dataset.deviceNo = deviceNo;
        await loadSubjects('member');
        openModal('dev-bind-modal');
    }

    async function loadSubjects(type) {
        try {
            var res = await api('/device/api/subjects?type=' + encodeURIComponent(type));
            var items = (res.data && res.data.items) || [];
            $('f-subject').innerHTML = '<option value="">请选择</option>' + items.map(function (x) {
                return '<option value="' + esc(x.id) + '">' + esc(x.label) + (x.meta ? '（' + esc(x.meta) + '）' : '') + '</option>';
            }).join('');
        } catch (err) {
            $('f-subject').innerHTML = '<option value="">' + esc(err.message) + '</option>';
        }
    }

    async function submitBind(e) {
        e.preventDefault();
        var msg = $('bind-msg');
        var deviceNo = $('bind-form').dataset.deviceNo;
        var subjectId = $('f-subject').value;
        if (!subjectId) { msg.className = 'dev-form-msg err'; msg.textContent = '请选择绑定对象'; return; }
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/bind', {
                method: 'POST',
                body: { subject_type: $('f-subject-type').value, subject_id: subjectId }
            });
            closeModal('dev-bind-modal');
            toast('已绑定');
            await openDetail(deviceNo);
            await loadDevices();
        } catch (err) {
            msg.className = 'dev-form-msg err';
            msg.textContent = err.message;
        }
    }

    /* ---------------- 删除 ---------------- */
    function openDelete(deviceNo) {
        $('del-device-no').value = deviceNo;
        $('del-confirm').value = '';
        $('del-reason').value = '';
        $('del-msg').textContent = '';
        openModal('dev-delete-modal');
    }

    async function confirmDelete() {
        var deviceNo = $('del-device-no').value;
        var msg = $('del-msg');
        try {
            var res = await api('/device/api/devices/' + encodeURIComponent(deviceNo), {
                method: 'DELETE',
                body: { confirm_no: $('del-confirm').value.trim(), reason: $('del-reason').value.trim() }
            });
            closeModal('dev-delete-modal');
            var text = '档案：已删除\nAREON 授权：已失效\n历史记录与日志：已保留';
            if (window.UI && window.UI.alert) {
                await window.UI.alert({ title: '删除完成情况', message: text });
            } else {
                window.alert(text);
            }
            location.assign(readFrom() || '/device/devices.html');
        } catch (err) {
            msg.className = 'dev-form-msg err';
            msg.textContent = err.message;
        }
    }

    /* ---------------- 接入凭据 ---------------- */
    async function generateCredential(deviceNo) {
        var ok = await confirmAction({
            title: '生成/轮换凭据',
            message: '旧凭据会立即失效并记录设备日志。新密码只显示一次，请妥善保存。',
            confirmText: '生成'
        });
        if (!ok) return;
        try {
            var res = await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/credentials', { method: 'POST' });
            var d = res.data || {};
            if (window.UI && window.UI.alert) {
                await window.UI.alert({
                    title: '凭据已生成',
                    message: '用户名：' + (d.username || '') + '\n密码：' + (d.password || '') + '\n\n请立即保存，关闭后无法再次查看。'
                });
            } else {
                window.alert('用户名：' + (d.username || '') + '\n密码：' + (d.password || ''));
            }
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    async function revokeCredential(deviceNo, id) {
        var ok = await confirmAction({
            title: '撤销凭据',
            message: '撤销后该凭据立即失效，操作会记录到设备日志。',
            danger: true, confirmText: '撤销'
        });
        if (!ok) return;
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/credentials/' + encodeURIComponent(id) + '/revoke', { method: 'POST' });
            toast('凭据已撤销，已记录设备日志');
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    async function toggleService(deviceNo, serviceType, enabled) {
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/services/' + encodeURIComponent(serviceType), {
                method: 'POST', body: { enabled: !enabled }
            });
            toast(enabled ? '接入服务已停用' : '接入服务已启用');
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    async function changeStatus(deviceNo, status) {
        var label = status === 'enabled' ? '启用' : '禁用';
        var reason = await promptInput({
            title: label + '设备',
            message: '请填写' + label + '原因（会写入审计）',
            placeholder: '原因',
            value: '',
            confirmText: label,
            danger: status !== 'enabled'
        });
        if (reason == null) return;
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/status', {
                method: 'POST', body: { status: status, reason: reason }
            });
            toast('状态已更新');
            await loadDevices();
            if (DETAIL_MODE && state.current && state.current.device_no === deviceNo) await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    async function unbind(deviceNo) {
        var reason = await promptInput({
            title: '解除绑定',
            message: '请填写解绑原因（会写入审计）',
            placeholder: '原因',
            confirmText: '解除绑定',
            danger: true
        });
        if (reason == null) return;
        var d = state.current;
        if (!d || !d.binding) return;
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/unbind', {
                method: 'POST', body: { binding_id: d.binding.id, reason: reason }
            });
            toast('已解绑');
            await openDetail(deviceNo);
            await loadDevices();
        } catch (err) { toast(err.message, true); }
    }

    /* ---------------- GB28181 ---------------- */
    function openGb(deviceNo) {
        var d = state.current;
        if (!d || d.device_no !== deviceNo) return;
        var gb = d._gb || {};
        $('dev-gb-title').textContent = gb.bound ? '编辑 GB28181 SIP 身份' : '绑定 GB28181 SIP 身份';
        $('gb-sip-id').value = gb.sip_device_id || '';
        $('gb-realm').value = gb.sip_realm || '';
        $('gb-username').value = gb.sip_username || '';
        $('gb-transport').value = gb.transport || 'UDP';
        $('gb-msg').textContent = '';
        $('gb-msg').className = 'dev-form-msg';
        $('btn-gb-unbind').hidden = !gb.bound;
        $('gb-form').setAttribute('data-no', deviceNo);
        openModal('dev-gb-modal');
    }

    async function saveGb(e) {
        e.preventDefault();
        var deviceNo = $('gb-form').getAttribute('data-no');
        var sipId = $('gb-sip-id').value.trim();
        var msg = $('gb-msg');
        if (!/^\d{20}$/.test(sipId)) {
            msg.className = 'dev-form-msg err';
            msg.textContent = 'SIP 设备编号必须是 20 位数字';
            return;
        }
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/gb28181', {
                method: 'PUT',
                body: {
                    sip_device_id: sipId,
                    sip_realm: $('gb-realm').value.trim(),
                    sip_username: $('gb-username').value.trim(),
                    transport: $('gb-transport').value
                }
            });
            closeModal('dev-gb-modal');
            toast('GB28181 SIP 身份已保存');
            await openDetail(deviceNo);
            await loadDevices();
        } catch (err) {
            msg.className = 'dev-form-msg err';
            msg.textContent = err.message;
        }
    }

    async function unbindGb(deviceNo) {
        var ok = await confirmAction({
            title: '解绑 GB28181',
            message: '将撤销该设备的 SIP 凭据与通道目录，但不会删除设备档案。',
            danger: true, confirmText: '解绑'
        });
        if (!ok) return;
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/gb28181', { method: 'DELETE' });
            closeModal('dev-gb-modal');
            toast('已解绑 GB28181');
            await openDetail(deviceNo);
            await loadDevices();
        } catch (err) { toast(err.message, true); }
    }

    async function syncGbCatalog(deviceNo) {
        var btn = document.querySelector('[data-act="gb-sync"][data-no="' + deviceNo.replace(/"/g, '\\"') + '"]');
        if (btn) {
            btn.disabled = true;
            btn.textContent = '同步中…';
        }
        try {
            var res = await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/gb28181/sync', { method: 'POST' });
            var d = (res.data && res.data.sync) || {};
            toast('目录同步完成：' + (d.channels || 0) + ' 个通道');
        } catch (err) {
            toast(err.message, true);
        } finally {
            await openDetail(deviceNo).catch(function () {});
        }
    }

    /* ---------------- 设备视频弹窗（仅当前设备） ---------------- */
    var videoState = {
        deviceNo: '', deviceName: '', channels: [], channelId: '', token: '',
        core: null, stopped: true, openSeq: 0, startSeq: 0
    };

    function setVideoStatus(text, isError) {
        var el = $('dev-video-status');
        if (!el) return;
        el.textContent = text;
        el.classList.toggle('is-error', !!isError);
    }

    function setVideoPlaceholder(text) {
        var el = $('dev-video-empty');
        if (!el) return;
        if (text) {
            el.textContent = text;
            el.hidden = false;
        } else {
            el.hidden = true;
        }
    }

    function stopVideoPlayback(keepalive) {
        videoState.stopped = true;
        videoState.startSeq += 1;
        if (videoState.core) {
            try { videoState.core.stop(); } catch (_) { /* ignore */ }
        }
        var token = videoState.token;
        videoState.token = '';
        if (token) {
            fetch('/device/api/play/stop', {
                method: 'POST', credentials: 'same-origin', keepalive: !!keepalive,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ token: token })
            }).catch(function () { /* 服务端回收兜底 */ });
        }
    }

    function ensureVideoCore() {
        if (videoState.core) return videoState.core;
        if (!window.VideoDecoder || !window.EncodedVideoChunk || !window.PlayerCore) return null;
        videoState.core = window.PlayerCore({
            canvas: $('dev-video-canvas'),
            onState: function (name, info) {
                if (videoState.stopped) return;
                if (name === 'connecting') setVideoStatus('正在连接…');
                else if (name === 'streaming') setVideoStatus('已连接，等待关键帧…');
                else if (name === 'playing') { setVideoStatus('播放中'); setVideoPlaceholder(''); }
                else if (name === 'ended') { setVideoStatus('媒体流已结束'); setVideoPlaceholder('媒体流已结束'); }
                else if (name === 'error') {
                    var message = (info && info.message) || '播放中断';
                    setVideoStatus(message, true);
                    setVideoPlaceholder(message);
                }
            },
            onStats: function (st) {
                var el = $('dev-video-stats');
                if (el) el.textContent = st.fps + ' fps ' + st.width + '×' + st.height + ' 延迟约 ' + st.latency.toFixed(1) + 's';
            }
        });
        return videoState.core;
    }

    async function startVideoChannel(channelId) {
        if (!channelId) return;
        if (!window.VideoDecoder || !window.EncodedVideoChunk || !window.PlayerCore) {
            setVideoStatus('当前浏览器不支持 WebCodecs，无法播放 H.264', true);
            setVideoPlaceholder('当前浏览器不支持 WebCodecs，无法播放 H.264');
            return;
        }
        stopVideoPlayback(false);
        var startSeq = ++videoState.startSeq;
        videoState.stopped = false;
        videoState.channelId = channelId;
        $('dev-video-stats').textContent = '';
        setVideoStatus('正在连接…');
        setVideoPlaceholder('正在连接…');
        ensureVideoCore();
        try {
            var res = await api('/device/api/devices/' + encodeURIComponent(videoState.deviceNo)
                + '/gb28181/play', { method: 'POST', body: { channel_id: channelId } });
            if (startSeq !== videoState.startSeq || videoState.stopped) {
                fetch('/device/api/play/stop', {
                    method: 'POST', credentials: 'same-origin', keepalive: true,
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ token: res.data.token })
                }).catch(function () {});
                return;
            }
            videoState.token = res.data.token;
            videoState.core.start(videoState.token).catch(function (err) {
                if (startSeq !== videoState.startSeq || videoState.stopped) return;
                var message = '播放中断：' + (err && err.message ? err.message : err);
                setVideoStatus(message, true);
                setVideoPlaceholder(message);
            });
        } catch (err) {
            if (startSeq !== videoState.startSeq || videoState.stopped) return;
            setVideoStatus(err.message || '播放失败', true);
            setVideoPlaceholder(err.message || '播放失败');
        }
    }

    async function openVideoModal(deviceNo, channelId, deviceName) {
        stopVideoPlayback(false);
        var seq = ++videoState.openSeq;
        videoState.deviceNo = deviceNo;
        videoState.channels = [];
        videoState.channelId = '';
        videoState.deviceName = deviceName || '';
        if (!videoState.deviceName) {
            var d = findDeviceItem(deviceNo) || (state.current && state.current.device_no === deviceNo ? state.current : null);
            if (d) videoState.deviceName = d.name || '';
        }
        $('dev-video-title').textContent = videoState.deviceName ? (videoState.deviceName + ' 视频') : '设备视频';
        $('dev-video-channel').innerHTML = '<option value="">正在读取通道…</option>';
        $('dev-video-channel').disabled = true;
        $('dev-video-stats').textContent = '';
        setVideoStatus('正在读取通道…');
        setVideoPlaceholder('正在读取通道…');
        openModal('dev-video-modal');
        try {
            var gb = await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/gb28181');
            if (seq !== videoState.openSeq || $('dev-video-modal').hidden) return;
            var channels = ((gb.data && gb.data.channels) || []).filter(function (c) {
                return Number(c.is_stale) !== 1;
            });
            if (!channels.length) {
                $('dev-video-channel').innerHTML = '<option value="">无可用通道</option>';
                setVideoStatus('该设备暂无可用通道，请先同步目录', true);
                setVideoPlaceholder('该设备暂无可用通道，请先同步目录');
                return;
            }
            videoState.channels = channels;
            var ch = channels.filter(function (c) { return c.channel_id === channelId; })[0] || channels[0];
            $('dev-video-channel').innerHTML = channels.map(function (c) {
                return '<option value="' + esc(c.channel_id) + '"' + (c.channel_id === ch.channel_id ? ' selected' : '') + '>'
                    + esc((c.name || c.channel_id) + '（' + c.channel_id + '）') + '</option>';
            }).join('');
            $('dev-video-channel').disabled = channels.length <= 1;
            $('dev-video-title').textContent = (videoState.deviceName || deviceNo) + ' 视频';
            startVideoChannel(ch.channel_id);
        } catch (err) {
            if (seq !== videoState.openSeq) return;
            setVideoStatus('读取通道失败：' + err.message, true);
            setVideoPlaceholder('读取通道失败：' + err.message);
        }
    }

    function closeVideoModal() {
        videoState.openSeq += 1;
        stopVideoPlayback(false);
        setVideoStatus('—');
        setVideoPlaceholder('');
        closeModal('dev-video-modal');
    }

    async function generateGbCredential(deviceNo) {
        var ok = await confirmAction({
            title: '生成/轮换 SIP 密码',
            message: '旧 SIP 密码会立即失效。新密码只显示一次，请妥善保存。',
            confirmText: '生成'
        });
        if (!ok) return;
        var custom = await promptInput({
            title: '生成/轮换 SIP 密码',
            message: '可选：自定义 SIP 密码（8-32 位字母或数字，兼容摄像头输入限制）。留空则随机生成。',
            placeholder: '留空随机生成',
            confirmText: '生成'
        });
        if (custom === null) return;
        custom = String(custom).trim();
        if (custom && !/^[A-Za-z0-9]{8,32}$/.test(custom)) {
            toast('SIP 密码需为 8-32 位字母或数字', true);
            return;
        }
        try {
            var res = await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/gb28181/credentials', {
                method: 'POST',
                body: custom ? { password: custom } : {}
            });
            var d = res.data || {};
            if (window.UI && window.UI.alert) {
                await window.UI.alert({
                    title: 'SIP 凭据已生成',
                    message: '用户名：' + (d.username || '') + '\n密码：' + (d.password || '') + '\n\n请立即保存，关闭后无法再次查看。'
                });
            } else {
                window.alert('用户名：' + (d.username || '') + '\n密码：' + (d.password || ''));
            }
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    async function revokeGbCredential(deviceNo, id) {
        var ok = await confirmAction({
            title: '撤销 SIP 凭据',
            message: '撤销后该摄像机将无法通过 SIP 认证进入 AREON，操作会记录到设备日志。',
            danger: true, confirmText: '撤销'
        });
        if (!ok) return;
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/gb28181/credentials/' + encodeURIComponent(id) + '/revoke', { method: 'POST' });
            toast('SIP 凭据已撤销，已记录设备日志');
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    /* ---------------- 通道地图位置 ---------------- */

    var mapState = {
        deviceNo: '', channelId: '', spaces: null, planId: null, planUrl: '',
        indoorX: null, indoorY: null, map: null, marker: null
    };
    var TILE_URL = 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}';

    /** WGS84 → 高德 GCJ-02（返回 [lat, lng]） */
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

    /** GCJ-02 → WGS84（迭代逼近，误差小于 1 米） */
    function gcj02ToWgs84(lat, lng) {
        var wLat = lat;
        var wLng = lng;
        for (var i = 0; i < 4; i++) {
            var g = wgs84ToGcj02(wLng, wLat);
            wLat += lat - g[0];
            wLng += lng - g[1];
        }
        return { lat: wLat, lng: wLng };
    }

    function validCoord(lat, lng) {
        return isFinite(lat) && isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    }

    function pickerCenter() {
        try {
            var raw = JSON.parse(window.localStorage.getItem('rms_dispatch_map_view_v1') || 'null');
            var c = raw && raw.outdoor && raw.outdoor.center;
            if (c && validCoord(Number(c[0]), Number(c[1]))) {
                return { latlng: [Number(c[0]), Number(c[1])], zoom: Number(raw.outdoor.zoom) || 14 };
            }
        } catch (_) { /* ignore */ }
        return { latlng: [38.914, 121.614], zoom: 13 };
    }

    function setOutdoorInputs(lat, lng) {
        $('map-lat').value = lat.toFixed(6);
        $('map-lng').value = lng.toFixed(6);
    }

    function placePickerMarker(lat, lng, center) {
        if (!mapState.map) return;
        var gcj = wgs84ToGcj02(lng, lat);
        if (!mapState.marker) {
            mapState.marker = window.L.marker(gcj, { draggable: true }).addTo(mapState.map);
            mapState.marker.on('dragend', function () {
                var p = mapState.marker.getLatLng();
                var w = gcj02ToWgs84(p.lat, p.lng);
                setOutdoorInputs(w.lat, w.lng);
            });
        } else {
            mapState.marker.setLatLng(gcj);
        }
        if (center) mapState.map.setView(gcj, Math.max(mapState.map.getZoom(), 16));
    }

    function ensureMapPicker() {
        if (mapState.map) return true;
        if (!window.L) return false;
        var el = $('map-picker');
        if (!el) return false;
        var center = pickerCenter();
        var map = window.L.map(el, { zoomControl: true, attributionControl: false })
            .setView(center.latlng, center.zoom);
        window.L.tileLayer(TILE_URL, { maxZoom: 19, subdomains: ['1', '2', '3', '4'] }).addTo(map);
        map.on('click', function (ev) {
            var w = gcj02ToWgs84(ev.latlng.lat, ev.latlng.lng);
            setOutdoorInputs(w.lat, w.lng);
            placePickerMarker(w.lat, w.lng, false);
        });
        mapState.map = map;
        return true;
    }

    function syncOutdoorPicker(center) {
        var lat = parseFloat($('map-lat').value);
        var lng = parseFloat($('map-lng').value);
        if (!ensureMapPicker()) {
            $('map-picker-hint').textContent = '地图组件未加载，请手动输入经纬度。';
            return;
        }
        $('map-picker-hint').textContent = '点击地图选择位置，可拖动标记微调。';
        setTimeout(function () {
            if (!mapState.map) return;
            mapState.map.invalidateSize();
            if (validCoord(lat, lng)) {
                placePickerMarker(lat, lng, !!center);
            } else if (mapState.marker) {
                mapState.map.removeLayer(mapState.marker);
                mapState.marker = null;
            }
        }, 60);
    }

    /* ---------------- 设备详情：实时位置地图与历史轨迹 ---------------- */
    var liveMapState = { map: null, marker: null };
    var trackMapState = { map: null, ctl: null, deviceNo: '' };

    function destroyLiveMap() {
        if (liveMapState.map) {
            try { liveMapState.map.remove(); } catch (_) { /* ignore */ }
        }
        liveMapState.map = null;
        liveMapState.marker = null;
    }

    function initLiveMap(d) {
        var el = $('dev-live-map');
        if (!el || !window.L) return;
        var runtime = d.runtime || {};
        var pos = runtime.position || d.position || null;
        if (!pos || !pos.valid || pos.latitude == null || pos.longitude == null) return;
        var gcj = wgs84ToGcj02(Number(pos.longitude), Number(pos.latitude));
        try {
            var map = window.L.map(el, { zoomControl: false, attributionControl: false }).setView(gcj, 15);
            window.L.tileLayer(TILE_URL, { maxZoom: 19, subdomains: ['1', '2', '3', '4'] }).addTo(map);
            liveMapState.map = map;
            liveMapState.marker = window.L.circleMarker(gcj, {
                radius: 7, color: '#fff', weight: 2, fillColor: '#2F80ED', fillOpacity: 1
            }).addTo(map).bindTooltip('设备当前实时位置');
            setTimeout(function () { if (liveMapState.map) liveMapState.map.invalidateSize(); }, 80);
        } catch (err) {
            console.warn('[device] live map:', err && err.message ? err.message : err);
        }
    }

    function destroyTrack() {
        if (trackMapState.ctl) {
            try { trackMapState.ctl.destroy(); } catch (_) { /* ignore */ }
        }
        if (trackMapState.map) {
            try { trackMapState.map.remove(); } catch (_) { /* ignore */ }
        }
        trackMapState.ctl = null;
        trackMapState.map = null;
        trackMapState.deviceNo = '';
    }

    function ensureTrackMap() {
        if (trackMapState.map && trackMapState.ctl) return trackMapState;
        var el = $('dev-track-map');
        if (!el || !window.L || !window.AreonPositionTrack) return null;
        el.hidden = false;
        try {
            var map = window.L.map(el, { zoomControl: true, attributionControl: false }).setView([38.914, 121.614], 13);
            window.L.tileLayer(TILE_URL, { maxZoom: 19, subdomains: ['1', '2', '3', '4'] }).addTo(map);
            var ctl = window.AreonPositionTrack.create(map, {
                controlsEl: $('dev-track-controls'),
                maxPoints: 2000,
                gapSec: 300,
                fit: true
            });
            trackMapState.map = map;
            trackMapState.ctl = ctl;
            setTimeout(function () { if (trackMapState.map) trackMapState.map.invalidateSize(); }, 80);
            return trackMapState;
        } catch (err) {
            console.warn('[device] track map:', err && err.message ? err.message : err);
            return null;
        }
    }

    function currentTrackParams(deviceNo) {
        return {
            device_id: deviceNo,
            from: inputToServerTime(($('dev-track-from') || {}).value),
            to: inputToServerTime(($('dev-track-to') || {}).value),
            source: ($('dev-track-source') || {}).value || ''
        };
    }

    function clearDeviceTrack(msg) {
        if (trackMapState.ctl) {
            try { trackMapState.ctl.clear(); } catch (_) { /* ignore */ }
        }
        var summary = $('dev-track-summary');
        if (summary) { summary.hidden = true; summary.innerHTML = ''; }
        var mapEl = $('dev-track-map');
        if (mapEl) mapEl.hidden = true;
        var msgEl = $('dev-track-msg');
        if (msgEl) msgEl.textContent = msg || '';
    }

    async function queryDeviceTrack(d) {
        var deviceNo = d.device_no;
        var msgEl = $('dev-track-msg');
        var params = currentTrackParams(deviceNo);
        if (!params.from || !params.to) {
            if (msgEl) msgEl.textContent = '请选择开始时间和结束时间';
            return;
        }
        if (msgEl) msgEl.textContent = '正在查询历史轨迹…';
        try {
            var qs = new URLSearchParams({
                device_id: params.device_id,
                from: params.from,
                to: params.to,
                thin: '1',
                max_points: '2000'
            });
            if (params.source) qs.set('source', params.source);
            var res = await api('/rtls/api/positions/history?' + qs.toString());
            var points = res.points || [];
            var summary = res.summary || {};
            var rawCount = res.raw_count != null ? Number(res.raw_count)
                : (res.pagination && res.pagination.total != null ? Number(res.pagination.total) : points.length);
            var summaryEl = $('dev-track-summary');
            if (summaryEl) {
                summaryEl.hidden = false;
                summaryEl.innerHTML = trackSummaryHtml(summary, {
                    thinned: !!res.thinned || points.length < rawCount,
                    displayed: points.length,
                    raw_count: rawCount
                });
            }
            if (!points.length) {
                clearDeviceTrack();
                if (summaryEl) {
                    summaryEl.hidden = false;
                    summaryEl.innerHTML = '<div class="notice">' + trackSummaryHtml(summary, {}) + '</div>';
                }
                if (msgEl) msgEl.textContent = '该时间范围内无定位记录';
                return;
            }
            var box = ensureTrackMap();
            if (!box || !box.ctl) {
                if (msgEl) msgEl.textContent = '地图组件未加载，无法绘制轨迹';
                return;
            }
            box.deviceNo = deviceNo;
            box.ctl.setTracks([{
                device_id: deviceNo,
                name: d.name || d.nickname || deviceNo,
                points: points,
                summary: summary
            }]);
            setTimeout(function () { if (trackMapState.map) trackMapState.map.invalidateSize(); }, 80);
            if (msgEl) {
                msgEl.textContent = '查询完成：原始记录 ' + rawCount + ' 条' +
                    (res.thinned ? '，地图抽稀显示 ' + points.length + ' 个节点（原始记录未删除）' : '');
            }
        } catch (err) {
            if (msgEl) msgEl.textContent = err.message || '读取历史轨迹失败';
        }
    }

    async function exportDeviceTrack(d) {
        var params = currentTrackParams(d.device_no);
        if (!params.from || !params.to) {
            toast('请选择开始时间和结束时间', true);
            return;
        }
        var qs = new URLSearchParams({ device_id: params.device_id, from: params.from, to: params.to });
        if (params.source) qs.set('source', params.source);
        try {
            var res = await fetch('/rtls/api/positions/export?' + qs.toString(), { credentials: 'same-origin' });
            if (!res.ok) {
                var data = null;
                try { data = await res.json(); } catch (_) { data = null; }
                throw new Error((data && data.message) || ('导出失败（' + res.status + '）'));
            }
            var blob = await res.blob();
            var name = 'track-' + String(d.device_no || 'device').replace(/[^a-zA-Z0-9_-]/g, '_') + '.csv';
            var cd = res.headers.get('Content-Disposition') || '';
            var m = cd.match(/filename="([^"]+)"/);
            if (m) name = m[1];
            var a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = name;
            document.body.appendChild(a);
            a.click();
            setTimeout(function () {
                URL.revokeObjectURL(a.href);
                if (a.parentNode) a.parentNode.removeChild(a);
            }, 200);
            toast('轨迹已导出');
        } catch (err) {
            toast(err.message || '导出失败', true);
        }
    }

    function initPositionPanels(d) {
        destroyLiveMap();
        destroyTrack();
        initLiveMap(d);
        var form = $('dev-track-form');
        if (!form) return;
        form.addEventListener('submit', function (ev) {
            ev.preventDefault();
            queryDeviceTrack(d);
        });
        var clearBtn = $('dev-track-clear');
        if (clearBtn) clearBtn.addEventListener('click', function () { clearDeviceTrack(''); });
        var exportBtn = $('dev-track-export');
        if (exportBtn) exportBtn.addEventListener('click', function () { exportDeviceTrack(d); });
    }

    function optionHtml(value, label, selected) {
        return '<option value="' + esc(value) + '"' + (selected ? ' selected' : '') + '>' + esc(label) + '</option>';
    }

    function fillBuildings(buildingCode) {
        var list = (mapState.spaces && mapState.spaces.buildings) || [];
        $('map-building').innerHTML = '<option value="">请选择建筑</option>' + list.map(function (b) {
            return optionHtml(b.code, b.name + '（' + b.code + '）', b.code === buildingCode);
        }).join('');
        fillFloors(buildingCode, null);
    }

    function currentBuilding() {
        var code = $('map-building').value;
        return ((mapState.spaces && mapState.spaces.buildings) || []).filter(function (b) {
            return b.code === code;
        })[0] || null;
    }

    function fillFloors(buildingCode, floorCode) {
        var b = currentBuilding();
        var floors = (b && b.floors) || [];
        $('map-floor').innerHTML = '<option value="">请选择楼层</option>' + floors.map(function (f) {
            return optionHtml(f.code, f.name + '（' + f.code + '）', f.code === floorCode);
        }).join('');
        renderIndoorPicker();
    }

    function currentFloor() {
        var code = $('map-floor').value;
        var b = currentBuilding();
        return ((b && b.floors) || []).filter(function (f) { return f.code === code; })[0] || null;
    }

    function renderIndoorMarker() {
        var marker = $('map-indoor-marker');
        if (!marker) return;
        if (mapState.indoorX == null || mapState.indoorY == null) {
            marker.hidden = true;
            return;
        }
        marker.hidden = false;
        marker.style.left = (Number(mapState.indoorX) * 100) + '%';
        marker.style.top = (Number(mapState.indoorY) * 100) + '%';
    }

    function renderIndoorPicker() {
        var f = currentFloor();
        var plan = f && f.plan ? f.plan : null;
        mapState.planId = plan ? plan.id : null;
        mapState.planUrl = plan && plan.image_url ? plan.image_url : '';
        var picker = $('map-indoor-picker');
        var img = $('map-indoor-img');
        var empty = $('map-indoor-empty');
        if (!picker || !img || !empty) return;
        if (!f) {
            picker.hidden = true;
            return;
        }
        picker.hidden = false;
        if (!mapState.planUrl) {
            img.hidden = true;
            img.onload = null;
            img.onerror = null;
            img.removeAttribute('src');
            empty.hidden = false;
            empty.textContent = '该楼层未配置平面图';
            renderIndoorMarker();
            return;
        }
        empty.hidden = true;
        if (img.getAttribute('src') !== mapState.planUrl) {
            img.hidden = false;
            img.onerror = function () {
                img.hidden = true;
                empty.hidden = false;
                empty.textContent = '平面图加载失败';
            };
            img.src = mapState.planUrl;
        } else {
            img.hidden = false;
        }
        renderIndoorMarker();
    }

    function setIndoorPoint(ev) {
        var img = $('map-indoor-img');
        if (!img || img.hidden || !img.naturalWidth) return;
        var rect = img.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        var x = (ev.clientX - rect.left) / rect.width;
        var y = (ev.clientY - rect.top) / rect.height;
        mapState.indoorX = Math.min(1, Math.max(0, Number(x.toFixed(6))));
        mapState.indoorY = Math.min(1, Math.max(0, Number(y.toFixed(6))));
        renderIndoorMarker();
    }

    async function loadZones(floorId, zoneId) {
        var zones = [];
        if (floorId) {
            try {
                var res = await api('/device/api/map/spaces?floor_id=' + encodeURIComponent(floorId));
                zones = (res.data && res.data.zones) || [];
            } catch (_) { zones = []; }
        }
        $('map-zone').innerHTML = '<option value="">不指定</option>' + zones.map(function (z) {
            return optionHtml(z.zone_id, z.name + '（' + z.zone_id + '）', z.zone_id === zoneId);
        }).join('');
    }

    function syncMapFields() {
        var type = $('map-type').value;
        $('map-outdoor').hidden = type !== 'outdoor';
        $('map-indoor').hidden = type !== 'indoor';
        if (type === 'outdoor') syncOutdoorPicker(true);
        if (type === 'indoor') renderIndoorPicker();
    }

    async function openMapModal(deviceNo, channelId, name) {
        mapState.deviceNo = deviceNo;
        mapState.channelId = channelId;
        mapState.planId = null;
        mapState.planUrl = '';
        mapState.indoorX = null;
        mapState.indoorY = null;
        $('dev-map-title').textContent = '通道地图位置 ' + (name || channelId);
        $('map-msg').textContent = '';
        $('map-type').value = '';
        $('map-lat').value = '';
        $('map-lng').value = '';
        $('map-desc').value = '';
        $('map-building').innerHTML = '';
        $('map-floor').innerHTML = '';
        $('map-zone').innerHTML = '<option value="">不指定</option>';
        syncMapFields();
        openModal('dev-map-modal');
        try {
            if (!mapState.spaces) {
                var spaceRes = await api('/device/api/map/spaces');
                mapState.spaces = spaceRes.data || { buildings: [], zones: [] };
            }
            var gb = await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/gb28181');
            var ch = ((gb.data && gb.data.channels) || []).filter(function (c) {
                return c.channel_id === channelId;
            })[0] || {};
            $('map-type').value = ch.map_location_type || '';
            $('map-lat').value = ch.map_lat == null ? '' : ch.map_lat;
            $('map-lng').value = ch.map_lng == null ? '' : ch.map_lng;
            $('map-desc').value = ch.map_location_desc || '';
            mapState.indoorX = ch.map_x == null ? null : Number(ch.map_x);
            mapState.indoorY = ch.map_y == null ? null : Number(ch.map_y);
            fillBuildings(ch.map_building_id || '');
            fillFloors(ch.map_building_id || '', ch.map_floor_id || '');
            renderIndoorPicker();
            var floor = currentFloor();
            await loadZones(floor ? floor.id : 0, ch.map_zone_id || '');
            syncMapFields();
        } catch (err) {
            $('map-msg').textContent = '读取失败：' + err.message;
        }
    }

    async function saveMapLocation(e) {
        e.preventDefault();
        var type = $('map-type').value;
        var body = {
            location_type: type,
            location_desc: $('map-desc').value.trim()
        };
        if (type === 'outdoor') {
            body.latitude = $('map-lat').value.trim();
            body.longitude = $('map-lng').value.trim();
        } else if (type === 'indoor') {
            var floor = currentFloor();
            body.building_id = $('map-building').value;
            body.floor_id = $('map-floor').value;
            body.floor_plan_id = mapState.planId;
            body.x = mapState.indoorX;
            body.y = mapState.indoorY;
            body.zone_id = $('map-zone').value;
            if (!floor || !mapState.planId) {
                $('map-msg').textContent = '请选择有默认平面图的楼层';
                return;
            }
            if (mapState.indoorX == null || mapState.indoorY == null) {
                $('map-msg').textContent = '请在平面图上选择位置';
                return;
            }
        }
        $('map-msg').textContent = '正在保存…';
        try {
            await api('/device/api/devices/' + encodeURIComponent(mapState.deviceNo)
                + '/gb28181/channels/' + encodeURIComponent(mapState.channelId) + '/location',
                { method: 'PUT', body: body });
            closeModal('dev-map-modal');
            toast(type ? '通道地图位置已保存' : '通道地图位置已清除');
            await openDetail(mapState.deviceNo);
        } catch (err) {
            $('map-msg').textContent = '保存失败：' + err.message;
        }
    }

    /* ---------------- 事件 ---------------- */
    document.addEventListener('click', function (e) {
        var close = e.target.closest('[data-close]');
        if (close) {
            var targetId = close.getAttribute('data-close');
            if (targetId === 'dev-video-modal') closeVideoModal();
            else if (targetId === 'dev-edit-modal' && NEW_MODE) location.assign('/device/devices.html');
            else closeModal(targetId);
            return;
        }
        var btn = e.target.closest('[data-act]');
        if (!btn) return;
        var act = btn.getAttribute('data-act');
        var no = btn.getAttribute('data-no');
        if (act === 'delete') openDelete(no);
        else if (act === 'video') openVideoModal(no, btn.getAttribute('data-ch') || '');
        else if (act === 'bind') openBind(no);
        else if (act === 'unbind') unbind(no);
        else if (act === 'gen-cred') generateCredential(no);
        else if (act === 'revoke-cred') revokeCredential(no, btn.getAttribute('data-id'));
        else if (act === 'toggle-service') toggleService(no, btn.getAttribute('data-service'), btn.getAttribute('data-enabled') === '1');
        else if (act === 'status') changeStatus(no, btn.getAttribute('data-status'));
        else if (act === 'gb') openGb(no);
        else if (act === 'gb-unbind') unbindGb(no);
        else if (act === 'gb-sync') syncGbCatalog(no);
        else if (act === 'gb-map') openMapModal(no, btn.getAttribute('data-ch'), btn.getAttribute('data-name'));
        else if (act === 'gb-cred') generateGbCredential(no);
        else if (act === 'gb-revoke-cred') revokeGbCredential(no, btn.getAttribute('data-id'));
        else if (act === 'parser-bind') bindDeviceParser(no);
        else if (act === 'parser-unbind') unbindDeviceParser(no);
        else if (act === 'serial-test') serialTest(no);
        else if (act === 'serial-reconnect') serialReconnect(no);
        else if (act === 'serial-remove') serialRemove(no);
        else if (act === 'serial-send') serialSend(no);
        else if (act === 'mqtt-downlink') mqttDownlink(no);
        else if (act === 'notify-prefs') saveNotifyPrefs(no);
    });

    async function saveNotifyPrefs(deviceNo) {
        var alarmOn = $('dn-alarm') ? $('dn-alarm').checked : true;
        var offlineOn = $('dn-offline') ? $('dn-offline').checked : true;
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/notify-prefs', {
                method: 'PUT',
                body: { alarm_enabled: alarmOn, offline_enabled: offlineOn }
            });
            toast('通知设置已保存');
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    async function bindDeviceParser(deviceNo) {
        var sel = $('dev-parser-select');
        var parserId = sel ? Number(sel.value) : 0;
        if (!parserId) return toast('请选择要绑定的生效模板版本', true);
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/parser', {
                method: 'PUT', body: { parser_id: parserId }
            });
            toast('解析模板已绑定');
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    async function unbindDeviceParser(deviceNo) {
        var ok = await confirmAction({
            title: '解绑解析模板',
            message: '解绑后该设备的新 JSON 数据将无法解析；历史标准化数据与审计保留。',
            danger: true, confirmText: '解绑'
        });
        if (!ok) return;
        try {
            await api('/device/api/devices/' + encodeURIComponent(deviceNo) + '/parser', { method: 'DELETE' });
            toast('解析模板已解绑');
            await openDetail(deviceNo);
        } catch (err) { toast(err.message, true); }
    }

    document.addEventListener('change', function (e) {
        var sel = e.target.closest('[data-act="gb-ptz"]');
        if (!sel) return;
        var no = sel.getAttribute('data-no');
        var ch = sel.getAttribute('data-ch');
        var raw = sel.value;
        api('/device/api/devices/' + encodeURIComponent(no) + '/gb28181/channels/' + encodeURIComponent(ch), {
            method: 'PUT',
            body: { ptz_capable: raw === '' ? null : Number(raw) }
        }).then(function () {
            toast('云台能力已更新');
            return openDetail(no);
        }).catch(function (err) { toast(err.message, true); });
    });

    $('btn-add').addEventListener('click', function () {
        if (isPhoneViewport()) {
            location.assign('/device/devices/new');
            return;
        }
        openEdit();
    });
    $('btn-refresh').addEventListener('click', function () { state.page = 1; loadDevices(); });
    $('dev-retry').addEventListener('click', loadDevices);
    $('btn-prev').addEventListener('click', function () { if (state.page > 1) { state.page -= 1; loadDevices(); } });
    $('btn-next').addEventListener('click', function () { state.page += 1; loadDevices(); });
    $('dev-status-filter').addEventListener('change', function () { state.page = 1; loadDevices(); });
    $('dev-type-filter').addEventListener('change', function () { state.page = 1; loadDevices(); });
    $('dev-protocol-filter').addEventListener('change', function () { state.page = 1; loadDevices(); });
    $('dev-side-toggle').addEventListener('click', function () {
        setSideOpen(!$('dev-side').classList.contains('is-open'));
    });
    $('dev-cats').addEventListener('click', function (e) {
        var btn = e.target.closest('[data-category]');
        if (!btn) return;
        if (btn.getAttribute('data-category') === state.category) return;
        setCategory(btn.getAttribute('data-category'));
    });
    var timer = null;
    $('dev-search').addEventListener('input', function () {
        clearTimeout(timer);
        timer = setTimeout(function () { state.page = 1; loadDevices(); }, 250);
    });
    $('dev-form').addEventListener('submit', saveDevice);
    $('f-type').addEventListener('change', function () {
        $('f-protocol').value = (this.value === 'camera' || this.value === 'bodycam') ? 'gb28181' : 'mqtt';
        $('f-mqtt-preset').value = mqttPresetForType(this.value);
        resetMqttSample();
        syncProtocolFields();
    });
    $('f-protocol').addEventListener('change', syncProtocolFields);
    $('f-device-no').addEventListener('input', function () {
        if ($('f-protocol').value === 'mqtt') renderMqttHint();
    });
    $('f-mqtt-preset').addEventListener('change', resetMqttSample);
    $('f-mqtt-sample').addEventListener('input', validateMqttSample);
    $('btn-mqtt-reset-sample').addEventListener('click', resetMqttSample);
    $('btn-mqtt-copy').addEventListener('click', copyMqttParams);
    $('bind-form').addEventListener('submit', submitBind);
    $('gb-form').addEventListener('submit', saveGb);
    $('map-form').addEventListener('submit', saveMapLocation);
    $('map-type').addEventListener('change', syncMapFields);
    ['map-lat', 'map-lng'].forEach(function (id) {
        $(id).addEventListener('input', function () {
            if ($('map-type').value !== 'outdoor') return;
            var lat = parseFloat($('map-lat').value);
            var lng = parseFloat($('map-lng').value);
            if (validCoord(lat, lng)) placePickerMarker(lat, lng, false);
        });
    });
    $('map-building').addEventListener('change', function () {
        mapState.indoorX = null;
        mapState.indoorY = null;
        fillFloors(this.value, '');
        $('map-zone').innerHTML = '<option value="">不指定</option>';
    });
    $('map-floor').addEventListener('change', function () {
        mapState.indoorX = null;
        mapState.indoorY = null;
        renderIndoorPicker();
        var f = currentFloor();
        loadZones(f ? f.id : 0, '');
    });
    $('map-indoor-picker').addEventListener('click', setIndoorPoint);
    $('btn-gb-unbind').addEventListener('click', function () {
        var no = $('gb-form').getAttribute('data-no');
        if (no) unbindGb(no);
    });
    $('btn-confirm-delete').addEventListener('click', confirmDelete);
    $('f-branch').addEventListener('change', function () {
        filterSites(this.value);
        filterAgencies('');
        $('f-site').value = '';
        $('f-agency').value = '';
        if ($('f-protocol').value === 'mqtt') renderMqttHint();
    });
    $('f-site').addEventListener('change', function () {
        filterAgencies(this.value);
        $('f-agency').value = '';
    });
    $('f-subject-type').addEventListener('change', function () { loadSubjects(this.value); });
    $('dev-video-channel').addEventListener('change', function () {
        if (!$('dev-video-modal').hidden && this.value) startVideoChannel(this.value);
    });
    $('btn-video-stop').addEventListener('click', function () {
        stopVideoPlayback(false);
        setVideoStatus('已停止');
        setVideoPlaceholder('已停止');
    });
    window.addEventListener('pagehide', function () {
        if (!$('dev-video-modal').hidden) stopVideoPlayback(true);
    });

    function enterDetailPage() {
        var listPage = $('dev-list-page');
        var detailPage = $('dev-detail-page');
        if (listPage) listPage.hidden = true;
        if (detailPage) detailPage.hidden = false;
        var section = document.querySelector('.workbar-section');
        if (section) section.textContent = '设备管理 / 设备详情';
        var back = $('dev-detail-back');
        if (back) {
            back.hidden = false;
            back.addEventListener('click', goBack);
        }
        var refresh = $('dev-detail-refresh');
        if (refresh) refresh.addEventListener('click', function () { openDetail(DETAIL_NO); });
    }

    loadSession().then(function () {
        if (DETAIL_MODE) {
            enterDetailPage();
            return openDetail(DETAIL_NO).then(function () {
                var params = new URLSearchParams(location.search);
                if (params.get('play') === '1' && state.current && state.current.device_no === DETAIL_NO) {
                    openVideoModal(DETAIL_NO, params.get('channel') || '', params.get('name') || '');
                }
            });
        }
        if (NEW_MODE) {
            enterEditPage();
            return openEdit();
        }
        if (hasPerm('device.manage')) loadOrgOptions();
        return loadDevices().then(function () {
            var params = new URLSearchParams(location.search);
            var deviceNo = params.get('device');
            if (!deviceNo) return;
            var keep = new URLSearchParams();
            ['play', 'channel', 'name'].forEach(function (key) {
                if (params.get(key)) keep.set(key, params.get(key));
            });
            var target = deviceDetailUrl(deviceNo, params.get('from') || '/device/devices.html');
            var qs = keep.toString();
            if (qs) target += (target.indexOf('?') === -1 ? '?' : '&') + qs;
            location.replace(target);
        });
    });
})();
