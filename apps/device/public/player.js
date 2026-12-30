/**
 * 单设备实时预览页：复用 PlayerCore，支持按 query（device/channel/name/channel_name）自行起播。
 */
(function () {
    'use strict';

    var params = new URLSearchParams(location.search);
    var deviceNo = params.get('device') || '';
    var channelId = params.get('channel') || '';
    var deviceName = params.get('name') || '';
    var channelName = params.get('channel_name') || '';
    var token = '';
    try { token = decodeURIComponent(String(location.hash || '').slice(1)); } catch (_) { token = ''; }

    var canvas = document.getElementById('player-canvas');
    var statusEl = document.getElementById('player-status');
    var statsEl = document.getElementById('player-stats');
    var stopBtn = document.getElementById('btn-stop');
    var titleEl = document.getElementById('player-title');
    var subEl = document.getElementById('player-sub');
    var stopped = false;
    var core = null;

    function setStatus(text, error) {
        statusEl.textContent = text;
        statusEl.className = error ? 'player-error' : '';
    }

    function setMeta() {
        if (deviceName) {
            document.title = deviceName + ' 实时预览';
            if (titleEl) titleEl.textContent = deviceName;
        }
        var bits = [];
        if (channelName) bits.push('通道：' + channelName);
        if (channelId) bits.push('通道编号：' + channelId);
        if (subEl && bits.length) {
            subEl.textContent = bits.join(' ') + '；关闭或离开页面会自动停止播放会话。';
        }
    }

    function stopPlayback(keepalive) {
        stopped = true;
        if (core) {
            try { core.stop(); } catch (_) { /* ignore */ }
            core = null;
        }
        if (!token) return Promise.resolve();
        return fetch('/device/api/play/stop', {
            method: 'POST',
            credentials: 'same-origin',
            keepalive: !!keepalive,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: token })
        }).catch(function () {});
    }

    setMeta();

    if (!window.VideoDecoder || !window.EncodedVideoChunk || !window.PlayerCore) {
        setStatus('当前浏览器不支持 WebCodecs，无法播放 H.264。请使用最新版 Chrome/Edge。', true);
        stopBtn.disabled = true;
        return;
    }
    if (!token && !deviceNo) {
        setStatus('缺少设备信息，请从设备列表或地图重新打开预览。', true);
        stopBtn.disabled = true;
        return;
    }

    core = window.PlayerCore({
        canvas: canvas,
        onState: function (state, info) {
            if (stopped) return;
            if (state === 'connecting') setStatus('正在连接…');
            else if (state === 'streaming') setStatus('已连接，等待关键帧…');
            else if (state === 'playing') setStatus('播放中');
            else if (state === 'ended') setStatus('媒体流已结束');
            else if (state === 'error') setStatus((info && info.message) || '播放中断', true);
        },
        onStats: function (st) {
            statsEl.textContent = st.fps + ' fps ' + st.width + '×' + st.height
                + ' 延迟约 ' + st.latency.toFixed(1) + 's';
        }
    });

    stopBtn.addEventListener('click', function () {
        stopPlayback(false);
        setStatus('已停止');
        stopBtn.disabled = true;
    });

    window.addEventListener('pagehide', function () {
        if (!stopped) stopPlayback(true);
    });

    function startToken(t) {
        core.start(t).catch(function (err) {
            if (stopped) return;
            setStatus('播放中断：' + (err && err.message ? err.message : err), true);
        });
    }

    async function startByDevice() {
        setStatus('正在读取通道…');
        try {
            if (!channelId) {
                var gbRes = await fetch('/device/api/devices/' + encodeURIComponent(deviceNo) + '/gb28181', {
                    credentials: 'same-origin', headers: { Accept: 'application/json' }
                });
                var gb = await gbRes.json().catch(function () { return null; });
                if (!gbRes.ok || !gb || gb.success === false) {
                    throw new Error((gb && gb.message) || '读取通道失败');
                }
                var channels = ((gb.data && gb.data.channels) || []).filter(function (c) {
                    return Number(c.is_stale) !== 1;
                });
                if (!channels.length) throw new Error('该设备暂无可用通道，请先同步目录');
                channelId = channels[0].channel_id;
                if (!channelName) channelName = channels[0].name || '';
                setMeta();
            }
            if (stopped) return;
            setStatus('正在连接…');
            var res = await fetch('/device/api/devices/' + encodeURIComponent(deviceNo) + '/gb28181/play', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/json', 'accept': 'application/json' },
                body: JSON.stringify({ channel_id: channelId })
            });
            var payload = await res.json().catch(function () { return null; });
            if (!res.ok || !payload || payload.success === false || !payload.data || !payload.data.token) {
                throw new Error((payload && payload.message) || '播放失败');
            }
            token = payload.data.token;
            if (stopped) {
                fetch('/device/api/play/stop', {
                    method: 'POST',
                    credentials: 'same-origin',
                    keepalive: true,
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ token: token })
                }).catch(function () {});
                return;
            }
            startToken(token);
        } catch (err) {
            if (stopped) return;
            setStatus((err && err.message) || '播放失败', true);
            stopBtn.disabled = true;
        }
    }

    if (token) startToken(token);
    else startByDevice();
})();
