(function () {
    'use strict';

    var LIFECYCLE_TEXT = {
        pending: '待受理', accepted: '已受理', dispatched: '已派发', responded: '已接受',
        arrived: '已到场', handling: '处置中', completed: '已完成', closed: '已结案'
    };
    var PERSON_STATUS_TEXT = { 1: '待命', 2: '不可用', 3: '响应中', 4: '到达现场', 5: '紧急', 6: '离线' };
    var ACTION_LABEL = {
        public_report: '外部上报',
        add_event: '创建事件',
        update_event: '修改事件',
        assign_event: '派发人员（待确认）',
        batch_assign_event: '批量派发（待确认）',
        unassign_event: '取消派发',
        accept_assign: '接受派发',
        reject_assign: '拒绝派发',
        complete_event: '结案完成',
        reopen_event: '重新打开',
        change_status: '状态变更',
        arrive_scene: '到达现场',
        stop_responding: '停止响应',
        event_created: '事件创建',
        sla_warn: 'SLA 预告',
        sla_timeout: 'SLA 超时'
    };

    var currentEvent = null;
    var eventMap = null;
    var slaSettings = null;
    var SLA_TYPE_KEYS = { '医疗事件求助': 'medical', '安全问题求助': 'safety', '其他问题求助': 'other' };
    var SLA_PRIORITY_KEYS = { 1: 'high', 2: 'mid', 3: 'low' };

    var permissions = [];
    var socket = null;
    var editUnlocked = false;
    var unitOptions = [];
    var memberOptions = [];
    var UNIT_STATUS_TEXT = { dispatched: '已派遣', responded: '已响应', en_route: '已出发', arrived: '已到场' };
    var MEMBER_STATUS_TEXT = { offered: '已派遣', accepted: '已响应', en_route: '已出发', arrived: '已到场', cancelled: '已移除' };

    function hasPerm(code) { return permissions.indexOf(code) !== -1; }

    function notify(message, isError) {
        if (window.Feed && window.Feed.toast) window.Feed.toast(message, { type: isError ? 'error' : 'success' });
        else console.warn(message);
    }

    function ask(opts) {
        if (window.UI && window.UI.confirm) return window.UI.confirm(opts);
        return Promise.resolve(window.confirm(opts.message || ''));
    }

    function askText(opts) {
        if (window.UI && window.UI.prompt) return window.UI.prompt(opts);
        return Promise.resolve(window.prompt(opts.label || ''));
    }

    async function apiJson(url, method, body) {
        var res = await fetch(url, {
            method: method || 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: body ? JSON.stringify(body) : undefined
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data || !data.success) {
            throw new Error((data && data.message) || ('请求失败 HTTP ' + res.status));
        }
        return data;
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
            + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    }

    function readEventId() {
        var m = location.pathname.match(/\/event\/detail\/(\d+)/);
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
        var btn = $('ed-back');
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

    function priorityText(p) {
        var n = Number(p);
        if (n === 1) return '高';
        if (n === 2) return '中';
        return '低';
    }

    function slaState(ev) {
        if (!slaSettings || !ev || ev.status === '已完成') return null;
        var typeKey = SLA_TYPE_KEYS[ev.report_type] || 'other';
        var level = SLA_PRIORITY_KEYS[Number(ev.priority) || 3] || 'low';
        var warn = Number(slaSettings['sla_' + typeKey + '_' + level + '_warn']);
        var timeout = Number(slaSettings['sla_' + typeKey + '_' + level + '_timeout']);
        if (!isFinite(warn) || !isFinite(timeout)) return null;
        var start = new Date(ev.reported_at || ev.created_at || 0).getTime();
        if (!isFinite(start) || !start) return null;
        var elapsed = Math.max(0, Math.floor((Date.now() - start) / 60000));
        var stage = elapsed >= timeout ? 'timeout' : (elapsed >= warn ? 'warn' : 'ok');
        return { stage: stage, elapsed: elapsed, warn: warn, timeout: timeout };
    }

    function elapsedText(mins) {
        if (mins < 60) return mins + ' 分钟';
        return Math.floor(mins / 60) + ' 小时 ' + (mins % 60) + ' 分钟';
    }

    function renderHero(ev) {
        var pri = Number(ev.priority) || 3;
        var avatar = $('ed-priority');
        avatar.textContent = priorityText(pri) + '优先级';
        avatar.className = 'ed-prio is-p' + pri;

        var place = (ev.location && ev.location.label) || ev.title || ('呼叫 #' + ev.id);
        $('ed-title').textContent = place;

        var sub = [];
        if (ev.event_no) sub.push('编号 ' + ev.event_no);
        if (ev.source) sub.push(ev.source);
        if (ev.reported_at) sub.push('上报 ' + timeText(ev.reported_at));
        $('ed-sub').textContent = sub.join('，');

        // 只有具备调度台权限的账号才能跳到地图定位
        var locLink = $('ed-location');
        if (locLink) {
            var canLocate = typeof hasPerm === 'function' ? hasPerm('dispatch.view') : false;
            locLink.hidden = !canLocate;
            if (canLocate) locLink.setAttribute('href', '/rms/dispatch.html?event=' + encodeURIComponent(ev.id));
        }

        var tags = [];
        if (ev.report_type) tags.push('<span class="pd-tag">' + escapeHtml(ev.report_type) + '</span>');
        tags.push('<span class="pd-tag' + (ev.status === '已完成' ? ' is-ok' : ' is-account') + '">'
            + escapeHtml(ev.status === '已完成' ? '已完成' : '进行中') + '</span>');
        var sla = slaState(ev);
        if (sla && sla.stage !== 'ok') {
            tags.push('<span class="pd-tag ed-tag-sla ' + (sla.stage === 'timeout' ? 'is-timeout' : 'is-warn') +
                '" title="预告 ' + sla.warn + ' 分 / 超时 ' + sla.timeout + ' 分">' +
                (sla.stage === 'timeout' ? 'SLA 超时' : 'SLA 临近') + ' ' + escapeHtml(elapsedText(sla.elapsed)) + '</span>');
        }
        $('ed-tags').innerHTML = tags.join('');

        var lifecycle = ev.lifecycle_label || LIFECYCLE_TEXT[ev.lifecycle] || (ev.status === '已完成' ? '已完成' : '进行中');
        var done = ev.status === '已完成' || ev.lifecycle === 'completed' || ev.lifecycle === 'closed';
        $('ed-hero-status').innerHTML = '<span class="pd-status ed-status' + (done ? ' is-done' : '') + '">'
            + '<i aria-hidden="true"></i>' + escapeHtml(lifecycle) + '</span>';

        document.title = place + ' 呼叫详情';
    }

    function renderBasic(ev) {
        var loc = ev.location || {};
        var rows = [
            kvRow('呼叫编号', escapeHtml(ev.event_no || ev.id)),
            kvRow('事件地点', escapeHtml(loc.label || ev.title || '—')),
            kvRow('位置类型', escapeHtml({ outdoor: '室外', indoor: '室内' }[loc.type] || loc.type || '未标注')),
            kvRow('上报来源', escapeHtml(ev.source || '—')),
            kvRow('上报类型', escapeHtml(ev.report_type || '—')),
            kvRow('联系方式', escapeHtml(ev.contact || '—')),
            kvRow('当前状态', escapeHtml(ev.lifecycle_label || LIFECYCLE_TEXT[ev.lifecycle] || ev.status || '—'))
        ];
        if (loc.building_id) rows.push(kvRow('建筑', escapeHtml(loc.building_id)));
        if (loc.floor_id) rows.push(kvRow('楼层', escapeHtml(loc.floor_id)));
        if (loc.latitude != null && loc.longitude != null) {
            rows.push(kvRow('经纬度', escapeHtml(Number(loc.latitude).toFixed(6) + ', ' + Number(loc.longitude).toFixed(6))));
        }
        $('ed-basic').innerHTML = rows.join('');
    }

    function renderTimes(ev) {
        var rows = [
            kvRow('上报时间', escapeHtml(timeText(ev.reported_at || ev.created_at))),
            kvRow('受理时间', escapeHtml(timeText(ev.accepted_at))),
            kvRow('处置开始', escapeHtml(timeText(ev.handling_at))),
            kvRow('完成时间', escapeHtml(timeText(ev.completed_at || ev.closed_at)))
        ];
        var sla = slaState(ev);
        if (sla) {
            var stageText = sla.stage === 'timeout' ? '（已超时）' : (sla.stage === 'warn' ? '（临近）' : '（正常）');
            rows.push(kvRow('SLA', escapeHtml('预告 ' + sla.warn + ' 分 / 超时 ' + sla.timeout +
                ' 分 已等待 ' + elapsedText(sla.elapsed) + stageText)));
        }
        $('ed-times').innerHTML = rows.join('');
    }

    function validEventMapCoord(lat, lon) {
        var la = Number(lat);
        var lo = Number(lon);
        if (lat == null || lon == null || !isFinite(la) || !isFinite(lo)) return false;
        if (la < -90 || la > 90 || lo < -180 || lo > 180) return false;
        return !(Math.abs(la) < 1e-9 && Math.abs(lo) < 1e-9);
    }

    function renderEventMap(ev) {
        var panel = $('ed-map-panel');
        var el = $('ed-map');
        if (!panel || !el) return;
        var loc = (ev && ev.location) || {};
        if (!validEventMapCoord(loc.latitude, loc.longitude)) {
            panel.hidden = true;
            if (eventMap) { try { eventMap.remove(); } catch (_) {} eventMap = null; }
            return;
        }
        panel.hidden = false;
        if (!window.L) return;
        // 事件坐标来自高德底图选点/二维码点位，已与底图同为 GCJ-02，直接按原值显示，避免二次偏移
        var lat = Number(loc.latitude);
        var lng = Number(loc.longitude);
        try {
            if (eventMap) { try { eventMap.remove(); } catch (_) {} eventMap = null; }
            eventMap = window.L.map(el, { zoomControl: true, attributionControl: false }).setView([lat, lng], 16);
            window.L.tileLayer('https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
                { maxZoom: 19, subdomains: ['1', '2', '3', '4'] }).addTo(eventMap);
            window.L.circleMarker([lat, lng], {
                radius: 8, color: '#fff', weight: 2, fillColor: '#b33b2d', fillOpacity: 1
            }).addTo(eventMap).bindTooltip(esc(loc.label || ev.title || '事件位置'));
            setTimeout(function () { if (eventMap) eventMap.invalidateSize(); }, 90);
        } catch (err) {
            console.warn('[event-detail] map:', err && err.message ? err.message : err);
        }
    }

    function renderDetails(ev) {
        var details = String(ev.details || '').trim();
        var rows = [
            kvRow('上报类型', escapeHtml(ev.report_type || '—')),
            kvRow('详细情况', '<span class="ed-pre">' + escapeHtml(details || '未填写') + '</span>')
        ];
        $('ed-details').innerHTML = rows.join('');

        var remark = String(ev.remark || '').trim();
        var box = $('ed-remark');
        box.hidden = !remark;
        box.textContent = remark ? '调度备注：' + remark : '';
    }

    function renderPersonnel(list) {
        var box = $('ed-personnel');
        if (!list || !list.length) {
            box.innerHTML = '<p class="pd-empty">还没有派发人员。</p>';
            return;
        }
        box.innerHTML = list.map(function (p) {
            var st = PERSON_STATUS_TEXT[Number(p.status)] || ('状态' + p.status);
            var tag = p.is_primary_responder ? '<span class="ed-main-tag">主指派</span>' : '';
            var pending = p.pending ? '<span class="ed-pending-tag">待确认</span>' : '';
            var sub = [];
            if (p.username) sub.push(p.username);
            return '<div class="ed-person-row">'
                + '<div class="ed-person-main">'
                + '<div class="ed-person-name">' + escapeHtml(p.display_name || p.username || '—') + tag + pending + '</div>'
                + '<div class="ed-person-sub">' + escapeHtml(sub.join(' ') || '—') + '</div>'
                + '</div>'
                + '<div class="ed-person-status">' + escapeHtml(st) + '</div>'
                + '</div>';
        }).join('');
    }

    function renderTimeline(list) {
        var box = $('ed-timeline');
        if (!list || !list.length) {
            box.innerHTML = '<p class="pd-empty">还没有操作记录。</p>';
            return;
        }
        box.innerHTML = list.map(function (log) {
            var stage = /^lifecycle_/.test(log.action || '') ? LIFECYCLE_TEXT[log.action.slice(10)] : '';
            var label = ACTION_LABEL[log.action] || (stage ? '流转：' + stage : '') || log.action || '操作';
            var actor = log.actor_username || (log.actor_user_id ? ('#' + log.actor_user_id) : '系统');
            var target = log.target_username ? (' → ' + log.target_username) : '';
            return '<div class="ed-log">'
                + '<span class="ed-log-dot" aria-hidden="true"></span>'
                + '<div class="ed-log-hd">'
                + '<span class="ed-log-time">' + escapeHtml(timeText(log.created_at)) + '</span>'
                + '<span class="ed-log-label">' + escapeHtml(label) + '</span>'
                + '</div>'
                + '<div class="ed-log-text">' + escapeHtml(log.summary || label) + '</div>'
                + '<div class="ed-log-actor">操作人：' + escapeHtml(actor) + escapeHtml(target) + '</div>'
                + '</div>';
        }).join('');
    }

    async function loadAlarms(eventId) {
        var panel = $('ed-alarms-panel');
        var box = $('ed-alarms');
        if (!panel || !box) return;
        try {
            var res = await fetch('/api/events/' + encodeURIComponent(eventId) + '/alarms', {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' }
            });
            var data = await res.json().catch(function () { return null; });
            var list = (data && data.data) || [];
            if (!res.ok || !list.length) { panel.hidden = true; return; }
            panel.hidden = false;
            box.innerHTML = list.map(function (a) {
                var previewOpts = {
                    deviceNo: a.device_no,
                    channelId: a.channel_id || '',
                    channelName: '',
                    deviceName: a.device_name || a.device_no
                };
                var link = window.MediaPreview ? MediaPreview.href(previewOpts)
                    : '/device/player.html?' + new URLSearchParams({
                        device: previewOpts.deviceNo || '',
                        channel: previewOpts.channelId || '',
                        name: previewOpts.deviceName || ''
                    }).toString();
                var when = a.alarm_time ? new Date(a.alarm_time) : null;
                var whenText = when && !isNaN(when.getTime())
                    ? when.getFullYear() + '-' + String(when.getMonth() + 1).padStart(2, '0') + '-'
                        + String(when.getDate()).padStart(2, '0') + ' '
                        + String(when.getHours()).padStart(2, '0') + ':'
                        + String(when.getMinutes()).padStart(2, '0') + ':'
                        + String(when.getSeconds()).padStart(2, '0')
                    : '';
                return '<div class="ed-form-row"><div>'
                    + '<div class="ed-form-name">' + escapeHtml(a.device_name || a.device_no)
                    + ' ' + escapeHtml(a.channel_id) + '</div>'
                    + '<div class="ed-form-sub">' + escapeHtml(whenText)
                    + (a.description ? ' ' + escapeHtml(a.description) : '') + '</div>'
                    + '</div><a href="' + escapeHtml(link) + '" data-media-preview'
                    + ' data-device="' + escapeHtml(a.device_no)
                    + '" data-channel="' + escapeHtml(a.channel_id || '')
                    + '" data-name="' + escapeHtml(a.device_name || a.device_no) + '">查看视频</a></div>';
            }).join('');
        } catch (_) {
            panel.hidden = true;
        }
    }

    async function loadForms(eventId) {
        var box = $('ed-forms');
        var actions = $('ed-forms-actions');
        if (!box) return;
        try {
            var res = await fetch('/forms/api/event/' + encodeURIComponent(eventId) + '/forms', {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' }
            });
            var data = await res.json().catch(function () { return null; });
            if (!res.ok || !data || !data.success) {
                box.innerHTML = '<p class="pd-empty">' + escapeHtml((data && data.message) || '没有查看表单记录的权限') + '</p>';
                if (actions) actions.innerHTML = '';
                return;
            }
            var list = data.submissions || [];
            box.innerHTML = list.length ? list.map(function (s) {
                var when = s.submitted_at ? String(s.submitted_at).replace('T', ' ').slice(0, 16) : '';
                return '<div class="ed-form-row"><div>'
                    + '<div class="ed-form-name">' + escapeHtml(s.template_name || '表单') + '</div>'
                    + '<div class="ed-form-sub">' + escapeHtml([s.no || '', 'v' + Number(s.version || 1), when].filter(Boolean).join('，')) + '</div>'
                    + '</div><a href="/forms/?submissionId=' + Number(s.id) + '">查看</a></div>';
            }).join('') : '<p class="pd-empty">还没有表单记录。</p>';
            if (actions) {
                var templates = data.templates || [];
                actions.innerHTML = templates.length ? templates.map(function (t) {
                    return '<a class="work-button small" href="/forms/?eventId=' + Number(eventId)
                        + '&templateId=' + Number(t.id) + '">填写：' + escapeHtml(t.name) + '</a>';
                }).join(' ') : '';
            }
        } catch (_) {
            box.innerHTML = '<p class="pd-empty">表单记录暂时读不到，稍后点“刷新”。</p>';
        }
    }

    function render(data) {
        var ev = data.event;
        currentEvent = ev;
        renderHero(ev);
        renderBasic(ev);
        renderTimes(ev);
        renderEventMap(ev);
        renderDetails(ev);
        renderPersonnel(data.personnel);
        renderTimeline(data.timeline);
        renderOps(ev);
        loadForms(ev.id);
        loadAlarms(ev.id);
        loadOperations();
        $('ed-loading').hidden = true;
        $('ed-error').hidden = true;
        $('ed-content').hidden = false;
        $('ed-updated').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
    }

    function showError(message) {
        $('ed-loading').hidden = true;
        $('ed-content').hidden = true;
        var box = $('ed-error');
        box.hidden = false;
        $('ed-error-text').textContent = message || '呼叫不存在或没有查看权限。';
    }

    async function loadSlaSettings() {
        try {
            var res = await fetch('/api/runtime-config', {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' }
            });
            var data = await res.json();
            if (data && data.success && data.settings && data.settings.rms) slaSettings = data.settings.rms;
        } catch (_) {}
    }

    async function load() {
        var id = readEventId();
        if (!id) { showError('呼叫编号无效，请从列表重新进入。'); return; }
        await loadSlaSettings();
        var res = await fetch('/api/events/' + encodeURIComponent(id), {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (res.status === 401) {
            location.href = '/login.php?redirect=' + encodeURIComponent(location.pathname + location.search);
            return;
        }
        var data = null;
        try { data = await res.json(); } catch (_) { data = null; }
        if (!data || !data.success || !data.event) {
            showError((data && data.message) || '呼叫不存在或没有查看权限。');
            return;
        }
        render(data);
    }

    function fieldValue(id) {
        var el = $(id);
        return el ? String(el.value || '').trim() : '';
    }

    function updateTelHint() {
        var input = $('ed-edit-contact');
        var box = $('ed-edit-contact-tel');
        if (!input || !box) return;
        var raw = String(input.value || '').trim();
        var digits = raw.replace(/[^\d+]/g, '');
        box.innerHTML = digits.length >= 5
            ? '<a href="tel:' + escapeHtml(digits) + '">' + escapeHtml(raw) + '</a>'
            : '';
    }

    function fillEditForm(ev) {
        var contact = (ev.contact && ev.contact !== '未填写') ? String(ev.contact) : '';
        var details = (ev.details && ev.details !== '无') ? String(ev.details) : '';
        if ($('ed-edit-title')) $('ed-edit-title').value = String(ev.title || '').trim();
        if ($('ed-edit-contact')) $('ed-edit-contact').value = contact.trim();
        if ($('ed-edit-details')) $('ed-edit-details').value = details.trim();
        if ($('ed-edit-priority')) $('ed-edit-priority').value = String(Number(ev.priority) || 3);
        if ($('ed-edit-remark')) $('ed-edit-remark').value = String(ev.remark != null ? ev.remark : '').trim();
        updateTelHint();
    }

    function isEditDirty() {
        var ev = currentEvent;
        if (!editUnlocked || !ev) return false;
        var contact = (ev.contact && ev.contact !== '未填写') ? String(ev.contact).trim() : '';
        var details = (ev.details && ev.details !== '无') ? String(ev.details).trim() : '';
        return fieldValue('ed-edit-title') !== String(ev.title || '').trim()
            || fieldValue('ed-edit-contact') !== contact
            || fieldValue('ed-edit-details') !== details
            || fieldValue('ed-edit-remark') !== String(ev.remark != null ? ev.remark : '').trim()
            || fieldValue('ed-edit-priority') !== String(Number(ev.priority) || 3);
    }

    function renderOps(ev) {
        if (!ev) return;
        var incomplete = ev.status !== '已完成';
        var canEdit = incomplete && hasPerm('dispatch.event.update');
        var panel = $('ed-edit-panel');
        if (panel) panel.hidden = !(incomplete && canEdit);
        if (!canEdit) editUnlocked = false;
        var lockBtn = $('ed-lock');
        if (lockBtn) {
            lockBtn.hidden = !canEdit;
            lockBtn.textContent = editUnlocked ? '锁定' : '解锁编辑';
        }
        var form = $('ed-edit-form');
        if (form) form.hidden = !(canEdit && editUnlocked);
        var hint = $('ed-locked-hint');
        if (hint) hint.hidden = !!(canEdit && editUnlocked);
        if (canEdit && editUnlocked) fillEditForm(ev);
        var doneBtn = $('ed-complete');
        if (doneBtn) doneBtn.hidden = !(incomplete && hasPerm('dispatch.event.update'));
        var reopenBtn = $('ed-reopen');
        if (reopenBtn) reopenBtn.hidden = !(!incomplete && hasPerm('dispatch.event.reopen'));
    }

    function emitEvent(name, payload, onDone) {
        if (!socket || !socket.connected) {
            notify('实时连接未建立，请刷新页面后重试', true);
            return;
        }
        socket.emit(name, payload, function (res) { onDone(res || {}); });
    }

    function saveEvent() {
        var ev = currentEvent;
        if (!ev) return;
        var title = fieldValue('ed-edit-title');
        var contact = fieldValue('ed-edit-contact');
        var details = fieldValue('ed-edit-details');
        if (!title || !contact || !details) {
            notify('请填写事件地点、联系方式和详细情况', true);
            return;
        }
        emitEvent('update_event', {
            eventId: Number(ev.id),
            title: title,
            contact: contact,
            details: details,
            remark: fieldValue('ed-edit-remark'),
            priority: parseInt(fieldValue('ed-edit-priority'), 10) || 3
        }, function (res) {
            if (res.success === false) { notify(res.message || '保存失败', true); return; }
            editUnlocked = false;
            notify('事件已保存');
            load();
        });
    }

    async function completeEvent() {
        var ev = currentEvent;
        if (!ev) return;
        var ok = await ask({
            title: '标记完成',
            message: '确认将「' + (ev.title || ('事件 #' + ev.id)) + '」标记为已完结？完成后仍可重新打开。',
            confirmText: '标记完成'
        });
        if (!ok) return;
        emitEvent('complete_event', { eventId: Number(ev.id) }, function (res) {
            if (res.success === false) { notify(res.message || '标记完成失败', true); return; }
            notify('事件已标记完成');
            load();
        });
    }

    async function reopenEvent() {
        var ev = currentEvent;
        if (!ev) return;
        var ok = await ask({
            title: '重新打开',
            message: '确认取消完成状态，重新恢复此事件为进行中？',
            confirmText: '重新打开'
        });
        if (!ok) return;
        var reason = await askText({ title: '重新打开事件', label: '原因', placeholder: '如：误结案', required: true });
        if (reason == null || !String(reason).trim()) return;
        emitEvent('reopen_event', { eventId: Number(ev.id), reason: String(reason).trim() }, function (res) {
            if (res.success === false) { notify(res.message || '重新打开失败', true); return; }
            notify('事件已重新打开');
            load();
        });
    }

    async function loadUnitOptions() {
        if (!unitOptions.length) {
            try {
                var data = await apiJson('/api/units', 'GET');
                unitOptions = data.units || [];
            } catch (_) {
                unitOptions = [];
            }
        }
        var sel = $('ed-unit-select');
        if (!sel) return;
        sel.innerHTML = unitOptions.length
            ? unitOptions.map(function (u) {
                return '<option value="' + Number(u.id) + '">' + escapeHtml(u.name) + '</option>';
            }).join('')
            : '<option value="">没有可派遣的单位</option>';
        var btn = $('ed-unit-dispatch');
        if (btn) btn.disabled = !unitOptions.length;
    }

    async function loadMemberOptions() {
        if (!memberOptions.length) {
            try {
                var data = await apiJson('/api/dispatch/subjects?type=member', 'GET');
                memberOptions = data.items || [];
            } catch (_) {
                memberOptions = [];
            }
        }
        var sel = $('ed-member-select');
        if (!sel) return;
        sel.innerHTML = memberOptions.length
            ? memberOptions.map(function (m) {
                return '<option value="' + Number(m.id) + '">' + escapeHtml(m.label || ('成员 #' + m.id)) + '</option>';
            }).join('')
            : '<option value="">没有可指派的成员</option>';
        var btn = $('ed-member-assign');
        if (btn) btn.disabled = !memberOptions.length;
    }

    function memberButtons(m) {
        var actions = [['responded', '响应'], ['en_route', '出发'], ['arrived', '到场']]
            .filter(function (pair) { return m.status !== (pair[0] === 'responded' ? 'accepted' : pair[0]); })
            .map(function (pair) {
                return '<button type="button" class="ed-mini" data-member-status="' + pair[0]
                    + '" data-assignment="' + Number(m.id) + '">' + pair[1] + '</button>';
            }).join('');
        return '<span class="ed-row-state">' + escapeHtml(MEMBER_STATUS_TEXT[m.status] || m.status) + '</span>'
            + '<span class="ed-mini-group">' + actions
            + '<button type="button" class="ed-mini is-danger" data-member-remove="' + Number(m.id) + '">移除</button></span>';
    }

    function renderUnits(units, responders, incomplete) {
        var unitBox = $('ed-unit-list');
        if (!unitBox) return;
        var canDispatch = incomplete && hasPerm('dispatch.personnel.dispatch');
        unitBox.innerHTML = units.length ? units.map(function (u) {
            var released = !!u.released_at;
            var statusButtons = (!released && canDispatch)
                ? Object.keys(UNIT_STATUS_TEXT).map(function (k) {
                    return '<button type="button" class="ed-mini" data-unit-status="' + k
                        + '" data-unit="' + Number(u.id) + '">' + escapeHtml(UNIT_STATUS_TEXT[k]) + '</button>';
                }).join('')
                : '';
            var releaseBtn = (!released && canDispatch)
                ? '<button type="button" class="ed-mini is-danger" data-unit-release="' + Number(u.id) + '">撤销派遣</button>'
                : '';
            var members = (u.members || []).length
                ? (u.members || []).map(function (m) {
                    return '<div class="ed-row"><div class="ed-row-main">' + escapeHtml(m.name || ('成员 #' + m.id))
                        + '</div><div class="ed-row-side">'
                        + (incomplete ? memberButtons(m)
                            : '<span class="ed-row-state">' + escapeHtml(MEMBER_STATUS_TEXT[m.status] || m.status) + '</span>')
                        + '</div></div>';
                }).join('')
                : '<div class="ed-none">该单位还没有成员</div>';
            var sub = [u.dispatched_by || '', u.dispatched_at ? timeText(u.dispatched_at) : ''].filter(Boolean).join(' ');
            return '<div class="ed-unit' + (released ? ' is-released' : '') + '">'
                + '<div class="ed-unit-head"><strong>' + escapeHtml(u.agency_name) + '</strong>'
                + '<span class="ed-unit-state">' + (released ? '已撤销' : escapeHtml(UNIT_STATUS_TEXT[u.status] || u.status)) + '</span></div>'
                + '<div class="ed-unit-sub">' + escapeHtml(sub)
                + (released ? '，' + escapeHtml(u.release_reason || '') : '') + '</div>'
                + ((statusButtons || releaseBtn) ? '<div class="ed-mini-group ed-unit-actions">' + statusButtons + releaseBtn + '</div>' : '')
                + '<div class="ed-unit-members">' + members + '</div>'
                + '</div>';
        }).join('') : '<div class="ed-none">还没有派遣单位</div>';

        var responderBox = $('ed-responder-list');
        if (responderBox) {
            responderBox.innerHTML = responders.length ? responders.map(function (m) {
                return '<div class="ed-row"><div class="ed-row-main"><strong>' + escapeHtml(m.name || ('成员 #' + m.id))
                    + '</strong><small>个人直接指派</small></div><div class="ed-row-side">'
                    + (incomplete ? memberButtons(m)
                        : '<span class="ed-row-state">' + escapeHtml(MEMBER_STATUS_TEXT[m.status] || m.status) + '</span>')
                    + '</div></div>';
            }).join('') : '';
        }
    }

    async function loadOperations() {
        var ev = currentEvent;
        var panel = $('ed-units-panel');
        if (!ev || !panel) return;
        var incomplete = ev.status !== '已完成';
        var canDispatch = incomplete && hasPerm('dispatch.personnel.dispatch');
        var canAssign = incomplete && hasPerm('dispatch.event.assign');
        var unitBar = $('ed-unit-dispatch-bar');
        if (unitBar) unitBar.hidden = !canDispatch;
        var memberBar = $('ed-member-assign-bar');
        if (memberBar) memberBar.hidden = !canAssign;
        if (canDispatch) await loadUnitOptions();
        if (canAssign) await loadMemberOptions();
        try {
            var data = await apiJson('/api/events/' + encodeURIComponent(ev.id) + '/units', 'GET');
            var units = data.units || [];
            var responders = data.responders || [];
            panel.hidden = !(incomplete || units.length || responders.length);
            renderUnits(units, responders, incomplete);
        } catch (err) {
            panel.hidden = false;
            if ($('ed-unit-list')) $('ed-unit-list').innerHTML = '<p class="pd-empty">' + escapeHtml(err.message) + '</p>';
            if ($('ed-responder-list')) $('ed-responder-list').innerHTML = '';
        }
    }

    async function dispatchUnitAction() {
        var ev = currentEvent;
        var sel = $('ed-unit-select');
        var agencyId = parseInt(sel && sel.value, 10);
        if (!ev || !agencyId) { notify('请选择要派遣的单位', true); return; }
        try {
            var data = await apiJson('/api/events/' + Number(ev.id) + '/units', 'POST', { agency_id: agencyId });
            var added = data.result && data.result.added ? data.result.added.length : 0;
            notify('已派遣单位，纳入 ' + added + ' 人');
            load();
        } catch (err) {
            notify(err.message, true);
        }
    }

    async function assignMemberAction() {
        var ev = currentEvent;
        var sel = $('ed-member-select');
        var memberId = parseInt(sel && sel.value, 10);
        if (!ev || !memberId) { notify('请选择要指派的成员', true); return; }
        try {
            await apiJson('/api/events/' + Number(ev.id) + '/responders', 'POST', { member_id: memberId });
            notify('已直接指派成员');
            load();
        } catch (err) {
            notify(err.message, true);
        }
    }

    async function handleOpsClick(e) {
        var unitStatus = e.target.closest('[data-unit-status]');
        if (unitStatus) {
            try {
                await apiJson('/api/event-units/' + encodeURIComponent(unitStatus.getAttribute('data-unit')) + '/status',
                    'POST', { status: unitStatus.getAttribute('data-unit-status') });
                notify('单位状态已更新');
                loadOperations();
            } catch (err) { notify(err.message, true); }
            return;
        }
        var release = e.target.closest('[data-unit-release]');
        if (release) {
            var reason = await askText({ title: '撤销单位派遣', label: '原因', placeholder: '如：任务调整', required: true });
            if (reason == null || !String(reason).trim()) return;
            try {
                await apiJson('/api/event-units/' + encodeURIComponent(release.getAttribute('data-unit-release')),
                    'DELETE', { reason: String(reason).trim() });
                notify('单位派遣已撤销，历史记录保留');
                loadOperations();
            } catch (err) { notify(err.message, true); }
            return;
        }
        var memberStatus = e.target.closest('[data-member-status]');
        if (memberStatus) {
            try {
                await apiJson('/api/event-responders/' + encodeURIComponent(memberStatus.getAttribute('data-assignment')) + '/status',
                    'POST', { status: memberStatus.getAttribute('data-member-status') });
                notify('成员状态已更新');
                loadOperations();
            } catch (err) { notify(err.message, true); }
            return;
        }
        var memberRemove = e.target.closest('[data-member-remove]');
        if (memberRemove) {
            var removeReason = await askText({ title: '移除成员', label: '原因（选填）', placeholder: '如：另行指派' });
            if (removeReason == null) return;
            try {
                await apiJson('/api/event-responders/' + encodeURIComponent(memberRemove.getAttribute('data-member-remove')),
                    'DELETE', { reason: String(removeReason).trim() });
                notify('成员已移出本次事件，历史记录保留');
                loadOperations();
            } catch (err) { notify(err.message, true); }
        }
    }

    function connectSocket() {
        if (!window.io) return;
        try {
            socket = io(window.Platform ? window.Platform.ioOptions() : { path: '/rms/socket.io' });
        } catch (_) {
            socket = null;
        }
    }

    async function loadMe() {
        try {
            var res = await fetch('/api/me', { credentials: 'same-origin' });
            var data = await res.json();
            permissions = (data && data.permissions) || [];
        } catch (_) {
            permissions = [];
        }
    }

    function bindOps() {
        var lockBtn = $('ed-lock');
        if (lockBtn) {
            lockBtn.addEventListener('click', async function () {
                if (editUnlocked && isEditDirty()) {
                    var ok = await ask({
                        title: '锁定详情',
                        message: '有未保存的修改，锁定将丢弃这些修改。确定锁定？',
                        confirmText: '锁定',
                        danger: true
                    });
                    if (!ok) return;
                }
                editUnlocked = !editUnlocked;
                renderOps(currentEvent);
            });
        }
        var form = $('ed-edit-form');
        if (form) {
            form.addEventListener('submit', function (e) {
                e.preventDefault();
                saveEvent();
            });
        }
        var contact = $('ed-edit-contact');
        if (contact) contact.addEventListener('input', updateTelHint);
        var completeBtn = $('ed-complete');
        if (completeBtn) completeBtn.addEventListener('click', completeEvent);
        var reopenBtn = $('ed-reopen');
        if (reopenBtn) reopenBtn.addEventListener('click', reopenEvent);
        var unitBtn = $('ed-unit-dispatch');
        if (unitBtn) unitBtn.addEventListener('click', dispatchUnitAction);
        var memberBtn = $('ed-member-assign');
        if (memberBtn) memberBtn.addEventListener('click', assignMemberAction);
        document.addEventListener('click', function (e) {
            handleOpsClick(e).catch(function () { /* 单次操作失败已通过 Toast 提示 */ });
        });
    }

    function boot() {
        var back = $('ed-back');
        if (back) back.addEventListener('click', goBack);
        var errBack = $('ed-error-back');
        if (errBack) errBack.addEventListener('click', goBack);
        var refresh = $('ed-refresh');
        if (refresh) {
            refresh.addEventListener('click', function () {
                $('ed-content').hidden = true;
                $('ed-loading').hidden = false;
                load().catch(function () { showError('重新读取失败，请稍后再试。'); });
            });
        }
        bindOps();
        loadMe().then(function () {
            connectSocket();
            load().catch(function () { showError('网络错误，请稍后再试。'); });
        });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();

    window.EventDetail = { get: function () { return currentEvent; } };
})();
