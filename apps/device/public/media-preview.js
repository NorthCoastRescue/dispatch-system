/**
 * 流媒体设备统一预览
 * - 桌面端：在当前页面居中弹窗内用 PlayerCore 播放；
 * - 移动端：跳转到仅显示该设备的独立预览页 /device/player.html。
 */
(function (global) {
    'use strict';

    var state = { seq: 0, core: null, token: '', canvas: null, stopped: true };
    var modalEl = null;
    var modalOpener = null;

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function isMobile() {
        return !!(global.matchMedia && global.matchMedia('(max-width: 640px)').matches);
    }

    function playerUrl(opts) {
        var o = opts || {};
        var qs = new URLSearchParams();
        if (o.deviceNo) qs.set('device', o.deviceNo);
        if (o.channelId) qs.set('channel', o.channelId);
        if (o.channelName) qs.set('channel_name', o.channelName);
        if (o.deviceName) qs.set('name', o.deviceName);
        return '/device/player.html' + (qs.toString() ? '?' + qs.toString() : '');
    }

    function ensureModal() {
        if (modalEl && document.body.contains(modalEl)) return modalEl;
        modalEl = document.createElement('div');
        modalEl.id = 'media-preview-modal';
        modalEl.className = 'work-modal media-preview-modal';
        modalEl.hidden = true;
        modalEl.setAttribute('role', 'dialog');
        modalEl.setAttribute('aria-modal', 'true');
        modalEl.setAttribute('aria-labelledby', 'media-preview-title');
        modalEl.addEventListener('click', function (e) {
            if (e.target === modalEl || (e.target.closest && e.target.closest('[data-media-close]'))) {
                closeModal();
            }
        });
        document.body.appendChild(modalEl);
        return modalEl;
    }

    function setStatus(text, isError) {
        var el = modalEl && modalEl.querySelector('[data-media-status]');
        if (!el) return;
        el.textContent = text;
        el.classList.toggle('is-error', !!isError);
    }

    function setPlaceholder(text) {
        var el = modalEl && modalEl.querySelector('[data-media-placeholder]');
        if (!el) return;
        if (text) { el.textContent = text; el.hidden = false; }
        else el.hidden = true;
    }

    function setHeading(opts) {
        var o = opts || {};
        var title = o.channelName || o.deviceName || '实时预览';
        var parts = [];
        if (o.channelId) parts.push('通道编号：' + o.channelId);
        if (o.deviceName && o.deviceName !== title) parts.push(o.deviceName);
        var titleEl = modalEl && modalEl.querySelector('.media-preview-title');
        var codeEl = modalEl && modalEl.querySelector('[data-media-code]');
        if (titleEl) titleEl.textContent = title;
        if (codeEl) codeEl.textContent = parts.join(' ') || '未指定通道';
    }

    function stopPlayback(keepalive) {
        state.seq += 1;
        state.stopped = true;
        if (state.core) {
            try { state.core.stop(); } catch (_) { /* ignore */ }
        }
        state.core = null;
        state.canvas = null;
        var token = state.token;
        state.token = '';
        if (token) {
            fetch('/device/api/play/stop', {
                method: 'POST', credentials: 'same-origin', keepalive: !!keepalive,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ token: token })
            }).catch(function () { /* 服务端回收兜底 */ });
        }
    }

    function ensureCore(canvas) {
        if (state.core && state.canvas === canvas) return state.core;
        if (!global.VideoDecoder || !global.EncodedVideoChunk || !global.PlayerCore) return null;
        state.core = global.PlayerCore({
            canvas: canvas,
            onState: function (name, info) {
                if (state.stopped) return;
                if (name === 'connecting') setStatus('正在连接…');
                else if (name === 'streaming') setStatus('已连接，等待关键帧…');
                else if (name === 'playing') { setStatus('播放中'); setPlaceholder(''); }
                else if (name === 'ended') { setStatus('媒体流已结束'); setPlaceholder('媒体流已结束'); }
                else if (name === 'error') {
                    var message = (info && info.message) || '播放中断';
                    setStatus(message, true);
                    setPlaceholder(message);
                }
            },
            onStats: function (st) {
                var el = modalEl && modalEl.querySelector('[data-media-stats]');
                if (!el) return;
                el.textContent = st.fps + ' fps ' + st.width + '×' + st.height + ' 延迟约 ' + st.latency.toFixed(1) + 's';
            }
        });
        state.canvas = canvas;
        return state.core;
    }

    async function resolveChannel(opts) {
        var res = await fetch('/device/api/devices/' + encodeURIComponent(opts.deviceNo) + '/gb28181', {
            credentials: 'same-origin', headers: { 'Accept': 'application/json' }
        });
        var payload = await res.json().catch(function () { return null; });
        if (!res.ok || !payload || payload.success === false) {
            throw new Error((payload && payload.message) || '读取通道失败');
        }
        var channels = ((payload.data && payload.data.channels) || []).filter(function (c) {
            return Number(c.is_stale) !== 1;
        });
        if (!channels.length) throw new Error('该设备暂无可用通道，请先同步目录');
        var ch = channels[0];
        return Object.assign({}, opts, {
            channelId: ch.channel_id,
            channelName: opts.channelName || ch.name || ''
        });
    }

    async function startPreview(opts, canvas) {
        if (!opts || !opts.deviceNo) {
            setStatus('缺少设备编号', true);
            setPlaceholder('无法发起预览');
            return;
        }
        if (!global.VideoDecoder || !global.EncodedVideoChunk || !global.PlayerCore) {
            setStatus('当前浏览器不支持 WebCodecs，无法播放 H.264', true);
            setPlaceholder('当前浏览器不支持 WebCodecs，无法播放 H.264');
            return;
        }
        stopPlayback(false);
        var seq = ++state.seq;
        state.stopped = false;
        setStatus('正在连接…');
        setPlaceholder('正在连接…');
        var core = ensureCore(canvas);
        try {
            var target = opts.channelId ? opts : await resolveChannel(opts);
            if (seq !== state.seq || state.stopped) return;
            setHeading(target);
            var res = await fetch('/device/api/devices/' + encodeURIComponent(target.deviceNo) + '/gb28181/play', {
                method: 'POST', credentials: 'same-origin',
                headers: { 'content-type': 'application/json', 'accept': 'application/json' },
                body: JSON.stringify({ channel_id: target.channelId })
            });
            var payload = await res.json().catch(function () { return null; });
            if (!res.ok || !payload || payload.success === false || !payload.data || !payload.data.token) {
                throw new Error((payload && payload.message) || '播放失败');
            }
            var token = payload.data.token;
            if (seq !== state.seq || state.stopped) {
                fetch('/device/api/play/stop', {
                    method: 'POST', credentials: 'same-origin', keepalive: true,
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ token: token })
                }).catch(function () {});
                return;
            }
            state.token = token;
            core.start(token).catch(function (err) {
                if (seq !== state.seq || state.stopped) return;
                var message = '播放中断：' + (err && err.message ? err.message : err);
                setStatus(message, true);
                setPlaceholder(message);
            });
        } catch (err) {
            if (seq !== state.seq || state.stopped) return;
            var text = (err && err.message) || '播放失败';
            setStatus(text, true);
            setPlaceholder(text);
        }
    }

    function closeModal() {
        if (!modalEl || modalEl.hidden) return;
        stopPlayback(false);
        modalEl.hidden = true;
        modalEl.innerHTML = '';
        var opener = modalOpener;
        modalOpener = null;
        if (opener && opener.focus) {
            try { opener.focus(); } catch (_) { /* ignore */ }
        }
    }

    function openModal(opts) {
        stopPlayback(false);
        var modal = ensureModal();
        modalOpener = document.activeElement;
        modal.innerHTML = '<div class="work-modal-box media-preview-box">'
            + '<div class="media-preview-head">'
            + '<div class="media-preview-head-row">'
            + '<div class="media-preview-heading">'
            + '<h3 class="media-preview-title" id="media-preview-title"></h3>'
            + '<span class="media-preview-code" data-media-code></span>'
            + '</div>'
            + '<button type="button" class="work-button small" data-media-close>关闭</button>'
            + '</div>'
            + '</div>'
            + '<div class="work-modal-body media-preview-body">'
            + '<div class="media-preview-stage">'
            + '<canvas data-media-canvas></canvas>'
            + '<div class="media-preview-placeholder" data-media-placeholder>正在准备播放…</div>'
            + '</div>'
            + '<div class="media-preview-bar">'
            + '<span class="media-preview-status" data-media-status role="status">正在连接…</span>'
            + '<span class="media-preview-stats" data-media-stats></span>'
            + '</div>'
            + '</div>'
            + '</div>';
        setHeading(opts);
        modal.hidden = false;
        var closeBtn = modal.querySelector('[data-media-close]');
        if (closeBtn) closeBtn.focus();
        startPreview(opts, modal.querySelector('[data-media-canvas]'));
    }

    function open(opts) {
        if (!opts || !opts.deviceNo) return;
        if (isMobile()) {
            global.location.href = playerUrl(opts);
            return;
        }
        openModal(opts);
    }

    function previewFromAttrs(el) {
        return {
            deviceNo: el.getAttribute('data-device') || '',
            channelId: el.getAttribute('data-channel') || '',
            deviceName: el.getAttribute('data-name') || '',
            channelName: el.getAttribute('data-channel-name') || ''
        };
    }

    document.addEventListener('click', function (e) {
        var link = e.target && e.target.closest ? e.target.closest('[data-media-preview]') : null;
        if (!link) return;
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        if (isMobile()) return;
        e.preventDefault();
        open(previewFromAttrs(link));
    });
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && modalEl && !modalEl.hidden) closeModal();
    });
    global.addEventListener('pagehide', function () {
        if (modalEl && !modalEl.hidden) stopPlayback(true);
    });

    global.MediaPreview = {
        open: open,
        close: closeModal,
        href: playerUrl
    };
})(window);
