/**
 * 响应终端事件详情独立页：
 * - 优先用本机缓存秒开，再用 /api/me/events/:id 刷新
 * - 事件坐标与调度台统一按原值显示（高德底图 GCJ-02），避免两侧位置不一致
 */
(function () {
    'use strict';

    const USER_CACHE_KEY = 'rms_terminal_user_v1';
    const STATUS_CACHE_PREFIX = 'rms_terminal_status_v1_';
    const TILE_URL = 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}';

    const eventId = readEventId();
    let eventMap = null;

    function $(id) { return document.getElementById(id); }

    function readEventId() {
        const m = String(location.pathname || '').match(/\/terminal\/event\/(\d+)/);
        if (m) return Number(m[1]);
        return Number(new URLSearchParams(location.search).get('id')) || 0;
    }

    function readLocalJson(key) {
        try {
            const raw = localStorage.getItem(key);
            return raw ? JSON.parse(raw) : null;
        } catch (_) {
            return null;
        }
    }

    function setText(id, text) {
        const el = $(id);
        if (el) el.textContent = text == null ? '' : String(text);
    }

    function showMessage(text, isError) {
        const el = $('evd-message');
        if (!el) return;
        el.textContent = text || '';
        el.className = 'rt-empty' + (isError ? ' is-error' : '');
        el.hidden = false;
    }

    function hideMessage() {
        const el = $('evd-message');
        if (el) el.hidden = true;
    }

    function priorityText(p) {
        const n = Number(p) || 3;
        if (n === 1) return '高';
        if (n === 2) return '中';
        return '低';
    }

    function formatDetailTime(raw) {
        if (!raw) return '';
        const d = new Date(raw);
        if (Number.isNaN(d.getTime())) return String(raw).replace('T', ' ').slice(0, 19);
        return typeof formatDateTime === 'function' ? formatDateTime(d) : d.toLocaleString('zh-CN', { hour12: false });
    }

    function validCoord(lat, lon) {
        if (lat == null || lon == null || lat === '' || lon === '') return false;
        const la = Number(lat);
        const lo = Number(lon);
        if (!Number.isFinite(la) || !Number.isFinite(lo)) return false;
        if (la < -90 || la > 90 || lo < -180 || lo > 180) return false;
        return !(Math.abs(la) < 1e-9 && Math.abs(lo) < 1e-9);
    }

    function extractEventContact(description) {
        const m = String(description || '').match(/联系方式[：:]\s*([^\n\r]*)/);
        const raw = m ? m[1].trim() : '';
        return (raw && raw !== '未填写') ? raw : '';
    }

    function parseEventDescriptionText(raw) {
        let text = String(raw || '').trim();
        let type = '';
        const tm = text.match(/^【([^】]+)】\s*/);
        if (tm) {
            type = tm[1];
            text = text.slice(tm[0].length);
        }
        if (type === '外部上报') type = '其他问题求助';
        let remark = '';
        const ri = text.search(/\n备注[：:]/);
        if (ri >= 0) {
            remark = text.slice(ri).replace(/^\n备注[：:]\s*/, '').trim();
            text = text.slice(0, ri);
        } else {
            const onlyRemark = text.match(/^备注[：:]\s*([\s\S]*)$/);
            if (onlyRemark) {
                remark = onlyRemark[1].trim();
                text = '';
            }
        }
        let contact = '';
        const cm = text.match(/联系方式[：:]\s*([^\n\r]*)/);
        if (cm) contact = cm[1].trim();
        let details = '';
        const dm = text.match(/详细情况[：:]\s*([\s\S]*)/);
        if (dm) details = dm[1].trim();
        else details = text.replace(/联系方式[：:][^\n\r]*/g, '').trim();
        return {
            type: type || '',
            contact: contact && contact !== '未填写' ? contact : '',
            details: details || '',
            remark: remark || ''
        };
    }

    function normalizeDetail(ev) {
        if (!ev) return null;
        return {
            id: ev.id != null ? Number(ev.id) : eventId,
            title: ev.title || '',
            description: ev.description || '',
            priority: ev.priority != null ? Number(ev.priority) : 3,
            status: ev.status || '',
            created_at: ev.created_at || null,
            completed_at: ev.completed_at || null,
            latitude: ev.latitude == null ? null : Number(ev.latitude),
            longitude: ev.longitude == null ? null : Number(ev.longitude),
            location_type: ev.location_type || '',
            location_label: ev.location_label || '',
            contact: ev.contact || ''
        };
    }

    function cachedDetail() {
        const user = readLocalJson(USER_CACHE_KEY);
        if (!user || user.id == null) return null;
        const snap = readLocalJson(STATUS_CACHE_PREFIX + user.id);
        if (!snap || Number(snap.current_event_id) !== Number(eventId)) return null;
        const detail = normalizeDetail(snap.current_event_detail);
        return detail && Number(detail.id) === Number(eventId) ? detail : null;
    }

    function destroyMap() {
        if (eventMap) {
            try { eventMap.remove(); } catch (_) { /* ignore */ }
            eventMap = null;
        }
    }

    function renderMap(detail) {
        const panel = $('evd-map-panel');
        const el = $('evd-map');
        if (!panel || !el) return;
        destroyMap();
        if (!detail || !validCoord(detail.latitude, detail.longitude)) {
            panel.hidden = true;
            return;
        }
        panel.hidden = false;
        if (!window.L) return;
        const lat = Number(detail.latitude);
        const lng = Number(detail.longitude);
        try {
            eventMap = window.L.map(el, { zoomControl: true, attributionControl: false }).setView([lat, lng], 16);
            window.L.tileLayer(TILE_URL, { maxZoom: 19, subdomains: ['1', '2', '3', '4'] }).addTo(eventMap);
            window.L.circleMarker([lat, lng], {
                radius: 8, color: '#fff', weight: 2, fillColor: '#b33b2d', fillOpacity: 1
            }).addTo(eventMap).bindTooltip(detail.location_label || detail.title || '事件位置');
            setTimeout(function () { if (eventMap) eventMap.invalidateSize(); }, 90);
        } catch (err) {
            console.warn('[terminal-event] map:', err && err.message ? err.message : err);
        }
    }

    function renderDetail(detail) {
        detail = normalizeDetail(detail);
        const id = detail ? detail.id : eventId;
        const pri = Number(detail && detail.priority) || 3;
        setText('evd-title', (detail && detail.title) || ('事件 #' + id));
        setText('evd-priority', priorityText(pri) + '优先级');
        const priEl = $('evd-priority');
        if (priEl) priEl.className = 'rt-prio is-p' + pri;
        setText('evd-id', '#' + id);
        setText('evd-status', (detail && detail.status) || '—');
        setText('evd-time', formatDetailTime(detail && detail.created_at) || '—');

        const parsed = parseEventDescriptionText(detail ? detail.description : '');
        const contact = String((detail && detail.contact) || '').trim() || extractEventContact(detail && detail.description) || parsed.contact;
        const contactRow = $('evd-contact-row');
        const contactEl = $('evd-contact');
        if (contactRow) contactRow.hidden = !contact;
        if (contactEl) {
            contactEl.hidden = !contact;
            contactEl.innerHTML = contact ? telLinkHtml(contact, 'rt-phone') : '';
        }

        const typeRow = $('evd-type-row');
        const typeEl = $('evd-type');
        if (typeRow) typeRow.hidden = !parsed.type;
        if (typeEl) {
            typeEl.hidden = !parsed.type;
            typeEl.textContent = parsed.type;
        }

        setText('evd-desc', detail
            ? (parsed.details || '没有填写详细情况。')
            : '详情还没同步到本机，联网后会自动补全。');

        const remarkRow = $('evd-remark-row');
        const remarkEl = $('evd-remark');
        if (remarkRow) remarkRow.hidden = !parsed.remark;
        if (remarkEl) {
            remarkEl.hidden = !parsed.remark;
            remarkEl.textContent = parsed.remark;
        }

        const list = $('evd-list');
        if (list) list.hidden = false;
        hideMessage();
        renderMap(detail);
    }

    async function refresh() {
        try {
            const res = await fetch('/api/me/events/' + encodeURIComponent(eventId), {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' },
                cache: 'no-store'
            });
            const data = await res.json().catch(() => null);
            if (res.ok && data && data.success && data.event) {
                renderDetail(data.event);
                return;
            }
            if (!cachedDetail()) {
                setText('evd-title', '事件详情');
                showMessage((data && data.message) || '读取事件详情失败，请稍后重试。', true);
            }
        } catch (_) {
            if (!cachedDetail()) {
                setText('evd-title', '事件详情');
                showMessage('网络异常，无法读取事件详情。', true);
            }
        }
    }

    if (!eventId) {
        setText('evd-title', '事件详情');
        showMessage('事件编号无效。', true);
        return;
    }

    const cached = cachedDetail();
    if (cached) renderDetail(cached);
    refresh();
})();
