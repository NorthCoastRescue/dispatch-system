(function () {
    'use strict';

    var STATUS_TEXT = { 1: '待命', 2: '不可用', 3: '响应中', 4: '到达现场', 5: '紧急', 6: '离线' };
    var currentPersonnel = null;
    var sessionPermissions = [];
    var pdTrackState = { map: null, ctl: null, personnelId: 0 };

    function hasPerm(code) {
        return sessionPermissions.indexOf(code) !== -1;
    }

    /** 权限系统里的有效角色名（来自 perm_roles） */
    function accountRoleText(u) {
        if (!u) return '未分配角色';
        var roles = Array.isArray(u.roles) ? u.roles : [];
        var active = roles.filter(function (r) { return r.status === 'active' && !r.expired; });
        var names = active.map(function (r) { return r.name; }).join(' / ');
        if (u.role === 'superadmin') return names ? ('超级管理员 / ' + names) : '超级管理员';
        if (names) return names;
        if (roles.length) {
            return roles.map(function (r) {
                return r.name + (r.status !== 'active' ? '（停用）' : '（已过期）');
            }).join(' / ');
        }
        return '未分配角色';
    }

    function $(id) { return document.getElementById(id); }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function timeText(value) {
        if (!value) return '—';
        var d = new Date(value);
        if (isNaN(d.getTime())) return String(value).replace('T', ' ').slice(0, 19);
        var pad = function (n) { return String(n).padStart(2, '0'); };
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
            + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    function relativeText(value) {
        if (!value) return '';
        var t = new Date(value).getTime();
        if (!t || isNaN(t)) return '';
        var diff = Date.now() - t;
        if (diff < 0) diff = 0;
        var min = Math.floor(diff / 60000);
        if (min < 1) return '刚刚';
        if (min < 60) return min + ' 分钟前';
        var hour = Math.floor(min / 60);
        if (hour < 24) return hour + ' 小时前';
        return Math.floor(hour / 24) + ' 天前';
    }

    function deviceLabel(dev) {
        if (!dev) return '';
        var name = String(dev.nickname || '').trim();
        return name || String(dev.device_id || '');
    }

    function readPersonnelId() {
        var m = location.pathname.match(/\/personnel\/detail\/(\d+)/);
        if (m) return Number(m[1]);
        return Number(new URLSearchParams(location.search).get('id')) || 0;
    }

    function readFrom() {
        var from = new URLSearchParams(location.search).get('from') || '';
        if (!from) return '';
        try {
            var url = new URL(from, location.origin);
            if (url.origin !== location.origin) return '';
            if (url.pathname === location.pathname) return '';
            return url.pathname + url.search;
        } catch (_) {
            return '';
        }
    }

    function goBack() {
        var from = readFrom();
        var btn = $('pd-back');
        if (btn) {
            if (from) btn.setAttribute('data-pn-from', from);
            else btn.removeAttribute('data-pn-from');
            btn.setAttribute('data-pn-fallback', '/rms/dispatch.html');
        }
        if (window.PlatformNav) { PlatformNav.back(btn); return; }
        if (from) { location.assign(from); return; }
        if (document.referrer) {
            try {
                var ref = new URL(document.referrer);
                if (ref.origin === location.origin) { history.back(); return; }
            } catch (_) {}
        }
        location.assign('/rms/dispatch.html');
    }

    function kvRow(label, value) {
        return '<div class="pd-kv-item"><dt>' + escapeHtml(label) + '</dt><dd>' + (value || '—') + '</dd></div>';
    }

    function renderBasic(p) {
        var rows = [
            kvRow('人员编号', escapeHtml(p.badge_number || '—')),
            kvRow('所属单位', escapeHtml(p.agency || '未分配单位')),
            kvRow('档案状态', p.active ? '在册' : '停用'),
            kvRow('联系电话', escapeHtml(p.phone || '—'))
        ];
        $('pd-basic').innerHTML = rows.join('');
    }

    function renderAccount(p) {
        var u = p.user;
        var box = $('pd-account');
        if (!u) {
            box.innerHTML = '<p class="pd-empty">没有系统账号，档案和 GPS 设备照常可用。</p>';
            return;
        }
        var rows = [
            kvRow('登录账号', escapeHtml(u.username || '—')),
            kvRow('角色', escapeHtml(accountRoleText(u))),
            kvRow('调度状态', '<span class="pd-state-chip is-' + Number(u.status || 0) + '">' + escapeHtml(STATUS_TEXT[Number(u.status)] || '不可用') + '</span>')
        ];
        if (u.current_event_id) {
            rows.push(kvRow('当前响应', escapeHtml(u.current_event_title || ('事件 #' + u.current_event_id))));
        }
        if (u.pending_event_id) {
            rows.push(kvRow('待确认派发', escapeHtml(u.pending_event_title || ('事件 #' + u.pending_event_id))));
        }
        box.innerHTML = '<dl class="pd-kv">' + rows.join('') + '</dl>';
    }

    function deviceOnlineText(dev) {
        if (!dev) return '';
        if (dev.online) return '在线';
        if (dev.online_state === 'disabled') return '停用';
        if (dev.online_state === 'unknown') return '未知';
        return '离线';
    }

    function fullTimeText(value) {
        if (!value) return '—';
        var d = new Date(value);
        if (isNaN(d.getTime())) return String(value).replace('T', ' ').slice(0, 19);
        var pad = function (n) { return String(n).padStart(2, '0'); };
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
            + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    }

    function devicePositionState(dev) {
        if (dev && dev.person_position && dev.person_position.state_label) return dev.person_position.state_label;
        var pos = dev.position || null;
        if (!pos) {
            return dev.lat != null && dev.lon != null ? '有坐标（来源未记录）' : '无有效定位';
        }
        if (pos.position_state_label) return pos.position_state_label;
        if (pos.valid) return '实时定位';
        if (pos.state === 'invalid') return '定位异常';
        if (pos.state === 'stale' || pos.state === 'expired') return '最后已知位置';
        if (pos.state === 'disabled') return '设备停用';
        return '无有效定位';
    }

    function personPositionText(dev) {
        var pp = dev && dev.person_position ? dev.person_position : null;
        if (!pp) return devicePositionState(dev) + '；绑定设备暂无可用于人员实时位置的定位数据';
        if (pp.is_realtime && pp.latitude != null && pp.longitude != null) {
            var parts = ['实时定位', Number(pp.latitude).toFixed(6) + ', ' + Number(pp.longitude).toFixed(6)];
            if (pp.at) parts.push(fullTimeText(pp.at) + '（' + relativeText(pp.at) + '）');
            if (pp.source_label) parts.push('来源：' + pp.source_label);
            if (pp.via_device_id) parts.push('通过绑定设备 ' + pp.via_device_id);
            return parts.join(' ');
        }
        return (pp.state_label || '无有效定位') + '：' + (pp.note || '未使用设备历史位置作为人员实时位置');
    }

    /** 定位时间与坐标合并为一条定位信息：坐标 时间（相对） 来源 */
    function devicePositionInfo(dev) {
        var pos = dev.position || null;
        var lk = dev.last_known_position || null;
        var latitude = null;
        var longitude = null;
        var at = null;
        var source = '';
        if (pos && pos.valid && pos.latitude != null && pos.longitude != null) {
            latitude = pos.latitude;
            longitude = pos.longitude;
            at = pos.at || pos.last_at || null;
            source = pos.source_label || '';
        } else if (lk && lk.latitude != null && lk.longitude != null) {
            latitude = lk.latitude;
            longitude = lk.longitude;
            at = lk.at || (pos && pos.last_at) || null;
            source = lk.source_label || (pos && pos.last_source_label) || '';
        } else if (dev.lat != null && dev.lon != null) {
            latitude = dev.lat;
            longitude = dev.lon;
        }
        if (latitude == null || longitude == null) return '—';
        var parts = [Number(latitude).toFixed(6) + ', ' + Number(longitude).toFixed(6)];
        if (at) parts.push(fullTimeText(at) + '（' + relativeText(at) + '）');
        if (source) parts.push('来源：' + source);
        return parts.join(' ');
    }

    function renderDevice(p) {
        var box = $('pd-device');
        var dev = p.device;
        if (!dev) {
            box.innerHTML = '<p class="pd-empty">未绑定设备，或当前账号无权查看设备信息。</p>';
            return;
        }
        var online = !!dev.online;
        var caps = dev.capabilities || {};
        var gb = dev.gb28181 || {};
        var capTags = [];
        if (caps.video) capTags.push('视频');
        if (caps.position) capTags.push('定位');
        if (caps.alarm) capTags.push('报警');
        var rows = [
            kvRow('设备名称', '<span class="pd-dev-head"><span class="pd-dot ' + (online ? 'is-online' : 'is-offline') + '"></span>' + escapeHtml(deviceLabel(dev)) + '</span>'),
            kvRow('设备编号', escapeHtml(dev.device_no || dev.device_id || '—')),
            kvRow('设备类型', escapeHtml((dev.device_type_label || '设备') + (dev.access_protocol_label ? '（' + dev.access_protocol_label + ' 接入）' : ''))),
            kvRow('通信状态', escapeHtml(deviceOnlineText(dev))),
            kvRow('设备能力', capTags.length ? escapeHtml(capTags.join(' / ')) : '—')
        ];
        if (caps.video || gb.bound) {
            rows.push(kvRow('设备注册', escapeHtml(gb.register_status || 'unknown')));
            rows.push(kvRow('视频通道', escapeHtml(gb.primary_channel_id ? (gb.primary_channel_online ? '在线' : '离线') : '未同步')));
        }
        rows.push(kvRow('人员位置', escapeHtml(personPositionText(dev))));
        rows.push(kvRow('设备定位状态', escapeHtml(devicePositionState(dev))));
        rows.push(kvRow('设备位置信息', escapeHtml(devicePositionInfo(dev))));
        rows.push(kvRow('最后通信', dev.last_seen_at
            ? (escapeHtml(timeText(dev.last_seen_at)) + '（' + escapeHtml(relativeText(dev.last_seen_at)) + '）')
            : '无通信记录'));
        rows.push(kvRow('电量', dev.batt == null || dev.batt === '' ? '—' : (escapeHtml(dev.batt) + '%')));
        var alarm = dev.alarm || {};
        var alarmText = alarm.last_alarm
            ? ((alarm.last_alarm.description || alarm.last_alarm.alarm_type || '设备级报警')
                + ' ' + timeText(alarm.last_alarm.alarm_time))
            : '无';
        rows.push(kvRow('最近 SOS/报警', escapeHtml(alarmText)));

        var actions = [];
        var deviceNo = dev.device_no || dev.device_id || '';
        var from = encodeURIComponent(location.pathname + location.search);
        var detailBase = '/device/devices/detail/' + encodeURIComponent(deviceNo) + '?from=' + from;
        if (caps.video) {
            var chId = (dev.gb28181 && dev.gb28181.primary_channel_id) || '';
            var chName = (dev.gb28181 && dev.gb28181.primary_channel_name) || '';
            var previewOpts = {
                deviceNo: deviceNo,
                channelId: chId,
                channelName: chName,
                deviceName: deviceLabel(dev)
            };
            var preview = window.MediaPreview ? MediaPreview.href(previewOpts)
                : '/device/player.html?' + new URLSearchParams({
                    device: deviceNo, channel: chId, channel_name: chName, name: deviceLabel(dev)
                }).toString();
            actions.push('<a class="work-button small" href="' + escapeHtml(preview) + '" data-media-preview'
                + ' data-device="' + escapeHtml(deviceNo) + '" data-channel="' + escapeHtml(chId)
                + '" data-channel-name="' + escapeHtml(chName) + '" data-name="' + escapeHtml(deviceLabel(dev)) + '">实时预览</a>');
        }
        if (deviceNo) {
            actions.push('<a class="work-button small" href="' + detailBase + '" target="_blank" rel="noopener">设备详情</a>');
        }
        if (hasPerm('rtls.history.view')) {
            actions.push('<button type="button" class="work-button small" data-act="person-track">人员历史轨迹</button>');
        }
        var html = '<dl class="pd-kv">' + rows.join('') + '</dl>';
        if (actions.length) html += '<div class="pd-device-actions">' + actions.join('') + '</div>';
        box.innerHTML = html;
        var trackBtn = box.querySelector('[data-act="person-track"]');
        if (trackBtn) trackBtn.addEventListener('click', function () { openPersonTrack(p); });
    }

    /* ---------------- 人员历史轨迹（绑定设备，按绑定有效期归集） ---------------- */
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
    function destroyPersonTrackMap() {
        if (pdTrackState.ctl) {
            try { pdTrackState.ctl.destroy(); } catch (_) { /* ignore */ }
        }
        if (pdTrackState.map) {
            try { pdTrackState.map.remove(); } catch (_) { /* ignore */ }
        }
        pdTrackState.ctl = null;
        pdTrackState.map = null;
    }
    function ensurePersonTrackMap() {
        if (pdTrackState.map && pdTrackState.ctl) return pdTrackState;
        var el = $('pd-track-map');
        if (!el || !window.L || !window.AreonPositionTrack) return null;
        try {
            var map = window.L.map(el, { zoomControl: true, attributionControl: false }).setView([38.914, 121.614], 13);
            window.L.tileLayer(window.AreonPositionTrack.TILE_URL, { maxZoom: 19, subdomains: ['1', '2', '3', '4'] }).addTo(map);
            pdTrackState.map = map;
            pdTrackState.ctl = window.AreonPositionTrack.create(map, {
                controlsEl: $('pd-track-controls'),
                maxPoints: 2000,
                gapSec: 300,
                fit: true
            });
            setTimeout(function () { if (pdTrackState.map) pdTrackState.map.invalidateSize(); }, 80);
            return pdTrackState;
        } catch (err) {
            console.warn('[personnel] track map:', err && err.message ? err.message : err);
            return null;
        }
    }
    function closePersonTrack() {
        var modal = $('pd-track-modal');
        if (modal) modal.hidden = true;
        destroyPersonTrackMap();
        var controls = $('pd-track-controls');
        if (controls) controls.innerHTML = '';
    }
    function personTrackSummaryHtml(data) {
        var tracks = data.tracks || [];
        if (!tracks.length) {
            return '<p class="pd-empty">' + (data.restricted_tracks
                ? '绑定设备不在当前历史轨迹查询组织范围内的记录已忽略（' + data.restricted_tracks + ' 条）。'
                : '该时间范围内没有绑定设备的历史定位记录。') + '</p>';
        }
        var total = data.total_points == null
            ? tracks.reduce(function (n, t) { return n + (t.points ? t.points.length : 0); }, 0)
            : data.total_points;
        var bits = ['共 ' + total + ' 个定位节点（按绑定有效期归集）'];
        if (data.restricted_tracks) bits.push('已忽略 ' + data.restricted_tracks + ' 条无权限设备轨迹');
        var items = tracks.map(function (t) {
            var s = t.summary || {};
            var gap = (t.binding_valid_from || '') + ' ~ ' + (t.binding_valid_to || '现在');
            return '<li>' + escapeHtml(t.device_id) + ' <span class="pd-track-muted">绑定有效期 ' + escapeHtml(gap)
                + ' · ' + Number(s.total || 0) + ' 条'
                + (s.break_count ? ' · 中断 ' + s.break_count + ' 处' : '') + '</span></li>';
        }).join('');
        return '<p class="pd-track-line">' + escapeHtml(bits.join('；')) + '</p><ul class="pd-track-list">' + items + '</ul>';
    }
    async function queryPersonTrack() {
        var id = pdTrackState.personnelId;
        var msg = $('pd-track-msg');
        if (!id) return;
        var from = trackServerTime(($('pd-track-from') || {}).value);
        var to = trackServerTime(($('pd-track-to') || {}).value);
        if (!from || !to) { if (msg) msg.textContent = '请选择开始时间和结束时间'; return; }
        if (msg) msg.textContent = '正在查询人员历史轨迹…';
        try {
            var qs = new URLSearchParams({ from: from, to: to, max_points: '2000' });
            var source = ($('pd-track-source') || {}).value || '';
            if (source) qs.set('source', source);
            var res = await fetch('/api/personnel/' + encodeURIComponent(id) + '/track?' + qs.toString(), {
                credentials: 'same-origin', headers: { Accept: 'application/json' }
            });
            var data = null;
            try { data = await res.json(); } catch (_) { data = null; }
            if (!res.ok || !data || !data.success) {
                if (msg) msg.textContent = (data && data.message) || '读取人员历史轨迹失败';
                return;
            }
            var tracks = data.tracks || [];
            var summary = $('pd-track-summary');
            if (summary) summary.innerHTML = personTrackSummaryHtml(data);
            if (!tracks.length) {
                if (ensurePersonTrackMap()) pdTrackState.ctl.clear();
                if (msg) msg.textContent = '该时间范围内没有可展示的人员轨迹';
                return;
            }
            var box = ensurePersonTrackMap();
            if (!box || !box.ctl) {
                if (msg) msg.textContent = '地图组件未加载，无法绘制人员轨迹';
                return;
            }
            box.ctl.setTracks(tracks.map(function (t) {
                return {
                    device_id: t.device_id,
                    name: t.device_id + '（绑定 ' + (t.binding_valid_from || '') + ' ~ ' + (t.binding_valid_to || '现在') + '）',
                    points: t.points || [],
                    summary: t.summary
                };
            }));
            setTimeout(function () { if (pdTrackState.map) pdTrackState.map.invalidateSize(); }, 80);
            if (msg) msg.textContent = '查询完成：' + (data.total_points || 0) + ' 个定位节点';
        } catch (err) {
            if (msg) msg.textContent = '网络错误：读取人员历史轨迹失败';
        }
    }
    function openPersonTrack(p) {
        var modal = $('pd-track-modal');
        if (!modal) return;
        pdTrackState.personnelId = Number(p && p.id) || 0;
        var now = Date.now();
        var fromEl = $('pd-track-from');
        var toEl = $('pd-track-to');
        if (fromEl && !fromEl.value) fromEl.value = trackInputValue(now - 24 * 3600 * 1000);
        if (toEl && !toEl.value) toEl.value = trackInputValue(now + 60 * 1000);
        var title = $('pd-track-title');
        if (title) title.textContent = (p && p.name ? p.name + ' ' : '') + '人员历史轨迹（绑定设备）';
        var summary = $('pd-track-summary');
        if (summary) summary.innerHTML = '';
        var msg = $('pd-track-msg');
        if (msg) msg.textContent = '';
        modal.hidden = false;
        setTimeout(function () { if (pdTrackState.map) pdTrackState.map.invalidateSize(); }, 60);
        queryPersonTrack();
    }

    function renderHero(p) {
        var name = String(p.name || '').trim() || '未命名人员';
        $('pd-avatar').textContent = name.slice(0, 1) || '?';
        $('pd-avatar').hidden = false;
        $('pd-name').textContent = name;
        var sub = [];
        if (p.badge_number) sub.push('编号 ' + p.badge_number);
        if (p.agency) sub.push(p.agency);
        $('pd-sub').textContent = sub.join('，');

        var tags = [];
        tags.push('<span class="pd-tag' + (p.active ? ' is-ok' : ' is-off') + '">' + (p.active ? '在册' : '停用') + '</span>');
        if (p.user) {
            tags.push('<span class="pd-tag is-account">' + escapeHtml(accountRoleText(p.user)) + '</span>');
        } else {
            tags.push('<span class="pd-tag is-muted">无账号</span>');
        }
        $('pd-tags').innerHTML = tags.join('');

        var status = p.user ? Number(p.user.status) : null;
        $('pd-hero-status').innerHTML = status == null
            ? '<span class="pd-status is-none"><i aria-hidden="true"></i>无账号</span>'
            : '<span class="pd-status is-' + status + '"><i aria-hidden="true"></i>' + escapeHtml(STATUS_TEXT[status] || '不可用') + '</span>';
    }

    async function renderCerts(p) {
        var box = $('pd-certs');
        if (!p.user) {
            box.innerHTML = '<p class="pd-empty">没有系统账号，无法关联资质。</p>';
            return;
        }
        box.innerHTML = '<p class="pd-empty">正在读取资质…</p>';
        try {
            var res = await fetch('/api/personnel/' + encodeURIComponent(p.user.id) + '/certs', { credentials: 'same-origin' });
            var data = await res.json();
            if (!data.success) {
                box.innerHTML = '<p class="pd-empty">' + escapeHtml(data.message || '无法读取资质') + '</p>';
                return;
            }
            var certs = data.certs || [];
            if (!certs.length) {
                box.innerHTML = '<p class="pd-empty">没有标记为“调度可见”的资质。</p>';
                return;
            }
            box.innerHTML = certs.map(function (c) {
                var badge = c.type === 'internal'
                    ? '<span class="pd-cert-badge is-internal">队内</span>'
                    : '<span class="pd-cert-badge is-external">通用</span>';
                var dates = c.expiry_date
                    ? '签发 ' + String(c.issue_date || '').slice(0, 10) + ' 有效至 ' + String(c.expiry_date).slice(0, 10)
                    : '签发 ' + String(c.issue_date || '').slice(0, 10) + ' 永久有效';
                var img = c.image_src
                    ? '<a class="pd-link" href="' + escapeHtml(c.image_src) + '" target="_blank" rel="noopener">查看证书图</a>'
                    : '<span class="pd-muted">无附图</span>';
                return '<div class="pd-cert">'
                    + '<div class="pd-cert-main">' + badge
                    + '<span class="pd-cert-name">' + escapeHtml(c.cert_name || '') + '</span>'
                    + '<div class="pd-cert-dates">' + escapeHtml(dates) + '</div></div>'
                    + '<div class="pd-cert-img">' + img + '</div>'
                    + '</div>';
            }).join('');
        } catch (_) {
            box.innerHTML = '<p class="pd-empty">网络错误，无法读取资质。</p>';
        }
    }

    function renderPersonnel(p) {
        currentPersonnel = p;
        renderHero(p);
        renderBasic(p);
        renderAccount(p);
        renderDevice(p);
        renderCerts(p);
        $('pd-loading').hidden = true;
        $('pd-error').hidden = true;
        $('pd-content').hidden = false;
        $('pd-updated').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
        document.title = (p.name || '人员') + ' 人员详情';
    }

    function showError(message) {
        $('pd-loading').hidden = true;
        $('pd-content').hidden = true;
        var box = $('pd-error');
        box.hidden = false;
        $('pd-error-text').textContent = message || '人员不存在或没有查看权限。';
    }

    async function load() {
        var id = readPersonnelId();
        if (!id) { showError('人员编号无效，请从列表重新进入。'); return; }
        var res = await fetch('/api/personnel/' + encodeURIComponent(id), {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (res.status === 401) {
            location.href = '/login.php?redirect=' + encodeURIComponent(location.pathname + location.search);
            return;
        }
        var data = null;
        try { data = await res.json(); } catch (_) { data = null; }
        if (!data || !data.success || !data.personnel) {
            showError((data && data.message) || '人员不存在或没有查看权限。');
            return;
        }
        renderPersonnel(data.personnel);
    }

    async function loadSessionPermissions() {
        try {
            var res = await fetch('/api/session', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            var data = await res.json();
            sessionPermissions = (data && data.permissions) || [];
        } catch (_) {
            sessionPermissions = [];
        }
    }

    function boot() {
        var back = $('pd-back');
        if (back) back.addEventListener('click', goBack);
        var errBack = $('pd-error-back');
        if (errBack) errBack.addEventListener('click', goBack);
        var refresh = $('pd-refresh');
        if (refresh) {
            refresh.addEventListener('click', function () {
                $('pd-content').hidden = true;
                $('pd-loading').hidden = false;
                load().catch(function () { showError('重新读取失败，请稍后再试。'); });
            });
        }
        var trackClose = $('pd-track-close');
        if (trackClose) trackClose.addEventListener('click', closePersonTrack);
        var trackModal = $('pd-track-modal');
        if (trackModal) {
            trackModal.addEventListener('click', function (ev) {
                if (ev.target === trackModal) closePersonTrack();
            });
        }
        var trackForm = $('pd-track-form');
        if (trackForm) {
            trackForm.addEventListener('submit', function (ev) {
                ev.preventDefault();
                queryPersonTrack();
            });
        }
        loadSessionPermissions()
            .then(load)
            .catch(function () { showError('网络错误，请稍后再试。'); });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();

    window.PersonnelDetail = { get: function () { return currentPersonnel; } };
})();
