let currentUser = null;
let socket = null;
let allEvents = [];
let allUsers = [];
let agencyFilter = '';
let agencyListFromSettings = [];
let latestDashboardUsers = [];
let latestDashboardEvents = [];
let openEventDetailId = null;
let chartType = null;
let chartPriority = null;
let chartScope = 'active';
let chartsEnabled = true;
let chartRotate = false;
let chartSkipEmpty = true;
let chartRotateSec = 30;
let chartRotateTimer = null;
const CHART_SCOPE_ORDER = ['active', 'completed', 'all'];
const CHART_SCOPE_LABEL = { active: '进行中', completed: '已完成', all: '全部' };

document.addEventListener('DOMContentLoaded', async () => {
    initDisplayClock();
    const res = await fetch('/api/me');
    const data = await res.json();
    if (!data.success || (data.permissions || []).indexOf('display.view') === -1) {
        window.location.href = '/login.php?redirect=' + encodeURIComponent('/rms/display.html');
        return;
    }
    currentUser = data.user;

    initHeader(currentUser);
    initEventCharts();
    await loadDisplaySettings();

    socket = io(window.Platform ? window.Platform.ioOptions() : { path: '/rms/socket.io' });

    socket.on('data_updated', (payload) => {
        allUsers = payload.users || [];
        allEvents = payload.events || [];
        renderDashboard(payload.users, payload.events);
        if (openEventDetailId) refreshOpenEventDrawer();
    });

    bindDisplayUi();
    setInterval(() => {
        loadDisplaySettings({ quiet: true });
    }, 30000);
});

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function initHeader(currentUser) {
    const nameBtn = document.getElementById('username-btn');
    const dropdown = document.getElementById('user-dropdown');
    if (nameBtn && dropdown && currentUser) {
        const nameEl = document.getElementById('header-username');
        if (nameEl) nameEl.innerText = currentUser.username;
        nameBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            dropdown.classList.toggle('hidden');
        });
        document.addEventListener('click', () => dropdown.classList.add('hidden'));
    }

    const logoutBtn = document.getElementById('logout-btn');
    if (logoutBtn) {
        logoutBtn.addEventListener('click', async () => {
            const res = await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
            const data = await res.json();
            if (data.success) window.location.href = '/login.php';
        });
    }
}

function initDisplayClock() {
    const oldClock = document.getElementById('header-clock');
    if (!oldClock || !oldClock.parentNode) return;
    const clockEl = oldClock.cloneNode(false);
    clockEl.id = 'header-clock';
    clockEl.className = oldClock.className;
    oldClock.parentNode.replaceChild(clockEl, oldClock);

    const pad = (n) => String(n).padStart(2, '0');
    const tick = () => {
        const now = new Date();
        clockEl.textContent =
            `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    };
    tick();
    setInterval(tick, 1000);
}

function themeIsDark() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
}

function chartTextColor() {
    return themeIsDark() ? '#96a3af' : '#67737f';
}

function initEventCharts() {
    if (typeof echarts === 'undefined') return;
    const typeEl = document.getElementById('chart-event-type');
    const prioEl = document.getElementById('chart-event-priority');
    if (typeEl) chartType = echarts.init(typeEl);
    if (prioEl) chartPriority = echarts.init(prioEl);

    const resizeCharts = () => {
        if (chartType) chartType.resize();
        if (chartPriority) chartPriority.resize();
    };
    let resizeRaf = 0;
    const scheduleResize = () => {
        cancelAnimationFrame(resizeRaf);
        resizeRaf = requestAnimationFrame(resizeCharts);
    };
    window.addEventListener('resize', scheduleResize);
    const statsEl = document.getElementById('dw-stats');
    if (statsEl) statsEl.addEventListener('toggle', scheduleResize);
    if (window.ResizeObserver) {
        const ro = new ResizeObserver(scheduleResize);
        if (statsEl) ro.observe(statsEl);
        const chartsEl = document.getElementById('dw-charts');
        if (chartsEl) ro.observe(chartsEl);
    }

    const mo = new MutationObserver(() => {
        renderEventCharts(latestDashboardEvents || []);
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

async function loadDisplaySettings(opts = {}) {
    try {
        const res = await fetch('/api/runtime-config', { credentials: 'same-origin' });
        const data = await res.json();
        if (!data || !data.success || !data.settings || !data.settings.rms) return;
        const rms = data.settings.rms;
        const nextEnabled = String(rms.rms_display_charts_enabled || '1') === '1';
        const nextScope = ['active', 'completed', 'all'].includes(rms.rms_display_chart_scope_default)
            ? rms.rms_display_chart_scope_default
            : 'active';
        const nextRotate = String(rms.rms_display_chart_rotate || '0') === '1';
        const nextSkipEmpty = String(rms.rms_display_chart_skip_empty || '1') === '1';
        let nextSec = Number(rms.rms_display_chart_rotate_sec);
        if (!Number.isFinite(nextSec)) nextSec = 30;
        nextSec = Math.min(600, Math.max(5, Math.round(nextSec)));

        chartsEnabled = nextEnabled;
        chartRotate = nextRotate;
        chartSkipEmpty = nextSkipEmpty;
        chartRotateSec = nextSec;

        if (!opts.quiet) {
            chartScope = nextScope;
        }

        applyChartsEnabled();
        syncScopeTabs();
        setupChartRotation();
        renderEventCharts(latestDashboardEvents || []);

        const rawAgency = rms.agency_list || '';
        agencyListFromSettings = String(rawAgency)
            .split(/[\n\r,，;；]+/)
            .map((s) => s.trim())
            .filter(Boolean);
        renderAgencyFilterBar(
            (latestDashboardUsers || []).filter((u) => u.status !== 6 && u.status != null)
        );
    } catch (e) {
        console.log('展示面板设置读取失败', e && e.message ? e.message : e);
    }
}

function applyChartsEnabled() {
    const stats = document.getElementById('dw-stats');
    if (!stats) return;
    stats.classList.toggle('is-hidden', !chartsEnabled);
    stats.style.display = chartsEnabled ? '' : 'none';
    document.body.classList.toggle('dw-no-charts', !chartsEnabled);
}

function syncScopeTabs() {
    document.querySelectorAll('#chart-scope-tabs .dw-scope-tab').forEach((btn) => {
        btn.classList.toggle('is-active', btn.getAttribute('data-scope') === chartScope);
    });
}

function setupChartRotation() {
    if (chartRotateTimer) {
        clearInterval(chartRotateTimer);
        chartRotateTimer = null;
    }
    if (!chartsEnabled || !chartRotate) return;
    chartRotateTimer = setInterval(() => {
        const next = nextChartScope(chartScope);
        if (next === chartScope) return;
        chartScope = next;
        syncScopeTabs();
        renderEventCharts(latestDashboardEvents || []);
    }, chartRotateSec * 1000);
}

function nextChartScope(fromScope) {
    const start = Math.max(0, CHART_SCOPE_ORDER.indexOf(fromScope));
    for (let step = 1; step <= CHART_SCOPE_ORDER.length; step++) {
        const cand = CHART_SCOPE_ORDER[(start + step) % CHART_SCOPE_ORDER.length];
        if (!chartSkipEmpty) return cand;
        const count = filterEventsByScope(latestDashboardEvents || [], cand).length;
        if (count > 0) return cand;
    }
    return fromScope;
}

function setChartScope(scope, fromUser) {
    if (!['active', 'completed', 'all'].includes(scope)) return;
    chartScope = scope;
    syncScopeTabs();
    if (fromUser) {
        setupChartRotation();
    }
    renderEventCharts(latestDashboardEvents || []);
}

function filterEventsByScope(events, scope) {
    const list = events || [];
    if (scope === 'completed') return list.filter((ev) => ev && ev.status === '已完成');
    if (scope === 'all') return list.slice();
    return list.filter((ev) => ev && ev.status === '未完成');
}

function eventTypeLabel(ev) {
    const fromField = String(ev && ev.report_type || '').trim();
    if (['医疗事件求助', '安全问题求助', '其他问题求助'].includes(fromField)) return fromField;
    const parsed = parseReportTypeFromDescription(ev && ev.description);
    return parsed || '未分类';
}

function renderEventCharts(events) {
    if (!chartsEnabled) return;

    const list = filterEventsByScope(events, chartScope);
    const meta = document.getElementById('chart-scope-meta');
    if (meta) meta.textContent = `${CHART_SCOPE_LABEL[chartScope] || ''} ${list.length} 件`;

    const chartsEl = document.getElementById('dw-charts');
    const emptyEl = document.getElementById('dw-charts-empty');
    const statsEl = document.getElementById('dw-stats');
    const isEmpty = list.length === 0;

    if (statsEl) statsEl.classList.toggle('is-empty', isEmpty);
    if (chartsEl) chartsEl.classList.toggle('hidden', isEmpty);
    if (emptyEl) emptyEl.classList.toggle('hidden', !isEmpty);

    if (isEmpty) {
        if (chartType) chartType.clear();
        if (chartPriority) chartPriority.clear();
        return;
    }

    const typeOrder = ['医疗事件求助', '安全问题求助', '其他问题求助', '未分类'];
    const typeColors = {
        '医疗事件求助': '#c4493b',
        '安全问题求助': '#d9861f',
        '其他问题求助': '#3a78ba',
        '未分类': '#8a96a3'
    };
    const typeCount = { '医疗事件求助': 0, '安全问题求助': 0, '其他问题求助': 0, '未分类': 0 };
    list.forEach((ev) => {
        const t = eventTypeLabel(ev);
        if (typeCount[t] == null) typeCount['未分类'] += 1;
        else typeCount[t] += 1;
    });
    const typeData = typeOrder
        .filter((name) => typeCount[name] > 0)
        .map((name) => ({ name, value: typeCount[name], itemStyle: { color: typeColors[name] } }));

    const prioCount = { 1: 0, 2: 0, 3: 0 };
    list.forEach((ev) => {
        const p = Number(ev.priority) || 3;
        if (p === 1 || p === 2) prioCount[p] += 1;
        else prioCount[3] += 1;
    });

    const textColor = chartTextColor();
    const axisLine = themeIsDark() ? '#364250' : '#d6dce2';

    if (chartType) {
        chartType.setOption({
            tooltip: { trigger: 'item', formatter: '{b}<br/>{c} 件（{d}%）' },
            legend: {
                orient: 'vertical',
                right: 4,
                top: 'middle',
                textStyle: { color: textColor, fontSize: 11 },
                itemWidth: 8,
                itemHeight: 8
            },
            series: [{
                name: '事件类型',
                type: 'pie',
                radius: ['36%', '62%'],
                center: ['36%', '50%'],
                avoidLabelOverlap: true,
                itemStyle: {
                    borderRadius: 0,
                    borderColor: themeIsDark() ? '#222a33' : '#fff',
                    borderWidth: 2
                },
                label: { color: textColor, fontSize: 11, formatter: '{c}' },
                labelLine: { length: 8, length2: 6, lineStyle: { color: axisLine } },
                data: typeData
            }]
        }, true);
        requestAnimationFrame(() => { if (chartType) chartType.resize(); });
    }

    if (chartPriority) {
        chartPriority.setOption({
            tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
            grid: { left: 36, right: 12, top: 22, bottom: 24 },
            xAxis: {
                type: 'category',
                data: ['高', '中', '低'],
                axisLabel: { color: textColor, fontSize: 11 },
                axisLine: { lineStyle: { color: axisLine } },
                axisTick: { show: false }
            },
            yAxis: {
                type: 'value',
                minInterval: 1,
                axisLabel: { color: textColor, fontSize: 10 },
                splitLine: { lineStyle: { color: axisLine, type: 'dashed' } },
                axisLine: { show: false }
            },
            series: [{
                name: '事件数',
                type: 'bar',
                barWidth: 28,
                data: [
                    { value: prioCount[1], itemStyle: { color: '#c4493b' } },
                    { value: prioCount[2], itemStyle: { color: '#d9861f' } },
                    { value: prioCount[3], itemStyle: { color: '#3b8f4e' } }
                ],
                label: {
                    show: true,
                    position: 'top',
                    color: textColor,
                    fontWeight: 600,
                    fontSize: 12
                }
            }]
        }, true);
        requestAnimationFrame(() => { if (chartPriority) chartPriority.resize(); });
    }
}

function personDisplayName(u) {
    const name = (u && (u.display_name || u.member_name || u.name || u.username)) || '未命名';
    return String(name).trim() || '未命名';
}

const STATUS_TEXT = {
    1: '待命', 2: '不可用', 3: '响应中', 4: '到达现场', 5: '紧急报警', 6: '离线'
};

const ACTION_LABEL = {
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

function formatDate(dateStr) {
    if (!dateStr) return '--';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatClockTime(dateStr) {
    if (!dateStr) return '--';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function parseReportTypeFromDescription(description) {
    const text = String(description || '');
    const m = text.match(/^【([^】]+)】/);
    if (m) {
        if (['医疗事件求助', '安全问题求助', '其他问题求助'].includes(m[1])) return m[1];
        if (m[1] === '外部上报') return '其他问题求助';
    }
    if (text.includes('【外部上报】')) return '其他问题求助';
    return '';
}

function reportTypeBadgeHtml(reportType) {
    if (!reportType) return '';
    return `<span class="rd-badge is-type">${escapeHtml(reportType)}</span>`;
}

function priorityBadgeHtml(priority) {
    const p = Number(priority);
    if (p === 1) return '<span class="rd-badge is-p1">高优先级</span>';
    if (p === 2) return '<span class="rd-badge is-p2">中优先级</span>';
    return '<span class="rd-badge is-p3">低优先级</span>';
}

function renderAgencyFilterBar(visibleUsers) {
    const bar = document.getElementById('personnel-agency-filters');
    if (!bar) return;

    const fromUsers = [];
    (visibleUsers || []).forEach((u) => {
        const a = String(u.agency || '').trim();
        if (a && fromUsers.indexOf(a) === -1) fromUsers.push(a);
    });
    const names = agencyListFromSettings.slice();
    fromUsers.forEach((a) => {
        if (names.indexOf(a) === -1) names.push(a);
    });

    const hasUnassigned = (visibleUsers || []).some((u) => !String(u.agency || '').trim());
    const chips = [
        { value: '', label: '全部' },
        ...names.map((n) => ({ value: n, label: n })),
        ...(hasUnassigned ? [{ value: '__none__', label: '未分区' }] : [])
    ];

    if (agencyFilter && agencyFilter !== '__none__' && names.indexOf(agencyFilter) === -1) {
        agencyFilter = '';
    }
    if (agencyFilter === '__none__' && !hasUnassigned) agencyFilter = '';

    bar.innerHTML = chips.map((c) => {
        const active = agencyFilter === c.value;
        return `<button type="button" data-agency="${escapeHtml(c.value)}" class="agency-filter-btn${active ? ' is-active' : ''}">${escapeHtml(c.label)}</button>`;
    }).join('');
}

function bindDisplayUi() {
    const bar = document.getElementById('personnel-agency-filters');
    if (bar && !bar._agencyBound) {
        bar._agencyBound = true;
        bar.addEventListener('click', (e) => {
            const btn = e.target.closest('.agency-filter-btn');
            if (!btn) return;
            agencyFilter = btn.getAttribute('data-agency') || '';
            renderDashboard(latestDashboardUsers, latestDashboardEvents);
        });
    }

    const scopeTabs = document.getElementById('chart-scope-tabs');
    if (scopeTabs && !scopeTabs._scopeBound) {
        scopeTabs._scopeBound = true;
        scopeTabs.addEventListener('click', (e) => {
            const btn = e.target.closest('.dw-scope-tab');
            if (!btn) return;
            setChartScope(btn.getAttribute('data-scope') || 'active', true);
        });
    }

    const btnClose = document.getElementById('btn-close-event-drawer');
    const backdrop = document.getElementById('drawer-event-backdrop');
    if (btnClose) btnClose.addEventListener('click', closeEventDrawer);
    if (backdrop) backdrop.addEventListener('click', closeEventDrawer);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && openEventDetailId) closeEventDrawer();
    });
}

function closeEventDrawer() {
    openEventDetailId = null;
    const drawer = document.getElementById('drawer-event-detail');
    if (drawer) {
        drawer.classList.add('hidden');
        drawer.setAttribute('aria-hidden', 'true');
    }
}

async function openEventDetail(eventId) {
    const id = parseInt(eventId, 10);
    if (!id) return;
    openEventDetailId = id;
    const drawer = document.getElementById('drawer-event-detail');
    const body = document.getElementById('ed-body');
    const titleEl = document.getElementById('ed-title');
    if (!drawer || !body) return;
    drawer.classList.remove('hidden');
    drawer.setAttribute('aria-hidden', 'false');
    if (titleEl) titleEl.textContent = '加载中…';
    body.innerHTML = '<div class="rd-empty">正在读取…</div>';
    await refreshOpenEventDrawer();
}

async function refreshOpenEventDrawer() {
    if (!openEventDetailId) return;
    const body = document.getElementById('ed-body');
    const titleEl = document.getElementById('ed-title');
    if (!body) return;
    try {
        const url = (window.Platform && window.Platform.api)
            ? window.Platform.api('/api/events/' + encodeURIComponent(openEventDetailId))
            : ('/api/events/' + encodeURIComponent(openEventDetailId));
        const res = await fetch(url, { credentials: 'same-origin' });
        const raw = await res.text();
        let data = null;
        try {
            data = raw ? JSON.parse(raw) : null;
        } catch (_) {
            body.innerHTML = '<div class="rd-empty">事件详情读取失败，请稍后再点一次。</div>';
            if (titleEl) titleEl.textContent = '读取失败';
            return;
        }
        if (!data || !data.success || !data.event) {
            body.innerHTML = `<div class="rd-empty">${escapeHtml((data && data.message) || '读取失败')}</div>`;
            return;
        }
        renderEventDrawer(data);
    } catch (err) {
        console.error('[display event detail]', err);
        if (titleEl) titleEl.textContent = '读取失败';
        body.innerHTML = '<div class="rd-empty">事件详情读取失败，请稍后再点一次。</div>';
    }
}

function renderEventDrawer(data) {
    const ev = data.event;
    const titleEl = document.getElementById('ed-title');
    const body = document.getElementById('ed-body');
    if (titleEl) titleEl.textContent = ev.title || ('事件 #' + ev.id);

    const statusBadge = ev.status === '已完成'
        ? '<span class="rd-badge is-closed">已完成</span>'
        : '<span class="rd-badge is-open">进行中</span>';

    const personnel = data.personnel || [];
    const personnelHtml = personnel.length
        ? personnel.map((p) => {
            const st = STATUS_TEXT[p.status] || ('状态' + p.status);
            return `<div class="rd-people-row"><span>${escapeHtml(p.display_name)}</span><span>${escapeHtml(st)}</span></div>`;
        }).join('')
        : '<div class="rd-empty">还没有派发人员。</div>';

    const timeline = data.timeline || [];
    const timelineHtml = timeline.length
        ? '<ol class="rd-timeline">' + timeline.map((log) => {
            const label = ACTION_LABEL[log.action] || log.action || '操作';
            const actor = log.actor_username || (log.actor_user_id ? ('#' + log.actor_user_id) : '系统');
            return `<li>
                <div class="rd-tl-head"><span class="rd-tl-time">${escapeHtml(formatDate(log.created_at))}</span><span class="rd-tl-label">${escapeHtml(label)}</span></div>
                <div class="rd-tl-text">${escapeHtml(log.summary || label)}</div>
                <div class="rd-tl-actor">操作人：${escapeHtml(actor)}</div>
            </li>`;
        }).join('') + '</ol>'
        : '<div class="rd-empty">还没有操作记录。</div>';

    const remarkText = ev.remark != null ? String(ev.remark) : '';

    body.innerHTML = `
        <div class="rd-tags">${statusBadge}${priorityBadgeHtml(ev.priority)}${ev.report_type ? reportTypeBadgeHtml(ev.report_type) : ''}</div>
        <dl class="rd-dl">
            <dt>事件地点</dt><dd>${escapeHtml(ev.title || '未填写')}</dd>
            <dt>联系方式</dt><dd>${escapeHtml(ev.contact || '未填写')}</dd>
            <dt>详细情况</dt><dd>${escapeHtml(ev.details || '无')}</dd>
            <dt>备注</dt><dd>${escapeHtml(remarkText || '无')}</dd>
            <dt>创建时间</dt><dd class="is-mono">${escapeHtml(formatDate(ev.created_at))}</dd>
            <dt>完成时间</dt><dd class="is-mono">${escapeHtml(ev.completed_at ? formatDate(ev.completed_at) : '—')}</dd>
        </dl>
        <h4 class="rd-sub">关联人员</h4>
        <div class="rd-people">${personnelHtml}</div>
        <h4 class="rd-sub">操作时间线</h4>
        ${timelineHtml}
    `;
}

function statusClass(status) {
    if (status === 1) return 'is-standby';
    if (status === 3) return 'is-busy';
    if (status === 4) return 'is-scene';
    if (status === 5) return 'is-emergency';
    return 'is-off';
}

function renderDashboard(users, events) {
    latestDashboardUsers = users || [];
    latestDashboardEvents = events || [];

    const visibleUsers = users.filter((u) => u.status !== 6 && u.status !== null && u.status !== undefined);
    const onlineCount = visibleUsers.filter((u) => u.status !== 2).length;
    const availableCount = visibleUsers.filter((u) => u.status === 1).length;
    const busyCount = visibleUsers.filter((u) => u.status === 3 || u.status === 4).length;
    const activeEvents = events.filter((ev) => ev.status === '未完成');
    const completedEvents = events.filter((ev) => ev.status === '已完成');

    const onlineEl = document.getElementById('stat-online-users');
    const availEl = document.getElementById('stat-available-users');
    const busyEl = document.getElementById('stat-busy-users');
    const activeEl = document.getElementById('stat-active-events');
    if (onlineEl) onlineEl.innerText = onlineCount;
    if (availEl) availEl.innerText = availableCount;
    if (busyEl) busyEl.innerText = busyCount;
    if (activeEl) activeEl.innerText = activeEvents.length;

    renderEventCharts(events);
    renderAgencyFilterBar(visibleUsers);

    let filteredUsers = visibleUsers;
    if (agencyFilter === '__none__') {
        filteredUsers = visibleUsers.filter((u) => !String(u.agency || '').trim());
    } else if (agencyFilter) {
        filteredUsers = visibleUsers.filter((u) => String(u.agency || '').trim() === agencyFilter);
    }

    const sortedUsers = [...filteredUsers].sort((a, b) => {
        const rank = (s) => (s === 5 ? 0 : s === 4 ? 1 : s === 3 ? 2 : s === 1 ? 3 : 4);
        return rank(a.status) - rank(b.status);
    });
    const personnelListEl = document.getElementById('personnel-list');
    if (!personnelListEl) return;

    if (!sortedUsers.length) {
        personnelListEl.innerHTML = '<div class="rd-empty">这个分区现在没有在线人员。</div>';
    } else {
        personnelListEl.innerHTML = sortedUsers.map((u) => {
            let eventInfo = '';
            if ((u.status === 3 || u.status === 4) && u.event_title) {
                eventInfo = `<div class="rd-person-event">响应：${escapeHtml(u.event_title)}</div>`;
            } else if (u.pending_event_id && u.pending_event_title) {
                eventInfo = `<div class="rd-person-event is-pending">待确认：${escapeHtml(u.pending_event_title)}</div>`;
            }
            const displayName = personDisplayName(u);
            const agencyLabel = String(u.agency || '').trim();
            const st = STATUS_TEXT[u.status] || '未知';

            return `
                <div class="rd-person${u.status === 5 ? ' is-emergency' : ''}">
                    <div class="rd-person-main">
                        <div class="rd-person-name">${escapeHtml(displayName)}</div>
                        ${agencyLabel ? `<div class="rd-person-meta">${escapeHtml(agencyLabel)}</div>` : ''}
                        ${eventInfo}
                    </div>
                    <span class="rd-status ${statusClass(u.status)}">${escapeHtml(st)}</span>
                </div>
            `;
        }).join('');
    }

    const eventsListEl = document.getElementById('admin-events-list');
    if (eventsListEl) {
        if (activeEvents.length === 0) {
            eventsListEl.innerHTML = '<div class="rd-empty">没有进行中的事件。</div>';
        } else {
            const sortedActive = [...activeEvents].sort((a, b) => Number(a.priority || 9) - Number(b.priority || 9));
            eventsListEl.innerHTML = sortedActive.map((ev) => {
                const reportType = parseReportTypeFromDescription(ev.description || '');
                return `
                    <div class="rd-event is-p${Number(ev.priority) === 1 ? 1 : (Number(ev.priority) === 2 ? 2 : 3)}" data-open-event="${ev.id}" title="查看详情" role="button" tabindex="0">
                        <div class="rd-event-title">${escapeHtml(ev.title)}</div>
                        <div class="rd-event-time">${formatDate(ev.created_at)}</div>
                        <div class="rd-event-badges">${priorityBadgeHtml(ev.priority)}${reportTypeBadgeHtml(reportType)}</div>
                        <div class="rd-event-desc">${escapeHtml(ev.description || '没有填写描述')}</div>
                    </div>
                `;
            }).join('');
        }
    }

    const completedListEl = document.getElementById('admin-completed-events-list');
    if (completedListEl) {
        if (completedEvents.length === 0) {
            completedListEl.innerHTML = '<div class="rd-empty">还没有已完成的事件。</div>';
        } else {
            completedListEl.innerHTML = completedEvents.map((ev) => `
                <div class="rd-event is-done" data-open-event="${ev.id}" title="查看详情" role="button" tabindex="0">
                    <div class="rd-event-title">${escapeHtml(ev.title)}</div>
                    <div class="rd-event-time">完成 ${formatClockTime(ev.completed_at)}</div>
                </div>
            `).join('');
        }
    }
}

document.addEventListener('click', function (e) {
    const target = e.target;
    if (!target || !target.closest) return;
    const card = target.closest('[data-open-event]');
    if (card) openEventDetail(Number(card.getAttribute('data-open-event')));
});

document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target && e.target.closest ? e.target.closest('[data-open-event]') : null;
    if (!card) return;
    e.preventDefault();
    openEventDetail(Number(card.getAttribute('data-open-event')));
});
