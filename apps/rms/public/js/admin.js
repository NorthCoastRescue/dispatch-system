let currentUser = null;
let currentPermissions = [];
function hasPerm(perm) { return currentPermissions.indexOf(perm) !== -1; }
let socket = null;
let allEvents = [];
// 已出现过的事件 ID，用于在错过 public_report_alert 时补弹提示
let seenEventIds = null;
// 本机刚发布的事件 ID：不再给自己弹提醒
const selfCreatedEventIds = new Set();
/** 正在提交的调度事件：用于在 ack 返回前抑制“新上报”弹窗（服务端 data_updated 可能先到） */
let pendingOwnEventCreate = null;
let allUsers = [];
let allPersonnel = [];
let personnelSearch = '';
let personnelRefreshTimer = null;
let personnelStatusFilter = '';
let agencyListFromSettings = [];
let latestDashboardUsers = [];
let latestDashboardEvents = [];
// 事件列表筛选 / 排序 / 选中上下文（持久化到 localStorage，不含敏感数据）
let eventSearch = '';
let activeEventSearch = '';
let eventPriorityFilter = '';
let eventTypeFilter = '';
let eventSort = 'priority';
let selectedEventId = null;
let menuEventId = null;
const EVENT_FILTER_KEY = 'rms_dispatch_event_filters_v1';
const SELECTED_EVENT_KEY = 'rms_dispatch_selected_event_v1';
let slaDashboardReady = false;
// 本次指挥官（调度台设置；新事件与事件完成只通知指挥官）
let commanderProfiles = [];
let commanderIds = new Set();
const ROLE_TEXT = { superadmin: '超级管理员', admin: '管理员', leader: '分区管理员', dispatcher: '调度员', member: '队员', user: '队员' };
/** 优先展示权限系统角色；账号列表无 roles 字段时回退旧角色字段 */
function accountRoleText(u) {
    if (!u) return '';
    if (Array.isArray(u.roles)) {
        const active = u.roles.filter((r) => r.status === 'active' && !r.expired);
        const names = active.map((r) => r.name).join(' / ');
        if (u.role === 'superadmin') return names ? ('超级管理员 / ' + names) : '超级管理员';
        if (names) return names;
        if (u.roles.length) {
            return u.roles.map((r) => r.name + (r.status !== 'active' ? '（停用）' : '（已过期）')).join(' / ');
        }
        return '未分配角色';
    }
    return ROLE_TEXT[u.role] || u.role || '队员';
}
const EVENT_SOURCE_LABEL = { qr: '二维码上报', public: '外部上报', dispatch: '调度中心', device: '设备报警' };
// 单位派遣：可派遣单位缓存 + 成员状态文案（与服务端 eventUnits 保持一致）
let dispatchUnitOptions = null;
let dispatchMemberOptions = null;
const MEMBER_STATUS_TEXT = { offered: '已派遣', accepted: '已响应', en_route: '已出发', arrived: '已到场', cancelled: '已移除' };
const UNIT_STATUS_TEXT = { dispatched: '已派遣', responded: '已响应', en_route: '已出发', arrived: '已到场' };

/** 统一反馈出口：成功/失败提示走全局 Toast（同一事件只出一条） */
function dcToast(message, isError) {
    if (!window.Feed) { console.warn(message); return; }
    window.Feed.toast(message, { type: isError ? 'error' : 'success' });
}

/** 校验/前置条件提示：不弹模态，按警告级别提示，避免中断调度操作 */
function dcAlert(message, type) {
    if (!window.Feed) { console.warn(message); return; }
    window.Feed.toast(message, { type: type || 'warning' });
}

/** 写入调度台「实时动态」卡片（失败不影响主流程） */
function dcActivity(kind, text) {
    if (!text) return;
    if (window.DispatchConsole && typeof window.DispatchConsole.pushActivity === 'function') {
        window.DispatchConsole.pushActivity(kind, text);
    }
}

function eventSourceLabel(ev) {
    if (ev && EVENT_SOURCE_LABEL[ev.source]) return EVENT_SOURCE_LABEL[ev.source];
    return parseReportTypeFromDescription(ev && ev.description) ? '外部上报' : '调度中心';
}

function eventLocationText(ev) {
    if (!ev) return '';
    if (ev.location_label) return ev.location_label;
    const loc = ev.location || {};
    if (loc.label) return loc.label;
    if (ev.location_type === 'indoor' || loc.type === 'indoor') {
        return [ev.building_id || loc.building_id, ev.floor_id || loc.floor_id].filter(Boolean).join(' ') || '室内';
    }
    return '';
}

/** 事件是否已写入任何可用于地图定位的位置 */
function eventHasLocation(ev) {
    if (!ev) return false;
    const loc = ev.location || {};
    return !!(
        ev.location_label || ev.location_type || ev.latitude != null || ev.building_id
        || loc.label || loc.type || loc.latitude != null || loc.building_id
    );
}

/** 历史无位置事件在列表中明确标注「未定位」 */
function locationStateBadgeHtml(ev) {
    if (eventHasLocation(ev)) return '';
    return '<span class="dc-priority dc-priority-unlocated" title="该事件没有写入地图位置，无法在地图上定位">未定位</span>';
}

function eventMetaLine(ev) {
    const parts = [];
    if (ev.event_no) parts.push(ev.event_no);
    parts.push(eventSourceLabel(ev));
    const space = (ev.location_type || (ev.location && ev.location.type)) === 'indoor'
        ? '室内'
        : ((ev.location_type || (ev.location && ev.location.type)) === 'outdoor' ? '室外' : '');
    if (space) parts.push(space);
    const locText = eventLocationText(ev);
    if (locText) parts.push(locText);
    parts.push(ev.business_status || (ev.status === '已完成' ? '已结束' : '进行中'));
    return parts.join(' ');
}

function eventMetaHtml(ev) {
    const loc = ev.location || {};
    const rows = [
        ['事件编号', ev.event_no || '—'],
        ['上报时间', formatDate(ev.reported_at || ev.created_at)],
        ['事件来源', ev.source || eventSourceLabel(ev)],
        ['事件类型', ev.report_type || '—'],
        ['空间位置', loc.label
            ? ((loc.type === 'indoor' ? '室内 ' : '室外 ') + loc.label)
            : (ev.location_label || '未定位（历史事件无坐标）')]
    ];
    if (ev.completed_at) rows.push(['完成时间', formatDate(ev.completed_at)]);
    if (ev.duplicate_of_event_id) rows.push(['重复关联', '已关联事件 #' + ev.duplicate_of_event_id]);
    return `<dl class="ed-meta">` +
        rows.map((row) => `<div><dt>${escapeHtml(row[0])}</dt>` +
            `<dd>${escapeHtml(String(row[1]))}</dd></div>`).join('') +
        `</dl>`;
}

/** 事件正文信息（地点 / 联系方式 / 详细情况 / 备注），与顶部元信息合并为一张卡片 */
function eventFactsHtml(ev, remarkText) {
    const rows = [
        ['事件地点', escapeHtml(ev.title || '未填写')],
        ['联系人 / 联系方式', ev.contact ? telLinkHtml(ev.contact, 'dc-phone-link') : '未填写'],
        ['详细情况', `<span class="ed-pre">${escapeHtml(ev.details || '无')}</span>`],
        ['备注', `<span class="ed-pre">${escapeHtml(remarkText || '无')}</span>`]
    ];
    return `<dl class="ed-facts">` +
        rows.map((row) => `<div><dt>${row[0]}</dt><dd>${row[1]}</dd></div>`).join('') +
        `</dl>`;
}

function eventDrawerActions(ev) {
    const completed = ev.status === '已完成';
    return `<div class="ed-actions">
        ${!completed
            ? `<button type="button" data-batch-assign="${Number(ev.id)}" class="work-button primary small">派发人员</button>`
            : ''}
        ${!completed
            ? `<button type="button" data-complete-event="${Number(ev.id)}" class="work-button small">标记完成</button>`
            : `<button type="button" data-reopen-event="${Number(ev.id)}" class="work-button small">重新打开</button>`}
        <button type="button" data-scroll-timeline="1" class="work-button link small">时间线</button>
    </div>`;
}

document.addEventListener('DOMContentLoaded', async () => {
    loadSlaAckState();
    loadEventFilterState();
    loadSelectedEvent();
    bindEventFilterControls();
    const res = await fetch('/api/me');
    const data = await res.json();
    if (!data.success || (data.permissions || []).indexOf('dispatch.view') === -1) {
        window.location.href = '/login.php?redirect=' + encodeURIComponent('/rms/dispatch.html');
        return;
    }
    currentUser = data.user;
    currentPermissions = data.permissions || [];
    window.RmsPermissions = currentPermissions.slice();
    window.RmsCan = function (perm) { return currentPermissions.indexOf(perm) !== -1; };
    fixCallMessageSpans();

    // 二维码管理入口：仅对具备地图管理权限的账号显示；页面与接口仍由服务端校验
    const qrManageLink = document.getElementById('btn-open-qr-manage');
    if (qrManageLink && (data.permissions || []).indexOf('rtls.map.manage') !== -1) {
        qrManageLink.classList.remove('hidden');
    }
    const rtlsConfigLink = document.getElementById('btn-open-rtls-config');
    if (rtlsConfigLink && (data.permissions || []).indexOf('rtls.map.manage') !== -1) {
        rtlsConfigLink.classList.remove('hidden');
    }
    // 人员档案管理入口：仅对具备人员查看权限的账号显示（服务端 /admin_edit.php 仍会校验）
    const peopleLink = document.getElementById('btn-open-people');
    if (peopleLink && (data.permissions || []).indexOf('org.people.view') !== -1) {
        peopleLink.classList.remove('hidden');
    }
    // 导出本场汇总：需要独立的调度记录导出权限；生成前仍由服务端再次校验
    const exportSummaryBtn = document.getElementById('btn-export-activity-summary');
    if (exportSummaryBtn && (data.permissions || []).indexOf('dispatch.record.export') !== -1) {
        exportSummaryBtn.classList.remove('hidden');
    }

    initHeader(currentUser);
    await loadDashSettings();

    socket = io(window.Platform ? window.Platform.ioOptions() : { path: '/rms/socket.io' });
    initEmergencyListener(socket);
    // 铃铛接服务端通知：新事件已有卡片与提示音，其余类型才弹 Toast
    if (window.Feed && typeof window.Feed.bindSocket === 'function') {
        window.Feed.bindSocket(socket, { suppressKinds: ['event'] });
    }

    socket.on('data_updated', applyDataUpdate);
    socket.on('activity_updated', (items) => mergeServerActivity(items));
    socket.on('public_report_alert', (payload) => {
        showNewEventNotice(payload);
    });
    // 其他终端/调度员发布新事件时，本机只做轻量提醒，不弹阻断式窗口
    socket.on('event_alert', (payload) => {
        if (!payload || payload.id == null) return;
        if (selfCreatedEventIds.has(Number(payload.id))) return;
        showNewEventNotice(payload);
    });
    // 断线/被代理拦截时用 HTTP 兜底，保证新上报仍会出现在列表里
    // 连接状态只在顶部「数据连接」显示，不再写入通知中心或弹 Toast
    socket.on('connect', () => {
        setDispatchConnection('online', '实时连接');
    });
    socket.on('connect_error', (err) => {
        console.warn('调度台实时连接失败，改为轮询：', err && err.message ? err.message : err);
        setDispatchConnection('polling', '定时刷新');
        loadOverview();
    });
    socket.on('disconnect', () => {
        setDispatchConnection('polling', '定时刷新');
        setTimeout(loadOverview, 1000);
    });

    // 首屏不等 socket：先拉一次总览，避免连接慢或失败时列表空白
    loadOverview();
    loadPersonnel();
    bindPersonnelSearch();

    // 从呼叫详情页跳转过来时直接打开该呼叫并定位
    const deepEventId = Number(new URLSearchParams(location.search).get('event')) || 0;
    if (deepEventId) setTimeout(() => { openEventDetail(deepEventId); }, 800);

    bindAdminActions();
    bindPersonnelStatusFilter();
    setInterval(() => {
        loadDashSettings();
        loadPersonnel();
        evaluateSlaAlerts();
        // 刷新呼叫行的 SLA 已等待时长（html 未变化时不会重建列表）
        if (latestDashboardEvents.some((ev) => ev.status === '未完成')) {
            renderDashboard(latestDashboardUsers, latestDashboardEvents);
        }
    }, 15000);
    // 实时连接不可用、或 20 秒没收到推送时，每 10 秒轮询一次兜底
    setInterval(() => {
        const down = !socket || !socket.connected;
        const stale = Date.now() - lastDataAt > 20000;
        if (down || stale) loadOverview();
    }, 10000);
});

let lastDataAt = 0;
const pageLoadAt = Date.now();

/** 统一处理 socket 推送与 HTTP 轮询数据，避免两条链路逻辑不一致 */
function applyDataUpdate(payload) {
    if (!payload) return;
    // 实时动态：服务端按权限下发，按 id 合并去重
    if (payload.activity) mergeServerActivity(payload.activity);
    const incoming = Array.isArray(payload.events) ? payload.events : [];
    const prevIds = seenEventIds;
    // 识别新上报：socket 正常时按增量判断；首包（刚打开/刚重连）只对页面打开后产生的事件弹窗
    const freshReports = incoming.filter((ev) => {
        const id = Number(ev.id);
        if (prevIds && prevIds.has(id)) return false;
        if (selfCreatedEventIds.has(id)) return false;
        const source = String(ev.source || '').toLowerCase();
        if (source !== 'qr' && source !== 'public' && source !== 'dispatch') return false;
        // 本机提交的调度事件：ack 可能晚于 data_updated，先按标题+联系方式识别，避免自己弹“新上报”遮挡地图
        if (pendingOwnEventCreate
            && Date.now() - pendingOwnEventCreate.at < 30000
            && source === 'dispatch'
            && String(ev.title || '') === pendingOwnEventCreate.title
            && String(ev.description || '').indexOf(pendingOwnEventCreate.contact) !== -1) {
            selfCreatedEventIds.add(id);
            return false;
        }
        if (!prevIds) {
            // 首包（刚打开/刚重连）不弹提醒：历史事件已在列表中，避免打开页面即被打断
            return false;
        }
        return true;
    });
    if (freshReports.length) {
        const latest = freshReports.reduce((a, b) => (Number(a.id) > Number(b.id) ? a : b));
        showNewEventNotice({
            id: latest.id,
            title: latest.title,
            description: latest.description || '',
            report_type: latest.report_type || parseReportTypeFromDescription(latest.description || ''),
            priority: latest.priority,
            location_label: eventLocationText(latest),
            contact: '',
            details: ''
        });
    }
    seenEventIds = new Set(incoming.map((ev) => Number(ev.id)));
    allUsers = payload.users || [];
    allEvents = incoming;
    // 事件完结后立即从地图移除标点，并清掉“查看地图”留下的定位高亮
    if (window.DispatchMap && typeof window.DispatchMap.syncActiveEvents === 'function') {
        window.DispatchMap.syncActiveEvents(
            incoming.filter((ev) => ev.status !== '已完成').map((ev) => Number(ev.id))
        );
    }
    slaDashboardReady = true;
    // 过滤目标失效（事件已完成 / 人员已不可见）时自动清除
    if (overviewFilter) {
        if (overviewFilter.type === 'event'
            && !incoming.some((ev) => ev.status === '未完成' && Number(ev.id) === Number(overviewFilter.id))) {
            overviewFilter = null;
        } else if (overviewFilter.type === 'person' && overviewFilter.userId
            && !allUsers.some((u) => Number(u.id) === Number(overviewFilter.userId))) {
            overviewFilter = null;
        }
    }
    renderDashboard(allUsers, incoming);
    renderOverviewFilterBar();
    applyActivityFilter();
    commanderProfiles = Array.isArray(payload.commanders) ? payload.commanders : [];
    commanderIds = new Set(commanderProfiles.map((c) => Number(c.id)));
    renderCommanderSummary();
    const cmdModalEl = document.getElementById('modal-commanders');
    if (cmdModalEl && !cmdModalEl.classList.contains('hidden')) renderCommanderPickList();
    if (openEventDetailId && !eventDrawerUnlocked) refreshOpenEventDrawer();
    stopSlaIfArrivedOnScene();
    evaluateSlaAlerts();
    const bcModal = document.getElementById('modal-broadcast');
    if (bcModal && !bcModal.classList.contains('hidden')) {
        renderBroadcastScopeChips();
        syncBroadcastUserPickVisibility();
        updateBroadcastPreview();
    }
    lastDataAt = Date.now();
    // 人员档案与设备状态单独拉取（不随事件广播下发，避免越权与载荷膨胀）
    schedulePersonnelRefresh();
}

/* ---------------- 总览过滤：按呼叫 / 按人员 ---------------- */

/** null | { type:'event'|'person', id, personnelId?, userId?, label } */
let overviewFilter = null;

/** 当前视图下的过滤是否生效（只在总览视图提示过滤条） */
function currentViewName() {
    return (window.DispatchConsole && typeof window.DispatchConsole.getView === 'function')
        ? window.DispatchConsole.getView() : '';
}

function personEventIds(userId) {
    const uid = Number(userId) || 0;
    const ids = [];
    if (!uid) return ids;
    const u = (allUsers || []).find((x) => Number(x.id) === uid);
    if (u && u.current_event_id) ids.push(Number(u.current_event_id));
    if (u && u.pending_event_id) ids.push(Number(u.pending_event_id));
    return ids;
}

/** 进行中呼叫：按事件过滤只留该事件；按人员过滤只留该人员当前/待确认事件 */
function filterActiveEventList(list) {
    if (!overviewFilter) return list;
    if (overviewFilter.type === 'event') {
        return list.filter((ev) => Number(ev.id) === Number(overviewFilter.id));
    }
    const related = new Set(personEventIds(overviewFilter.userId));
    return list.filter((ev) => related.has(Number(ev.id)));
}

/** 人员列表：按事件过滤只留该事件的指派人员；按人员过滤不过滤人员（方便继续处置其他人） */
function filterPersonnelRowsForOverview(rows) {
    if (!overviewFilter) return rows;
    if (overviewFilter.type === 'event') {
        const eid = Number(overviewFilter.id);
        return rows.filter((r) => r.account
            && (Number(r.account.current_event_id) === eid || Number(r.account.pending_event_id) === eid));
    }
    return rows;
}

/** 实时动态联动：事件看该事件；人员看本人 + 本人事件的生命周期动态 */
function applyActivityFilter() {
    if (!window.DispatchConsole || typeof window.DispatchConsole.setActivityFilter !== 'function') return;
    if (!overviewFilter) {
        window.DispatchConsole.setActivityFilter(null);
        return;
    }
    if (overviewFilter.type === 'event') {
        window.DispatchConsole.setActivityFilter({ eventId: Number(overviewFilter.id) });
        return;
    }
    window.DispatchConsole.setActivityFilter({
        userId: Number(overviewFilter.userId) || 0,
        eventIds: personEventIds(overviewFilter.userId)
    });
}

function renderOverviewFilterBar() {
    const bar = document.getElementById('dc-filter-bar');
    if (!bar) return;
    if (!overviewFilter) {
        bar.hidden = true;
        return;
    }
    const labelEl = document.getElementById('dc-filter-label');
    if (labelEl) labelEl.textContent = overviewFilter.label || '已过滤';
    bar.hidden = false;
}

/** 设置/切换/取消过滤：再次点击同一卡片即取消；离开事件定位时把地图恢复到跳转前的位置 */
function setOverviewFilter(next) {
    const prev = overviewFilter;
    const same = !!(next && prev
        && prev.type === next.type
        && Number(prev.id) === Number(next.id));
    overviewFilter = same ? null : (next || null);
    renderOverviewFilterBar();
    renderDashboard(latestDashboardUsers, latestDashboardEvents);
    applyActivityFilter();
    const wasEvent = !!(prev && prev.type === 'event');
    const nowEvent = !!(overviewFilter && overviewFilter.type === 'event');
    if (wasEvent && !nowEvent && window.DispatchMap
        && typeof window.DispatchMap.restoreUserView === 'function') {
        try { window.DispatchMap.restoreUserView(); } catch (_) { /* 地图未就绪时忽略 */ }
    }
}

function clearOverviewFilter() {
    if (!overviewFilter) return;
    setOverviewFilter(null);
}

function mergeServerActivity(items) {
    if (!window.DispatchConsole || typeof window.DispatchConsole.mergeActivity !== 'function') return;
    window.DispatchConsole.mergeActivity(items);
}

function setDispatchConnection(state, label) {
    const connection = document.getElementById('rg-connection');
    if (!connection) return;
    connection.dataset.state = state;
    connection.textContent = label;
}

async function loadOverview() {
    try {
        const res = await fetch('/api/overview', { credentials: 'same-origin', cache: 'no-store' });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.message || '调度数据加载失败');
        applyDataUpdate(data);
        if (!socket || !socket.connected) setDispatchConnection('polling', '定时刷新');
    } catch (err) {
        if (!socket || !socket.connected) setDispatchConnection('polling', '数据连接中断');
        for (const id of ['admin-events-list', 'admin-completed-events-list']) {
            const status = document.querySelector('#' + id + ' [data-call-loading]');
            if (status) status.textContent = '呼叫加载失败，正在重试。';
        }
        console.warn('轮询调度总览失败：', err && err.message ? err.message : err);
    }
}

let openEventDetailId = null;
let eventDrawerUnlocked = false;
let lastEventDrawerData = null;
let mapReturnEventId = null;

/** 查看地图后保留返回事件详情的入口 */
function showMapReturnChip(title) {
    const chip = document.getElementById('dc-return-event');
    const label = document.getElementById('dc-return-event-label');
    if (!chip || !label) return;
    const text = String(title || '').trim();
    label.textContent = text ? ('返回详情 ' + (text.length > 18 ? text.slice(0, 18) + '…' : text)) : '返回事件详情';
    chip.classList.remove('hidden');
}

function hideMapReturnChip() {
    const chip = document.getElementById('dc-return-event');
    if (chip) chip.classList.add('hidden');
    mapReturnEventId = null;
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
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

function normalizeEventDrawerFields(ev) {
    const contact = (ev.contact && ev.contact !== '未填写') ? String(ev.contact) : '';
    const details = (ev.details && ev.details !== '无') ? String(ev.details) : '';
    return {
        title: String(ev.title || '').trim(),
        contact: contact.trim(),
        details: details.trim(),
        remark: String(ev.remark != null ? ev.remark : '').trim(),
        priority: String(Number(ev.priority) || 3)
    };
}

function getEventDrawerFormValues() {
    const titleEl = document.getElementById('ed-edit-title');
    const contactEl = document.getElementById('ed-edit-contact');
    const detailsEl = document.getElementById('ed-edit-details');
    const priorityEl = document.getElementById('ed-edit-priority');
    const remarkEl = document.getElementById('ed-edit-remark');
    if (!titleEl || !contactEl || !detailsEl || !priorityEl) return null;
    return {
        title: titleEl.value.trim(),
        contact: contactEl.value.trim(),
        details: detailsEl.value.trim(),
        remark: remarkEl ? remarkEl.value.trim() : '',
        priority: String(parseInt(priorityEl.value, 10) || 3)
    };
}

function isEventDrawerDirty() {
    if (!eventDrawerUnlocked || !lastEventDrawerData || !lastEventDrawerData.event) return false;
    const cur = getEventDrawerFormValues();
    if (!cur) return false;
    const base = normalizeEventDrawerFields(lastEventDrawerData.event);
    return cur.title !== base.title
        || cur.contact !== base.contact
        || cur.details !== base.details
        || cur.remark !== base.remark
        || cur.priority !== base.priority;
}

function updateEventDrawerSaveVisibility() {
    const btn = document.getElementById('btn-save-event-drawer');
    if (!btn) return;
    btn.classList.toggle('hidden', !isEventDrawerDirty());
}

function syncEventDrawerLockButton(canEdit) {
    const btn = document.getElementById('btn-toggle-event-lock');
    if (!btn) return;
    if (!canEdit) {
        btn.classList.add('hidden');
        btn.onclick = null;
        return;
    }
    btn.classList.remove('hidden');
    btn.textContent = eventDrawerUnlocked ? '锁定' : '解锁';
    btn.onclick = () => toggleEventDrawerLock();
}

async function toggleEventDrawerLock() {
    if (!lastEventDrawerData || !lastEventDrawerData.event) return;
    if (lastEventDrawerData.event.status !== '未完成') return;
    if (eventDrawerUnlocked) {
        if (isEventDrawerDirty()) {
            const ok = await UI.confirm({
                title: '锁定详情',
                message: '有未保存的修改，锁定将丢弃这些修改。确定锁定？',
                confirmText: '锁定',
                danger: true
            });
            if (!ok) return;
        }
        eventDrawerUnlocked = false;
    } else {
        eventDrawerUnlocked = true;
    }
    renderEventDrawer(lastEventDrawerData);
}

function bindEventDrawerDirtyWatch() {
    ['ed-edit-title', 'ed-edit-contact', 'ed-edit-details', 'ed-edit-remark', 'ed-edit-priority'].forEach((id) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', updateEventDrawerSaveVisibility);
        el.addEventListener('change', updateEventDrawerSaveVisibility);
    });
    const contactEl = document.getElementById('ed-edit-contact');
    if (contactEl) {
        contactEl.addEventListener('input', updateEventDrawerContactTel);
        contactEl.addEventListener('change', updateEventDrawerContactTel);
    }
    updateEventDrawerSaveVisibility();
}

/** 编辑态下「联系方式」输入框同步一个可点击拨打的链接 */
function updateEventDrawerContactTel() {
    const input = document.getElementById('ed-edit-contact');
    const box = document.getElementById('ed-edit-contact-tel');
    if (!input || !box) return;
    box.innerHTML = extractDialableNumber(input.value) ? telLinkHtml(input.value, 'dc-phone-link') : '';
}

function closeEventDrawer() {
    openEventDetailId = null;
    eventDrawerUnlocked = false;
    lastEventDrawerData = null;
    hideMapReturnChip();
    syncEventDrawerLockButton(false);
    const drawer = document.getElementById('drawer-event-detail');
    if (drawer) {
        drawer.classList.add('hidden');
        drawer.setAttribute('aria-hidden', 'true');
    }
    // 关闭详情即结束临时视图：恢复到用户主动浏览时的地图位置（P1-10）
    if (window.DispatchMap && typeof window.DispatchMap.restoreUserView === 'function') {
        try { window.DispatchMap.restoreUserView(); } catch (_) { /* 地图未就绪时忽略 */ }
    }
}

async function openEventDetail(eventId, options) {
    const id = parseInt(eventId, 10);
    if (!id) return;
    const opts = options || {};
    hideMapReturnChip();
    openEventDetailId = id;
    persistSelectedEvent(id);
    eventDrawerUnlocked = false;
    const drawer = document.getElementById('drawer-event-detail');
    const body = document.getElementById('ed-body');
    const titleEl = document.getElementById('ed-title');
    if (!drawer || !body) return;
    drawer.classList.remove('hidden');
    drawer.setAttribute('aria-hidden', 'false');
    if (titleEl) titleEl.textContent = '加载中…';
    body.innerHTML = '<div class="ed-state">正在加载…</div>';
    syncEventDrawerLockButton(false);
    await refreshOpenEventDrawer();
    // 「看详情」与「看位置」合并：详情打开后自动定位；返回详情时不再重复定位
    if (opts.focus !== false && lastEventDrawerData && lastEventDrawerData.event && window.DispatchMap
        && typeof window.DispatchMap.focusEvent === 'function') {
        const ev = eventForMapFromDetail(lastEventDrawerData.event);
        if (ev.location_type || ev.latitude != null || ev.building_id) {
            try {
                await window.DispatchMap.focusEvent(ev, { avoidDrawer: true });
            } catch (_) { /* 地图定位失败不阻断详情查看 */ }
        }
    }
}

function eventForMapFromDetail(ev) {
    const loc = (ev && ev.location) || {};
    return {
        id: ev.id,
        event_no: ev.event_no,
        title: ev.title,
        report_type: ev.report_type,
        priority: ev.priority,
        reported_at: ev.reported_at,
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
            body.innerHTML = `<div class="ed-state is-error">事件详情加载失败（HTTP ${res.status}，返回非 JSON）<br><span class="ed-state-sub">${escapeHtml(String(raw).slice(0, 180))}</span></div>`;
            if (titleEl) titleEl.textContent = '读取失败';
            syncEventDrawerLockButton(false);
            return;
        }
        if (!data || !data.success || !data.event) {
            body.innerHTML = `<div class="ed-state is-warn">${escapeHtml((data && data.message) || ('读取失败 HTTP ' + res.status))}</div>`;
            syncEventDrawerLockButton(false);
            return;
        }
        await loadDispatchUnitOptions();
        await loadDispatchMemberOptions();
        renderEventDrawer(data);
    } catch (err) {
        console.error('[event detail]', err);
        if (titleEl) titleEl.textContent = '读取失败';
        body.innerHTML = `<div class="ed-state is-error">事件详情加载失败<br><span class="ed-state-sub">${escapeHtml(err && err.message ? err.message : '')}</span></div>`;
        syncEventDrawerLockButton(false);
    }
}

const LIFECYCLE_TEXT = {
    pending: '待受理', accepted: '已受理', dispatched: '已派发', responded: '已接受',
    arrived: '已到场', handling: '处置中', completed: '已完成', closed: '已结案'
};

/** 可派遣单位：进入事件详情时按权限加载一次 */
async function loadDispatchUnitOptions() {
    if (dispatchUnitOptions) return dispatchUnitOptions;
    try {
        const res = await fetch('/api/units', { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
        const data = await res.json();
        dispatchUnitOptions = (data && data.success && Array.isArray(data.units)) ? data.units : [];
    } catch (_) {
        dispatchUnitOptions = [];
    }
    return dispatchUnitOptions;
}

/** 个人直接指派候选成员（按权限过滤，失败时为空） */
async function loadDispatchMemberOptions() {
    if (dispatchMemberOptions) return dispatchMemberOptions;
    try {
        const res = await fetch('/api/dispatch/subjects?type=member', { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
        const data = await res.json();
        dispatchMemberOptions = (data && data.success && Array.isArray(data.items)) ? data.items : [];
    } catch (_) {
        dispatchMemberOptions = [];
    }
    return dispatchMemberOptions;
}

async function unitRequest(url, method, body) {
    const res = await fetch(url, {
        method: method || 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined
    });
    return res.json().catch(() => ({}));
}

function memberStatusButtons(m) {
    const actions = [['responded', '响应'], ['en_route', '出发'], ['arrived', '到场']]
        .filter(([value]) => m.status !== (value === 'responded' ? 'accepted' : value))
        .map(([value, label]) => `<button type="button" class="ed-mini" data-member-status="${value}" data-assignment="${m.id}">${label}</button>`)
        .join('');
    return `<span class="ed-row-state">${escapeHtml(MEMBER_STATUS_TEXT[m.status] || m.status)}</span>` +
        `<span class="ed-mini-group">${actions}` +
        `<button type="button" class="ed-mini is-danger" data-member-remove="${m.id}">移除</button></span>`;
}

function renderUnitsSection(data) {
    const canEdit = data && data.event && data.event.status === '未完成';
    const units = (data && data.units) || [];
    const responders = (data && data.responders) || [];
    const options = (dispatchUnitOptions || []).map((u) =>
        `<option value="${u.id}">${escapeHtml(u.name)}</option>`).join('');
    const dispatchBar = canEdit
        ? `<div class="ed-inline">
             <select id="ed-unit-select" class="work-field">
                ${options || '<option value="">没有可派遣的单位</option>'}
             </select>
             <button type="button" id="btn-unit-dispatch" class="work-button primary"${options ? '' : ' disabled'}>派遣单位</button>
           </div>`
        : '';
    const memberOptions = (dispatchMemberOptions || []).map((m) =>
        `<option value="${m.id}">${escapeHtml(m.label || ('成员 #' + m.id))}</option>`).join('');
    const memberBar = canEdit
        ? `<div class="ed-inline">
             <select id="ed-member-select" class="work-field">
                ${memberOptions || '<option value="">没有可指派的成员</option>'}
             </select>
             <button type="button" id="btn-member-assign" class="work-button"${memberOptions ? '' : ' disabled'}>直接指派</button>
           </div>`
        : '';
    const unitHtml = units.length ? units.map((u) => {
        const released = !!u.released_at;
        const statusButtons = (!released && canEdit)
            ? Object.keys(UNIT_STATUS_TEXT).map((k) =>
                `<button type="button" class="ed-mini" data-unit-status="${k}" data-unit="${u.id}">${UNIT_STATUS_TEXT[k]}</button>`).join('')
            : '';
        const memberHtml = (u.members || []).map((m) => `
            <div class="ed-row">
                <div class="ed-row-main">${escapeHtml(m.name || '成员 #' + m.id)}</div>
                <div class="ed-row-side">${canEdit && !released ? memberStatusButtons(m) : `<span class="ed-row-state">${escapeHtml(MEMBER_STATUS_TEXT[m.status] || m.status)}</span>`}</div>
            </div>`).join('') || '<div class="ed-none">该单位还没有成员</div>';
        return `<div class="ed-unit${released ? ' is-released' : ''}">
            <div class="ed-unit-head">
                <strong>${escapeHtml(u.agency_name)}</strong>
                <span class="ed-unit-state">${released ? '已撤销' : escapeHtml(UNIT_STATUS_TEXT[u.status] || u.status)}</span>
            </div>
            <div class="ed-unit-sub">${escapeHtml(u.dispatched_by || '')} ${escapeHtml(formatDate(u.dispatched_at) || '')}${released ? '，' + escapeHtml(u.release_reason || '') : ''}</div>
            ${statusButtons ? `<div class="ed-mini-group">${statusButtons}${canEdit ? `<button type="button" class="ed-mini is-danger" data-unit-release="${u.id}">撤销派遣</button>` : ''}</div>` : ''}
            <div class="ed-unit-members">${memberHtml}</div>
        </div>`;
    }).join('') : '<div class="ed-none">还没有派遣单位</div>';
    const responderHtml = responders.length ? responders.map((m) => `
        <div class="ed-row">
            <div class="ed-row-main">
                <strong>${escapeHtml(m.name || '成员 #' + m.id)}</strong>
                <small>个人直接指派</small>
            </div>
            <div class="ed-row-side">${canEdit ? memberStatusButtons(m) : `<span class="ed-row-state">${escapeHtml(MEMBER_STATUS_TEXT[m.status] || m.status)}</span>`}</div>
        </div>`).join('') : '';
    return `<section id="ed-units" class="ed-section">
        <h4 class="ed-section-title">单位派遣</h4>
        ${dispatchBar}
        ${memberBar}
        <div id="ed-unit-list">${unitHtml}</div>
        ${responderHtml ? `<div class="ed-box"><div class="ed-box-label">个人直接指派</div>${responderHtml}</div>` : ''}
    </section>`;
}

/** 单位派遣/成员响应操作（事件委托，详情抽屉重新渲染后仍可用） */
document.addEventListener('click', async (ev) => {
    const dispatchBtn = ev.target.closest('#btn-unit-dispatch');
    const memberAssignBtn = ev.target.closest('#btn-member-assign');
    const unitStatusBtn = ev.target.closest('[data-unit-status]');
    const unitReleaseBtn = ev.target.closest('[data-unit-release]');
    const memberStatusBtn = ev.target.closest('[data-member-status]');
    const memberRemoveBtn = ev.target.closest('[data-member-remove]');
    const eventId = (lastEventDrawerData && lastEventDrawerData.event) ? lastEventDrawerData.event.id : null;
    if (!eventId) return;
    try {
        if (dispatchBtn) {
            const sel = document.getElementById('ed-unit-select');
            const agencyId = parseInt(sel && sel.value, 10);
            if (!agencyId) { dcAlert('请选择要派遣的单位'); return; }
            const res = await unitRequest('/api/events/' + eventId + '/units', 'POST', { agency_id: agencyId });
            if (!res.success) { dcAlert(res.message || '单位派遣失败', 'error'); return; }
            const n = res.result && res.result.added ? res.result.added.length : 0;
            dcToast('已派遣单位，纳入 ' + n + ' 人');
            await loadOverview();
            refreshOpenEventDrawer();
            return;
        }
        if (memberAssignBtn) {
            const sel = document.getElementById('ed-member-select');
            const memberId = parseInt(sel && sel.value, 10);
            if (!memberId) { dcAlert('请选择要指派的成员'); return; }
            const res = await unitRequest('/api/events/' + eventId + '/responders', 'POST', { member_id: memberId });
            if (!res.success) { dcAlert(res.message || '直接指派失败', 'error'); return; }
            dcToast('已直接指派成员');
            await loadOverview();
            refreshOpenEventDrawer();
            return;
        }
        if (unitStatusBtn) {
            const res = await unitRequest('/api/event-units/' + unitStatusBtn.getAttribute('data-unit') + '/status', 'POST', { status: unitStatusBtn.getAttribute('data-unit-status') });
            if (!res.success) { dcAlert(res.message || '单位状态更新失败', 'error'); return; }
            refreshOpenEventDrawer();
            return;
        }
        if (unitReleaseBtn) {
            const reason = (window.UI && UI.prompt)
                ? await UI.prompt({ title: '撤销单位派遣', label: '原因', placeholder: '如：任务调整', required: true })
                : window.prompt('撤销原因');
            if (reason === null || reason === undefined) return;
            const res = await unitRequest('/api/event-units/' + unitReleaseBtn.getAttribute('data-unit-release'), 'DELETE', { reason: String(reason).trim() });
            if (!res.success) { dcAlert(res.message || '撤销单位派遣失败', 'error'); return; }
            dcToast('单位派遣已撤销，历史记录保留');
            await loadOverview();
            refreshOpenEventDrawer();
            return;
        }
        if (memberStatusBtn) {
            const res = await unitRequest('/api/event-responders/' + memberStatusBtn.getAttribute('data-assignment') + '/status', 'POST', { status: memberStatusBtn.getAttribute('data-member-status') });
            if (!res.success) { dcAlert(res.message || '成员状态更新失败', 'error'); return; }
            refreshOpenEventDrawer();
            return;
        }
        if (memberRemoveBtn) {
            const reason = (window.UI && UI.prompt)
                ? await UI.prompt({ title: '移除成员', label: '原因（选填）', placeholder: '如：另行指派' })
                : window.prompt('移除原因（选填）');
            if (reason === null || reason === undefined) return;
            const res = await unitRequest('/api/event-responders/' + memberRemoveBtn.getAttribute('data-member-remove'), 'DELETE', { reason: String(reason).trim() });
            if (!res.success) { dcAlert(res.message || '移除成员失败', 'error'); return; }
            dcToast('成员已移出本次事件，历史记录保留');
            await loadOverview();
            refreshOpenEventDrawer();
        }
    } catch (err) {
        dcAlert('操作失败：' + (err && err.message ? err.message : '网络错误'), 'error');
    }
});

function renderEventDrawer(data) {
    const ev = data.event;
    lastEventDrawerData = data;
    const titleEl = document.getElementById('ed-title');
    const body = document.getElementById('ed-body');
    if (titleEl) titleEl.textContent = ev.title || ('事件 #' + ev.id);

    const priorityLevel = Number(ev.priority) === 1 ? 1 : (Number(ev.priority) === 2 ? 2 : 3);
    const priorityBadge = `<span class="dc-tag is-p${priorityLevel}">${['高', '中', '低'][priorityLevel - 1]}优先级</span>`;
    const statusBadge = `<span class="dc-tag ${ev.status === '已完成' ? 'is-done' : 'is-live'}">${escapeHtml(ev.business_status || LIFECYCLE_TEXT[ev.lifecycle] || (ev.status === '已完成' ? '已结束' : '进行中'))}</span>`;

    const personnel = data.personnel || [];
    const personnelHtml = personnel.length
        ? personnel.map((p) => {
            const st = STATUS_TEXT[p.status] || ('状态' + p.status);
            const tag = p.is_primary_responder ? '<span class="dc-tag is-live">主指派</span>' : '';
            return `<div class="ed-row">
                <div class="ed-row-main">
                    <strong>${escapeHtml(p.display_name)} ${tag}</strong>
                    <small>${escapeHtml(p.username || '')}</small>
                </div>
                <div class="ed-row-side"><span class="ed-row-state">${escapeHtml(st)}</span></div>
            </div>`;
        }).join('')
        : '<div class="ed-none">还没有关联人员，点上方“派发人员”</div>';

    const timeline = data.timeline || [];
    const timelineHtml = timeline.length
        ? timeline.map((log) => {
            const label = ACTION_LABEL[log.action] || log.action || '操作';
            const actor = log.actor_username || (log.actor_user_id ? ('#' + log.actor_user_id) : '系统');
            const target = log.target_username ? ` → ${log.target_username}` : '';
            return `<li>
                <div class="ed-tl-head">
                    <time>${escapeHtml(formatDate(log.created_at))}</time>
                    <span class="dc-tag">${escapeHtml(label)}</span>
                </div>
                <div class="ed-tl-text">${escapeHtml(log.summary || label)}</div>
                <div class="ed-tl-actor">操作人：${escapeHtml(actor)}${escapeHtml(target)}</div>
            </li>`;
        }).join('')
        : '';

    const canEdit = ev.status === '未完成';
    if (!canEdit) eventDrawerUnlocked = false;
    const fields = normalizeEventDrawerFields(ev);
    const remarkText = fields.remark;

    let infoSection;
    if (canEdit && eventDrawerUnlocked) {
        infoSection = `<section class="ed-section">
            <div class="ed-tags">
                ${statusBadge}
                ${ev.report_type ? reportTypeBadgeHtml(ev.report_type) : ''}
                <span class="dc-tag is-p2">编辑中</span>
            </div>
            ${eventDrawerActions(ev)}
            <div class="ed-box">${eventMetaHtml(ev)}</div>
            <div class="ed-form">
                <div>
                    <label for="ed-edit-title">事件地点</label>
                    <input type="text" id="ed-edit-title" value="${escapeHtml(fields.title)}" class="work-field" placeholder="如：地点名称">
                </div>
                <div>
                    <label for="ed-edit-contact">联系方式</label>
                    <input type="text" id="ed-edit-contact" value="${escapeHtml(fields.contact)}" class="work-field" placeholder="如：13800138000">
                    <div id="ed-edit-contact-tel" class="ed-tel">${extractDialableNumber(fields.contact) ? telLinkHtml(fields.contact, 'dc-phone-link') : ''}</div>
                </div>
                <div>
                    <label for="ed-edit-details">详细情况</label>
                    <textarea id="ed-edit-details" rows="3" class="work-field" placeholder="伤情、人数、现场情况等">${escapeHtml(fields.details)}</textarea>
                </div>
                <div>
                    <label for="ed-edit-priority">优先级</label>
                    <select id="ed-edit-priority" class="work-field">
                        <option value="1"${fields.priority === '1' ? ' selected' : ''}>高优先级</option>
                        <option value="2"${fields.priority === '2' ? ' selected' : ''}>中优先级</option>
                        <option value="3"${fields.priority !== '1' && fields.priority !== '2' ? ' selected' : ''}>低优先级</option>
                    </select>
                </div>
                <div>
                    <label for="ed-edit-remark">备注</label>
                    <textarea id="ed-edit-remark" rows="2" class="work-field" placeholder="调度备注，可不填">${escapeHtml(remarkText)}</textarea>
                </div>
            </div>
            <button type="button" id="btn-save-event-drawer" data-save-event="${Number(ev.id)}" class="hidden work-button primary block">保存修改</button>
        </section>`;
    } else {
        infoSection = `<section class="ed-section">
            <div class="ed-tags">
                ${statusBadge}
                ${priorityBadge}
                ${ev.report_type ? reportTypeBadgeHtml(ev.report_type) : ''}
            </div>
            ${eventDrawerActions(ev)}
            <div class="ed-box">
                ${eventMetaHtml(ev)}
                ${eventFactsHtml(ev, remarkText)}
            </div>
        </section>`;
    }

    body.innerHTML = `
        ${infoSection}

        <section class="ed-section">
            <h4 class="ed-section-title">关联人员</h4>
            <div class="ed-box">${personnelHtml}</div>
        </section>

        ${renderUnitsSection(data)}

        <section id="ed-timeline" class="ed-section">
            <h4 class="ed-section-title">操作时间线</h4>
            ${timeline.length ? `<ol class="ed-timeline">${timelineHtml}</ol>` : '<div class="ed-none">还没有操作记录</div>'}
        </section>
    `;

    syncEventDrawerLockButton(canEdit);
    if (canEdit && eventDrawerUnlocked) bindEventDrawerDirtyWatch();
}

function saveEventFromDrawer(eventId) {
    const id = parseInt(eventId, 10);
    const cur = getEventDrawerFormValues();
    if (!id || !cur) {
        dcAlert('编辑表单未就绪，请关闭后重新打开事件详情', 'error');
        return;
    }
    if (!cur.title || !cur.contact || !cur.details) {
        dcAlert('请填写事件地点、联系方式和详细情况');
        return;
    }
    if (!isEventDrawerDirty()) return;
    if (!socket) {
        dcAlert('未连接服务器，请刷新后重试', 'error');
        return;
    }
    socket.emit('update_event', {
        eventId: id,
        title: cur.title,
        contact: cur.contact,
        details: cur.details,
        remark: cur.remark,
        priority: parseInt(cur.priority, 10) || 3
    }, (res) => {
        if (res && res.success === false) { dcToast(res.message || '保存失败', true); return; }
        eventDrawerUnlocked = false;
        dcToast('事件已保存');
        setTimeout(() => {
            if (openEventDetailId === id) refreshOpenEventDrawer();
        }, 200);
    });
}

function formatDate(dateStr) {
    if (!dateStr) return '--';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function getEventById(eventId) {
    const id = Number(eventId);
    return (allEvents || []).find((ev) => Number(ev.id) === id) || null;
}

function markSelectedEventRow(eventId) {
    const id = Number(eventId);
    document.querySelectorAll('.rg-call[data-event-row], .dc-event-row').forEach((row) => {
        row.classList.toggle('is-selected', Number(row.dataset.eventRow || row.dataset.openEvent) === id);
    });
}

function persistSelectedEvent(eventId) {
    selectedEventId = eventId == null ? null : Number(eventId);
    markSelectedEventRow(selectedEventId);
    try {
        if (selectedEventId) localStorage.setItem(SELECTED_EVENT_KEY, String(selectedEventId));
        else localStorage.removeItem(SELECTED_EVENT_KEY);
    } catch (_) { /* 隐私模式忽略 */ }
}

function loadSelectedEvent() {
    try {
        const raw = localStorage.getItem(SELECTED_EVENT_KEY);
        const id = Number(raw);
        selectedEventId = Number.isFinite(id) && id > 0 ? id : null;
    } catch (_) {
        selectedEventId = null;
    }
}

let eventMenuAnchor = null;

function closeEventActionMenu(restoreFocus = false) {
    const menu = document.getElementById('dc-event-menu');
    if (menu) menu.classList.add('hidden');
    if (eventMenuAnchor) {
        eventMenuAnchor.setAttribute('aria-expanded', 'false');
        if (restoreFocus) eventMenuAnchor.focus();
    }
    eventMenuAnchor = null;
    menuEventId = null;
}

function openEventActionMenu(eventId, anchor) {
    const id = Number(eventId);
    const ev = getEventById(id);
    const menu = document.getElementById('dc-event-menu');
    if (!ev || !menu) return;
    if (eventMenuAnchor === anchor && !menu.classList.contains('hidden')) {
        closeEventActionMenu(true);
        return;
    }
    closeEventActionMenu();
    eventMenuAnchor = anchor;
    anchor.setAttribute('aria-expanded', 'true');
    menuEventId = id;
    const completed = ev.status === '已完成';
    menu.querySelectorAll('[data-menu-action]').forEach((btn) => {
        const action = btn.getAttribute('data-menu-action');
        let visible = true;
        if (action === 'assign') visible = !completed;
        if (action === 'complete') visible = !completed;
        if (action === 'reopen') visible = completed;
        btn.hidden = !visible;
    });
    menu.classList.remove('hidden');
    if (window.innerWidth <= 900) {
        menu.classList.add('is-mobile');
        menu.style.left = '';
        menu.style.top = '';
        menu.querySelector('button:not([hidden])')?.focus();
        return;
    }
    menu.classList.remove('is-mobile');
    const rect = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
    const menuRect = menu.getBoundingClientRect();
    const left = rect ? Math.max(8, Math.min(rect.right - menuRect.width, window.innerWidth - menuRect.width - 8)) : 8;
    const top = rect ? Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - menuRect.height - 8)) : 8;
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
    menu.querySelector('button:not([hidden])')?.focus();
}

document.addEventListener('dc:view', () => closeEventActionMenu());
document.addEventListener('keydown', (event) => {
    if (!eventMenuAnchor) return;
    if (event.key === 'Escape') {
        event.preventDefault();
        closeEventActionMenu(true);
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const actions = [...document.querySelectorAll('#dc-event-menu button:not([hidden])')];
        if (!actions.length) return;
        event.preventDefault();
        const index = actions.indexOf(document.activeElement);
        const step = event.key === 'ArrowDown' ? 1 : -1;
        actions[(index + step + actions.length) % actions.length].focus();
    }
});

/** 呼叫详情独立页：与人员详情同一套「从哪来回哪去」规则 */
function eventDetailUrl(eventId) {
    const from = location.pathname + location.search;
    return '/rms/event/detail/' + encodeURIComponent(eventId) + '?from=' + encodeURIComponent(from);
}

function gotoEventDetail(eventId) {
    const id = Number(eventId);
    if (!id) { dcToast('该呼叫没有编号，无法打开详情', true); return; }
    location.href = eventDetailUrl(id);
}

function handleEventMenuAction(action) {
    const id = menuEventId;
    closeEventActionMenu();
    if (!id) return;
    if (action === 'detail') return gotoEventDetail(id);
    if (action === 'assign') return openDispatchModal(id);
    if (action === 'complete') return completeEvent(id);
    if (action === 'reopen') return reopenEvent(id);
}

function loadEventFilterState() {
    try {
        const raw = localStorage.getItem(EVENT_FILTER_KEY);
        if (!raw) return;
        const data = JSON.parse(raw);
        if (!data || typeof data !== 'object') return;
        if (typeof data.search === 'string') eventSearch = data.search;
        if (['', '1', '2', '3'].includes(String(data.priority == null ? '' : data.priority))) {
            eventPriorityFilter = String(data.priority || '');
        }
        if (['', '医疗事件求助', '安全问题求助', '其他问题求助'].includes(String(data.type == null ? '' : data.type))) {
            eventTypeFilter = String(data.type || '');
        }
        if (['priority', 'time_desc', 'time_asc'].includes(data.sort)) eventSort = data.sort;
    } catch (_) { /* 忽略损坏的本地状态 */ }
}

function saveEventFilterState() {
    try {
        localStorage.setItem(EVENT_FILTER_KEY, JSON.stringify({
            search: eventSearch,
            priority: eventPriorityFilter,
            type: eventTypeFilter,
            sort: eventSort
        }));
    } catch (_) { /* 隐私模式忽略 */ }
}

function syncEventFilterControls() {
    const searchEl = document.getElementById('event-search');
    const activeSearchEl = document.getElementById('active-event-search');
    const priorityEl = document.getElementById('event-filter-priority');
    const typeEl = document.getElementById('event-filter-type');
    const sortEl = document.getElementById('event-sort');
    if (searchEl) searchEl.value = eventSearch;
    if (activeSearchEl) activeSearchEl.value = activeEventSearch;
    if (priorityEl) priorityEl.value = eventPriorityFilter;
    if (typeEl) typeEl.value = eventTypeFilter;
    if (sortEl) sortEl.value = eventSort;
}

function bindEventFilterControls() {
    const search = document.getElementById('event-search');
    const activeSearch = document.getElementById('active-event-search');
    const priority = document.getElementById('event-filter-priority');
    const type = document.getElementById('event-filter-type');
    const sort = document.getElementById('event-sort');
    const filters = document.getElementById('event-filter-advanced');
    const toggle = document.getElementById('event-filter-toggle');
    const badge = document.getElementById('event-filter-badge');
    const reset = document.getElementById('event-filter-reset');
    if (!search || !activeSearch || !priority || !type || !sort || !filters || !toggle || !badge || !reset) return;

    function setFiltersOpen(open) {
        filters.hidden = !open;
        toggle.classList.toggle('is-active', open);
        toggle.setAttribute('aria-expanded', String(open));
    }

    function syncFilterBadge() {
        const count = Number(Boolean(eventPriorityFilter))
            + Number(Boolean(eventTypeFilter)) + Number(eventSort !== 'priority');
        badge.hidden = count === 0;
        badge.textContent = count || '';
    }

    function renderLists() {
        if (lastDataAt) renderDashboard(latestDashboardUsers, latestDashboardEvents);
    }

    syncEventFilterControls();
    syncFilterBadge();
    setFiltersOpen(false);
    toggle.addEventListener('click', () => setFiltersOpen(filters.hidden));

    search.addEventListener('input', () => {
        eventSearch = search.value;
        saveEventFilterState();
        renderLists();
    });
    activeSearch.addEventListener('input', () => {
        activeEventSearch = activeSearch.value;
        renderLists();
    });

    for (const field of [priority, type, sort]) {
        field.addEventListener('change', () => {
            eventPriorityFilter = priority.value;
            eventTypeFilter = type.value;
            eventSort = sort.value;
            syncFilterBadge();
            saveEventFilterState();
            renderLists();
        });
    }

    reset.addEventListener('click', () => {
        eventPriorityFilter = '';
        eventTypeFilter = '';
        eventSort = 'priority';
        syncEventFilterControls();
        syncFilterBadge();
        saveEventFilterState();
        renderLists();
    });

    document.addEventListener('dc:view', (e) => {
        if (e.detail.view === 'personnel') setTimeout(applyPendingPersonnelScroll, 80);
    });
}

function hasEventFilters() {
    return !!(eventPriorityFilter || eventTypeFilter);
}

/** 已完成列表额外的搜索条件（搜索只作用于已完成事件） */
function hasCompletedFilters() {
    return Boolean(eventSearch.trim());
}

function compactEventMeta(ev, completed) {
    const parts = [];
    if (ev.event_no) parts.push(ev.event_no);
    // 事件标题本身就是地点，只有两者不同才补充位置，避免元信息重复占行
    const loc = eventLocationText(ev);
    const title = String(ev.title || '').trim();
    if (loc && loc !== title) parts.push(loc);
    const time = ev.reported_at || ev.created_at;
    if (time) {
        const d = new Date(time);
        if (!isNaN(d.getTime())) {
            const pad = (n) => String(n).padStart(2, '0');
            parts.push((pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())));
        }
    }
    parts.push(completed ? '已完成' : '进行中');
    // 人员派发状态：只显示是否已派出，具体人员进详情查看
    const assignees = assigneesForEvent(ev.id);
    parts.push(assignees.length ? '已派出' : '未派出');
    return parts.join(' ');
}

function filterAndSortEvents(events, { search, completed = false }) {
    const query = search.trim().toLowerCase();
    const sort = completed ? 'time_desc' : eventSort;
    const filtered = events.filter((ev) => {
        if (!completed && eventPriorityFilter && String(Number(ev.priority) || 3) !== eventPriorityFilter) return false;
        if (!completed && eventTypeFilter && parseReportTypeFromDescription(ev.description || '') !== eventTypeFilter) return false;
        if (!query) return true;
        const haystack = [
            ev.title, ev.event_no, ev.location_label, ev.description,
            eventLocationText(ev), ev.contact, ev.details
        ].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(query);
    });
    return filtered.sort((a, b) => {
        if (sort === 'priority') {
            const rank = (Number(a.priority) || 3) - (Number(b.priority) || 3);
            if (rank) return rank;
        }
        const first = new Date(a.reported_at || a.created_at || 0).getTime() || 0;
        const second = new Date(b.reported_at || b.created_at || 0).getTime() || 0;
        return sort === 'time_asc' ? first - second : second - first;
    });
}

const REPORT_TYPE_SHORT = {
    '医疗事件求助': '医疗求助',
    '安全问题求助': '安全求助',
    '其他问题求助': '其他求助'
};

function eventRowHtml(ev, completed) {
    const id = Number(ev.id);
    const number = escapeHtml(ev.event_no || id);
    const type = parseReportTypeFromDescription(ev.description || '');
    const place = String(ev.title || '').trim();
    const location = eventLocationText(ev);
    const title = escapeHtml(place || location || '未填写地点');
    const priority = Number(ev.priority);
    const priorityLevel = priority === 1 || priority === 2 ? priority : 3;
    const priorityLabel = ['高', '中', '低'][priorityLevel - 1];
    const isAssigned = assigneesForEvent(id).length > 0;
    const assigned = isAssigned ? '已派发' : '未派发';
    const timestamp = ev.reported_at || ev.created_at;
    const time = timestamp ? String(formatDate(timestamp)).slice(0, 16) : '—';
    const detail = [REPORT_TYPE_SHORT[type], place && location !== place ? location : '', eventHasLocation(ev) ? '' : '未定位'].filter(Boolean).join(' ');
    const selectedClass = Number(selectedEventId) === id ? ' is-selected' : '';

    return `
        <tr class="rg-call${selectedClass}" data-event-row="${id}">
            <td class="rg-col-number"><span class="rg-call-no">${number}</span></td>
            <td>
                <span class="rg-call-title">${title}</span>
                ${detail ? '<span class="rg-call-meta">' + escapeHtml(detail) + '</span>' : ''}
                <span class="rg-call-mobile"><span class="rg-call-priority is-p${priorityLevel}">${priorityLabel}</span> <span class="rg-call-no">${number}</span> <span>${assigned}</span> <span>${escapeHtml(time)}</span></span>
                ${completed ? '' : slaChipHtml(ev)}
            </td>
            <td class="rg-col-priority"><span class="rg-call-priority is-p${priorityLevel}">${priorityLabel}</span></td>
            <td class="rg-col-status"><span class="rg-call-status${isAssigned ? ' is-assigned' : ''}">${assigned}</span></td>
            <td class="rg-col-time"><span class="rg-call-time">${escapeHtml(time)}</span></td>
            <td class="rg-col-actions">
                <button type="button" class="rg-call-detail" data-open-event="${id}" aria-label="查看呼叫 ${number}">详情</button>
                <button type="button" class="rg-call-more" data-event-menu="${id}" aria-label="呼叫 ${number} 的更多操作" aria-haspopup="menu" aria-expanded="false" title="更多操作"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="8" r="1.4"/><circle cx="8" cy="8" r="1.4"/><circle cx="13" cy="8" r="1.4"/></svg></button>
            </td>
        </tr>`;
}

function relativeTimeText(value) {
    if (!value) return '';
    const t = new Date(value).getTime();
    if (!t || Number.isNaN(t)) return '';
    const diff = Date.now() - t;
    if (diff <= 0) return '刚刚';
    const min = Math.floor(diff / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return min + ' 分钟前';
    const h = Math.floor(min / 60);
    if (h < 24) return h + ' 小时前';
    return Math.floor(h / 24) + ' 天前';
}

/** 设备在线状态只描述设备，不参与人员调度状态判断 */
function devicePositionStateText(dev) {
    if (!dev) return '';
    const pos = dev.position || null;
    if (pos) {
        if (pos.valid) return '定位正常';
        if (pos.state === 'stale' || pos.state === 'expired') return '定位过期';
        if (pos.state === 'invalid') return '定位无效';
        if (pos.state === 'disabled') return '设备停用';
        return '无有效定位';
    }
    if (dev.lat != null && dev.lon != null) return dev.online ? '有定位' : '位置过期';
    return '无定位';
}

function deviceSummaryText(dev) {
    if (!dev) return '';
    const parts = [deviceLabelOf(dev)];
    if (dev.online) parts.push('在线');
    else if (dev.online_state === 'disabled') parts.push('停用');
    else parts.push('离线');
    const pos = dev.position || null;
    if (pos && pos.valid && pos.source_label) parts.push(pos.source_label);
    else parts.push(devicePositionStateText(dev));
    return parts.join(' ');
}

function deviceChipHtml(row) {
    const dev = row && row.device;
    if (!dev) return '';
    const label = deviceLabelOf(dev);
    const pos = dev.position || null;
    const stateText = pos && pos.valid ? (pos.source_label || '定位正常') : devicePositionStateText(dev);
    const cls = dev.online ? 'is-online' : 'is-offline';
    const seen = (pos && (pos.at || pos.last_at)) || dev.last_position_at || dev.last_seen_at;
    const tip = '设备 ' + (dev.device_no || dev.device_id || '') + ' ' + (dev.online ? '在线' : '离线')
        + ' ' + stateText + (seen ? ' ' + relativeTimeText(seen) : '');
    return `<span class="dc-dev-chip ${cls}" title="${escapeHtml(tip)}">` +
        `<span class="dc-dev-dot"></span>${escapeHtml(label)} ${dev.online ? '在线' : '离线'} ${escapeHtml(stateText)}</span>`;
}

/** 设备显示名：优先设备名称，无名称则显示设备 ID */
function deviceLabelOf(dev) {
    if (!dev) return '';
    const name = String(dev.nickname || '').trim();
    return name || String(dev.device_id || '');
}

/** 调度台设备快照（来自 RTLS，含 binding） */
function dispatchDevices() {
    if (window.DispatchConsole && typeof window.DispatchConsole.getDevices === 'function') {
        return window.DispatchConsole.getDevices() || [];
    }
    return [];
}

/** 场景 4：既没绑人也没绑单位的独立设备 */
function independentDevices() {
    return dispatchDevices().filter((d) => d && !d.binding);
}

/** 场景 1/3：绑定到该单位的设备（与人员绑定的设备互不影响） */
function unitBoundDevices(unitName) {
    const name = String(unitName || '');
    return dispatchDevices().filter((d) => d && d.binding
        && d.binding.subject_type === 'unit'
        && String(d.binding.subject_label || '') === name);
}

/** 人员档案 + 账号 + 定位设备合并为一行展示；三者仍保持独立语义 */
function rosterRows() {
    const rows = [];
    const linked = new Set();
    const hasRoster = (allPersonnel || []).length > 0;
    (allPersonnel || []).forEach((p) => {
        if (p.user) linked.add(Number(p.user.id));
        rows.push({
            personnelId: Number(p.id),
            profile: p,
            account: p.user || null,
            name: String(p.name || (p.user && p.user.username) || '未命名').trim() || '未命名',
            agency: String(p.agency || '').trim(),
            device: p.device || null,
            employeeNo: String(p.badge_number || '').trim()
        });
    });
    // 人员档案未到达时先用账号列表兜底；到达后只补充「未绑定人员档案」的账号
    (latestDashboardUsers || []).forEach((u) => {
        if (hasRoster) {
            if (u.member_id) return;
            if (linked.has(Number(u.id))) return;
        }
        rows.push({
            personnelId: 0,
            profile: null,
            account: u,
            name: personDisplayName(u),
            agency: String(u.agency || '').trim(),
            device: null,
            employeeNo: ''
        });
    });
    return rows;
}

function rosterSortRank(row) {
    const s = row.account ? Number(row.account.status) : null;
    if (s === 5) return 0;
    if (s === 1) return 1;
    if (s === 3 || s === 4) return 2;
    if (s === 2) return 3;
    if (s === 6) return 4;
    return 5; // 无账号人员：档案仍在册
}

/** 人员调度状态：文字 + 语义色（Resgrid 人员行的状态点） */
const PERSONNEL_STATUS_META = {
    1: { text: '待命', color: '#22c55e', cls: 'is-standby' },
    2: { text: '不可用', color: '#64748b', cls: 'is-off' },
    3: { text: '响应中', color: '#3b82f6', cls: 'is-busy' },
    4: { text: '到达现场', color: '#a855f7', cls: 'is-scene' },
    5: { text: '紧急', color: '#ef4444', cls: 'is-emergency' },
    6: { text: '离线', color: '#94a3b8', cls: 'is-offline' }
};

function personnelStatusClass(status) {
    return (PERSONNEL_STATUS_META[status] && PERSONNEL_STATUS_META[status].cls) || 'is-off';
}

/* ---------------- 人员详情路由 + 列表状态保留 ---------------- */

const PERSONNEL_UI_KEY = 'rms_dc_personnel_ui';
let pendingPersonnelScroll = null;

/** 统一详情路由：人员列表页与调度台卡片共用同一个页面，只传 id */
function personnelDetailUrl(personnelId) {
    const from = location.pathname + location.search;
    return '/rms/personnel/detail/' + encodeURIComponent(personnelId) + '?from=' + encodeURIComponent(from);
}

function gotoPersonnelDetail(personnelId) {
    const id = Number(personnelId);
    if (!id) { dcToast('该人员没有档案编号，无法打开详情', true); return; }
    location.href = personnelDetailUrl(id);
}

/** 人员携带设备的有效实时坐标（WGS84）；离线、定位过期或无效时返回 null */
function personCoords(row) {
    const dev = row && row.device;
    if (!dev) return null;
    const pos = dev.position || null;
    if (pos) {
        if (!pos.valid) return null;
        const lat = Number(pos.latitude);
        const lon = Number(pos.longitude);
        if (!isFinite(lat) || !isFinite(lon)) return null;
        return { lat, lon, source: pos.source_label || '' };
    }
    if (dev.lat == null || dev.lon == null) return null;
    const lat = Number(dev.lat);
    const lon = Number(dev.lon);
    if (!isFinite(lat) || !isFinite(lon)) return null;
    return { lat, lon, source: dev.position_source_label || '' };
}

function personMapError(dev) {
    if (!dev) return '该人员未绑定设备，或当前账号无权查看设备信息';
    if (!dev.online) return '该人员携带的设备离线，无法显示实时位置';
    const pos = dev.position || null;
    if (!pos) return '该人员携带的设备暂无定位数据';
    if (pos.state === 'stale' || pos.state === 'expired') return '设备定位已过期，不在地图显示为实时位置';
    if (pos.state === 'invalid') return '设备定位无效，无法在地图显示';
    if (pos.state === 'disabled') return '设备已停用，无法在地图显示';
    return '设备暂无有效定位，无法在地图显示';
}

/** 总览页人员卡片：切到地图并定位该人员的有效实时位置（定位数据按 WGS84 转底图坐标） */
function focusPersonOnMap(personnelId) {
    const row = rosterRows().find((r) => Number(r.personnelId) === Number(personnelId));
    if (!row) { dcToast('未找到该人员档案', true); return; }
    const dev = row.device;
    if (!dev || !dev.online) { dcToast(personMapError(dev), true); return; }
    const pos = personCoords(row);
    if (!pos) { dcToast(personMapError(dev), true); return; }
    if (!window.DispatchMap || typeof window.DispatchMap.focusDevice !== 'function') {
        dcToast('地图组件尚未加载', true);
        return;
    }
    const view = (window.DispatchConsole && typeof window.DispatchConsole.getView === 'function')
        ? window.DispatchConsole.getView() : '';
    if (view !== 'map' && view !== 'overview' && view !== 'dashboard' && window.DispatchConsole
        && typeof window.DispatchConsole.showView === 'function') {
        window.DispatchConsole.showView('map');
    }
    let mapLat = pos.lat;
    let mapLon = pos.lon;
    if (typeof window.DispatchMap.toMapPoint === 'function') {
        const point = window.DispatchMap.toMapPoint(pos.lon, pos.lat);
        if (Array.isArray(point) && isFinite(point[0]) && isFinite(point[1])) {
            mapLat = Number(point[0]);
            mapLon = Number(point[1]);
        }
    }
    window.DispatchMap.focusDevice(mapLat, mapLon);
    dcToast('已在地图上定位 ' + (row.name || '该人员') + (pos.source ? '（' + pos.source + '）' : ''));
}

/** 保存人员列表的搜索词 / 状态筛选 / Tab / 滚动位置（返回列表时还原） */
function savePersonnelUi(patch) {
    try {
        const cur = JSON.parse(sessionStorage.getItem(PERSONNEL_UI_KEY) || '{}') || {};
        const next = Object.assign({}, cur, patch || {});
        next.search = personnelSearch;
        next.status = personnelStatusFilter;
        next.tab = personnelTab;
        sessionStorage.setItem(PERSONNEL_UI_KEY, JSON.stringify(next));
    } catch (_) { /* 隐私模式忽略 */ }
}

function restorePersonnelUi() {
    try {
        const d = JSON.parse(sessionStorage.getItem(PERSONNEL_UI_KEY) || '{}') || {};
        if (typeof d.search === 'string') personnelSearch = d.search;
        if (typeof d.status === 'string') personnelStatusFilter = d.status;
        if (d.tab === 'gps') personnelTab = 'gps';
        if (Number.isFinite(d.scroll)) pendingPersonnelScroll = Number(d.scroll);
    } catch (_) { /* ignore */ }
    const input = document.getElementById('personnel-search');
    if (input && personnelSearch) input.value = personnelSearch;
}

function applyPendingPersonnelScroll() {
    if (pendingPersonnelScroll == null) return;
    const el = document.getElementById('personnel-list');
    if (!el) return;
    el.scrollTop = pendingPersonnelScroll;
    pendingPersonnelScroll = null;
}

function renderPersonnelPanel() {
    const personnelListEl = document.getElementById('personnel-list');
    if (!personnelListEl) return;

    const allRows = rosterRows();
    const rows = filterPersonnelRowsForOverview(allRows);
    renderPersonnelStatusFilterBar(rows);
    refreshPersonnelTabs();

    const summaryEl = document.getElementById('personnel-summary');
    if (summaryEl) {
        const withAccount = rows.filter((r) => r.account).length;
        const withDevice = rows.filter((r) => r.device).length;
        const onlineDev = rows.filter((r) => r.device && r.device.online).length;
        summaryEl.textContent = String(rows.length);
        summaryEl.title = '共 ' + rows.length + ' 人 账号 ' + withAccount + ' 定位 ' + withDevice + '（在线 ' + onlineDev + '）';
    }
    // 事件过滤时「单位」只保留有成员被派到该事件的单位；人员过滤不影响单位
    publishRoster(overviewFilter && overviewFilter.type === 'event' ? rows : allRows);

    let filteredRows = rows;
    if (personnelStatusFilter === 'none') {
        filteredRows = rows.filter((r) => !r.account);
    } else if (personnelStatusFilter) {
        filteredRows = rows.filter((r) => r.account && String(Number(r.account.status)) === personnelStatusFilter);
    }
    const q = String(personnelSearch || '').trim().toLowerCase();
    if (q) {
        filteredRows = filteredRows.filter((r) => {
            const hay = [r.name, r.employeeNo, r.agency,
                r.account && r.account.username,
                r.device && r.device.device_id,
                r.device && r.device.nickname].filter(Boolean).join(' ').toLowerCase();
            return hay.indexOf(q) !== -1;
        });
    }

    const sortedRows = filteredRows.slice().sort((a, b) => {
        const ra = rosterSortRank(a);
        const rb = rosterSortRank(b);
        if (ra !== rb) return ra - rb;
        return a.name.localeCompare(b.name, 'zh-Hans-CN');
    });

    if (!sortedRows.length) {
        const emptyText = overviewFilter
            ? '该筛选下没有相关人员'
            : (q || personnelStatusFilter ? '没有匹配的人员' : '当前没有人员档案');
        personnelListEl.innerHTML = '<div class="dc-empty">' + emptyText + '</div>';
        return;
    }
    const canUnicast = hasPerm('dispatch.message.send');
    const dcView = (window.DispatchConsole && typeof window.DispatchConsole.getView === 'function')
        ? window.DispatchConsole.getView() : '';
    personnelListEl.innerHTML = sortedRows.map((row) => {
        const u = row.account;
        const status = u ? Number(u.status) : null;
        const meta = PERSONNEL_STATUS_META[status] || { text: u ? '不可用' : '无账号', color: '#64748b' };
        const gpsDev = row.device;
        const gpsCapable = !!(gpsDev && (gpsDev.capabilities
            ? gpsDev.capabilities.position
            : (gpsDev.device_type === 'gps' || gpsDev.device_type === 'bodycam')));
        const gpsOk = !!(gpsDev && gpsDev.online && gpsCapable);
        const subParts = ['编号 ' + (row.employeeNo || '—'), row.agency || '未分配单位'];
        const subText = subParts.join(' ');
        const initial = String(row.name || '?').trim().slice(0, 1) || '?';
        const cardTitle = dcView === 'personnel'
            ? '点击查看人员详情'
            : '点击在地图上定位；右上角箭头查看详情';
        return `
            <div class="rg-person${status === 5 ? ' emergency-highlight' : ''}"
                 data-action="person-card" data-personnel-id="${row.personnelId}" data-user-id="${u ? Number(u.id) || 0 : 0}"
                 role="button" tabindex="0" title="${cardTitle}">
                <span class="rg-person-avatar ${personnelStatusClass(status)}" aria-hidden="true">${escapeHtml(initial)}</span>
                <div class="rg-person-main">
                    <div class="rg-person-name">
                        <span class="rg-person-name-text">${escapeHtml(row.name)}</span>
                        ${commanderIds.has(Number(u && u.id)) ? '<span class="rg-person-cmd" title="本次指挥官">指挥</span>' : ''}
                        <span class="rg-person-type ${gpsOk ? 'is-gps' : 'is-gps-off'}" title="${gpsOk ? 'GPS 在线' : '无在线 GPS 设备'}">GPS</span>
                    </div>
                    <div class="rg-person-sub" title="${escapeHtml(subText)}">${escapeHtml(subText)}</div>
                </div>
                <div class="rg-person-right">
                    <span class="rg-person-status ${personnelStatusClass(status)}"><i aria-hidden="true"></i>${escapeHtml(meta.text)}</span>
                    ${canUnicast && u && Number(u.id) ? `<button type="button" class="rg-person-call" data-action="open-unicast"
                            data-user-id="${Number(u.id)}" aria-label="向 ${escapeHtml(row.name)} 发送单呼" title="向 ${escapeHtml(row.name)} 发送单呼">单呼</button>` : ''}
                </div>
                <button type="button" class="rg-person-detail" data-action="open-personnel" data-personnel-id="${row.personnelId}"
                        aria-label="查看 ${escapeHtml(row.name)} 的人员详情" title="查看人员详情">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
                </button>
            </div>
        `;
    }).join('');
    applyPendingPersonnelScroll();
}

/* ---------------- 单位详情页（单位成员） ---------------- */

function unitMemberRowHtml(row) {
    const u = row.account;
    const status = u ? Number(u.status) : null;
    const meta = PERSONNEL_STATUS_META[status] || { text: u ? '不可用' : '无账号', color: '#64748b' };
    const subParts = [];
    if (u) subParts.push(accountRoleText(u));
    if (row.employeeNo) subParts.push('编号 ' + row.employeeNo);
    const seenAt = row.device && (row.device.last_position_at || row.device.last_seen_at);
    const seenText = seenAt ? ('最后定位 ' + relativeTimeText(seenAt)) : '';
    // 成员只看本人绑定的设备（场景 1 不显示单位设备；场景 3 显示设备 A）
    const devChip = deviceChipHtml(row);
    const extraHtml = [devChip, seenText ? escapeHtml(seenText) : ''].filter(Boolean).join(' ');
    const initial = String(row.name || '?').trim().slice(0, 1) || '?';
    const eventTitle = u ? String(u.current_event_title || u.event_title || '').trim() : '';
    return `
        <div class="rg-person" data-action="open-personnel" data-personnel-id="${row.personnelId}" data-user-id="${u ? Number(u.id) || 0 : 0}"
             role="button" tabindex="0" title="点击查看人员详情">
            <span class="rg-person-avatar ${personnelStatusClass(status)}" aria-hidden="true">${escapeHtml(initial)}</span>
            <div class="rg-person-main">
                <div class="rg-person-name"><span class="rg-person-name-text">${escapeHtml(row.name)}</span></div>
                ${subParts.length ? `<div class="rg-person-sub">${escapeHtml(subParts.join(' '))}</div>` : ''}
                ${extraHtml ? `<div class="rg-person-extra">${extraHtml}</div>` : ''}
                ${eventTitle ? `<div class="rg-person-extra is-event">当前响应：${escapeHtml(eventTitle)}</div>` : ''}
            </div>
            <div class="rg-person-right">
                <span class="rg-person-status ${personnelStatusClass(status)}"><i aria-hidden="true"></i>${escapeHtml(meta.text)}</span>
            </div>
        </div>`;
}

/** 打开单位详情页：列出该单位的单位成员（不再使用弹窗） */
function renderUnitDetail(name) {
    const unitName = String(name || '');
    const titleEl = document.getElementById('rg-unit-title');
    const countEl = document.getElementById('rg-unit-count');
    const memberCountEl = document.getElementById('rg-unit-member-count');
    const listEl = document.getElementById('rg-unit-members');
    const rows = rosterRows().filter((r) => ((String(r.agency || '').trim()) || '未分配单位') === unitName);
    const sorted = rows.slice().sort((a, b) => {
        const ra = rosterSortRank(a);
        const rb = rosterSortRank(b);
        if (ra !== rb) return ra - rb;
        return a.name.localeCompare(b.name, 'zh-Hans-CN');
    });
    if (titleEl) titleEl.textContent = unitName || '单位';
    if (countEl) countEl.textContent = String(sorted.length);
    if (memberCountEl) memberCountEl.textContent = String(sorted.length);
    if (listEl) {
        listEl.innerHTML = sorted.length
            ? sorted.map(unitMemberRowHtml).join('')
            : '<div class="dc-empty">这个单位还没有成员</div>';
    }
    // 单位头部只显示单位自己绑定的设备，与成员个人设备互不影响
    renderUnitDevices(unitName);
    if (window.DispatchConsole && typeof window.DispatchConsole.showView === 'function') {
        window.DispatchConsole.showView('unit');
    }
}

document.addEventListener('dc:unit-open', (e) => {
    if (e.detail && e.detail.name) renderUnitDetail(e.detail.name);
});

const unitBackBtn = document.getElementById('rg-unit-back');
if (unitBackBtn) {
    unitBackBtn.addEventListener('click', () => {
        if (window.DispatchConsole && typeof window.DispatchConsole.showView === 'function') {
            window.DispatchConsole.showView('units');
        }
    });
}

/* ---------------- 单位绑定的 GPS 设备（仅显示单位自己的设备） ---------------- */

function renderUnitDevices(unitName) {
    const box = document.getElementById('rg-unit-devices');
    if (!box) return;
    const list = unitBoundDevices(unitName);
    if (!list.length) {
        box.hidden = true;
        box.innerHTML = '';
        return;
    }
    box.hidden = false;
    box.innerHTML = '<span class="rg-unit-dev-label">单位 GPS 设备</span>' + list.map((dev) => {
        const offline = !!dev.isOffline;
        const batt = (dev.batt == null || dev.batt === '') ? '' : (' 电量 ' + dev.batt + '%');
        return `<button type="button" class="rg-unit-dev-chip ${offline ? 'is-offline' : 'is-online'}" data-device-id="${escapeHtml(dev.device_id)}" title="查看设备详情">` +
            `<span class="rg-dev-dot" aria-hidden="true"></span>${escapeHtml(deviceLabelOf(dev))} ${offline ? '离线' : '在线'}${escapeHtml(batt)}</button>`;
    }).join('');
}

/* ---------------- 人员列表 Tab：人员 / GPS 独立设备 ---------------- */

let personnelTab = 'people';

// 从详情页返回时还原搜索词 / 状态筛选 / Tab
restorePersonnelUi();
if (personnelTab === 'gps' && document.getElementById('personnel-tabs')) setPersonnelTab('gps');

function renderGpsDevicePanel() {
    const listEl = document.getElementById('personnel-gps-list');
    const countEl = document.getElementById('gps-tab-count');
    const items = independentDevices();
    if (countEl) countEl.textContent = String(items.length);
    if (!listEl) return;
    if (!items.length) {
        listEl.innerHTML = '<div class="dc-empty">没有未绑定的 GPS 独立设备</div>';
        return;
    }
    const sorted = items.slice().sort((a, b) => {
        const oa = a && a.isOffline ? 1 : 0;
        const ob = b && b.isOffline ? 1 : 0;
        if (oa !== ob) return oa - ob;
        return deviceLabelOf(a).localeCompare(deviceLabelOf(b), 'zh-Hans-CN');
    });
    listEl.innerHTML = sorted.map((dev) => {
        const offline = !!dev.isOffline;
        const batt = (dev.batt == null || dev.batt === '') ? '—' : (dev.batt + '%');
        const pos = dev.position || null;
        const posText = pos && pos.valid ? (pos.source_label || '定位正常') : devicePositionStateText(dev);
        const seen = (pos && (pos.at || pos.last_at)) || dev.lastPositionAt || dev.lastUpdate;
        const bits = [dev.role || '独立设备', offline ? '离线' : '在线', posText, '电量 ' + batt];
        if (seen) bits.push((pos && pos.valid ? '定位 ' : '最后定位 ') + relativeTimeText(seen));
        return `<div class="rg-unit is-device${offline ? ' is-offline' : ''}" data-device-id="${escapeHtml(dev.device_id)}" role="button" tabindex="0" title="查看设备详情">
            <span class="rg-unit-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9a8 8 0 0 1 8-8"/><path d="M4 3v6h6"/><circle cx="12" cy="12" r="3"/><path d="M16 19a8 8 0 0 0 4-7"/><path d="M20 21v-6h-6"/></svg>
            </span>
            <div class="rg-unit-main">
                <div class="rg-unit-name">${escapeHtml(deviceLabelOf(dev))}</div>
                <div class="rg-unit-sub">${escapeHtml(bits.join(' '))}</div>
            </div>
            <div class="rg-unit-right">
                <span class="rg-unit-status ${offline ? 'is-offline' : 'is-online'}"><i aria-hidden="true"></i>${offline ? '离线' : '在线'}</span>
            </div>
        </div>`;
    }).join('');
}

function setPersonnelTab(tab) {
    personnelTab = tab === 'gps' ? 'gps' : 'people';
    const peoplePane = document.getElementById('personnel-people-pane');
    const gpsPane = document.getElementById('personnel-gps-pane');
    if (peoplePane) peoplePane.hidden = personnelTab !== 'people';
    if (gpsPane) gpsPane.hidden = personnelTab !== 'gps';
    document.querySelectorAll('#personnel-tabs .rg-tab').forEach((btn) => {
        const on = btn.getAttribute('data-ptab') === personnelTab;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (personnelTab === 'gps') renderGpsDevicePanel();
    savePersonnelUi();
}

function refreshPersonnelTabs() {
    const peopleCount = document.getElementById('personnel-tab-count');
    if (peopleCount) {
        peopleCount.textContent = String(filterPersonnelRowsForOverview(rosterRows()).length);
    }
    renderGpsDevicePanel();
}

const personnelTabsEl = document.getElementById('personnel-tabs');
if (personnelTabsEl) {
    personnelTabsEl.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-ptab]');
        if (btn) setPersonnelTab(btn.getAttribute('data-ptab'));
    });
}

const gpsListEl = document.getElementById('personnel-gps-list');
if (gpsListEl) {
    const openGps = (row) => {
        if (!row || !window.DispatchConsole) return;
        window.DispatchConsole.openDevice(row.getAttribute('data-device-id'));
    };
    gpsListEl.addEventListener('click', (e) => openGps(e.target.closest('.rg-unit[data-device-id]')));
    gpsListEl.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const row = e.target.closest('.rg-unit[data-device-id]');
        if (!row) return;
        e.preventDefault();
        openGps(row);
    });
}

const unitDevBox = document.getElementById('rg-unit-devices');
if (unitDevBox) {
    unitDevBox.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-device-id]');
        if (chip && window.DispatchConsole) window.DispatchConsole.openDevice(chip.getAttribute('data-device-id'));
    });
}

document.addEventListener('dc:devices', () => {
    refreshPersonnelTabs();
    const view = (window.DispatchConsole && typeof window.DispatchConsole.getView === 'function')
        ? window.DispatchConsole.getView() : null;
    if (view === 'unit') {
        const titleEl = document.getElementById('rg-unit-title');
        if (titleEl) renderUnitDevices(titleEl.textContent);
    }
});

/** 把人员/队伍快照交给调度台外壳（单位卡片） */
function publishRoster(rows) {
    const snapshot = (rows || []).map((row) => ({
        name: row.name,
        agency: row.agency,
        status: row.account ? Number(row.account.status) : null,
        role: row.account ? row.account.role : null,
        hasDevice: !!row.device,
        deviceOnline: !!(row.device && row.device.online),
        devicePositionValid: !!(row.device && row.device.position && row.device.position.valid)
    }));
    window.RmsRoster = snapshot;
    try {
        document.dispatchEvent(new CustomEvent('dc:roster', { detail: { rows: snapshot } }));
    } catch (_) { /* ignore */ }
}

/** 人员档案独立拉取：事件推送不携带人员数据，避免越权广播 */
async function loadPersonnel() {
    try {
        const res = await fetch('/api/personnel', { credentials: 'same-origin', cache: 'no-store' });
        const data = await res.json();
        if (!data || !data.success) return;
        allPersonnel = Array.isArray(data.personnel) ? data.personnel : [];
        renderPersonnelPanel();
    } catch (err) {
        console.warn('轮询人员档案失败：', err && err.message ? err.message : err);
    }
}

function schedulePersonnelRefresh() {
    if (personnelRefreshTimer) return;
    personnelRefreshTimer = setTimeout(() => {
        personnelRefreshTimer = null;
        loadPersonnel();
    }, 300);
}

function bindPersonnelSearch() {
    const input = document.getElementById('personnel-search');
    if (!input || input.dataset.bound) return;
    input.dataset.bound = '1';
    input.addEventListener('input', () => {
        personnelSearch = input.value || '';
        savePersonnelUi();
        renderPersonnelPanel();
    });
    // 记录滚动位置，返回列表时还原
    const listEl = document.getElementById('personnel-list');
    if (listEl && !listEl.dataset.scrollBound) {
        listEl.dataset.scrollBound = '1';
        let scrollTimer = null;
        listEl.addEventListener('scroll', () => {
            clearTimeout(scrollTimer);
            scrollTimer = setTimeout(() => { savePersonnelUi({ scroll: listEl.scrollTop }); }, 150);
        });
    }
}

function renderDashboard(users, events) {
    latestDashboardUsers = users || [];
    latestDashboardEvents = events || [];

    const visibleUsers = latestDashboardUsers.filter(u => u.status !== null && u.status !== undefined);
    const onlineCount = visibleUsers.filter(u => u.status !== 2 && u.status !== 6).length;
    const availableCount = visibleUsers.filter(u => u.status === 1).length;
    const activeAll = latestDashboardEvents.filter(ev => ev.status === '未完成');
    const completedAll = latestDashboardEvents.filter(ev => ev.status === '已完成');
    const active = filterActiveEventList(filterAndSortEvents(activeAll, { search: activeEventSearch }));
    const completed = filterAndSortEvents(completedAll, { search: eventSearch, completed: true });

    document.getElementById('stat-active-events').textContent = activeAll.length;
    document.getElementById('stat-available-users').textContent = availableCount;
    document.getElementById('stat-online-users').textContent = onlineCount;
    document.getElementById('active-event-count').textContent = active.length;
    document.getElementById('completed-event-count').textContent = completed.length;

    renderPersonnelPanel();

    const activeEmpty = overviewFilter || hasEventFilters() || activeEventSearch.trim()
        ? '没有符合条件的呼叫，换个关键词或清除筛选' : '现在没有进行中的呼叫';
    renderCallRows('admin-events-list', active, false, activeEmpty);
    renderCallRows(
        'admin-completed-events-list', completed, true,
        hasCompletedFilters() ? '没有符合条件的归档呼叫' : '还没有已完成的呼叫'
    );
}

function visibleCallColumnCount(table) {
    if (!table) return 1;
    const visible = Array.from(table.querySelectorAll('thead th'))
        .filter((th) => window.getComputedStyle(th).display !== 'none').length;
    return Math.max(visible, 1);
}

function fixCallMessageSpans() {
    document.querySelectorAll('table.rg-table').forEach((table) => {
        const cols = String(visibleCallColumnCount(table));
        table.querySelectorAll('td.rg-table-message').forEach((td) => {
            if (td.getAttribute('colspan') !== cols) td.setAttribute('colspan', cols);
        });
    });
}

function renderCallRows(id, events, completed, emptyText) {
    const list = document.getElementById(id);
    if (!list) return;
    const table = list.closest('table');
    const cols = visibleCallColumnCount(table);
    const html = events.length
        ? events.map(ev => eventRowHtml(ev, completed)).join('')
        : '<tr><td colspan="' + cols + '" class="rg-table-message">' + emptyText + '</td></tr>';
    if (list._renderedHtml === html) {
        fixCallMessageSpans();
        return;
    }

    const focused = list.contains(document.activeElement) ? document.activeElement : null;
    const action = focused && (focused.hasAttribute('data-open-event') ? 'data-open-event' : 'data-event-menu');
    const eventId = action && Number(focused.getAttribute(action));
    const known = list._renderedHtml == null ? null
        : new Set([...list.querySelectorAll('[data-event-row]')].map((row) => row.dataset.eventRow));
    list.innerHTML = html;
    list._renderedHtml = html;
    if (known) {
        list.querySelectorAll('[data-event-row]').forEach((row) => {
            if (!known.has(row.dataset.eventRow)) row.classList.add('is-new');
        });
    }
    if (eventId) list.querySelector('[' + action + '="' + eventId + '"]')?.focus({ preventScroll: true });
}

function callTableColumnsSignature() {
    return Array.from(document.querySelectorAll('table.rg-table'))
        .map((table) => visibleCallColumnCount(table)).join(':');
}

let lastCallColumnsSignature = '';
function refreshCallTableLayout(force) {
    fixCallMessageSpans();
    if (!(latestDashboardUsers.length || latestDashboardEvents.length)) return;
    const signature = callTableColumnsSignature();
    if (!force && signature === lastCallColumnsSignature) return;
    lastCallColumnsSignature = signature;
    renderDashboard(latestDashboardUsers, latestDashboardEvents);
}

let callLayoutTimer = null;
function scheduleCallTableLayout(force) {
    if (callLayoutTimer) clearTimeout(callLayoutTimer);
    callLayoutTimer = setTimeout(() => {
        callLayoutTimer = null;
        refreshCallTableLayout(!!force || typeof force === 'object');
    }, 60);
}

document.addEventListener('dc:view', () => scheduleCallTableLayout(true));
window.addEventListener('resize', () => scheduleCallTableLayout(false));
fixCallMessageSpans();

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

function reportTypeBadgeHtml(reportType, compact) {
    if (!reportType) return '';
    const kind =
        reportType === '医疗事件求助' ? 'is-medical' :
        reportType === '安全问题求助' ? 'is-safety' : '';
    const label = compact
        ? reportType.replace(/事件求助$/, '').replace(/问题求助$/, '')
        : reportType;
    return `<span class="dc-tag ${kind}">${escapeHtml(label)}</span>`;
}

function parseDescriptionFields(description) {
    const text = String(description || '');
    let work = text;
    let remark = '';
    const remarkIdx = work.search(/\n备注[：:]/);
    if (remarkIdx >= 0) {
        remark = work.slice(remarkIdx).replace(/^\n备注[：:]\s*/, '').trim();
        work = work.slice(0, remarkIdx);
    }
    const contactMatch = work.match(/联系方式[：:]\s*([^\n\r]*)/);
    const detailsMatch = work.match(/详细情况[：:]\s*([\s\S]*)/);
    if (!contactMatch && !detailsMatch) {
        return {
            contact: '',
            details: work.replace(/【[^】]+】\s*/g, '').replace(/地点[：:][^\n\r]*\s*/g, '').trim(),
            remark,
            report_type: parseReportTypeFromDescription(text)
        };
    }
    return {
        contact: contactMatch ? contactMatch[1].trim() : '',
        details: detailsMatch ? detailsMatch[1].trim() : '',
        remark,
        report_type: parseReportTypeFromDescription(text)
    };
}

async function completeEvent(eventId) {
    const ev = getEventById(eventId);
    const label = ev ? ('「' + (ev.title || ('事件 #' + eventId)) + '」') : '此事件';
    const ok = await UI.confirm({
        title: '标记完成',
        message: '确认将' + label + '标记为已完结？完成后仍可重新打开。',
        confirmText: '标记完成'
    });
    if (ok) {
        // 结束事件时的可选状态调整：默认不改变，保留各成员当前状态
        let adjustStatus = '';
        if (window.UI && typeof UI.select === 'function') {
            const picked = await UI.select({
                title: '结束事件',
                message: '是否统一调整参与人员状态？',
                options: [
                    { value: '', label: '不改变（保留当前状态）' },
                    { value: 'standby', label: '待命' },
                    { value: 'unavailable', label: '不可用' }
                ],
                value: '',
                confirmText: '结束事件'
            });
            if (picked === null) return;
            adjustStatus = picked || '';
        }
        socket.emit('complete_event', { eventId, adjust_member_status: adjustStatus || undefined }, (res) => {
            if (res && res.success === false) { dcToast(res.message || '标记完成失败', true); return; }
            dcToast('事件已标记完成');
            loadOverview();
        });
    }
}

async function reopenEvent(eventId) {
    const ok = await UI.confirm({
        title: '重新打开',
        message: '确认取消完成状态，重新恢复此事件为进行中？',
        confirmText: '重新打开'
    });
    if (!ok) return;
    const reason = (window.UI && UI.prompt)
        ? await UI.prompt({
            title: '重新打开原因',
            label: '原因',
            placeholder: '如：现场发现新情况 / 误操作完成',
            required: true
        })
        : window.prompt('重新打开原因');
    if (!reason) return;
    socket.emit('reopen_event', { eventId, reason: String(reason).trim() }, (res) => {
        if (res && res.success === false) { dcToast(res.message || '重新打开失败', true); return; }
        dcToast('事件已重新打开');
        loadOverview();
    });
}

function getEventToneAudio() {
    return document.getElementById('event-tone');
}

/** 浏览器自动播放策略：首次交互时静音试播一次，解锁后续上报提示音 */
function unlockEventTone() {
    const audio = getEventToneAudio();
    if (!audio) return;
    try {
        audio.muted = true;
        const p = audio.play();
        const reset = () => {
            try { audio.pause(); audio.currentTime = 0; } catch (_) { /* ignore */ }
            audio.muted = false;
        };
        if (p && typeof p.then === 'function') p.then(reset).catch(() => { audio.muted = false; });
        else reset();
    } catch (_) {
        audio.muted = false;
    }
}
document.addEventListener('pointerdown', unlockEventTone, { once: true });

let pendingNewEventNotice = null;
let newEventNoticeExtra = 0;

/** 新事件轻量提醒：不打断当前操作 */
function showNewEventNotice(payload) {
    if (!payload || payload.id == null) return;
    const notice = document.getElementById('dc-new-event-notice');
    if (!notice) return;
    const isOpen = !notice.classList.contains('hidden');
    if (isOpen && pendingNewEventNotice && Number(pendingNewEventNotice.id) !== Number(payload.id)) {
        newEventNoticeExtra += 1;
    } else {
        newEventNoticeExtra = 0;
    }
    pendingNewEventNotice = payload;
    const titleEl = document.getElementById('dc-new-event-title');
    const metaEl = document.getElementById('dc-new-event-meta');
    const extraEl = document.getElementById('dc-new-event-extra');
    const type = payload.report_type || parseReportTypeFromDescription(payload.description || '') || '事件';
    const priority = payload.priority ? priorityLabel(payload.priority) : '';
    const place = payload.location_label || payload.title || '';
    if (titleEl) titleEl.textContent = payload.title || ('事件 #' + payload.id);
    if (metaEl) metaEl.textContent = [type, priority, place].filter(Boolean).join(' ');
    if (extraEl) extraEl.textContent = newEventNoticeExtra ? ('+' + newEventNoticeExtra) : '';
    // 通知中心留痕由服务端通知（kind=event）统一写入，这里不再重复记一条
    notice.classList.remove('hidden');
    playEventToneOnce();
}

function hideNewEventNotice() {
    const notice = document.getElementById('dc-new-event-notice');
    if (notice) notice.classList.add('hidden');
    pendingNewEventNotice = null;
    newEventNoticeExtra = 0;
}

function bindNewEventNotice() {
    const openBtn = document.getElementById('dc-new-event-open');
    if (openBtn) {
        openBtn.addEventListener('click', () => {
            const notice = pendingNewEventNotice;
            hideNewEventNotice();
            if (notice && notice.id != null) gotoEventDetail(Number(notice.id));
        });
    }
}

/* ========== 事件超时 / SLA 提醒 ========== */
let rmsSlaSettings = null;
let pendingSlaAlert = null;
/** 预告已确认（只一次） */
const slaWarnAcked = new Set();
/** 超时重复=0 时，首次提醒后不再提醒 */
const slaTimeoutDoneOnce = new Set();
/** 超时上次提醒时间（用于重复提醒） eventId -> timestamp */
const slaTimeoutLastAckAt = new Map();
/** 已有人到达现场，永久停止该事件 SLA（至结案清理） */
const slaStoppedByArrive = new Set();
const SLA_ACK_KEY = 'rms_sla_ack_v1';

function loadSlaAckState() {
    try {
        const raw = localStorage.getItem(SLA_ACK_KEY);
        if (!raw) return;
        const data = JSON.parse(raw);
        if (!data || typeof data !== 'object') return;
        (data.warnAcked || []).forEach((id) => slaWarnAcked.add(String(id)));
        (data.timeoutDoneOnce || []).forEach((id) => slaTimeoutDoneOnce.add(String(id)));
        Object.keys(data.timeoutLastAckAt || {}).forEach((id) => {
            const ts = Number(data.timeoutLastAckAt[id]);
            if (Number.isFinite(ts) && ts > 0) slaTimeoutLastAckAt.set(String(id), ts);
        });
        (data.stoppedByArrive || []).forEach((id) => slaStoppedByArrive.add(String(id)));
    } catch (e) { /* ignore */ }
}

function saveSlaAckState() {
    try {
        const timeoutLastAckAt = {};
        slaTimeoutLastAckAt.forEach((v, k) => { timeoutLastAckAt[String(k)] = v; });
        localStorage.setItem(SLA_ACK_KEY, JSON.stringify({
            warnAcked: Array.from(slaWarnAcked),
            timeoutDoneOnce: Array.from(slaTimeoutDoneOnce),
            timeoutLastAckAt,
            stoppedByArrive: Array.from(slaStoppedByArrive)
        }));
    } catch (e) { /* ignore */ }
}

const SLA_TYPE_KEYS = {
    '医疗事件求助': 'medical',
    '安全问题求助': 'safety',
    '其他问题求助': 'other'
};
const SLA_PRIORITY_KEYS = { 1: 'high', 2: 'mid', 3: 'low' };
const SLA_PRIORITY_LABEL = { 1: '高优先级', 2: '中优先级', 3: '低优先级' };

/** 一次读取系统设置，SLA 与单位分类共用同一份响应，避免每轮重复请求 */
async function loadDashSettings() {
    try {
        const res = await fetch('/api/runtime-config', { credentials: 'same-origin' });
        const data = await res.json();
        if (!data || !data.success || !data.settings || !data.settings.rms) return;
        const rms = data.settings.rms;
        const firstLoad = !rmsSlaSettings;
        rmsSlaSettings = rms;
        const raw = rms.agency_list || '';
        agencyListFromSettings = String(raw)
            .split(/[\n\r,，;；]+/)
            .map((s) => s.trim())
            .filter(Boolean)
            .filter((v, i, arr) => arr.indexOf(v) === i);
        if (latestDashboardUsers.length || latestDashboardEvents.length) {
            renderPersonnelStatusFilterBar(rosterRows());
            // SLA 阈值到手后再渲染一次，保证呼叫行上的 SLA 提示不因首屏时序缺失
            if (firstLoad) renderDashboard(latestDashboardUsers, latestDashboardEvents);
        }
    } catch (e) {
        console.log('调度台设置读取失败', e && e.message ? e.message : e);
    }
}

function renderPersonnelStatusFilterBar(visibleUsers) {
    const bar = document.getElementById('personnel-status-filters');
    if (!bar) return;

    const counts = {};
    let noAccount = 0;
    (visibleUsers || []).forEach((u) => {
        if (!u.account) { noAccount += 1; return; }
        const key = String(Number(u.account.status));
        counts[key] = (counts[key] || 0) + 1;
    });

    const chips = [{ value: '', label: '全部' }];
    [1, 3, 4, 5, 2, 6].forEach((status) => {
        const meta = PERSONNEL_STATUS_META[status];
        if (!meta) return;
        chips.push({ value: String(status), label: meta.text + ' ' + (counts[String(status)] || 0) });
    });
    if (noAccount) chips.push({ value: 'none', label: '无账号 ' + noAccount });

    if (personnelStatusFilter
        && personnelStatusFilter !== 'none'
        && !PERSONNEL_STATUS_META[Number(personnelStatusFilter)]) {
        personnelStatusFilter = '';
    }
    if (personnelStatusFilter === 'none' && !noAccount) personnelStatusFilter = '';

    bar.innerHTML = chips.map((c) => {
        const active = personnelStatusFilter === c.value;
        const cls = active ? 'agency-filter-btn is-active' : 'agency-filter-btn';
        return `<button type="button" data-status="${escapeHtml(c.value)}" class="${cls}" aria-pressed="${active}">${escapeHtml(c.label)}</button>`;
    }).join('');
}

function bindPersonnelStatusFilter() {
    const bar = document.getElementById('personnel-status-filters');
    if (!bar || bar._statusBound) return;
    bar._statusBound = true;
    bar.addEventListener('click', (e) => {
        const btn = e.target.closest('.agency-filter-btn');
        if (!btn) return;
        personnelStatusFilter = btn.getAttribute('data-status') || '';
        savePersonnelUi();
        renderPersonnelPanel();
    });
}

function resolveEventSla(reportType, priority) {
    const rms = rmsSlaSettings || {};
    const typeKey = SLA_TYPE_KEYS[reportType] || 'other';
    const level = SLA_PRIORITY_KEYS[Number(priority)] || 'low';
    const warn = Number(rms[`sla_${typeKey}_${level}_warn`]);
    const timeout = Number(rms[`sla_${typeKey}_${level}_timeout`]);
    const repeat = Number(rms[`sla_${typeKey}_${level}_repeat`]);
    if (!Number.isFinite(warn) || !Number.isFinite(timeout)) return null;
    return {
        warnMinutes: warn,
        timeoutMinutes: timeout,
        repeatMinutes: Number.isFinite(repeat) && repeat >= 0 ? repeat : 0
    };
}

function eventAgeMinutes(ev) {
    if (!ev || !ev.created_at) return 0;
    const t = new Date(ev.created_at).getTime();
    if (isNaN(t)) return 0;
    return Math.max(0, (Date.now() - t) / 60000);
}

function formatElapsedMinutes(mins) {
    const m = Math.floor(mins);
    if (m < 60) return m + ' 分钟';
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return h + ' 小时 ' + rem + ' 分钟';
}

/** 任意指派到该事件的人员已「到达现场」(status=4) */
function eventHasArrivedOnScene(eventId) {
    const id = Number(eventId);
    if (!id) return false;
    if (slaStoppedByArrive.has(String(id))) return true;
    return (allUsers || []).some((u) =>
        Number(u.current_event_id) === id && Number(u.status) === 4
    );
}

function stopSlaIfArrivedOnScene() {
    // 扫描进行中事件：有人到达则标记停止
    (allEvents || []).forEach((ev) => {
        if (ev.status !== '未完成') return;
        if (eventHasArrivedOnScene(ev.id)) {
            slaStoppedByArrive.add(String(ev.id));
            saveSlaAckState();
        }
    });

    if (pendingSlaAlert && eventHasArrivedOnScene(pendingSlaAlert.eventId)) {
        stopSlaTones();
        pendingSlaAlert = null;
    }
}

function stopSlaTones() {
    if (slaToneTimer) { clearTimeout(slaToneTimer); slaToneTimer = null; }
    ['sla-warn-tone', 'sla-timeout-tone'].forEach((id) => {
        const audio = document.getElementById(id);
        if (!audio) return;
        try {
            audio.pause();
            audio.currentTime = 0;
        } catch (e) { /* ignore */ }
    });
}

let slaToneTimer = null;

/** SLA 提示音每次播放两遍；持续状态由事件列表、状态区与通知中心承担 */
function playSlaTone(kind) {
    stopSlaTones();
    const id = kind === 'timeout' ? 'sla-timeout-tone' : 'sla-warn-tone';
    const audio = document.getElementById(id);
    if (!audio) return;
    const playOnce = () => {
        try {
            audio.loop = false;
            audio.currentTime = 0;
            const p = audio.play();
            if (p && typeof p.catch === 'function') p.catch(() => { /* 自动播放受限时静默 */ });
        } catch (e) { /* ignore */ }
    };
    playOnce();
    slaToneTimer = setTimeout(playOnce, 1800);
}

function ackSlaStage(alert) {
    if (!alert) return;
    const id = String(alert.eventId);
    if (alert.stage === 'warn') {
        slaWarnAcked.add(id);
        saveSlaAckState();
        return;
    }
    // timeout
    slaWarnAcked.add(id);
    const repeat = Number(alert.repeatMinutes) || 0;
    if (repeat <= 0) {
        slaTimeoutDoneOnce.add(id);
        slaTimeoutLastAckAt.delete(id);
    } else {
        slaTimeoutLastAckAt.set(id, Date.now());
        slaTimeoutDoneOnce.delete(id);
    }
    saveSlaAckState();
}

function shouldShowTimeoutAlert(eventId, repeatMinutes) {
    const id = String(eventId);
    if (slaTimeoutDoneOnce.has(id)) return false;
    const last = slaTimeoutLastAckAt.get(id);
    if (last == null) return true; // 首次超时
    if (!repeatMinutes || repeatMinutes <= 0) return false;
    return (Date.now() - last) >= repeatMinutes * 60000;
}

async function logSlaAlertToServer(alert) {
    if (!alert || !alert.eventId) return;
    try {
        const url = (window.Platform && window.Platform.api)
            ? window.Platform.api('/api/sla-alert-log')
            : '/api/sla-alert-log';
        await fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                eventId: alert.eventId,
                stage: alert.stage,
                is_repeat: !!alert.isRepeat,
                report_type: alert.reportType || '',
                priority: alert.priority,
                elapsed_minutes: alert.elapsedMinutes,
                warn_minutes: alert.warnMinutes,
                timeout_minutes: alert.timeoutMinutes,
                repeat_minutes: alert.repeatMinutes
            })
        });
        if (openEventDetailId && Number(openEventDetailId) === Number(alert.eventId)) {
            refreshOpenEventDrawer();
        }
    } catch (e) {
        console.log('SLA 日志写入失败', e && e.message ? e.message : e);
    }
}

/** 事件 SLA 当前状态：ok / warn / timeout（已到达现场或已完成返回 null） */
function slaStateOf(ev) {
    if (!ev || ev.status !== '未完成' || !rmsSlaSettings) return null;
    if (eventHasArrivedOnScene(ev.id)) return null;
    const parsed = parseDescriptionFields(ev.description || '');
    const reportType = parsed.report_type || parseReportTypeFromDescription(ev.description || '') || '其他问题求助';
    const priority = Number(ev.priority) || 3;
    const thresholds = resolveEventSla(reportType, priority);
    if (!thresholds) return null;
    const elapsed = eventAgeMinutes(ev);
    let stage = 'ok';
    if (elapsed >= thresholds.timeoutMinutes) stage = 'timeout';
    else if (elapsed >= thresholds.warnMinutes) stage = 'warn';
    return { stage, elapsed, thresholds, reportType, priority };
}

/** 事件卡片上的 SLA 持续状态：只要超时/临近就一直在，不依赖弹窗 */
function slaChipHtml(ev) {
    const st = slaStateOf(ev);
    if (!st || st.stage === 'ok') return '';
    const isTimeout = st.stage === 'timeout';
    const title = '预告 ' + st.thresholds.warnMinutes + ' 分 / 超时 ' + st.thresholds.timeoutMinutes +
        ' 分 已等待 ' + formatElapsedMinutes(st.elapsed);
    return '<span class="rg-call-sla ' + (isTimeout ? 'is-timeout' : 'is-warn') +
        '" title="' + escapeHtml(title) + '">' +
        (isTimeout ? 'SLA 超时' : 'SLA 临近') + ' ' + escapeHtml(formatElapsedMinutes(st.elapsed)) +
        '</span>';
}

/** 全局持续状态：有 SLA 风险时常驻左下状态区，点击打开通知中心 */
function updateSlaStatusPill() {
    if (!window.Feed) return;
    const counts = { warn: 0, timeout: 0 };
    (allEvents || []).forEach((ev) => {
        const st = slaStateOf(ev);
        if (!st) return;
        if (st.stage === 'warn') counts.warn += 1;
        else if (st.stage === 'timeout') counts.timeout += 1;
    });
    if (!counts.warn && !counts.timeout) {
        window.Feed.clearStatus('sla');
        return;
    }
    const bits = [];
    if (counts.timeout) bits.push(counts.timeout + ' 个超时');
    if (counts.warn) bits.push(counts.warn + ' 个临近');
    window.Feed.status('sla', {
        type: counts.timeout ? 'error' : 'warning',
        message: 'SLA：' + bits.join(' '),
        title: counts.timeout ? 'SLA 超时' : 'SLA 临近',
        action: { label: '查看通知', run: () => window.Feed.openCenter() },
        notify: false
    });
}

/** 一次提醒：通知中心留痕 + 一条非阻塞 Toast（可直接进事件详情），不再弹模态 */
function raiseSlaAlert(alert) {
    if (!alert || !window.Feed) return;
    const isTimeout = alert.stage === 'timeout';
    const level = isTimeout ? 'error' : 'warning';
    const title = isTimeout ? (alert.isRepeat ? '事件再次超时' : '事件已超时') : '事件 SLA 临近超时';
    const href = eventDetailUrl(alert.eventId);
    const message = (alert.title || '未填写地点') + ' 已等待 ' + formatElapsedMinutes(alert.elapsedMinutes);
    window.Feed.notify({
        key: 'sla:' + alert.eventId + ':' + alert.stage,
        level: level,
        category: 'SLA',
        title: title,
        message: message,
        href: href
    });
    window.Feed.toast(message, {
        type: level,
        title: title,
        key: 'sla-toast:' + alert.eventId + ':' + alert.stage + ':' + (alert.isRepeat ? 'r' : '1'),
        timeout: 8000,
        action: { label: '查看事件', run: () => { window.location.href = href; } }
    });
    logSlaAlertToServer(alert);
    ackSlaStage(alert);
    playSlaTone(alert.stage);
    pendingSlaAlert = alert;
}

function buildSlaCandidates() {
    if (!rmsSlaSettings) return [];
    const list = [];
    (allEvents || []).filter((ev) => ev.status === '未完成').forEach((ev) => {
        if (eventHasArrivedOnScene(ev.id)) {
            slaStoppedByArrive.add(String(ev.id));
            return;
        }
        const st = slaStateOf(ev);
        if (!st) return;
        const id = String(ev.id);
        let stage = null;
        let isRepeat = false;
        if (st.stage === 'timeout') {
            if (shouldShowTimeoutAlert(ev.id, st.thresholds.repeatMinutes)) {
                stage = 'timeout';
                isRepeat = slaTimeoutLastAckAt.has(id);
            }
        } else if (st.stage === 'warn' && !slaWarnAcked.has(id)) {
            stage = 'warn';
        }
        if (!stage) return;
        const parsed = parseDescriptionFields(ev.description || '');
        list.push({
            eventId: ev.id,
            stage,
            isRepeat,
            title: ev.title || '未填写地点',
            reportType: st.reportType,
            priority: st.priority,
            priorityLabel: SLA_PRIORITY_LABEL[st.priority] || '低优先级',
            contact: parsed.contact || '未填写',
            details: parsed.details || '',
            elapsedMinutes: st.elapsed,
            warnMinutes: st.thresholds.warnMinutes,
            timeoutMinutes: st.thresholds.timeoutMinutes,
            repeatMinutes: st.thresholds.repeatMinutes,
            rank: stage === 'timeout' ? 0 : 1
        });
    });
    list.sort((a, b) => a.rank - b.rank || b.elapsedMinutes - a.elapsedMinutes);
    return list;
}

function evaluateSlaAlerts() {
    if (!slaDashboardReady) return;
    // 清理已完成 / 已到达事件的状态
    const activeIds = new Set(
        (allEvents || []).filter((ev) => ev.status === '未完成').map((ev) => String(ev.id))
    );
    const cleanup = (store) => {
        if (store instanceof Set) {
            for (const key of Array.from(store)) {
                const id = String(key).split(':')[0];
                if (!activeIds.has(id)) store.delete(key);
            }
        } else if (store instanceof Map) {
            for (const key of Array.from(store.keys())) {
                if (!activeIds.has(String(key))) store.delete(key);
            }
        }
    };
    cleanup(slaWarnAcked);
    cleanup(slaTimeoutDoneOnce);
    cleanup(slaTimeoutLastAckAt);
    cleanup(slaStoppedByArrive);
    saveSlaAckState();

    stopSlaIfArrivedOnScene();
    updateSlaStatusPill();

    const candidates = buildSlaCandidates();
    if (!candidates.length) return;
    // 本轮候选全部写入通知中心；界面只出一条非阻塞 Toast，其余保持在列表与状态区可见
    candidates.forEach((item, index) => {
        if (index === 0) {
            raiseSlaAlert(item);
            return;
        }
        if (window.Feed) {
            window.Feed.notify({
                key: 'sla:' + item.eventId + ':' + item.stage,
                level: item.stage === 'timeout' ? 'error' : 'warning',
                category: 'SLA',
                title: item.stage === 'timeout' ? '事件已超时' : '事件 SLA 临近超时',
                message: (item.title || '未填写地点') + ' 已等待 ' + formatElapsedMinutes(item.elapsedMinutes),
                href: eventDetailUrl(item.eventId)
            });
        }
        logSlaAlertToServer(item);
        ackSlaStage(item);
    });
}

/** 当前派发弹窗锁定的事件 ID；0 表示需要选择事件（批量/人员行入口） */
let dispatchEventContextId = 0;
/** 事件上下文中「打开弹窗时已指派」的人员 ID：取消勾选即取消指派 */
let dispatchAssignBaseline = new Set();

/**
 * 统一派发弹窗（唯一入口）：
 * - eventId > 0：事件上下文，事件只读展示，不需要再选事件
 * - eventId = 0：批量派发 / 人员行派发，需要选择事件
 * options.preselectUserId：人员行进入时预选该人员
 */
function openDispatchModal(eventId, options) {
    const opts = options || {};
    const modal = document.getElementById('modal-batch-assign');
    const selectEl = document.getElementById('batch-assign-event');
    if (!modal || !selectEl) return;

    const activeEvents = (allEvents || []).filter((ev) => ev.status === '未完成');
    if (!activeEvents.length) {
        dcAlert('当前没有进行中的事件，请先上报事件');
        return;
    }

    dispatchEventContextId = parseInt(eventId, 10) || 0;
    let contextEvent = null;
    if (dispatchEventContextId) {
        contextEvent = activeEvents.find((ev) => Number(ev.id) === dispatchEventContextId) || null;
        if (!contextEvent) {
            dcAlert('该事件已完成或不存在');
            dispatchEventContextId = 0;
            return;
        }
    }

    if (opts.preselectUserId) {
        const target = (allUsers || []).find((u) => Number(u.id) === Number(opts.preselectUserId));
        if (target && Number(target.status) === 6) {
            dcAlert((opts.userLabel || '该人员') + ' 当前离线，无法派发');
            return;
        }
    }

    selectEl.innerHTML = activeEvents.map((ev) => {
        const type = parseReportTypeFromDescription(ev.description || '');
        const label = (type ? type + '：' : '') + (ev.title || ('#' + ev.id));
        return `<option value="${ev.id}">${escapeHtml(label)}</option>`;
    }).join('');

    const titleEl = document.getElementById('batch-assign-title');
    const ctxEl = document.getElementById('batch-assign-event-context');
    const ctxLabel = document.getElementById('batch-assign-event-label');
    const pickerEl = document.getElementById('batch-assign-event-picker');
    const hintEl = document.getElementById('batch-assign-hint');
    const confirmBtn = document.getElementById('btn-confirm-batch-assign');
    const noneBtn = document.getElementById('btn-batch-select-none');

    dispatchAssignBaseline = new Set(
        contextEvent
            ? (allUsers || []).filter((u) => Number(u.current_event_id) === dispatchEventContextId
                || Number(u.pending_event_id) === dispatchEventContextId).map((u) => Number(u.id))
            : []
    );

    if (contextEvent) {
        if (titleEl) titleEl.textContent = '指派人员';
        if (ctxEl) ctxEl.classList.remove('hidden');
        if (pickerEl) pickerEl.classList.add('hidden');
        if (hintEl) hintEl.classList.remove('hidden');
        if (confirmBtn) confirmBtn.textContent = '保存指派';
        if (noneBtn) noneBtn.textContent = '还原';
        if (ctxLabel) {
            ctxLabel.textContent = (contextEvent.event_no ? contextEvent.event_no + ' ' : '') +
                (contextEvent.title || ('事件 #' + contextEvent.id));
        }
    } else {
        if (titleEl) titleEl.textContent = opts.preselectUserId ? '派发人员' : '批量派发';
        if (ctxEl) ctxEl.classList.add('hidden');
        if (ctxLabel) ctxLabel.textContent = '';
        if (pickerEl) pickerEl.classList.remove('hidden');
        if (hintEl) hintEl.classList.add('hidden');
        if (confirmBtn) confirmBtn.textContent = '确认派发';
        if (noneBtn) noneBtn.textContent = '清空';
        selectEl.value = String(activeEvents[0].id);
    }

    const targetEventId = dispatchEventContextId || Number(selectEl.value) || 0;
    fillBatchAssignUserList(targetEventId, opts.preselectUserId || 0);
    modal.classList.remove('hidden');
}

function batchAssignStatusLabel(status) {
    const map = {
        1: '待命',
        2: '不可用',
        3: '响应中',
        4: '到达现场',
        5: '紧急',
        6: '离线'
    };
    return map[Number(status)] || '未知';
}

function fillBatchAssignUserList(preselectEventId, preselectUserId) {
    const listEl = document.getElementById('batch-assign-user-list');
    if (!listEl) return;
    const eventId = preselectEventId
        || Number((document.getElementById('batch-assign-event') || {}).value)
        || 0;
    // 已指派人员即使离线也要列出，否则无法取消指派
    const candidates = (allUsers || []).filter((u) =>
        Number(u.status) !== 6 || dispatchAssignBaseline.has(Number(u.id))
    );
    if (!candidates.length) {
        listEl.innerHTML = '<div class="dc-list-state">没有可派发的人员，离线人员不会出现在这里</div>';
        return;
    }
    const sorted = [...candidates].sort((a, b) => {
        const sa = Number(a.status) === 1 ? 0 : 1;
        const sb = Number(b.status) === 1 ? 0 : 1;
        if (sa !== sb) return sa - sb;
        return personDisplayName(a).localeCompare(personDisplayName(b), 'zh');
    });
    listEl.innerHTML = sorted.map((u) => {
        const assigned = !!eventId && (Number(u.current_event_id) === Number(eventId)
            || Number(u.pending_event_id) === Number(eventId));
        const preset = !!preselectUserId && Number(u.id) === Number(preselectUserId);
        const name = personDisplayName(u);
        const assignedHint = assigned
            ? (dispatchEventContextId ? ' 已指派（取消勾选即取消指派）' : ' 已在本事件')
            : '';
        return `
            <label class="dc-pick${(assigned || preset) ? ' is-marked' : ''}">
                <input type="checkbox" class="batch-assign-user" value="${u.id}"
                    data-status="${Number(u.status)}" data-assigned="${assigned ? 1 : 0}" ${(assigned || preset) ? 'checked' : ''}>
                <span class="dc-pick-main">
                    <strong>${escapeHtml(name)}</strong>
                    <small>${batchAssignStatusLabel(u.status)}${u.event_title ? ' 当前：' + escapeHtml(u.event_title) : ''}${assignedHint}</small>
                </span>
            </label>
        `;
    }).join('');
}

/** socket 请求 Promise 化：统一等待服务端 ack */
function emitEventAck(name, payload) {
    return new Promise((resolve) => {
        if (!socket) { resolve({ success: false, message: '未连接调度服务' }); return; }
        socket.emit(name, payload, (resp) => resolve(resp || {}));
    });
}

async function confirmBatchAssign() {
    const selectEl = document.getElementById('batch-assign-event');
    const eventId = dispatchEventContextId || parseInt(selectEl && selectEl.value, 10);
    if (!eventId) {
        dcAlert('请先选择要派发的目标事件');
        return;
    }
    const boxes = Array.from(document.querySelectorAll('.batch-assign-user'));
    const checkedIds = boxes.filter((el) => el.checked)
        .map((el) => parseInt(el.value, 10)).filter((id) => id > 0);
    // 新增勾选 → 指派；取消勾选原本已指派的人员 → 取消指派
    const toAssign = checkedIds.filter((id) => !dispatchAssignBaseline.has(id));
    const toUnassign = boxes
        .filter((el) => !el.checked && el.getAttribute('data-assigned') === '1')
        .map((el) => parseInt(el.value, 10)).filter((id) => id > 0);

    if (!toAssign.length && !toUnassign.length) {
        dcAlert(dispatchEventContextId ? '未做任何变更' : '请至少勾选一名队员');
        return;
    }

    const ev = (allEvents || []).find((e) => Number(e.id) === eventId);
    const title = (ev && ev.title) || ('#' + eventId);
    const changes = [];
    if (toAssign.length) changes.push('新指派 ' + toAssign.length + ' 人');
    if (toUnassign.length) changes.push('取消指派 ' + toUnassign.length + ' 人');
    const ok = await UI.confirm({
        title: dispatchEventContextId ? '确认指派变更' : '确认派发',
        message: `确认对「${title}」${changes.join('，')}？`,
        confirmText: dispatchEventContextId ? '保存指派' : '确认派发',
        danger: !toAssign.length && !!toUnassign.length
    });
    if (!ok) return;

    const btn = document.getElementById('btn-confirm-batch-assign');
    const defaultText = dispatchEventContextId ? '保存指派' : '确认派发';
    if (btn) {
        btn.disabled = true;
        btn.textContent = '保存中…';
    }

    try {
        let assigned = 0;
        let skipped = 0;
        if (toAssign.length) {
            const resp = await emitEventAck('batch_assign_event', { eventId, userIds: toAssign });
            if (!resp || resp.success === false) {
                dcAlert((resp && resp.message) || '派发失败', 'error');
                return;
            }
            assigned = resp.assigned != null ? resp.assigned : toAssign.length;
            skipped = resp.skipped != null ? resp.skipped : 0;
        }
        let unassigned = 0;
        const failed = [];
        for (const userId of toUnassign) {
            const res = await emitEventAck('unassign_event', { userId, eventId });
            if (res && res.success === false) failed.push(res.message || '取消失败');
            else unassigned += 1;
        }

        const modal = document.getElementById('modal-batch-assign');
        if (modal) modal.classList.add('hidden');
        dispatchAssignBaseline = new Set();

        const msgs = [];
        if (toAssign.length) msgs.push(`新指派 ${assigned} 人` + (skipped ? `，跳过 ${skipped} 人` : ''));
        if (toUnassign.length) msgs.push(`取消指派 ${unassigned} 人`);
        if (failed.length) msgs.push(`失败 ${failed.length} 人：${failed[0]}`);
        dcAlert(msgs.join('；') || '已完成', failed.length ? 'warning' : 'success');
        loadOverview();
        schedulePersonnelRefresh();
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = defaultText;
        }
    }
}

let unicastTargetUserId = null;

function selectedChannel(name) {
    const el = document.querySelector(`input[name="${name}"]:checked`);
    return el ? el.value : '';
}

async function openBroadcastHistoryModal() {
    const modal = document.getElementById('modal-broadcast-history');
    const listEl = document.getElementById('broadcast-history-list');
    if (!modal || !listEl) return;
    listEl.innerHTML = '<div class="dc-list-state">正在加载…</div>';
    modal.classList.remove('hidden');
    try {
        const res = await fetch('/api/broadcast-history?limit=80', { credentials: 'same-origin' });
        const data = await res.json();
        if (!data.success) {
            listEl.innerHTML = `<div class="dc-list-state is-error">${escapeHtml(data.message || '读取失败')}</div>`;
            return;
        }
        const rows = data.messages || [];
        if (!rows.length) {
            listEl.innerHTML = '<div class="dc-list-state">还没有发过广播</div>';
            return;
        }
        listEl.innerHTML = rows.map((m) => {
            const time = m.created_at
                ? new Date(m.created_at).toLocaleString('zh-CN', { hour12: false })
                : '';
            const ch = m.channel === 'all' ? '终端+企微' : (m.channel === 'wecom' ? '企微' : '终端');
            return `<div class="dc-history-item">
                <div class="dc-history-meta">
                    <span>${escapeHtml(m.actor_username || '—')}，${escapeHtml(ch)}，${Number(m.recipient_count) || 0} 人</span>
                    <time>${escapeHtml(time)}</time>
                </div>
                <div class="dc-history-scope">${escapeHtml(m.scope_label || '广播')}</div>
                <div class="dc-history-text">${escapeHtml(m.message || '')}</div>
            </div>`;
        }).join('');
    } catch (err) {
        listEl.innerHTML = '<div class="dc-list-state is-error">加载失败，请稍后再试</div>';
    }
}

async function openUnicastHistoryModal(userId, displayName) {
    const modal = document.getElementById('modal-unicast-history');
    const nameEl = document.getElementById('unicast-history-name');
    const listEl = document.getElementById('unicast-history-list');
    if (!modal || !listEl) return;
    if (nameEl) nameEl.textContent = displayName || '未命名';
    listEl.innerHTML = '<div class="dc-list-state">正在加载…</div>';
    modal.classList.remove('hidden');
    try {
        const res = await fetch('/api/users/' + encodeURIComponent(userId) + '/unicast-history?limit=100', {
            credentials: 'same-origin'
        });
        const data = await res.json();
        if (!data.success) {
            listEl.innerHTML = `<div class="dc-list-state is-error">${escapeHtml(data.message || '读取失败')}</div>`;
            return;
        }
        const rows = data.messages || [];
        if (!rows.length) {
            listEl.innerHTML = '<div class="dc-list-state">还没有给这个人发过单呼</div>';
            return;
        }
        listEl.innerHTML = rows.map((m) => {
            const time = m.created_at
                ? new Date(m.created_at).toLocaleString('zh-CN', { hour12: false })
                : '';
            const ch = m.channel === 'all' ? '终端+企微' : (m.channel === 'wecom' ? '企微' : '终端');
            return `<div class="dc-history-item">
                <div class="dc-history-meta">
                    <span>${escapeHtml(m.actor_username || '—')}，${escapeHtml(ch)}</span>
                    <time>${escapeHtml(time)}</time>
                </div>
                <div class="dc-history-text">${escapeHtml(m.message || '')}</div>
            </div>`;
        }).join('');
    } catch (err) {
        listEl.innerHTML = '<div class="dc-list-state is-error">加载失败，请稍后再试</div>';
    }
}

function openUnicastModal(userId, displayName) {
    unicastTargetUserId = userId;
    const modal = document.getElementById('modal-unicast');
    const nameEl = document.getElementById('unicast-target-name');
    const idEl = document.getElementById('unicast-target-id');
    const msgEl = document.getElementById('unicast-message');
    if (!modal) return;
    if (nameEl) nameEl.textContent = displayName || '未命名';
    if (idEl) idEl.value = String(userId || '');
    if (msgEl) msgEl.value = '';
    const allRadio = document.querySelector('input[name="unicast_channel"][value="all"]');
    if (allRadio) allRadio.checked = true;
    modal.classList.remove('hidden');
}

function confirmUnicast() {
    const userId = unicastTargetUserId || parseInt((document.getElementById('unicast-target-id') || {}).value, 10);
    const message = (document.getElementById('unicast-message') || {}).value;
    const channel = selectedChannel('unicast_channel');
    const text = String(message || '').trim();
    if (!userId) {
        dcAlert('未选择队员');
        return;
    }
    if (!text) {
        dcAlert('请填写通知内容');
        return;
    }
    if (!channel) {
        dcAlert('请选择发送渠道');
        return;
    }
    const btn = document.getElementById('btn-confirm-unicast');
    if (btn) {
        btn.disabled = true;
        btn.textContent = '发送中…';
    }
    socket.emit('unicast_message', { userId, message: text, channel }, (resp) => {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '发送';
        }
        if (!resp || !resp.success) {
            dcAlert((resp && resp.message) || '单呼发送失败', 'error');
            return;
        }
        const modal = document.getElementById('modal-unicast');
        if (modal) modal.classList.add('hidden');
        dcAlert('单呼已发送', 'success');
    });
}

let broadcastScopeMode = 'all'; // all | groups | users
let broadcastSelectedAgencies = new Set();
let broadcastSelectedUserIds = new Set();

function isBroadcastIncludeUnavailable() {
    const el = document.getElementById('broadcast-include-unavailable');
    return !!(el && el.checked);
}

function collectBroadcastAgencyNames() {
    const fromSettings = (agencyListFromSettings || []).slice();
    const fromUsers = [];
    (allUsers || []).forEach((u) => {
        const ag = String(u.agency || '').trim();
        if (ag) fromUsers.push(ag);
    });
    const names = [];
    const seen = new Set();
    [...fromSettings, ...fromUsers].forEach((n) => {
        if (!n || seen.has(n)) return;
        seen.add(n);
        names.push(n);
    });
    return names;
}

/** 与人员列表一致：排除离线(6)；可选排除不可用(2)。不排除当前登录账号。 */
function parseUserStatus(u) {
    const s = parseInt(u && u.status, 10);
    return Number.isFinite(s) ? s : null;
}

function filterBroadcastStatus(users, includeUnavailable) {
    return (users || []).filter((u) => {
        const s = parseUserStatus(u);
        if (s == null) return false;
        if (s === 6) return false;
        if (!includeUnavailable && s === 2) return false;
        return true;
    });
}

function getBroadcastTargetsPreview() {
    const includeUnavailable = isBroadcastIncludeUnavailable();
    const source = Array.isArray(allUsers) ? allUsers : [];
    if (broadcastScopeMode === 'users') {
        const idSet = broadcastSelectedUserIds;
        const picked = source.filter((u) => idSet.has(Number(u.id)));
        return filterBroadcastStatus(picked, includeUnavailable);
    }
    let base = filterBroadcastStatus(source, includeUnavailable);
    if (broadcastScopeMode === 'all') return base;
    if (!broadcastSelectedAgencies.size) return [];
    return base.filter((u) => {
        const ag = String(u.agency || '').trim();
        if (!ag) return broadcastSelectedAgencies.has('__none__');
        return broadcastSelectedAgencies.has(ag);
    });
}

function statusShortLabel(status) {
    const s = Number(status);
    return STATUS_TEXT[s] || ('状态' + s);
}

function renderBroadcastUserPickList() {
    const listEl = document.getElementById('broadcast-user-list');
    if (!listEl) return;
    const includeUnavailable = isBroadcastIncludeUnavailable();
    // 自选列表：展示非离线；不可用是否出现取决于勾选
    const candidates = filterBroadcastStatus(allUsers || [], includeUnavailable)
        .slice()
        .sort((a, b) => personDisplayName(a).localeCompare(personDisplayName(b), 'zh'));
    if (!candidates.length) {
        listEl.innerHTML = '<div class="dc-list-state">没有可选的人员</div>';
        return;
    }
    listEl.innerHTML = candidates.map((u) => {
        const id = Number(u.id);
        const checked = broadcastSelectedUserIds.has(id) ? 'checked' : '';
        const agency = String(u.agency || '').trim();
        return `
            <label class="dc-pick is-compact">
                <input type="checkbox" class="broadcast-user-cb" value="${id}" ${checked}>
                <span class="dc-pick-main"><strong>${escapeHtml(personDisplayName(u))}</strong> <small>${escapeHtml(statusShortLabel(u.status))}</small></span>
                ${agency ? `<span class="dc-pick-side">${escapeHtml(agency)}</span>` : ''}
            </label>
        `;
    }).join('');
}

function syncBroadcastUserPickVisibility() {
    const wrap = document.getElementById('broadcast-user-pick-wrap');
    if (!wrap) return;
    if (broadcastScopeMode === 'users') {
        wrap.classList.remove('hidden');
        renderBroadcastUserPickList();
    } else {
        wrap.classList.add('hidden');
    }
}

function updateBroadcastPreview() {
    const targets = getBroadcastTargetsPreview();
    const countEl = document.getElementById('broadcast-preview-count');
    const namesEl = document.getElementById('broadcast-preview-names');
    if (countEl) countEl.textContent = String(targets.length);
    if (namesEl) {
        if (!targets.length) {
            const source = Array.isArray(allUsers) ? allUsers : [];
            const offline = source.filter((u) => parseUserStatus(u) === 6).length;
            const unavailable = source.filter((u) => parseUserStatus(u) === 2).length;
            if (broadcastScopeMode === 'users') {
                namesEl.textContent = '请在上方勾选人员';
            } else if (broadcastScopeMode === 'groups') {
                namesEl.textContent = '请点选上方分区，可多选';
            } else if (!source.length) {
                namesEl.textContent = '人员数据尚未加载，请稍候再开广播，或刷新页面';
            } else {
                namesEl.textContent = `当前没有符合条件的人（共 ${source.length} 人：离线 ${offline}，不可用 ${unavailable}）。若对方是「不可用」，请勾选下方选项。`;
            }
        } else {
            namesEl.textContent = targets.map((u) => personDisplayName(u)).join('、');
        }
    }
    const btn = document.getElementById('btn-confirm-broadcast');
    if (btn && btn.textContent !== '发送中…') btn.disabled = targets.length === 0;
}

function renderBroadcastScopeChips() {
    const box = document.getElementById('broadcast-scope-chips');
    if (!box) return;
    const agencyNames = collectBroadcastAgencyNames();
    const chipClass = (active) => active ? 'broadcast-scope-chip is-active' : 'broadcast-scope-chip';

    let html = `<button type="button" data-scope="__all__" class="${chipClass(broadcastScopeMode === 'all')}">全体</button>`;
    html += `<button type="button" data-scope="__users__" class="${chipClass(broadcastScopeMode === 'users')}">自选人员</button>`;
    agencyNames.forEach((name) => {
        const active = broadcastScopeMode === 'groups' && broadcastSelectedAgencies.has(name);
        html += `<button type="button" data-scope="${escapeHtml(name)}" class="${chipClass(active)}">${escapeHtml(name)}</button>`;
    });
    const noneActive = broadcastScopeMode === 'groups' && broadcastSelectedAgencies.has('__none__');
    html += `<button type="button" data-scope="__none__" class="${chipClass(noneActive)}">未分区</button>`;
    box.innerHTML = html;
}

function onBroadcastScopeChipClick(scope) {
    if (scope === '__all__') {
        broadcastScopeMode = 'all';
        broadcastSelectedAgencies.clear();
        broadcastSelectedUserIds.clear();
    } else if (scope === '__users__') {
        broadcastScopeMode = 'users';
        broadcastSelectedAgencies.clear();
    } else {
        broadcastScopeMode = 'groups';
        broadcastSelectedUserIds.clear();
        if (broadcastSelectedAgencies.has(scope)) {
            broadcastSelectedAgencies.delete(scope);
        } else {
            broadcastSelectedAgencies.add(scope);
        }
        if (!broadcastSelectedAgencies.size) {
            broadcastScopeMode = 'all';
        }
    }
    renderBroadcastScopeChips();
    syncBroadcastUserPickVisibility();
    updateBroadcastPreview();
}

function openBroadcastModal() {
    const modal = document.getElementById('modal-broadcast');
    if (!modal) return;
    // 若 socket 名单未写入，回退到仪表盘缓存
    if ((!allUsers || !allUsers.length) && latestDashboardUsers && latestDashboardUsers.length) {
        allUsers = latestDashboardUsers.slice();
    }
    broadcastScopeMode = 'all';
    broadcastSelectedAgencies = new Set();
    broadcastSelectedUserIds = new Set();
    const includeCb = document.getElementById('broadcast-include-unavailable');
    if (includeCb) includeCb.checked = false;
    renderBroadcastScopeChips();
    syncBroadcastUserPickVisibility();
    updateBroadcastPreview();
    const msgEl = document.getElementById('broadcast-message');
    if (msgEl) msgEl.value = '';
    const allRadio = document.querySelector('input[name="broadcast_channel"][value="all"]');
    if (allRadio) allRadio.checked = true;
    modal.classList.remove('hidden');
}

function confirmBroadcast() {
    const message = String((document.getElementById('broadcast-message') || {}).value || '').trim();
    const channel = selectedChannel('broadcast_channel');
    const includeUnavailable = isBroadcastIncludeUnavailable();
    const preview = getBroadcastTargetsPreview();

    let agencies = ['__all__'];
    let userIds = [];
    if (broadcastScopeMode === 'groups') {
        agencies = [...broadcastSelectedAgencies];
        if (!agencies.length) {
            dcAlert('请选择全体、分区或自选人员');
            return;
        }
    } else if (broadcastScopeMode === 'users') {
        agencies = [];
        userIds = [...broadcastSelectedUserIds];
        if (!userIds.length) {
            dcAlert('请至少勾选一名人员');
            return;
        }
    }

    if (!preview.length) {
        dcAlert('所选范围内没有可通知人员（已排除离线' + (includeUnavailable ? '' : '与不可用') + '）');
        return;
    }
    if (!message) {
        dcAlert('请填写广播内容');
        return;
    }
    if (!channel) {
        dcAlert('请选择发送渠道');
        return;
    }

    const btn = document.getElementById('btn-confirm-broadcast');
    if (btn) {
        btn.disabled = true;
        btn.textContent = '发送中…';
    }
    socket.emit('broadcast_message', {
        message,
        channel,
        agencies,
        userIds,
        includeUnavailable
    }, (resp) => {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '发送广播';
            updateBroadcastPreview();
        }
        if (!resp || !resp.success) {
            dcAlert((resp && resp.message) || '广播发送失败', 'error');
            return;
        }
        const modal = document.getElementById('modal-broadcast');
        if (modal) modal.classList.add('hidden');
        const bits = [`已发送给 ${resp.count != null ? resp.count : 0} 人`];
        if (channel === 'terminal' || channel === 'all') {
            bits.push(`终端在线 ${resp.terminal_connected != null ? resp.terminal_connected : 0}`);
        }
        if ((channel === 'wecom' || channel === 'all') && resp.wecom_skipped) {
            bits.push('企微未配置或发送被跳过');
            dcAlert(bits.join(' '));
            return;
        }
        dcAlert(bits.join(' '), 'success');
    });
}

/* ---------- 本次指挥官 ---------- */
function renderCommanderSummary() {
    const el = document.getElementById('commander-summary');
    if (!el) return;
    const list = commanderProfiles || [];
    const names = list.map((c) => personDisplayName(c)).filter(Boolean);
    if (!names.length) {
        el.textContent = '指挥官：未设置';
        el.title = '未设置指挥官：新事件与事件完成通知全体非离线成员';
        return;
    }
    el.textContent = '指挥官：' + names.join('、');
    const noPhone = list.filter((c) => c.has_phone === false).map((c) => personDisplayName(c));
    el.title = noPhone.length
        ? `未绑定手机号（收不到企业微信）：${noPhone.join('、')}`
        : '新事件与事件完成只通知指挥官';
}

function renderCommanderPickList() {
    const listEl = document.getElementById('commander-user-list');
    if (!listEl) return;
    const candidates = (latestDashboardUsers || []).slice()
        .sort((a, b) => personDisplayName(a).localeCompare(personDisplayName(b), 'zh'));
    if (!candidates.length) {
        listEl.innerHTML = '<div class="dc-list-state">正在加载人员…</div>';
        return;
    }
    listEl.innerHTML = candidates.map((u) => {
        const id = Number(u.id);
        const checked = commanderIds.has(id) ? 'checked' : '';
        const agency = String(u.agency || '').trim();
        return `
            <label class="dc-pick is-compact">
                <input type="checkbox" class="commander-user-cb" value="${id}" ${checked}>
                <span class="dc-pick-main"><strong>${escapeHtml(personDisplayName(u))}</strong> <small>${escapeHtml(statusShortLabel(u.status))}</small></span>
                ${agency ? `<span class="dc-pick-side">${escapeHtml(agency)}</span>` : ''}
            </label>
        `;
    }).join('');
}

function setCommandersMsg(text, isError) {
    const msg = document.getElementById('commanders-msg');
    if (!msg) return;
    msg.textContent = text || '';
    msg.className = isError ? 'dc-modal-msg is-error' : 'dc-modal-msg';
}

function openCommandersModal() {
    setCommandersMsg('');
    renderCommanderPickList();
    const modal = document.getElementById('modal-commanders');
    if (modal) modal.classList.remove('hidden');
}

function closeCommandersModal() {
    const modal = document.getElementById('modal-commanders');
    if (modal) modal.classList.add('hidden');
}

function confirmCommanders() {
    const listEl = document.getElementById('commander-user-list');
    const ids = listEl
        ? Array.from(listEl.querySelectorAll('.commander-user-cb:checked')).map((cb) => Number(cb.value))
        : [];
    if (!socket) return;
    socket.emit('set_commanders', { userIds: ids }, (resp) => {
        if (!resp || !resp.success) {
            setCommandersMsg((resp && resp.message) || '保存失败，请重试', true);
            return;
        }
        setCommandersMsg('');
        closeCommandersModal();
        if (resp.no_phone && resp.no_phone.length) {
            dcAlert(resp.message || '部分指挥官未绑定手机号，收不到企业微信通知');
        }
    });
}

function bindCommanderControls() {
    const btnOpen = document.getElementById('btn-commanders');
    if (btnOpen) btnOpen.addEventListener('click', openCommandersModal);
    const btnClose = document.getElementById('btn-close-commanders');
    if (btnClose) btnClose.addEventListener('click', closeCommandersModal);
    const btnConfirm = document.getElementById('btn-confirm-commanders');
    if (btnConfirm) btnConfirm.addEventListener('click', confirmCommanders);
    const btnAll = document.getElementById('btn-commander-pick-all');
    if (btnAll) btnAll.addEventListener('click', () => {
        document.querySelectorAll('#commander-user-list .commander-user-cb').forEach((cb) => { cb.checked = true; });
    });
    const btnNone = document.getElementById('btn-commander-pick-none');
    if (btnNone) btnNone.addEventListener('click', () => {
        document.querySelectorAll('#commander-user-list .commander-user-cb').forEach((cb) => { cb.checked = false; });
    });
    const modal = document.getElementById('modal-commanders');
    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeCommandersModal();
        });
    }
    renderCommanderSummary();
}

function bindAdminActions() {
    bindCommanderControls();
    const personnelListEl = document.getElementById('personnel-list');
    if (personnelListEl && !personnelListEl.dataset.bound) {
        personnelListEl.dataset.bound = '1';
        personnelListEl.addEventListener('click', (e) => {
            const actionEl = e.target.closest('[data-action]');
            if (!actionEl || !personnelListEl.contains(actionEl)) return;
            const action = actionEl.getAttribute('data-action');
            if (action === 'open-personnel') {
                savePersonnelUi({ scroll: personnelListEl.scrollTop });
                gotoPersonnelDetail(actionEl.getAttribute('data-personnel-id'));
                return;
            }
            if (action === 'open-unicast') {
                const uid = Number(actionEl.getAttribute('data-user-id')) || 0;
                if (!uid) return;
                const card = actionEl.closest('.rg-person');
                const nameEl = card ? card.querySelector('.rg-person-name-text') : null;
                openUnicastModal(uid, nameEl ? nameEl.textContent.trim() : '');
                return;
            }
            if (action === 'person-card') {
                const view = (window.DispatchConsole && typeof window.DispatchConsole.getView === 'function')
                    ? window.DispatchConsole.getView() : '';
                if (view === 'personnel') {
                    savePersonnelUi({ scroll: personnelListEl.scrollTop });
                    gotoPersonnelDetail(actionEl.getAttribute('data-personnel-id'));
                } else {
                    const pid = Number(actionEl.getAttribute('data-personnel-id')) || 0;
                    const uid = Number(actionEl.getAttribute('data-user-id')) || 0;
                    if (view === 'overview' || view === 'dashboard') {
                        const row = rosterRows().find((r) => (pid && Number(r.personnelId) === pid)
                            || (uid && r.account && Number(r.account.id) === uid)) || null;
                        setOverviewFilter({
                            type: 'person',
                            id: pid || uid,
                            personnelId: pid,
                            userId: uid,
                            label: '人员：' + ((row && row.name) || '该人员')
                        });
                    }
                    focusPersonOnMap(pid);
                }
                return;
            }
        });
        // 键盘可达：卡片回车/空格与点击行为一致
        personnelListEl.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            if (e.target.closest('button')) return;
            const row = e.target.closest('.rg-person[data-action="person-card"]');
            if (!row) return;
            e.preventDefault();
            const view = (window.DispatchConsole && typeof window.DispatchConsole.getView === 'function')
                ? window.DispatchConsole.getView() : '';
            if (view === 'personnel') {
                savePersonnelUi({ scroll: personnelListEl.scrollTop });
                gotoPersonnelDetail(row.getAttribute('data-personnel-id'));
            } else {
                const pid = Number(row.getAttribute('data-personnel-id')) || 0;
                const uid = Number(row.getAttribute('data-user-id')) || 0;
                if (view === 'overview' || view === 'dashboard') {
                    const target = rosterRows().find((r) => (pid && Number(r.personnelId) === pid)
                        || (uid && r.account && Number(r.account.id) === uid)) || null;
                    setOverviewFilter({
                        type: 'person',
                        id: pid || uid,
                        personnelId: pid,
                        userId: uid,
                        label: '人员：' + ((target && target.name) || '该人员')
                    });
                }
                focusPersonOnMap(pid);
            }
        });
        // 视图切换后刷新卡片提示语（总览=定位，人员=详情）
        document.addEventListener('dc:view', (e) => {
            const view = e.detail && e.detail.view;
            if (view === 'overview' || view === 'dashboard' || view === 'personnel') setTimeout(renderPersonnelPanel, 0);
        });
    }

    // 总览过滤条：清除过滤
    const filterClearBtn = document.getElementById('dc-filter-clear');
    if (filterClearBtn && !filterClearBtn.dataset.bound) {
        filterClearBtn.dataset.bound = '1';
        filterClearBtn.addEventListener('click', clearOverviewFilter);
    }

    // 单位详情：成员卡片同样跳统一人员详情路由
    const unitMembersEl = document.getElementById('rg-unit-members');
    if (unitMembersEl && !unitMembersEl.dataset.bound) {
        unitMembersEl.dataset.bound = '1';
        unitMembersEl.addEventListener('click', (e) => {
            const row = e.target.closest('.rg-person[data-personnel-id]');
            if (!row) return;
            e.preventDefault();
            gotoPersonnelDetail(row.getAttribute('data-personnel-id'));
        });
    }

    const btnOpen = document.getElementById('btn-admin-add-event');
    bindExportActivitySummary();
    const newEventPage = document.getElementById('rg-new-event-page');
    const btnClose = document.getElementById('btn-close-admin-add-modal');
    const btnCancel = document.getElementById('btn-cancel-admin-add-event');
    const form = document.getElementById('form-admin-add-event');
    const locationChip = document.getElementById('admin-event-location-chip');
    const pickLocationBtn = document.getElementById('btn-pick-event-location');
    const pickCenterBtn = document.getElementById('btn-pick-event-center');
    const qrPickSelect = document.getElementById('admin-event-qr-pick');
    const eventUserListEl = document.getElementById('admin-event-user-list');
    const eventSubmitBtn = document.getElementById('btn-submit-admin-event');
    let pendingEventLocation = null;
    let eventQrPoints = [];
    let eventQrPointsLoading = false;

    function renderEventUserList() {
        if (!eventUserListEl) return;
        const candidates = (allUsers || []).filter((u) => Number(u.status) !== 6);
        if (!candidates.length) {
            eventUserListEl.innerHTML = '<div class="dc-list-state">现在没有在线人员，可以先提交，稍后再派发</div>';
            return;
        }
        const sorted = [...candidates].sort((a, b) => {
            const sa = Number(a.status) === 1 ? 0 : 1;
            const sb = Number(b.status) === 1 ? 0 : 1;
            if (sa !== sb) return sa - sb;
            return personDisplayName(a).localeCompare(personDisplayName(b), 'zh');
        });
        eventUserListEl.innerHTML = sorted.map((u) => `
            <label class="dc-pick">
                <input type="checkbox" class="admin-event-user" value="${Number(u.id)}" data-status="${Number(u.status)}">
                <span class="dc-pick-main">
                    <strong>${escapeHtml(personDisplayName(u))}</strong>
                    <small>${escapeHtml(batchAssignStatusLabel(u.status))}${u.event_title ? ' 当前：' + escapeHtml(u.event_title) : ''}</small>
                </span>
            </label>`).join('');
    }

    function hasFiniteNumber(v) {
        return v != null && v !== '' && Number.isFinite(Number(v));
    }

    function formatEventLocationText(loc) {
        if (!loc) return '';
        const label = loc.location_label || loc.label || '';
        if (loc.location_type === 'indoor') {
            const place = [loc.building_name || loc.building_id, loc.floor_name || loc.floor_id, loc.zone_name || loc.zone_id]
                .filter(Boolean).join(' ');
            const xy = (hasFiniteNumber(loc.x) && hasFiniteNumber(loc.y))
                ? ' 平面坐标 ' + Math.round(Number(loc.x) * 100) + '% / ' + Math.round(Number(loc.y) * 100) + '%'
                : '';
            return (label ? label + ' ' : '') + '室内 ' + (place || '已选楼层') + xy;
        }
        const coord = (hasFiniteNumber(loc.latitude) && hasFiniteNumber(loc.longitude))
            ? (Number(loc.latitude).toFixed(6) + ', ' + Number(loc.longitude).toFixed(6))
            : '';
        return (label ? label + ' ' : '') + '室外 ' + coord;
    }

    /** 已能从位置得到的信息不再要求手输：地点为空时自动带入 */
    function autoFillEventTitle(loc) {
        const titleEl = document.getElementById('admin-event-title');
        if (!titleEl || titleEl.value.trim() || !loc) return;
        const label = loc.location_label || loc.label;
        if (label) {
            titleEl.value = label;
            return;
        }
        if (loc.location_type === 'indoor') {
            titleEl.value = [loc.building_name || loc.building_id, loc.floor_name || loc.floor_id, loc.zone_name]
                .filter(Boolean).join(' ') || '室内事件';
            return;
        }
        if (hasFiniteNumber(loc.latitude) && hasFiniteNumber(loc.longitude)) {
            titleEl.value = '地图选点 ' + Number(loc.latitude).toFixed(5) + ', ' + Number(loc.longitude).toFixed(5);
        }
    }

    function applyEventLocation(loc) {
        if (!loc) return;
        pendingEventLocation = loc;
        autoFillEventTitle(loc);
        renderEventLocationChip();
    }

    function renderEventLocationChip() {
        if (!locationChip) return;
        const loc = pendingEventLocation;
        if (!loc) {
            locationChip.className = '';
            locationChip.textContent = '尚未选择位置';
            return;
        }
        locationChip.className = 'is-set';
        locationChip.textContent = '已选位置：' + formatEventLocationText(loc);
    }

    /** 二维码点位 → 事件位置（不复制二维码管理功能，只读取现有点位） */
    function locationFromQrPoint(q) {
        if (!q) return null;
        const label = q.location_label || q.name || '';
        if (q.location_type === 'indoor') {
            if (!q.building_id || !q.floor_id || !hasFiniteNumber(q.x) || !hasFiniteNumber(q.y)) return null;
            return {
                location_type: 'indoor',
                building_id: q.building_id,
                floor_id: q.floor_id,
                floor_plan_id: q.floor_plan_id || null,
                x: Number(q.x),
                y: Number(q.y),
                zone_id: q.zone_id || null,
                building_name: q.building_name || '',
                floor_name: q.floor_name || '',
                zone_name: q.zone_name || '',
                location_label: label,
                source: 'qr'
            };
        }
        if (!hasFiniteNumber(q.latitude) || !hasFiniteNumber(q.longitude)) return null;
        return {
            location_type: 'outdoor',
            latitude: Number(q.latitude),
            longitude: Number(q.longitude),
            location_label: label,
            source: 'qr'
        };
    }

    function renderEventQrOptions() {
        if (!qrPickSelect) return;
        const current = qrPickSelect.value;
        if (eventQrPointsLoading && !eventQrPoints.length) {
            qrPickSelect.innerHTML = '<option value="">正在读取二维码点位…</option>';
            return;
        }
        if (!eventQrPoints.length) {
            qrPickSelect.innerHTML = '<option value="">暂无可用二维码点位</option>';
            return;
        }
        qrPickSelect.innerHTML = '<option value="">选择二维码点位（可选）</option>' + eventQrPoints.map((q, i) => {
            const kind = q.location_type === 'indoor' ? '室内' : '室外';
            const name = q.name || ('二维码 #' + q.id);
            const label = q.location_label || '';
            const extra = (label && label !== name && label.indexOf(name) === -1) ? (' ' + label) : '';
            return '<option value="' + i + '">' + escapeHtml(kind + ' ' + name + extra) + '</option>';
        }).join('');
        if (current !== '' && eventQrPoints[Number(current)]) qrPickSelect.value = current;
    }

    async function loadEventQrPoints(force) {
        if (!qrPickSelect) return;
        if (eventQrPointsLoading) return;
        if (eventQrPoints.length && !force) {
            renderEventQrOptions();
            return;
        }
        eventQrPointsLoading = true;
        renderEventQrOptions();
        try {
            const res = await fetch('/rms/api/map/qr-points', { credentials: 'same-origin', cache: 'no-store' });
            const data = await res.json().catch(() => ({}));
            eventQrPoints = Array.isArray(data.qr_points) ? data.qr_points : [];
        } catch (_) {
            eventQrPoints = [];
        } finally {
            eventQrPointsLoading = false;
            renderEventQrOptions();
        }
    }

    function showConsoleView(view) {
        if (window.DispatchConsole && typeof window.DispatchConsole.showView === 'function') {
            window.DispatchConsole.showView(view);
        }
    }

    function currentConsoleView() {
        return (window.DispatchConsole && typeof window.DispatchConsole.getView === 'function')
            ? window.DispatchConsole.getView()
            : null;
    }

    /** 新建事件改为页面级表单：切到 new 视图，返回时回到进入前的页面 */
    let viewBeforeNewEvent = 'overview';

    function openAddEventPage() {
        if (!newEventPage) return;
        const prev = currentConsoleView();
        viewBeforeNewEvent = (prev && prev !== 'new') ? prev : 'overview';
        if (form) form.reset();
        pendingEventLocation = null;
        if (qrPickSelect) qrPickSelect.value = '';
        renderEventUserList();
        renderEventLocationChip();
        showConsoleView('new');
        loadEventQrPoints(true);
    }

    function closeAddEventPage() {
        showConsoleView(viewBeforeNewEvent || 'calls');
    }

    if (btnOpen) btnOpen.addEventListener('click', openAddEventPage);
    if (btnClose) btnClose.addEventListener('click', closeAddEventPage);
    if (btnCancel) btnCancel.addEventListener('click', closeAddEventPage);

    if (pickLocationBtn) {
        pickLocationBtn.addEventListener('click', async () => {
            if (!window.DispatchMap || typeof window.DispatchMap.pickLocation !== 'function') {
                dcAlert('地图尚未就绪，请稍后再试');
                return;
            }
            // 选点期间临时切到地图页，选完回到新建事件页
            showConsoleView('map');
            await new Promise((resolve) => setTimeout(resolve, 160));
            const loc = await window.DispatchMap.pickLocation();
            showConsoleView('new');
            if (loc) applyEventLocation(loc);
        });
    }
    if (pickCenterBtn) {
        pickCenterBtn.addEventListener('click', () => {
            const loc = (window.DispatchMap && typeof window.DispatchMap.locationAtCenter === 'function')
                ? window.DispatchMap.locationAtCenter()
                : null;
            if (!loc) {
                dcAlert('地图尚未就绪，请稍后再试');
                return;
            }
            applyEventLocation(loc);
        });
    }
    if (qrPickSelect) {
        qrPickSelect.addEventListener('change', () => {
            const q = eventQrPoints[Number(qrPickSelect.value)];
            if (!q) return;
            const loc = locationFromQrPoint(q);
            if (!loc) {
                dcAlert('该二维码点位缺少可用坐标，无法带入');
                qrPickSelect.value = '';
                return;
            }
            applyEventLocation(loc);
        });
    }

    const bindEventUserQuick = (id, standbyOnly) => {
        const btn = document.getElementById(id);
        if (btn) {
            btn.addEventListener('click', () => {
                document.querySelectorAll('.admin-event-user').forEach((el) => {
                    el.checked = standbyOnly ? Number(el.getAttribute('data-status')) === 1 : false;
                });
            });
        }
    };
    bindEventUserQuick('btn-event-select-standby', true);
    bindEventUserQuick('btn-event-select-none', false);

    const btnBroadcast = document.getElementById('btn-broadcast');
    if (btnBroadcast) btnBroadcast.addEventListener('click', () => openBroadcastModal());
    const btnCloseBroadcast = document.getElementById('btn-close-broadcast');
    const broadcastModal = document.getElementById('modal-broadcast');
    if (btnCloseBroadcast && broadcastModal) {
        btnCloseBroadcast.addEventListener('click', () => broadcastModal.classList.add('hidden'));
        broadcastModal.addEventListener('click', (e) => {
            if (e.target === broadcastModal) broadcastModal.classList.add('hidden');
        });
    }
    const scopeChips = document.getElementById('broadcast-scope-chips');
    if (scopeChips) {
        scopeChips.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-scope]');
            if (!btn) return;
            onBroadcastScopeChipClick(btn.getAttribute('data-scope'));
        });
    }
    const includeUnavailableCb = document.getElementById('broadcast-include-unavailable');
    if (includeUnavailableCb) {
        includeUnavailableCb.addEventListener('change', () => {
            if (broadcastScopeMode === 'users') {
                // 取消勾选时清掉已选的不可用人员
                if (!includeUnavailableCb.checked) {
                    (allUsers || []).forEach((u) => {
                        if (Number(u.status) === 2) broadcastSelectedUserIds.delete(Number(u.id));
                    });
                }
                renderBroadcastUserPickList();
            }
            updateBroadcastPreview();
        });
    }
    const userListEl = document.getElementById('broadcast-user-list');
    if (userListEl) {
        userListEl.addEventListener('change', (e) => {
            const cb = e.target.closest('.broadcast-user-cb');
            if (!cb) return;
            const id = parseInt(cb.value, 10);
            if (!id) return;
            if (cb.checked) broadcastSelectedUserIds.add(id);
            else broadcastSelectedUserIds.delete(id);
            updateBroadcastPreview();
        });
    }
    const btnPickAll = document.getElementById('btn-broadcast-pick-all');
    if (btnPickAll) {
        btnPickAll.addEventListener('click', () => {
            document.querySelectorAll('.broadcast-user-cb').forEach((cb) => {
                cb.checked = true;
                const id = parseInt(cb.value, 10);
                if (id) broadcastSelectedUserIds.add(id);
            });
            updateBroadcastPreview();
        });
    }
    const btnPickNone = document.getElementById('btn-broadcast-pick-none');
    if (btnPickNone) {
        btnPickNone.addEventListener('click', () => {
            broadcastSelectedUserIds.clear();
            document.querySelectorAll('.broadcast-user-cb').forEach((cb) => { cb.checked = false; });
            updateBroadcastPreview();
        });
    }
    const btnConfirmBroadcast = document.getElementById('btn-confirm-broadcast');
    if (btnConfirmBroadcast) btnConfirmBroadcast.addEventListener('click', () => confirmBroadcast());
    const btnOpenBroadcastHist = document.getElementById('btn-open-broadcast-history');
    if (btnOpenBroadcastHist) {
        btnOpenBroadcastHist.addEventListener('click', () => openBroadcastHistoryModal());
    }
    const btnCloseBroadcastHist = document.getElementById('btn-close-broadcast-history');
    const broadcastHistModal = document.getElementById('modal-broadcast-history');
    if (btnCloseBroadcastHist && broadcastHistModal) {
        btnCloseBroadcastHist.addEventListener('click', () => broadcastHistModal.classList.add('hidden'));
        broadcastHistModal.addEventListener('click', (e) => {
            if (e.target === broadcastHistModal) broadcastHistModal.classList.add('hidden');
        });
    }

    const btnCloseUnicast = document.getElementById('btn-close-unicast');
    const unicastModal = document.getElementById('modal-unicast');
    if (btnCloseUnicast && unicastModal) {
        btnCloseUnicast.addEventListener('click', () => unicastModal.classList.add('hidden'));
        unicastModal.addEventListener('click', (e) => {
            if (e.target === unicastModal) unicastModal.classList.add('hidden');
        });
    }
    const btnConfirmUnicast = document.getElementById('btn-confirm-unicast');
    if (btnConfirmUnicast) btnConfirmUnicast.addEventListener('click', () => confirmUnicast());
    const btnCloseUnicastHist = document.getElementById('btn-close-unicast-history');
    const unicastHistModal = document.getElementById('modal-unicast-history');
    if (btnCloseUnicastHist && unicastHistModal) {
        btnCloseUnicastHist.addEventListener('click', () => unicastHistModal.classList.add('hidden'));
        unicastHistModal.addEventListener('click', (e) => {
            if (e.target === unicastHistModal) unicastHistModal.classList.add('hidden');
        });
    }

    // 新建事件表单：校验提示贴在表单内，交给统一反馈层管理（不使用阻断式弹窗）
    const newEventInlineError = (message) => {
        if (window.Feed) window.Feed.inline(form, { type: 'warning', title: '请先补齐信息', message: message, key: 'new-event' });
    };
    const clearNewEventInlineError = () => {
        if (window.Feed) window.Feed.clearInline(form, 'new-event');
    };

    if (form) {
        form.addEventListener('submit', (e) => {
            e.preventDefault();
            const title = document.getElementById('admin-event-title').value.trim();
            const contact = document.getElementById('admin-event-contact').value.trim();
            const details = document.getElementById('admin-event-details').value.trim();
            const priority = parseInt(document.getElementById('admin-event-priority').value, 10);
            const typeEl = form.querySelector('input[name="admin_report_type"]:checked');
            const report_type = typeEl ? typeEl.value : '';
            if (!report_type) {
                newEventInlineError('请选择求助类型');
                return;
            }
            if (!title || !contact || !details) {
                newEventInlineError('请填写事件地点、联系方式和详细情况');
                return;
            }
            if (!pendingEventLocation) {
                newEventInlineError('请先选择事件位置（地图上选点或使用当前地图中心）');
                return;
            }
            const userIds = Array.from(document.querySelectorAll('.admin-event-user:checked'))
                .map((el) => parseInt(el.value, 10))
                .filter((id) => id > 0);

            const publish = (force) => {
                if (eventSubmitBtn) {
                    eventSubmitBtn.disabled = true;
                    eventSubmitBtn.textContent = '上报中…';
                }
                pendingOwnEventCreate = { title, contact, details, at: Date.now() };
                socket.emit(
                    'add_event',
                    {
                        title,
                        contact,
                        details,
                        priority,
                        report_type,
                        force: !!force,
                        location: pendingEventLocation,
                        userIds
                    },
                    (resp) => {
                        if (eventSubmitBtn) {
                            eventSubmitBtn.disabled = false;
                            eventSubmitBtn.textContent = '提交呼叫';
                        }
                        if (resp && resp.duplicate) {
                            UI.confirm({
                                title: '疑似重复事件',
                                message: (resp.message || '检测到可能重复的事件') + '\n\n确定仍要发布吗？',
                                confirmText: '仍要发布'
                            }).then(function (ok) {
                                if (ok) publish(true);
                                else pendingOwnEventCreate = null;
                            });
                            return;
                        }
                        if (resp && resp.success === false) {
                            pendingOwnEventCreate = null;
                            dcAlert(resp.message || '发布失败', 'error');
                            return;
                        }
                        const assigned = resp && Number(resp.assigned) > 0 ? Number(resp.assigned) : 0;
                        form.reset();
                        pendingEventLocation = null;
                        if (qrPickSelect) qrPickSelect.value = '';
                        renderEventLocationChip();
                        clearNewEventInlineError();
                        if (resp && resp.id) selfCreatedEventIds.add(Number(resp.id));
                        pendingOwnEventCreate = null;
                        if (window.DispatchMap && typeof window.DispatchMap.refresh === 'function') {
                            window.DispatchMap.refresh();
                        }
                        showConsoleView('overview');
                        loadOverview();
                        dcAlert(assigned ? ('事件已上报，已派发 ' + assigned + ' 人待确认') : '事件已上报', 'success');
                    }
                );
            };
            publish(false);
        });
    }

    const batchModal = document.getElementById('modal-batch-assign');
    const btnCloseBatch = document.getElementById('btn-close-batch-assign');
    const btnConfirmBatch = document.getElementById('btn-confirm-batch-assign');
    const batchEventSelect = document.getElementById('batch-assign-event');
    const btnBatchStandby = document.getElementById('btn-batch-select-standby');
    const btnBatchNone = document.getElementById('btn-batch-select-none');

    if (btnCloseBatch && batchModal) {
        btnCloseBatch.addEventListener('click', () => {
            batchModal.classList.add('hidden');
            dispatchAssignBaseline = new Set();
        });
    }
    if (btnConfirmBatch) btnConfirmBatch.addEventListener('click', () => confirmBatchAssign());
    if (batchEventSelect) {
        batchEventSelect.addEventListener('change', () => fillBatchAssignUserList(Number(batchEventSelect.value)));
    }
    if (btnBatchStandby) {
        btnBatchStandby.addEventListener('click', () => {
            // 已指派人员保持勾选，避免「全选待命」把现有指派全部取消
            document.querySelectorAll('.batch-assign-user').forEach((el) => {
                el.checked = Number(el.getAttribute('data-status')) === 1
                    || (!!dispatchEventContextId && el.getAttribute('data-assigned') === '1');
            });
        });
    }
    if (btnBatchNone) {
        btnBatchNone.addEventListener('click', () => {
            // 恢复为打开弹窗时的状态：新增勾选被清空，原有指派保持勾选
            document.querySelectorAll('.batch-assign-user').forEach((el) => {
                el.checked = !!dispatchEventContextId && el.getAttribute('data-assigned') === '1';
            });
        });
    }

    const btnCloseDrawer = document.getElementById('btn-close-event-drawer');
    const drawerBackdrop = document.getElementById('drawer-event-backdrop');
    if (btnCloseDrawer) btnCloseDrawer.addEventListener('click', () => closeEventDrawer());
    if (drawerBackdrop) drawerBackdrop.addEventListener('click', () => closeEventDrawer());

    const btnReturnEvent = document.getElementById('dc-return-event');
    if (btnReturnEvent) {
        btnReturnEvent.addEventListener('click', () => {
            const id = mapReturnEventId;
            if (!id) { hideMapReturnChip(); return; }
            hideMapReturnChip();
            openEventDetail(id);
        });
    }

    bindNewEventNotice();
}

function todayInputDate() {
    const d = new Date();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return d.getFullYear() + "-" + m + "-" + day;
}

function priorityLabel(p) {
    const n = Number(p) || 3;
    if (n === 1) return "高";
    if (n === 2) return "中";
    return "低";
}

function formatEventTime(ev) {
    const raw = ev && (ev.created_at || ev.updated_at);
    if (!raw) return "—";
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return String(raw).replace("T", " ").slice(0, 19);
    const pad = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate())
        + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

function assigneesForEvent(eventId) {
    const id = Number(eventId);
    return (allUsers || []).filter((u) =>
        Number(u.current_event_id) === id || Number(u.pending_event_id) === id
    ).map((u) => {
        const name = (u.display_name || u.username || ("#" + u.id)).trim();
        const pendingOnly = Number(u.pending_event_id) === id && Number(u.current_event_id) !== id;
        return pendingOnly ? (name + "(待确认)") : name;
    });
}

function collectActivitySummaryRows() {
    const list = (allEvents || []).slice().sort((a, b) => {
        const sa = a.status === "已完成" ? 1 : 0;
        const sb = b.status === "已完成" ? 1 : 0;
        if (sa !== sb) return sa - sb;
        const pa = Number(a.priority) || 3;
        const pb = Number(b.priority) || 3;
        if (pa !== pb) return pa - pb;
        return Number(b.id) - Number(a.id);
    });
    return list.map((ev, idx) => {
        const fields = parseDescriptionFields(ev.description || "");
        const type = fields.report_type || "—";
        const names = assigneesForEvent(ev.id);
        return {
            index: idx + 1,
            title: ev.title || ("事件#" + ev.id),
            type,
            priority: priorityLabel(ev.priority),
            assignees: names.length ? names.join("、") : "—",
            status: ev.status === "已完成" ? "已完成" : "进行中",
            time: formatEventTime(ev),
            contact: fields.contact || "—"
        };
    });
}

function buildActivitySummaryHtml(activityName, activityDate) {
    const rows = collectActivitySummaryRows();
    const total = rows.length;
    const done = rows.filter((r) => r.status === "已完成").length;
    const active = total - done;
    const high = rows.filter((r) => r.priority === "高").length;
    const exportedAt = new Date().toLocaleString("zh-CN", { hour12: false });
    const exporter = (currentUser && (currentUser.username || currentUser.display_name)) || "调度员";

    const bodyRows = rows.length
        ? rows.map((r) => (
            '<tr>'
            + '<td style="padding:6px;border:1px solid #d0d7e2;">' + r.index + '</td>'
            + '<td style="padding:6px;border:1px solid #d0d7e2;">' + escapeHtml(r.title) + '</td>'
            + '<td style="padding:6px;border:1px solid #d0d7e2;">' + escapeHtml(r.type) + '</td>'
            + '<td style="padding:6px;border:1px solid #d0d7e2;">' + escapeHtml(r.priority) + '</td>'
            + '<td style="padding:6px;border:1px solid #d0d7e2;">' + escapeHtml(r.assignees) + '</td>'
            + '<td style="padding:6px;border:1px solid #d0d7e2;">' + escapeHtml(r.status) + '</td>'
            + '<td style="padding:6px;border:1px solid #d0d7e2;">' + escapeHtml(r.time) + '</td>'
            + '</tr>'
        )).join('')
        : '<tr><td colspan="7" style="text-align:center;color:#666;padding:18px;border:1px solid #d0d7e2;">本场暂无事件记录</td></tr>';

    return (
        '<div id="activity-summary-pdf" style="font-family:Microsoft YaHei,PingFang SC,Noto Sans SC,sans-serif;color:#1a2332;padding:8px 4px;">'
        + '<div style="border-bottom:3px solid #0056b3;padding-bottom:10px;margin-bottom:14px;">'
        + '<div style="font-size:11px;color:#0056b3;font-weight:700;letter-spacing:0.12em;">RMS 调度复盘</div>'
        + '<h1 style="margin:6px 0 4px;font-size:20px;">本场事件汇总</h1>'
        + '<div style="font-size:13px;line-height:1.6;">'
        + '<div><b>活动名称：</b>' + escapeHtml(activityName) + '</div>'
        + '<div><b>活动日期：</b>' + escapeHtml(activityDate) + '</div>'
        + '<div><b>导出时间：</b>' + escapeHtml(exportedAt) + '　<b>导出人：</b>' + escapeHtml(exporter) + '</div>'
        + '</div></div>'
        + '<div style="display:flex;gap:10px;margin-bottom:14px;font-size:12px;">'
        + '<div style="flex:1;border:1px solid #b8c9db;padding:8px 10px;"><div style="color:#5a6b7d;">事件总数</div><div style="font-size:18px;font-weight:700;">' + total + '</div></div>'
        + '<div style="flex:1;border:1px solid #b8c9db;padding:8px 10px;"><div style="color:#5a6b7d;">进行中</div><div style="font-size:18px;font-weight:700;">' + active + '</div></div>'
        + '<div style="flex:1;border:1px solid #b8c9db;padding:8px 10px;"><div style="color:#5a6b7d;">已完成</div><div style="font-size:18px;font-weight:700;">' + done + '</div></div>'
        + '<div style="flex:1;border:1px solid #b8c9db;padding:8px 10px;"><div style="color:#5a6b7d;">高优先级</div><div style="font-size:18px;font-weight:700;">' + high + '</div></div>'
        + '</div>'
        + '<table style="width:100%;border-collapse:collapse;font-size:11px;">'
        + '<thead><tr style="background:#0056b3;color:#fff;">'
        + '<th style="padding:7px 6px;text-align:left;width:28px;">#</th>'
        + '<th style="padding:7px 6px;text-align:left;">地点</th>'
        + '<th style="padding:7px 6px;text-align:left;width:88px;">类型</th>'
        + '<th style="padding:7px 6px;text-align:left;width:40px;">优先级</th>'
        + '<th style="padding:7px 6px;text-align:left;">派发</th>'
        + '<th style="padding:7px 6px;text-align:left;width:52px;">完成情况</th>'
        + '<th style="padding:7px 6px;text-align:left;width:110px;">创建时间</th>'
        + '</tr></thead><tbody>'
        + bodyRows
        + '</tbody></table>'
        + '<div style="margin-top:14px;font-size:10px;color:#8090a0;line-height:1.5;">说明：派发含当前响应人员；标注「待确认」表示调度已派发、队员尚未接受。本表依据导出瞬间指挥台数据生成。</div>'
        + '</div>'
    );
}

function safePdfFileName(activityName, activityDate) {
    const name = String(activityName || "活动").replace(/[\\/:*?"<>|]+/g, "_").trim() || "活动";
    const date = String(activityDate || todayInputDate());
    return name + "_" + date + "_事件汇总.pdf";
}

async function generateActivitySummaryPdf(activityName, activityDate) {
    const html = buildActivitySummaryHtml(activityName, activityDate);
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;left:-10000px;top:0;width:920px;background:#fff;";
    host.innerHTML = html;
    document.body.appendChild(host);

    const filename = safePdfFileName(activityName, activityDate);
    try {
        if (typeof html2pdf === "undefined") {
            throw new Error("html2pdf 未加载");
        }
        const opt = {
            margin: [10, 10, 12, 10],
            filename,
            image: { type: "jpeg", quality: 0.98 },
            html2canvas: { scale: 2, useCORS: true, backgroundColor: "#ffffff" },
            jsPDF: { unit: "mm", format: "a4", orientation: "landscape" },
            pagebreak: { mode: ["css", "legacy"] }
        };
        await html2pdf().set(opt).from(host.firstElementChild).save();
    } catch (err) {
        console.error(err);
        const w = window.open("", "_blank");
        if (!w) {
            dcAlert("无法生成 PDF，请允许弹窗后重试，或检查网络后刷新页面。", 'error');
            return;
        }
        w.document.open();
        w.document.write("<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><title>"
            + escapeHtml(activityName) + " 事件汇总</title>"
            + "<style>@page{size:A4 landscape;margin:12mm;} body{font-family:Microsoft YaHei,sans-serif;}"
            + "table{width:100%;border-collapse:collapse;} th,td{border:1px solid #cbd5e1;padding:6px;}"
            + "th{background:#0056b3;color:#fff;}</style></head><body>"
            + html + "</body></html>");
        w.document.close();
        // CSP 不允许写入内联脚本，由打开者直接触发打印
        setTimeout(function () {
            try { w.focus(); w.print(); } catch (_) { /* ignore */ }
        }, 400);
    } finally {
        host.remove();
    }
}

function bindExportActivitySummary() {
    const modal = document.getElementById("modal-export-activity");
    const btnOpen = document.getElementById("btn-export-activity-summary");
    const btnClose = document.getElementById("btn-close-export-activity");
    const btnConfirm = document.getElementById("btn-confirm-export-activity");
    const nameEl = document.getElementById("export-activity-name");
    const dateEl = document.getElementById("export-activity-date");
    const hintEl = document.getElementById("export-activity-hint");
    if (!modal || !btnOpen) return;

    const close = () => {
        modal.classList.add("hidden");
        if (hintEl) {
            hintEl.classList.add("hidden");
            hintEl.textContent = "";
        }
    };

    btnOpen.addEventListener("click", () => {
        if (dateEl && !dateEl.value) dateEl.value = todayInputDate();
        if (nameEl) nameEl.focus();
        modal.classList.remove("hidden");
    });
    if (btnClose) btnClose.addEventListener("click", close);
    modal.addEventListener("click", (e) => {
        if (e.target === modal) close();
    });
    if (btnConfirm) {
        btnConfirm.addEventListener("click", async () => {
            const name = (nameEl && nameEl.value || "").trim();
            const date = (dateEl && dateEl.value || "").trim();
            if (!name || !date) {
                if (hintEl) {
                    hintEl.textContent = "请填写活动名称和活动日期";
                    hintEl.classList.remove("hidden");
                }
                return;
            }
            btnConfirm.disabled = true;
            btnConfirm.textContent = "生成中…";
            try {
                // 服务端校验 dispatch.record.export 并写入权限审计，未授权时不下发导出
                const authRes = await fetch('/api/export/activity-summary', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ activity_name: name, activity_date: date })
                });
                const authData = await authRes.json().catch(() => ({}));
                if (!authRes.ok || !authData.success) {
                    if (hintEl) {
                        hintEl.textContent = (authData && authData.message) || "没有调度记录导出权限";
                        hintEl.classList.remove("hidden");
                    }
                    return;
                }
                await generateActivitySummaryPdf(name, date);
                close();
            } finally {
                btnConfirm.disabled = false;
                btnConfirm.textContent = "生成 PDF";
            }
        });
    }
}

function findEventById(eventId) {
    const id = Number(eventId);
    return (allEvents || []).find((ev) => Number(ev.id) === id) || null;
}

async function showEventOnMap(eventId, options) {
    const opts = options || {};
    let ev = findEventById(eventId);
    // 列表数据缺位置字段时补一次详情，保证卡片点击一定能定位
    const hasLocation = !!(ev && (ev.location_type || ev.building_id || (ev.latitude != null && ev.longitude != null)));
    if (!ev || !hasLocation) {
        try {
            const res = await fetch('/api/events/' + encodeURIComponent(eventId), { credentials: 'same-origin' });
            const data = await res.json();
            if (data && data.event) {
                const loc = data.event.location || {};
                ev = {
                    id: data.event.id,
                    event_no: data.event.event_no,
                    title: data.event.title,
                    report_type: data.event.report_type,
                    reported_at: data.event.reported_at,
                    location_label: loc.label || '',
                    location_type: loc.type || '',
                    building_id: loc.building_id || '',
                    floor_id: loc.floor_id || '',
                    floor_plan_id: loc.floor_plan_id || null,
                    x: loc.x,
                    y: loc.y,
                    zone_id: loc.zone_id || '',
                    latitude: loc.latitude,
                    longitude: loc.longitude
                };
            }
        } catch (_) { /* ignore */ }
    }
    if (!ev) { dcToast('未找到该事件', true); return; }
    if (!window.DispatchMap || typeof window.DispatchMap.focusEvent !== 'function') {
        dcToast('地图组件尚未加载', true);
        return;
    }
    // 先收起抽屉，保证定位结果不会被遮罩覆盖；保留返回详情入口
    if (openEventDetailId) {
        if (eventDrawerUnlocked && typeof isEventDrawerDirty === 'function' && isEventDrawerDirty()) {
            const ok = await UI.confirm({
                title: '查看地图',
                message: '事件详情有未保存的修改，定位到地图将放弃这些修改。继续？',
                confirmText: '继续',
                danger: true
            });
            if (!ok) return;
        }
        closeEventDrawer();
    }
    if (currentViewName() !== 'map' && currentViewName() !== 'overview'
        && currentViewName() !== 'dashboard') window.DispatchConsole?.showView('map');
    if (opts.chip === false) {
        hideMapReturnChip();
    } else {
        mapReturnEventId = Number(ev.id);
        showMapReturnChip(ev.event_no ? (ev.event_no + ' ' + (ev.title || '')) : (ev.title || ('事件 #' + ev.id)));
    }
    let ok = false;
    try {
        ok = await window.DispatchMap.focusEvent(ev);
    } catch (err) {
        dcToast('地图定位失败：' + (err && err.message ? err.message : '未知错误'), true);
        return;
    }
    dcToast(ok ? ('已在地图上定位 ' + (ev.event_no || ('事件 #' + ev.id))) : '该事件没有可用的位置坐标', !ok);
}

// CSP：接管事件列表/详情里的点击（原先用内联 onclick）
document.addEventListener('click', function (e) {
    const target = e.target;
    if (!target || !target.closest) return;
    const menuBtn = target.closest('[data-event-menu]');
    if (menuBtn) {
        e.preventDefault();
        e.stopPropagation();
        openEventActionMenu(Number(menuBtn.getAttribute('data-event-menu')), menuBtn);
        return;
    }
    const menuAction = target.closest('#dc-event-menu [data-menu-action]');
    if (menuAction) {
        e.preventDefault();
        e.stopPropagation();
        handleEventMenuAction(menuAction.getAttribute('data-menu-action'));
        return;
    }
    if (!target.closest('#dc-event-menu')) closeEventActionMenu();
    const batch = target.closest('[data-batch-assign]');
    if (batch) {
        e.stopPropagation();
        openDispatchModal(Number(batch.getAttribute('data-batch-assign')));
        return;
    }
    const done = target.closest('[data-complete-event]');
    if (done) {
        e.stopPropagation();
        completeEvent(Number(done.getAttribute('data-complete-event')));
        return;
    }
    const reopen = target.closest('[data-reopen-event]');
    if (reopen) {
        e.stopPropagation();
        reopenEvent(Number(reopen.getAttribute('data-reopen-event')));
        return;
    }
    const scrollTimeline = target.closest('[data-scroll-timeline]');
    if (scrollTimeline) {
        e.stopPropagation();
        const timeline = document.getElementById('ed-timeline');
        if (timeline && timeline.scrollIntoView) timeline.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
    }
    const save = target.closest('[data-save-event]');
    if (save) {
        saveEventFromDrawer(Number(save.getAttribute('data-save-event')));
        return;
    }
    const open = target.closest('[data-open-event]');
    if (open) {
        e.stopPropagation();
        gotoEventDetail(Number(open.getAttribute('data-open-event')));
    }
}, true);

// 总览：点击呼叫行 → 联动筛选（呼叫 / 单位 / 人员 / 实时动态），并在页内地图定位
document.addEventListener('click', function (e) {
    const target = e.target;
    if (!target || !target.closest) return;
    const row = target.closest('.rg-call[data-event-row]');
    if (!row || target.closest('button, a')) return;
    const view = currentViewName();
    if (view !== 'dashboard' && view !== 'overview') return;
    const id = Number(row.getAttribute('data-event-row'));
    if (!id) return;
    const ev = findEventById(id);
    const title = (ev && ev.title) || ('事件 #' + id);
    const clearing = !!(overviewFilter && overviewFilter.type === 'event'
        && Number(overviewFilter.id) === id);
    setOverviewFilter({
        type: 'event',
        id,
        label: '呼叫：' + (ev && ev.event_no ? ev.event_no + ' ' : '') + title
    });
    // 再次点击同一呼叫是取消筛选，此时保留已恢复的视野，不再重新定位
    if (!clearing) showEventOnMap(id, { chip: false });
});
