function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * 统一时间格式（P3-6）：
 *   默认 YYYY-MM-DD HH:mm:ss；{ seconds:false } → YYYY-MM-DD HH:mm；{ timeOnly:true } → HH:mm:ss
 * 全站列表、详情的日期时间一律走这里，避免 toLocaleString 的斜杠格式与浏览器差异。
 */
function formatDateTime(value, opts) {
    const o = opts || {};
    const d = value instanceof Date ? value : new Date(value);
    if (!d || isNaN(d.getTime())) return '—';
    const p = (n) => String(n).padStart(2, '0');
    const date = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    const time = p(d.getHours()) + ':' + p(d.getMinutes()) + (o.seconds === false ? '' : ':' + p(d.getSeconds()));
    if (o.dateOnly) return date;
    if (o.timeOnly) return time;
    return date + ' ' + time;
}

/** 从文本里提取可拨打的号码（去掉空格/横线/括号分隔符）；提取不到返回 '' */
function extractDialableNumber(raw) {
    const match = String(raw == null ? '' : raw).match(/\+?\d[\d\s\-()]{4,}\d/);
    if (!match) return '';
    const dial = match[0].replace(/[^\d+]/g, '');
    return dial.replace(/\D/g, '').length >= 5 ? dial : '';
}

/** 号码渲染成 tel: 链接（移动端点击直接拨号）；识别不到号码时返回转义后的原文 */
function telLinkHtml(raw, className) {
    const text = escapeHtml(String(raw == null ? '' : raw).trim());
    if (!text) return '';
    const dial = extractDialableNumber(text);
    if (!dial) return text;
    const cls = className ? ' class="' + escapeHtml(className) + '"' : '';
    return '<a href="tel:' + dial + '"' + cls + ' data-stop-propagation="1">' + text + '</a>';
}

// CSP 下不能使用内联事件处理器；统一在捕获阶段拦截冒泡
document.addEventListener('click', function (e) {
    const el = e.target && e.target.closest ? e.target.closest('[data-stop-propagation]') : null;
    if (el) e.stopPropagation();
}, true);

/** 工具栏 / 地图栏「更多」下拉：把低频操作收进菜单，避免主工作区堆满按钮 */
function initMoreMenus() {
    const pairs = [
        ['dc-more-toggle', 'dc-more-menu']
    ];
    const menus = [];
    const closeAll = (except) => {
        menus.forEach((m) => {
            if (m.menu === except) return;
            m.menu.hidden = true;
            m.btn.setAttribute('aria-expanded', 'false');
        });
    };
    pairs.forEach(([btnId, menuId]) => {
        const btn = document.getElementById(btnId);
        const menu = document.getElementById(menuId);
        if (!btn || !menu) return;
        menus.push({ btn, menu });
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const open = menu.hidden;
            closeAll(null);
            menu.hidden = !open;
            btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
        menu.addEventListener('click', (e) => {
            if (e.target.closest('.dc-more-item')) {
                menu.hidden = true;
                btn.setAttribute('aria-expanded', 'false');
            }
        });
    });
    if (!menus.length) return;
    document.addEventListener('click', () => closeAll(null));
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeAll(null);
    });
}

function initHeader(currentUser) {
    initMoreMenus();
    const clockEl = document.getElementById('header-clock');
    if (clockEl) {
        setInterval(() => {
            const now = new Date();
            clockEl.innerText = formatDateTime(now);
        }, 1000);
    }

    const nameBtn = document.getElementById('username-btn');
    const dropdown = document.getElementById('user-dropdown');
    if (nameBtn && dropdown && currentUser) {
        document.getElementById('header-username').innerText = currentUser.username;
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

function resolveAlarmAudio() {
    const alarmAudio = document.getElementById('alarm-audio');
    if (!alarmAudio) return null;
    const src = alarmAudio.getAttribute('src') || '';
    if (src === '/sounds/alarm.mp3' || src.indexOf('/sounds/') === 0) {
        const base = (window.Platform && window.Platform.base) || '/rms';
        alarmAudio.setAttribute('src', base + '/sounds/alarm.mp3');
        try { alarmAudio.load(); } catch (_) { /* ignore */ }
    }
    return alarmAudio;
}

function playAlarmSound() {
    const alarmAudio = resolveAlarmAudio();
    if (!alarmAudio) return;
    try {
        alarmAudio.pause();
        alarmAudio.currentTime = 0;
    } catch (_) { /* ignore */ }
    const p = alarmAudio.play();
    if (p && typeof p.catch === 'function') {
        p.catch((err) => console.log('浏览器自动播放限制或音源不可用', err && err.message ? err.message : err));
    }
}

/** 解析单呼/广播用提示音（绝对路径，避免相对路径在 /rms 下失败） */
function resolveMessageToneAudio() {
    let el = document.getElementById('message-tone');
    if (!el) {
        el = document.createElement('audio');
        el.id = 'message-tone';
        el.preload = 'auto';
        document.body.appendChild(el);
    }
    const base = (window.Platform && window.Platform.base) || '/rms';
    const want = base.replace(/\/$/, '') + '/sounds/event_tone.mp3';
    const cur = el.getAttribute('src') || '';
    if (cur !== want && cur.indexOf('/sounds/event_tone.mp3') === -1) {
        el.setAttribute('src', want);
        try { el.load(); } catch (_) { /* ignore */ }
    }
    return el;
}

/** 事件提示音只响一次：调度台用 #event-tone，队员终端用 #message-tone（同一实现，避免重复覆盖） */
function playEventToneOnce() {
    const tone = document.getElementById('event-tone') || resolveMessageToneAudio();
    if (!tone) return;
    try {
        tone.loop = false;
        tone.muted = false;
        tone.volume = 1;
        tone.pause();
        tone.currentTime = 0;
    } catch (_) { /* ignore */ }
    const p = tone.play();
    if (p && typeof p.catch === 'function') {
        p.catch((err) => {
            console.log('event_tone 播放失败（需先点击页面解锁音频）', err && err.message ? err.message : err);
            // 再试一次新建 Audio（部分浏览器对隐藏/未解锁节点更严）
            try {
                const base = (window.Platform && window.Platform.base) || '/rms';
                const a = new Audio(base.replace(/\/$/, '') + '/sounds/event_tone.mp3');
                a.loop = false;
                a.play().catch(() => {});
            } catch (_) { /* ignore */ }
        });
    }
}

// 用户手势后解锁音频（移动端/自动播放策略）
function unlockAlarmAudioOnce() {
    const alarmAudio = resolveAlarmAudio();
    const eventTone = document.getElementById('event-tone');
    const unlockOne = (el) => {
        if (!el || el.dataset.unlocked === '1') return;
        const prevVol = el.volume;
        el.muted = true;
        el.volume = 0;
        const p = el.play();
        const done = () => {
            try {
                el.pause();
                el.currentTime = 0;
                el.muted = false;
                el.volume = prevVol || 1;
                el.dataset.unlocked = '1';
            } catch (_) { /* ignore */ }
        };
        if (p && typeof p.then === 'function') p.then(done).catch(done);
        else done();
    };
    unlockOne(alarmAudio);
    unlockOne(eventTone);
    unlockOne(resolveMessageToneAudio());
    unlockOne(document.getElementById('sla-warn-tone'));
    unlockOne(document.getElementById('sla-timeout-tone'));
}

['pointerdown', 'touchstart', 'keydown'].forEach((ev) => {
    document.addEventListener(ev, unlockAlarmAudioOnce, { once: true, passive: true });
});
document.addEventListener('click', () => {
    try { resolveMessageToneAudio(); } catch (_) { /* ignore */ }
    const tone = document.getElementById('message-tone');
    if (tone && tone.dataset.unlocked !== '1') unlockAlarmAudioOnce();
}, true);

function initEmergencyListener(socket, onAlertCallback) {
    if (!socket) return;

    socket.on('emergency_alert_broadcast', (data) => {
        playAlarmSound();
        if (onAlertCallback) onAlertCallback(data);
    });

    // 从往返缓存恢复时旧 sid 会 400，强制重连
    window.addEventListener('pageshow', (e) => {
        if (e.persisted && socket && typeof socket.connect === 'function') {
            try {
                socket.disconnect();
                socket.connect();
            } catch (_) { /* ignore */ }
        }
    });
}
