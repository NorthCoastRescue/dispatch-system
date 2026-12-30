let currentUser = null;
let allEvents = [];
let socket = null;
let isEmergencyActive = false; 
let isEmergencyHolding = false;
let myCurrentEventId = null;
let myPendingEventId = null;
let latestDispatchMessage = null;
let offlineFlushTimer = null;
const TM_MSG_DISMISS_KEY_PREFIX = 'rms_tm_msg_dismiss_v1_';
const TM_USER_CACHE_KEY = 'rms_terminal_user_v1';
const TM_STATUS_CACHE_KEY_PREFIX = 'rms_terminal_status_v1_';
const NO_EVENT_TEXT = '未绑定';
const STATUS_VIEW = {
    1: { text: '待命', cls: 'is-standby' },
    2: { text: '不可用', cls: 'is-off' },
    3: { text: '响应中', cls: 'is-busy' },
    4: { text: '到达现场', cls: 'is-scene' },
    5: { text: '紧急报警', cls: 'is-emergency' },
    6: { text: '离线', cls: 'is-offline' }
};

function paintStatus(statusNum, suffix) {
    const badge = document.getElementById('my-status-badge');
    const view = STATUS_VIEW[statusNum] || STATUS_VIEW[6];
    if (badge) {
        badge.textContent = view.text + (suffix || '');
        badge.className = 'rt-state ' + view.cls;
    }
    ['btn-status-1', 'btn-status-2', 'btn-status-3', 'btn-status-4'].forEach((id, i) => {
        const btn = document.getElementById(id);
        if (!btn) return;
        const on = statusNum === i + 1;
        btn.classList.toggle('is-current', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
}

function readLocalJson(key) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function writeLocalJson(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
        return true;
    } catch (e) {
        return false;
    }
}

function cacheCurrentUser(user) {
    if (!user || user.id == null) return;
    writeLocalJson(TM_USER_CACHE_KEY, {
        id: user.id,
        username: user.username,
        role: user.role,
        member_id: user.member_id,
        cached_at: Date.now()
    });
}

function loadCachedUser() {
    const user = readLocalJson(TM_USER_CACHE_KEY);
    return user && user.id != null ? user : null;
}

function statusCacheKey() {
    return TM_STATUS_CACHE_KEY_PREFIX + queueUserId();
}

function cacheStatusSnapshot(myData) {
    if (!currentUser || !myData) return;
    const prev = loadStatusSnapshot() || {};
    const eventId = myData.current_event_id != null ? Number(myData.current_event_id) : null;
    const liveDetail = eventId ? findEventById(eventId) : null;
    const sameEvent = eventId != null && prev.current_event_id != null && Number(prev.current_event_id) === eventId;
    writeLocalJson(statusCacheKey(), {
        status: myData.status,
        current_event_id: myData.current_event_id != null ? myData.current_event_id : null,
        event_title: myData.event_title || null,
        current_event_detail: liveDetail
            ? normalizeEventDetail(liveDetail)
            : (sameEvent ? (prev.current_event_detail || null) : null),
        pending_event_id: myData.pending_event_id != null ? myData.pending_event_id : null,
        pending_event_title: myData.pending_event_title || null,
        pending_contact: myData.pending_contact || null,
        pending_details: myData.pending_details || null,
        cached_at: Date.now()
    });
}

function loadStatusSnapshot() {
    return readLocalJson(statusCacheKey());
}

function persistOptimisticStatus(statusNum, eventId, eventTitle) {
    const snap = loadStatusSnapshot() || {};
    snap.status = statusNum;
    if (statusNum === 1 || statusNum === 2 || statusNum === 6) {
        snap.current_event_id = null;
        snap.event_title = null;
        snap.current_event_detail = null;
    } else if (eventId != null) {
        if (snap.current_event_id == null || Number(snap.current_event_id) !== Number(eventId)) {
            snap.current_event_detail = null;
        }
        snap.current_event_id = eventId;
        if (eventTitle) snap.event_title = eventTitle;
    } else if (statusNum === 3 || statusNum === 4) {
        snap.current_event_id = myCurrentEventId;
    }
    snap.cached_at = Date.now();
    writeLocalJson(statusCacheKey(), snap);
}

function queueUserId() {
    return currentUser && currentUser.id != null ? currentUser.id : 0;
}

function linkIsOnline() {
    return !!(window.RmsOfflineQueue && RmsOfflineQueue.isOnline(socket));
}

function updateLinkBanner() {
    const banner = document.getElementById('tm-link-banner');
    const textEl = document.getElementById('tm-link-banner-text');
    if (!banner || !textEl) return;
    const n = window.RmsOfflineQueue ? RmsOfflineQueue.count(queueUserId()) : 0;
    const online = linkIsOnline();
    if (online && n <= 0) {
        banner.classList.add('hidden');
        return;
    }
    banner.classList.remove('hidden');
    if (!online && n > 0) {
        textEl.textContent = '网络信号强度弱，已有 ' + n + ' 项操作在本地排队，恢复后自动上传。';
    } else if (!online) {
        textEl.textContent = '当前弱网/离线，操作将先保存在本机，联网后自动上传。';
    } else {
        textEl.textContent = '网络已恢复，仍有 ' + n + ' 项待上传，正在发送…';
    }
}

function scheduleOfflineFlush() {
    if (offlineFlushTimer) clearTimeout(offlineFlushTimer);
    offlineFlushTimer = setTimeout(function () {
        flushOfflineQueue();
    }, 400);
}

function flushOfflineQueue() {
    if (!window.RmsOfflineQueue || !currentUser || !socket) return;
    updateLinkBanner();
    RmsOfflineQueue.flush(queueUserId(), socket, function () {
        updateLinkBanner();
    }).then(function () {
        updateLinkBanner();
    });
}

function applyOptimisticStatus(statusNum, eventId, eventTitle) {
    const n = parseInt(statusNum, 10);
    isEmergencyActive = (n === 5);

    if (n === 1 || n === 2 || n === 6) {
        myCurrentEventId = null;
    } else if (eventId != null && (n === 3 || n === 4)) {
        myCurrentEventId = eventId;
    }

    paintStatus(n, linkIsOnline() ? '' : '，待回传');

    if (n === 1 || n === 2 || n === 6) {
        syncCurrentEventCard(null);
    } else if (n === 3 || n === 4) {
        syncCurrentEventCard(eventId != null ? eventId : myCurrentEventId, eventTitle);
    } else {
        syncCurrentEventCard(myCurrentEventId, eventTitle);
    }
    persistOptimisticStatus(n, eventId, eventTitle);
    updateEmergencyButtonUI();
    updateStatusButtonsLock();
}

function renderCachedStatus() {
    const snap = loadStatusSnapshot();
    if (!snap || snap.status == null) return;
    renderMyStatus(snap);
}

function syncCurrentEventCard(eventId, eventTitle) {
    const card = document.getElementById('current-event-card');
    const titleEl = document.getElementById('current-event-title');
    const stopBtn = document.getElementById('btn-stop-responding');
    const detailBtn = document.getElementById('btn-event-detail');
    if (!card || !titleEl || !stopBtn) return;

    const hasEvent = eventId != null && Number(eventId) > 0;
    myCurrentEventId = hasEvent ? Number(eventId) : null;
    card.classList.remove('hidden');
    const formsBtn = document.getElementById('btn-open-forms');
    if (formsBtn) {
        formsBtn.classList.toggle('hidden', !hasEvent);
        if (hasEvent) formsBtn.setAttribute('href', '/forms/?eventId=' + Number(eventId));
    }

    if (hasEvent) {
        if (eventTitle) titleEl.innerText = eventTitle;
        else if (!titleEl.innerText || titleEl.innerText === NO_EVENT_TEXT || titleEl.innerText === '--') {
            titleEl.innerText = '事件 #' + eventId;
        }
        stopBtn.disabled = false;
        stopBtn.classList.remove('is-disabled');
        card.classList.remove('is-empty');
        setBtnEnabled(detailBtn, true);
    } else {
        titleEl.innerText = NO_EVENT_TEXT;
        stopBtn.disabled = true;
        stopBtn.classList.add('is-disabled');
        card.classList.add('is-empty');
        setBtnEnabled(detailBtn, false);
    }
}

function findEventById(id) {
    const n = Number(id);
    if (!n) return null;
    return allEvents.find((ev) => Number(ev.id) === n) || null;
}

function normalizeEventDetail(ev) {
    if (!ev) return null;
    return {
        id: ev.id,
        title: ev.title || '',
        description: ev.description || '',
        priority: ev.priority != null ? Number(ev.priority) : 3,
        status: ev.status || '',
        created_at: ev.created_at || null,
        completed_at: ev.completed_at || null,
        latitude: ev.latitude == null ? null : Number(ev.latitude),
        longitude: ev.longitude == null ? null : Number(ev.longitude),
        location_type: ev.location_type || '',
        location_label: ev.location_label || ''
    };
}

function priorityText(p) {
    const n = Number(p) || 3;
    if (n === 1) return '高';
    if (n === 2) return '中';
    return '低';
}

function openTerminalEventDetail() {
    if (myCurrentEventId == null) {
        showTmNotice('当前没有正在响应的事件');
        return;
    }
    location.assign('/rms/terminal/event/' + encodeURIComponent(myCurrentEventId));
}

function bindEventDetail() {
    const btn = document.getElementById('btn-event-detail');
    if (btn) btn.addEventListener('click', openTerminalEventDetail);
}

function enqueueLocal(eventName, data, opts) {
    if (!window.RmsOfflineQueue || !currentUser) {
        showTmNotice('当前离线且无法写入本地队列，请恢复网络后重试。');
        return false;
    }
    const saved = RmsOfflineQueue.enqueue(queueUserId(), {
        event: eventName,
        data: data,
        priority: opts.priority || 'normal',
        coalesceKey: opts.coalesceKey || null,
        label: opts.label || eventName
    });
    updateLinkBanner();
    if (saved < 0) {
        showTmNotice('本机存储不可用（可能空间不足或处于隐私模式），这次操作没能保存，请联网后重试', '保存失败');
        return false;
    }
    return true;
}

function emitReliable(eventName, data, options) {
    const opts = options || {};
    const online = linkIsOnline();
    if (!online) {
        if (!enqueueLocal(eventName, data, opts)) {
            return Promise.resolve({ queued: false, failed: true });
        }
        if (typeof opts.onQueued === 'function') opts.onQueued();
        return Promise.resolve({ queued: true });
    }

    if (opts.withAck) {
        return new Promise(function (resolve) {
            var settled = false;
            var timer = setTimeout(function () {
                if (settled) return;
                settled = true;
                var saved = enqueueLocal(eventName, data, opts);
                if (saved && typeof opts.onQueued === 'function') opts.onQueued();
                resolve(saved
                    ? { queued: true, timeout: true }
                    : { queued: false, failed: true, timeout: true });
            }, 8000);
            socket.emit(eventName, data, function (resp) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve({ queued: false, resp: resp });
            });
        });
    }

    socket.emit(eventName, data);
    return Promise.resolve({ queued: false });
}

function bindOfflineQueueUi() {
    const btnFlush = document.getElementById('btn-flush-offline-queue');
    if (btnFlush) {
        btnFlush.addEventListener('click', function () {
            flushOfflineQueue();
        });
    }
    window.addEventListener('online', function () {
        updateLinkBanner();
        scheduleOfflineFlush();
    });
    window.addEventListener('offline', function () {
        updateLinkBanner();
    });
    if (socket) {
        socket.on('connect', function () {
            updateLinkBanner();
            scheduleOfflineFlush();
        });
        socket.on('disconnect', function () {
            updateLinkBanner();
        });
    }
    document.addEventListener('visibilitychange', function () {
        if (document.visibilityState !== 'visible') return;
        updateLinkBanner();
        scheduleOfflineFlush();
    });
    setInterval(function () {
        if (!window.RmsOfflineQueue || !currentUser) return;
        if (RmsOfflineQueue.count(queueUserId()) <= 0) return;
        flushOfflineQueue();
    }, 15000);
    updateLinkBanner();
    scheduleOfflineFlush();
}

function showTmNotice(message, title) {
    return new Promise((resolve) => {
        const modal = document.getElementById('modal-tm-notice');
        const titleEl = document.getElementById('tm-notice-title');
        const msgEl = document.getElementById('tm-notice-message');
        const okBtn = document.getElementById('tm-notice-ok');
        if (!modal || !okBtn) {
            resolve();
            return;
        }
        if (titleEl) titleEl.textContent = title || '提示';
        if (msgEl) msgEl.textContent = message || '';
        const close = () => {
            modal.classList.add('hidden');
            okBtn.removeEventListener('click', close);
            resolve();
        };
        okBtn.addEventListener('click', close);
        modal.classList.remove('hidden');
    });
}

function showTmConfirm(message, options) {
    const opts = options || {};
    return new Promise((resolve) => {
        const modal = document.getElementById('modal-tm-confirm');
        const titleEl = document.getElementById('tm-confirm-title');
        const msgEl = document.getElementById('tm-confirm-message');
        const okBtn = document.getElementById('tm-confirm-ok');
        const cancelBtn = document.getElementById('tm-confirm-cancel');
        if (!modal || !okBtn || !cancelBtn) {
            resolve(false);
            return;
        }
        if (titleEl) titleEl.textContent = opts.title || '请确认';
        if (msgEl) msgEl.textContent = message || '';
        okBtn.textContent = opts.okText || '确定';
        cancelBtn.textContent = opts.cancelText || '取消';
        okBtn.className = opts.danger
            ? 'work-button danger'
            : 'work-button primary';

        const finish = (ok) => {
            modal.classList.add('hidden');
            okBtn.removeEventListener('click', onOk);
            cancelBtn.removeEventListener('click', onCancel);
            modal.removeEventListener('click', onBackdrop);
            resolve(ok);
        };
        const onOk = () => finish(true);
        const onCancel = () => finish(false);
        const onBackdrop = (e) => {
            if (e.target === modal) finish(false);
        };
        okBtn.addEventListener('click', onOk);
        cancelBtn.addEventListener('click', onCancel);
        modal.addEventListener('click', onBackdrop);
        modal.classList.remove('hidden');
    });
}

function createInertSocket() {
    return {
        connected: false,
        on: function () {},
        emit: function () {},
        connect: function () {},
        disconnect: function () {}
    };
}

function markOfflineNoSession() {
    paintStatus(6);
    updateLinkBanner();
    showTmNotice('当前离线，且本机没有缓存的登录信息。请恢复网络后重新打开本页。', '离线');
}

document.addEventListener('DOMContentLoaded', async () => {
    let user = null;
    let serverResponded = false;

    try {
        const res = await fetch('/api/me', { credentials: 'same-origin' });
        const data = await res.json();
        if (data && data.success && data.user) {
            user = data.user;
            serverResponded = true;
        } else if (data && data.success === false) {
            window.location.href = '/login.php?redirect=' + encodeURIComponent('/rms/');
            return;
        }
    } catch (err) {
    }

    if (!user) user = loadCachedUser();
    if (!user) {
        if (navigator.onLine === false) {
            markOfflineNoSession();
            return;
        }
        window.location.href = '/login.php?redirect=' + encodeURIComponent('/rms/');
        return;
    }

    currentUser = user;
    if (serverResponded) cacheCurrentUser(user);

    initHeader(currentUser);
    socket = (typeof io === 'function')
        ? io(window.Platform ? window.Platform.ioOptions() : { path: '/rms/socket.io' })
        : createInertSocket();
    if (window.Feed && typeof window.Feed.bindSocket === 'function') window.Feed.bindSocket(socket);
    
    initEmergencyListener(socket, (data) => {
        const board = document.getElementById('announcement-board');
        const list = document.getElementById('announcement-list');
        board.classList.remove('hidden');
        const timeStr = formatDateTime(new Date(), { timeOnly: true });
        const newAlert = document.createElement('div');
        newAlert.className = 'rt-broadcast-item';
        newAlert.innerHTML = `<span class="rt-broadcast-time">${timeStr}</span><span><strong>${escapeHtml(data.username)}</strong> 发出了紧急求助</span>`;
        list.prepend(newAlert);
    });

    socket.on('data_updated', (payload) => {
        const myData = payload.users.find(u => u.id === currentUser.id);
        allEvents = payload.events || [];
        if (myData) renderMyStatus(myData);
    });

    socket.on('dispatch_message', (payload) => {
        showDispatchMessageBanner(payload);
    });

    socket.on('assign_offer', (payload) => {
        if (payload && payload.eventId) {
            myPendingEventId = Number(payload.eventId);
            renderPendingAssign({
                pending_event_id: payload.eventId,
                pending_event_title: payload.title,
                pending_contact: payload.contact,
                pending_details: payload.details
            });
        }
    });

    renderCachedStatus();
    bindStatusButtons();
    bindEventModalControls();
    bindEmergencyLongPress();
    bindAddEventForm();
    bindDispatchMessageUi();
    bindAssignActions();
    bindEventDetail();
    bindOfflineQueueUi();
    loadLatestMessageFromHistory();
});

function playMessageToneOnce() {
    if (typeof unlockAlarmAudioOnce === 'function') {
        try { unlockAlarmAudioOnce(); } catch (_) {}
    }
    if (typeof playEventToneOnce === 'function') {
        playEventToneOnce();
        return;
    }
    const tone = document.getElementById('message-tone');
    if (!tone) return;
    try {
        tone.loop = false;
        tone.pause();
        tone.currentTime = 0;
    } catch (_) {}
    const p = tone.play();
    if (p && typeof p.catch === 'function') {
        p.catch((err) => console.log('message-tone 播放失败', err && err.message ? err.message : err));
    }
}

function kindTitle(kind) {
    if (kind === 'broadcast') return '调度广播';
    if (kind === 'emergency') return '紧急报警';
    return '调度单呼';
}

function tmMsgDismissKey() {
    return TM_MSG_DISMISS_KEY_PREFIX + queueUserId();
}

function loadDismissedMessages() {
    try {
        const raw = localStorage.getItem(tmMsgDismissKey());
        const data = raw ? JSON.parse(raw) : null;
        if (!data || typeof data !== 'object') return { ids: [], fps: [] };
        return {
            ids: Array.isArray(data.ids) ? data.ids : [],
            fps: Array.isArray(data.fps) ? data.fps : []
        };
    } catch (e) {
        return { ids: [], fps: [] };
    }
}

function saveDismissedMessages(state) {
    try {
        localStorage.setItem(tmMsgDismissKey(), JSON.stringify({
            ids: (state.ids || []).slice(-50),
            fps: (state.fps || []).slice(-50)
        }));
    } catch (e) {}
}

function messageFingerprint(p) {
    if (!p) return '';
    return String(p.kind || '') + '\n' + String(p.message || p.preview || '');
}

function isMessageDismissed(p) {
    if (!p) return false;
    const st = loadDismissedMessages();
    const id = p.id;
    if (id != null && /^\d+$/.test(String(id)) && st.ids.indexOf(Number(id)) !== -1) return true;
    const fp = messageFingerprint(p);
    return !!(fp && st.fps.indexOf(fp) !== -1);
}

function markMessageDismissed(p) {
    if (!p) return;
    const st = loadDismissedMessages();
    if (p.id != null && /^\d+$/.test(String(p.id))) {
        const n = Number(p.id);
        if (st.ids.indexOf(n) === -1) st.ids.push(n);
    }
    const fp = messageFingerprint(p);
    if (fp && st.fps.indexOf(fp) === -1) st.fps.push(fp);
    saveDismissedMessages(st);
}

function showDispatchMessageBanner(payload, opts = {}) {
    if (!payload) return;
    latestDispatchMessage = payload;
    if (!opts.silent) playMessageToneOnce();

    const banner = document.getElementById('dispatch-message-banner');
    const titleEl = document.getElementById('dispatch-message-banner-title');
    const previewEl = document.getElementById('dispatch-message-banner-preview');
    const metaEl = document.getElementById('dispatch-message-banner-meta');
    if (!banner) return;

    if (titleEl) titleEl.textContent = kindTitle(payload.kind);
    if (previewEl) previewEl.textContent = payload.preview || payload.message || '';
    if (metaEl) {
        const timeStr = payload.created_at
            ? formatDateTime(payload.created_at)
            : formatDateTime(new Date(), { timeOnly: true });
        metaEl.textContent = `${payload.from || '调度员'} ${timeStr}，点击查看全文`;
    }
    banner.classList.remove('hidden');
}

function dismissDispatchBanner() {
    markMessageDismissed(latestDispatchMessage);
    const banner = document.getElementById('dispatch-message-banner');
    if (banner) banner.classList.add('hidden');
    const modal = document.getElementById('modal-dispatch-message');
    if (modal) modal.classList.add('hidden');
}

function openDispatchMessageModal(payload) {
    const p = payload || latestDispatchMessage;
    if (!p) return;
    latestDispatchMessage = p;
    const modal = document.getElementById('modal-dispatch-message');
    if (!modal) return;
    const setText = (id, text) => {
        const el = document.getElementById(id);
        if (el) el.textContent = text == null ? '' : String(text);
    };
    setText('dm-title', kindTitle(p.kind));
    setText('dm-kind', p.kind === 'broadcast' ? '广播' : (p.kind === 'emergency' ? '紧急' : '单呼'));
    setText('dm-from', '发件人：' + (p.from || '调度员'));
    setText('dm-time', p.created_at
        ? formatDateTime(p.created_at)
        : '');
    setText('dm-body', p.message || '');
    modal.classList.remove('hidden');
}

async function loadLatestMessageFromHistory() {
    try {
        const res = await fetch('/api/me/messages?limit=1', { credentials: 'same-origin' });
        const data = await res.json();
        if (!data.success || !data.messages || !data.messages.length) return;
        const m = data.messages[0];
        const payload = {
            id: m.id,
            kind: m.kind,
            message: m.message,
            preview: String(m.message || '').slice(0, 80),
            from: m.actor_username || '调度员',
            created_at: m.created_at
        };
        if (isMessageDismissed(payload)) return;
        showDispatchMessageBanner(payload, { silent: true });
    } catch (_) {}
}

async function openMessageHistory() {
    const modal = document.getElementById('modal-message-history');
    const list = document.getElementById('message-history-list');
    if (!modal || !list) return;
    showMessageHistoryList();
    list.innerHTML = '<div class="rt-empty">正在读取…</div>';
    modal.classList.remove('hidden');
    try {
        const res = await fetch('/api/me/messages?limit=100', { credentials: 'same-origin' });
        const data = await res.json();
        if (!data.success) {
            list.innerHTML = `<div class="rt-empty is-error">${escapeHtml(data.message || '读取失败，请稍后再试')}</div>`;
            return;
        }
        const rows = data.messages || [];
        if (!rows.length) {
            list.innerHTML = '<div class="rt-empty">还没有收到调度通知。</div>';
            return;
        }
        list.innerHTML = rows.map((m) => {
            const time = m.created_at
                ? formatDateTime(m.created_at)
                : '';
            const kind = kindTitle(m.kind);
            const body = escapeHtml(m.message || '');
            const from = escapeHtml(m.actor_username || '—');
            const scope = m.scope_label ? '，' + escapeHtml(m.scope_label) : '';
            return `<button type="button" class="msg-hist-item${m.kind === 'emergency' ? ' is-emergency' : ''}" data-id="${m.id}">
                <span class="rt-hist-head"><strong>${escapeHtml(kind)}</strong><span>${escapeHtml(time)}</span></span>
                <span class="rt-hist-from">${from}${scope}</span>
                <span class="rt-hist-body">${body}</span>
            </button>`;
        }).join('');
        list.querySelectorAll('.msg-hist-item').forEach((btn) => {
            btn.addEventListener('click', () => {
                const id = Number(btn.getAttribute('data-id'));
                const m = rows.find((x) => Number(x.id) === id);
                if (!m) return;
                showMessageHistoryDetail(m);
            });
        });
    } catch (err) {
        list.innerHTML = '<div class="rt-empty is-error">读取失败，请检查网络后重试。</div>';
    }
}

function showMessageHistoryList() {
    const listWrap = document.getElementById('message-history-list-wrap');
    const detail = document.getElementById('message-history-detail');
    const back = document.getElementById('btn-message-history-back');
    const heading = document.getElementById('message-history-heading');
    if (listWrap) listWrap.classList.remove('hidden');
    if (detail) detail.classList.add('hidden');
    if (back) back.classList.add('hidden');
    if (heading) heading.textContent = '通知记录';
}

function showMessageHistoryDetail(m) {
    const listWrap = document.getElementById('message-history-list-wrap');
    const detail = document.getElementById('message-history-detail');
    const back = document.getElementById('btn-message-history-back');
    const heading = document.getElementById('message-history-heading');
    if (listWrap) listWrap.classList.add('hidden');
    if (detail) detail.classList.remove('hidden');
    if (back) back.classList.remove('hidden');
    if (heading) heading.textContent = '通知详情';
    const setText = (id, text) => {
        const el = document.getElementById(id);
        if (el) el.textContent = text == null ? '' : String(text);
    };
    setText('mhd-kind', m.kind === 'broadcast' ? '广播' : (m.kind === 'emergency' ? '紧急' : '单呼'));
    setText('mhd-from', '发件人：' + (m.actor_username || m.from || '调度员')
        + (m.scope_label ? ' ' + m.scope_label : ''));
    setText('mhd-time', m.created_at
        ? formatDateTime(m.created_at)
        : '');
    setText('mhd-body', m.message || '');
}

function bindDispatchMessageUi() {
    const body = document.getElementById('dispatch-message-banner-body');
    if (body) {
        body.addEventListener('click', () => {
            playMessageToneOnce();
            openDispatchMessageModal();
        });
        body.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                playMessageToneOnce();
                openDispatchMessageModal();
            }
        });
    }
    const btnDismiss = document.getElementById('btn-dismiss-dispatch-banner');
    if (btnDismiss) btnDismiss.addEventListener('click', (e) => {
        e.stopPropagation();
        dismissDispatchBanner();
    });
    const btnHist = document.getElementById('btn-open-message-history');
    if (btnHist) btnHist.addEventListener('click', openMessageHistory);
    const btnCloseHist = document.getElementById('btn-close-message-history');
    const modalHist = document.getElementById('modal-message-history');
    const btnBack = document.getElementById('btn-message-history-back');
    if (btnBack) btnBack.addEventListener('click', () => showMessageHistoryList());
    if (btnCloseHist && modalHist) {
        btnCloseHist.addEventListener('click', () => {
            showMessageHistoryList();
            modalHist.classList.add('hidden');
        });
        modalHist.addEventListener('click', (e) => {
            if (e.target === modalHist) {
                showMessageHistoryList();
                modalHist.classList.add('hidden');
            }
        });
    }
    const modal = document.getElementById('modal-dispatch-message');
    const btnClose = document.getElementById('btn-close-dispatch-message');
    if (btnClose && modal) {
        btnClose.addEventListener('click', () => dismissDispatchBanner());
        modal.addEventListener('click', (e) => {
            if (e.target === modal) dismissDispatchBanner();
        });
    }
}

function renderPendingAssign(myData) {
    const card = document.getElementById('pending-assign-card');
    const titleEl = document.getElementById('pending-assign-title');
    const metaEl = document.getElementById('pending-assign-meta');
    if (!card) return;
    const pendingId = myData && myData.pending_event_id != null ? Number(myData.pending_event_id) : null;
    myPendingEventId = pendingId;
    if (!pendingId) {
        card.classList.add('hidden');
        return;
    }
    const title = myData.pending_event_title || ('事件 #' + pendingId);
    if (titleEl) titleEl.textContent = title;
    if (metaEl) {
        const lines = [];
        const contact = myData.pending_contact ? String(myData.pending_contact).trim() : '';
        if (contact) lines.push('<span class="rt-assign-k">联系方式</span>' + telLinkHtml(contact, 'rt-phone'));
        if (myData.pending_details) lines.push('<span class="rt-assign-k">详细情况</span>' + escapeHtml(String(myData.pending_details)));
        metaEl.innerHTML = lines.map((l) => '<div>' + l + '</div>').join('') || '接受后状态会切到“响应中”。';
    }
    card.classList.remove('hidden');
}

function bindAssignActions() {
    const btnAccept = document.getElementById('btn-accept-assign');
    const btnReject = document.getElementById('btn-reject-assign');
    if (btnAccept) {
        btnAccept.addEventListener('click', async () => {
            if (!currentUser) return;
            const result = await emitReliable('accept_assign', { userId: currentUser.id }, {
                withAck: true,
                label: '接受派发',
                onQueued: function () {
                    showTmNotice('网络不稳，接受派发已加入本地队列，恢复后自动回传。', '已入队');
                }
            });
            if (result && result.resp && !result.resp.success) {
                showTmNotice(result.resp.message || '接受失败');
            }
        });
    }
    if (btnReject) {
        btnReject.addEventListener('click', async () => {
            if (!currentUser) return;
            const ok = await showTmConfirm('确定拒绝该调度派发吗？', {
                title: '拒绝派发',
                okText: '拒绝',
                danger: true
            });
            if (!ok) return;
            const result = await emitReliable('reject_assign', { userId: currentUser.id }, {
                withAck: true,
                label: '拒绝派发',
                onQueued: function () {
                    showTmNotice('网络不稳，拒绝派发已加入本地队列，恢复后自动回传。', '已入队');
                }
            });
            if (result && result.resp && !result.resp.success) {
                showTmNotice(result.resp.message || '拒绝失败');
            }
        });
    }
}

const TOP_STATUS_BTN_IDS = ['btn-status-1', 'btn-status-2', 'btn-status-3', 'btn-status-4'];

function setBtnEnabled(btn, enabled) {
    if (!btn) return;
    btn.disabled = !enabled;
    btn.classList.toggle('is-disabled', !enabled);
}

function updateStatusButtonsLock() {
    const inMission = !!myCurrentEventId;

    TOP_STATUS_BTN_IDS.forEach((id) => {
        const btn = document.getElementById(id);
        if (!btn) return;
        if (isEmergencyActive) {
            setBtnEnabled(btn, false);
            return;
        }
        if (inMission) {
            setBtnEnabled(btn, id === 'btn-status-3' || id === 'btn-status-4');
            return;
        }
        setBtnEnabled(btn, true);
    });

    const offlineBtn = document.getElementById('btn-status-6');
    if (offlineBtn) {
        setBtnEnabled(offlineBtn, !isEmergencyActive && !inMission);
    }
}

function bindStatusButtons() {
    document.getElementById('btn-status-1').addEventListener('click', () => {
        if (isEmergencyActive) return;
        if (document.getElementById('btn-status-1').disabled) return;
        changeStatus(1);
    });

    document.getElementById('btn-status-2').addEventListener('click', () => {
        if (isEmergencyActive) return;
        if (document.getElementById('btn-status-2').disabled) return;
        changeStatus(2);
    });
    document.getElementById('btn-status-4').addEventListener('click', () => {
        if (isEmergencyActive) return;
        if (!myCurrentEventId) {
            showTmNotice('请先进入「响应中」并绑定事件，再标记到达现场。');
            return;
        }
        changeStatus(4, myCurrentEventId);
    });
    document.getElementById('btn-status-3').addEventListener('click', () => {
        if (isEmergencyActive) return;
        if (myCurrentEventId) {
            changeStatus(3, myCurrentEventId);
            return;
        }
        openSelectEventModal();
    });
    document.getElementById('btn-status-6').addEventListener('click', () => {
        if (document.getElementById('btn-status-6').disabled) return;
        changeStatus(6);
    });

    document.getElementById('btn-stop-responding').addEventListener('click', async () => {
        if (!myCurrentEventId) return;
        const stopBtn = document.getElementById('btn-stop-responding');
        if (stopBtn && stopBtn.disabled) return;
        const ok = await showTmConfirm('确定停止响应当前事件？停止后将失去当前派发。', {
            title: '停止响应',
            okText: '停止响应',
            danger: true
        });
        if (!ok) return;
        applyOptimisticStatus(1, null);
        emitReliable('stop_responding', { userId: currentUser.id }, {
            label: '停止响应',
            onQueued: function () {
                showTmNotice('网络不稳，停止响应已加入本地队列。', '已入队');
            }
        });
    });
}

function changeStatus(statusNum, eventId = null) {
    if (isEmergencyActive && statusNum !== 5) return;
    emitReliable('change_status', { userId: currentUser.id, status: statusNum, eventId: eventId }, {
        coalesceKey: 'change_status',
        label: '切换状态',
        onQueued: function () {
            applyOptimisticStatus(statusNum, eventId);
        }
    });
    if (!linkIsOnline()) applyOptimisticStatus(statusNum, eventId);
}

function updateTopStatusButtonsLock() {
    updateStatusButtonsLock();
}

function renderMyStatus(myData) {
    const statusNum = parseInt(myData.status, 10);
    isEmergencyActive = (statusNum === 5);
    cacheStatusSnapshot(myData);

    if (myData.current_event_id && myData.event_title) {
        syncCurrentEventCard(myData.current_event_id, myData.event_title);
    } else if (myData.current_event_id) {
        syncCurrentEventCard(myData.current_event_id, '事件 #' + myData.current_event_id);
    } else {
        syncCurrentEventCard(null);
    }

    updateEmergencyButtonUI();
    updateStatusButtonsLock();
    renderPendingAssign(myData);
    paintStatus(statusNum);
}

function updateEmergencyButtonUI() {
    const btn = document.getElementById('btn-status-5');
    if (!btn || isEmergencyHolding) return;
    delete btn.dataset.left;

    if (isEmergencyActive) {
        btn.className = 'rt-sos is-active';
        btn.textContent = '取消紧急求助';
        btn.setAttribute('aria-label', '取消紧急求助');
    } else {
        btn.className = 'rt-sos long-press-active';
        btn.textContent = '长按 3 秒发出紧急求助';
        btn.setAttribute('aria-label', '长按 3 秒发出紧急求助');
    }
}

function renderEmergencyHoldCountdown(secondsLeft) {
    const btn = document.getElementById('btn-status-5');
    if (!btn) return;
    btn.className = 'rt-sos is-holding long-press-active';
    btn.dataset.left = String(secondsLeft);
    btn.innerHTML = '<span class="rt-sos-hold">继续按住<b>' + secondsLeft + '</b></span>';
    btn.setAttribute('aria-label', '继续按住 ' + secondsLeft);
}

function bindEmergencyLongPress() {
    const btn = document.getElementById('btn-status-5');
    if (!btn) return;

    let countdownTimer = null;
    let secondsLeft = 0;
    let ignoreNextClick = false;

    const clearHold = () => {
        if (countdownTimer) {
            clearInterval(countdownTimer);
            countdownTimer = null;
        }
        secondsLeft = 0;
        isEmergencyHolding = false;
    };

    const startPress = (e) => {
        if (isEmergencyActive || isEmergencyHolding) return;
        if (e.type === 'touchstart' && e.cancelable) e.preventDefault();

        clearHold();
        isEmergencyHolding = true;
        secondsLeft = 3;
        renderEmergencyHoldCountdown(secondsLeft);

        countdownTimer = setInterval(() => {
            secondsLeft -= 1;
            if (secondsLeft <= 0) {
                clearHold();
                ignoreNextClick = true;
                if (!currentUser) return;
                emitReliable('trigger_emergency', { userId: currentUser.id }, {
                    priority: 'high',
                    label: '紧急报警',
                    onQueued: function () {
                        applyOptimisticStatus(5, myCurrentEventId);
                        showTmNotice('网络不稳，紧急报警已优先加入本地队列，恢复后立即回传。', '已入队');
                    }
                });
                if (!linkIsOnline()) applyOptimisticStatus(5, myCurrentEventId);
                return;
            }
            renderEmergencyHoldCountdown(secondsLeft);
        }, 1000);
    };

    const cancelPress = () => {
        if (isEmergencyActive) return;
        if (!isEmergencyHolding) return;
        clearHold();
        updateEmergencyButtonUI();
    };

    btn.addEventListener('click', async (e) => {
        if (ignoreNextClick) {
            ignoreNextClick = false;
            e.preventDefault();
            return;
        }
        if (!isEmergencyActive) return;
        e.preventDefault();
        const ok = await showTmConfirm('确定取消紧急报警？取消后将恢复待命状态。', {
            title: '取消紧急',
            okText: '取消紧急',
            danger: true
        });
        if (!ok || !currentUser) return;
        emitReliable('cancel_emergency', { userId: currentUser.id }, {
            priority: 'high',
            label: '取消紧急',
            onQueued: function () {
                applyOptimisticStatus(1, null);
                showTmNotice('网络不稳，取消紧急已加入本地队列。', '已入队');
            }
        });
        if (!linkIsOnline()) applyOptimisticStatus(1, null);
    });

    btn.oncontextmenu = (e) => e.preventDefault();
    btn.addEventListener('mousedown', startPress);
    btn.addEventListener('mouseup', cancelPress);
    btn.addEventListener('mouseleave', cancelPress);
    btn.addEventListener('touchstart', startPress, { passive: false });
    btn.addEventListener('touchend', cancelPress);
    btn.addEventListener('touchcancel', cancelPress);
}

function openSelectEventModal() {
    const listEl = document.getElementById('select-event-list');
    const modal = document.getElementById('modal-select-event');
    const activeEvents = allEvents.filter(ev => ev.status === '未完成');

    if (activeEvents.length === 0) {
        listEl.innerHTML = '<div class="rt-empty">现在没有未完成的事件。有新情况请点“上报事件”。</div>';
    } else {
        listEl.innerHTML = activeEvents.map(ev => {
            const pri = Number(ev.priority) === 1 ? 1 : (Number(ev.priority) === 2 ? 2 : 3);
            return `<label class="rt-pick">
                <input type="radio" name="selected_event" value="${ev.id}">
                <span class="rt-pick-body">
                    <span class="rt-pick-title">${escapeHtml(ev.title)}<span class="rt-prio is-p${pri}">${priorityText(pri)}优先级</span></span>
                    <span class="rt-pick-desc">${escapeHtml(ev.description)}</span>
                </span>
            </label>`;
        }).join('');
    }
    modal.classList.remove('hidden');
}

function bindEventModalControls() {
    document.getElementById('btn-close-event-modal').addEventListener('click', () => {
        document.getElementById('modal-select-event').classList.add('hidden');
    });

    document.getElementById('btn-confirm-select-event').addEventListener('click', () => {
        const selected = document.querySelector('input[name="selected_event"]:checked');
        if (!selected) {
            showTmNotice('请勾选一个事件');
            return;
        }
        changeStatus(3, parseInt(selected.value));
        document.getElementById('modal-select-event').classList.add('hidden');
    });
}

function bindAddEventForm() {
    const btnOpen = document.getElementById('btn-open-add-event');
    const modal = document.getElementById('modal-add-event');
    const btnClose = document.getElementById('btn-close-add-modal');
    const form = document.getElementById('form-add-event');

    btnOpen.addEventListener('click', () => modal.classList.remove('hidden'));
    btnClose.addEventListener('click', () => modal.classList.add('hidden'));

    form.addEventListener('submit', (e) => {
        e.preventDefault();
        const title = document.getElementById('event-title').value.trim();
        const contactEl = document.getElementById('event-contact');
        const detailsEl = document.getElementById('event-details');
        const legacyDescEl = document.getElementById('event-desc');
        const priority = parseInt(document.getElementById('event-priority').value, 10);
        const reportTypeEl = document.getElementById('event-report-type');
        const reportType = reportTypeEl ? reportTypeEl.value.trim() : '';

        let contact = '';
        let details = '';
        if (contactEl && detailsEl) {
            contact = contactEl.value.trim();
            details = detailsEl.value.trim();
        } else if (legacyDescEl) {
            details = legacyDescEl.value.trim();
            contact = '未填写';
        }
        if (!title || !details) {
            showTmNotice('请填写事件地点和详细情况');
            return;
        }
        if (reportTypeEl && !reportType) {
            showTmNotice('请选择求助类型');
            return;
        }

        const publish = async (force) => {
            const result = await emitReliable(
                'add_event',
                { title, contact, details, priority, report_type: reportType, force: !!force },
                {
                    withAck: true,
                    label: '上报事件',
                    onQueued: function () {
                        form.reset();
                        modal.classList.add('hidden');
                        showTmNotice('网络不稳，事件已加入本地队列，恢复后自动上报。', '已入队');
                    }
                }
            );
            if (result && result.queued) return;
            if (result && result.failed) return;
            const resp = result && result.resp;
            if (resp && resp.duplicate) {
                const ok = await showTmConfirm((resp.message || '检测到可能重复的事件') + '\n\n确定仍要提交吗？', {
                    title: '可能重复',
                    okText: '仍要提交'
                });
                if (ok) publish(true);
                return;
            }
            if (resp && resp.success === false) {
                showTmNotice(resp.message || '提交失败');
                return;
            }
            form.reset();
            modal.classList.add('hidden');
            showTmNotice('事件上报成功', '提交成功');
        };
        publish(false);
    });
}
