(function () {
    'use strict';

    var state = {
        page: 1,
        size: 20,
        total: 0,
        items: [],
        summary: { active: 0, acknowledged: 0, recovered: 0, closed: 0 },
        permissions: [],
        org: { branches: [], sites: [], agencies: [] },
        current: null
    };

    function $(id) { return document.getElementById(id); }
    function esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function hasPerm(code) { return state.permissions.indexOf(code) !== -1; }
    function toast(message, isError) {
        if (window.Feed && window.Feed.toast) window.Feed.toast(message, { type: isError ? 'error' : 'success' });
        else console[isError ? 'error' : 'log'](message);
    }
    async function api(url, opts) {
        var o = opts || {};
        var init = {
            method: o.method || 'GET',
            credentials: 'same-origin',
            headers: { 'Accept': 'application/json' }
        };
        if (o.body !== undefined) {
            init.headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(o.body);
        }
        var res = await fetch(url, init);
        var data = null;
        try { data = await res.json(); } catch (_) { data = null; }
        if (!res.ok || (data && data.success === false)) {
            throw new Error((data && data.message) || ('请求失败（' + res.status + '）'));
        }
        return data || {};
    }

    function timeText(v) {
        if (!v) return '—';
        var d = new Date(String(v).replace(' ', 'T'));
        if (isNaN(d.getTime())) return String(v).replace('T', ' ').slice(0, 19);
        var pad = function (n) { return String(n).padStart(2, '0'); };
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
            + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    }
    function toDbTime(v) {
        var s = String(v || '').trim();
        if (!s) return '';
        s = s.replace('T', ' ');
        return s.length === 16 ? s + ':00' : s;
    }

    function levelTag(level, label) {
        var cls = level === 'critical' ? 'danger' : (level === 'warning' ? 'warn' : 'muted');
        return '<span class="dev-tag ' + cls + '">' + esc(label || level || '—') + '</span>';
    }
    function statusTag(status, label) {
        var cls = status === 'active' ? 'danger' : (status === 'acknowledged' ? 'warn' : (status === 'recovered' ? 'ok' : 'muted'));
        return '<span class="dev-tag ' + cls + '">' + esc(label || status || '—') + '</span>';
    }

    function orgText(a) {
        var parts = [a.branch_name, a.site_name, a.agency_name].filter(Boolean);
        return parts.length ? parts.join(' / ') : '—';
    }

    function rowHtml(a) {
        var actions = '<button type="button" class="work-button small dev-op-btn" data-act="detail" data-id="' + Number(a.id) + '">详情</button>';
        if (a.status === 'active') {
            actions += '<button type="button" class="work-button small" data-act="ack" data-id="' + Number(a.id) + '">确认</button>';
        }
        return '<tr>'
            + '<td data-label="告警"><strong class="dev-row-name">' + esc(a.alarm_type_label || a.alarm_type) + '</strong>'
            + '<span class="dev-row-sub">' + esc(a.summary || a.title || '') + '</span></td>'
            + '<td data-label="设备"><span class="dev-row-name">' + esc(a.device_name || a.device_no) + '</span>'
            + '<span class="dev-row-sub">' + esc(a.device_no) + '</span></td>'
            + '<td data-label="组织归属">' + esc(orgText(a)) + '</td>'
            + '<td data-label="关联人员">' + esc(a.person_label || '—') + '</td>'
            + '<td data-label="级别">' + levelTag(a.alarm_level, a.alarm_level_label) + '</td>'
            + '<td data-label="状态">' + statusTag(a.status, a.status_label)
            + (a.repeat_count > 1 ? ' <span class="dev-row-sub">×' + Number(a.repeat_count) + '</span>' : '') + '</td>'
            + '<td data-label="最近更新">' + esc(timeText(a.last_at)) + '</td>'
            + '<td data-label="操作"><div class="dev-actions">' + actions + '</div></td>'
            + '</tr>';
    }

    function renderList() {
        var table = $('alarm-table');
        var empty = $('alarm-empty');
        var emptyText = $('alarm-empty-text');
        var retry = $('alarm-retry');
        var count = $('alarm-count');
        var pager = $('alarm-pager');
        var s = state.summary || {};
        count.textContent = (s.active || 0) + ' 活动 / ' + state.total + ' 条';
        if (!state.items.length) {
            table.hidden = true;
            empty.hidden = false;
            emptyText.textContent = '没有符合条件的告警';
            retry.hidden = true;
            pager.hidden = true;
            return;
        }
        empty.hidden = true;
        table.hidden = false;
        table.querySelector('tbody').innerHTML = state.items.map(rowHtml).join('');
        var pages = Math.max(1, Math.ceil(state.total / state.size));
        pager.hidden = pages <= 1;
        $('alarm-page-info').textContent = '第 ' + state.page + ' / ' + pages + ' 页';
        $('btn-alarm-prev').disabled = state.page <= 1;
        $('btn-alarm-next').disabled = state.page >= pages;
    }

    async function loadList() {
        var params = new URLSearchParams();
        params.set('page', state.page);
        params.set('size', state.size);
        var f = {
            keyword: $('alarm-search').value.trim(),
            status: $('alarm-status-filter').value,
            alarm_type: $('alarm-type-filter').value,
            alarm_level: $('alarm-level-filter').value,
            branch_id: $('alarm-branch-filter').value,
            site_id: $('alarm-site-filter').value,
            agency_id: $('alarm-agency-filter').value,
            from: toDbTime($('alarm-from').value),
            to: toDbTime($('alarm-to').value)
        };
        Object.keys(f).forEach(function (k) { if (f[k]) params.set(k, f[k]); });
        var emptyText = $('alarm-empty-text');
        try {
            emptyText.textContent = '正在读取告警…';
            var res = await api('/device/api/device-alarms?' + params.toString());
            var data = res.data || {};
            state.items = data.items || [];
            state.total = Number(data.total) || 0;
            state.summary = data.summary || state.summary;
            renderList();
        } catch (err) {
            $('alarm-table').hidden = true;
            $('alarm-empty').hidden = false;
            $('alarm-pager').hidden = true;
            emptyText.textContent = err.message || '读取告警失败';
            $('alarm-retry').hidden = false;
        }
    }

    function closeModal(id) {
        var el = $(id);
        if (el) el.hidden = true;
    }

    function kvRow(label, value) {
        return '<div class="pd-kv-item"><dt>' + esc(label) + '</dt><dd>' + (value || '—') + '</dd></div>';
    }

    function auditLabel(action) {
        var map = {
            'device.alarm.triggered': '触发告警',
            'device.alarm.recovered': '告警恢复',
            'device.alarm.acknowledged': '确认告警',
            'device.alarm.closed': '关闭告警',
            'device.alarm.unmapped': '待映射记录',
            'device.sos.received': 'SOS 触发'
        };
        return map[action] || action;
    }

    function renderDetail(a) {
        state.current = a;
        $('alarm-detail-title').textContent = (a.device_name || a.device_no) + ' · ' + (a.alarm_type_label || a.alarm_type);
        var rows = [
            kvRow('告警类型', esc(a.alarm_type_label || a.alarm_type)),
            kvRow('级别', levelTag(a.alarm_level, a.alarm_level_label)),
            kvRow('状态', statusTag(a.status, a.status_label)),
            kvRow('设备', esc((a.device_name || a.device_no) + '（' + a.device_no + '）')),
            kvRow('组织归属', esc(orgText(a))),
            kvRow('关联人员', esc(a.person_label || '—')),
            kvRow('来源', esc(a.source || '—')),
            kvRow('首次发生', esc(timeText(a.first_at))),
            kvRow('最近更新', esc(timeText(a.last_at))),
            kvRow('恢复时间', esc(timeText(a.recovered_at))),
            kvRow('确认', a.acknowledged_at ? esc((a.acknowledged_by || '') + ' ' + timeText(a.acknowledged_at)) : '—'),
            kvRow('关闭', a.closed_at ? esc((a.closed_by || '') + ' ' + timeText(a.closed_at)) : '—')
        ];
        if (a.close_note) rows.push(kvRow('关闭说明', esc(a.close_note)));
        if (a.repeat_count > 1) rows.push(kvRow('重复次数', String(Number(a.repeat_count))));
        $('alarm-detail-kv').innerHTML = rows.join('');

        var detailBox = $('alarm-detail-detail');
        var detailText = '';
        if (a.detail && typeof a.detail === 'object' && Object.keys(a.detail).length) {
            detailText = JSON.stringify(a.detail, null, 2);
        }
        detailBox.hidden = !detailText;
        detailBox.innerHTML = detailText ? '<pre>' + esc(detailText) + '</pre>' : '';

        var audit = Array.isArray(a.audit) ? a.audit : [];
        $('alarm-detail-audit').innerHTML = audit.length ? audit.map(function (x) {
            return '<div class="alarm-audit-row"><span class="alarm-audit-time">' + esc(timeText(x.at)) + '</span>'
                + '<span class="alarm-audit-act">' + esc(auditLabel(x.action)) + '</span>'
                + '<span class="alarm-audit-who">' + esc(x.actor || '系统') + '</span></div>';
        }).join('') : '<p class="pd-empty">暂无操作记录</p>';

        var actions = [];
        if (a.status === 'active') {
            actions.push('<button type="button" class="work-button" data-detail-act="ack">确认</button>');
        }
        if (['active', 'acknowledged', 'recovered'].indexOf(a.status) !== -1) {
            actions.push('<button type="button" class="work-button" data-detail-act="close">关闭告警</button>');
        }
        actions.push('<button type="button" class="work-button" data-close="alarm-detail-modal">返回</button>');
        $('alarm-detail-actions').innerHTML = actions.join('');
    }

    async function openDetail(id) {
        try {
            var res = await api('/device/api/device-alarms/' + encodeURIComponent(id));
            renderDetail(res.data || {});
            $('alarm-detail-modal').hidden = false;
        } catch (err) {
            toast(err.message || '读取告警详情失败', true);
        }
    }

    async function ackAlarm(id) {
        try {
            await api('/device/api/device-alarms/' + encodeURIComponent(id) + '/ack', { method: 'POST', body: {} });
            toast('告警已确认');
            closeModal('alarm-detail-modal');
            loadList();
        } catch (err) { toast(err.message || '确认失败', true); }
    }

    async function closeAlarm(id) {
        if (window.UI && typeof window.UI.prompt === 'function') {
            var note = await window.UI.prompt({ title: '关闭告警', label: '处理说明', placeholder: '可不填' });
            if (note === null) return;
            doCloseAlarm(id, String(note || '').trim());
            return;
        }
        doCloseAlarm(id, '');
    }
    async function doCloseAlarm(id, note) {
        try {
            await api('/device/api/device-alarms/' + encodeURIComponent(id) + '/close', { method: 'POST', body: { note: note } });
            toast('告警已关闭');
            closeModal('alarm-detail-modal');
            loadList();
        } catch (err) { toast(err.message || '关闭失败', true); }
    }

    /* ---------------- 筛选与组织选项 ---------------- */

    function fillSelect(sel, items, allLabel, valueKey, labelKey) {
        if (!sel) return;
        var keep = sel.value;
        var html = '<option value="">' + esc(allLabel) + '</option>';
        (items || []).forEach(function (it) {
            html += '<option value="' + esc(it[valueKey]) + '">' + esc(it[labelKey]) + '</option>';
        });
        sel.innerHTML = html;
        if (keep && Array.prototype.some.call(sel.options, function (o) { return o.value === keep; })) sel.value = keep;
    }

    async function loadOrgOptions() {
        try {
            var res = await api('/device/api/device-alarms/org-options');
            state.org = res.data || { branches: [], sites: [], agencies: [] };
            var bf = $('alarm-branch-filter');
            fillSelect(bf, state.org.branches, '全部分局', 'id', 'name');
            if (!state.org.branches.length) bf.hidden = true;
        } catch (_) { /* 组织筛选不可用时仍可按其余条件查询 */ }
    }

    function syncSiteFilter() {
        var b = $('alarm-branch-filter').value;
        var siteSel = $('alarm-site-filter');
        var agencySel = $('alarm-agency-filter');
        var sites = (state.org.sites || []).filter(function (s) { return String(s.branch_id) === String(b); });
        fillSelect(siteSel, sites, '全部站点', 'id', 'name');
        siteSel.value = '';
        siteSel.hidden = !b || !sites.length;
        var agencies = [];
        agencySel.hidden = true;
        agencySel.innerHTML = '<option value="">全部单位</option>';
        state._agencies = (state.org.agencies || []).filter(function (a) { return String(a.branch_id) === String(b); });
    }
    function syncAgencyFilter() {
        var siteId = $('alarm-site-filter').value;
        var agencySel = $('alarm-agency-filter');
        var list = (state._agencies || []).filter(function (a) { return !siteId || String(a.site_id) === String(siteId); });
        fillSelect(agencySel, list, '全部单位', 'id', 'name');
        agencySel.value = '';
        agencySel.hidden = !list.length;
    }

    /* ---------------- 启动 ---------------- */

    async function loadSession() {
        try {
            var res = await api('/api/session');
            state.permissions = (res && res.permissions) || [];
        } catch (_) { state.permissions = []; }
    }

    function bind() {
        $('btn-alarm-refresh').addEventListener('click', function () { loadList(); });
        $('alarm-retry').addEventListener('click', function () { loadList(); });
        var searchTimer = null;
        $('alarm-search').addEventListener('input', function () {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(function () { state.page = 1; loadList(); }, 260);
        });
        ['alarm-status-filter', 'alarm-type-filter', 'alarm-level-filter', 'alarm-from', 'alarm-to', 'alarm-site-filter', 'alarm-agency-filter'].forEach(function (id) {
            $(id).addEventListener('change', function () { state.page = 1; loadList(); });
        });
        $('alarm-branch-filter').addEventListener('change', function () {
            syncSiteFilter();
            state.page = 1;
            loadList();
        });
        $('alarm-site-filter').addEventListener('change', function () {
            syncAgencyFilter();
        });
        $('btn-alarm-prev').addEventListener('click', function () {
            if (state.page > 1) { state.page -= 1; loadList(); }
        });
        $('btn-alarm-next').addEventListener('click', function () {
            if (state.page < Math.ceil(state.total / state.size)) { state.page += 1; loadList(); }
        });
        $('alarm-table').addEventListener('click', function (e) {
            var btn = e.target.closest('[data-act]');
            if (!btn) return;
            var id = btn.getAttribute('data-id');
            if (btn.getAttribute('data-act') === 'detail') openDetail(id);
            else if (btn.getAttribute('data-act') === 'ack') ackAlarm(id);
        });
        $('alarm-detail-actions').addEventListener('click', function (e) {
            var btn = e.target.closest('[data-detail-act]');
            if (!btn || !state.current) return;
            var act = btn.getAttribute('data-detail-act');
            if (act === 'ack') ackAlarm(state.current.id);
            else if (act === 'close') closeAlarm(state.current.id);
        });
        document.addEventListener('click', function (e) {
            var closeBtn = e.target.closest('[data-close]');
            if (closeBtn) closeModal(closeBtn.getAttribute('data-close'));
        });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') {
                closeModal('alarm-detail-modal');
            }
        });
    }

    async function boot() {
        bind();
        await loadSession();
        await loadOrgOptions();
        var openId = Number(new URLSearchParams(location.search).get('id')) || 0;
        await loadList();
        if (openId) openDetail(openId);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
