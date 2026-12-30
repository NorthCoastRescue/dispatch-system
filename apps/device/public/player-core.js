/**
 * 播放核心：读取 AREON 媒体代理流并用 WebCodecs 解码到 canvas。
 * 单页播放器与多窗口预览共用，避免重复实现。
 */
(function () {
    'use strict';

    window.PlayerCore = function (opts) {
        var canvas = opts.canvas;
        var ctx = canvas.getContext('2d');
        var onState = opts.onState || function () {};
        var onStats = opts.onStats || function () {};

        var controller = null;
        var decoder = null;
        var decoderConfig = null;
        var configured = false;
        var needsReconfig = false;
        var announced = false;
        var gen = 0;
        var running = false;
        var decodeFailed = false;
        var frames = 0;
        var lastFpsAt = performance.now();
        var firstTs = null;
        var firstWallAt = 0;
        var latency = 0;

        function drawFrame(frame) {
            var ts = frame.timestamp;
            var w = frame.displayWidth;
            var h = frame.displayHeight;
            if (canvas.width !== w) canvas.width = w;
            if (canvas.height !== h) canvas.height = h;
            ctx.drawImage(frame, 0, 0, w, h);
            frame.close();
            if (!announced) {
                announced = true;
                onState('playing');
            }
            frames++;
            if (firstTs === null) {
                firstTs = ts;
                firstWallAt = performance.now();
            } else {
                latency = Math.max(0, (performance.now() - firstWallAt) / 1000 - (ts - firstTs) / 1e6);
            }
            var now = performance.now();
            if (now - lastFpsAt >= 1000) {
                var fps = Math.round(frames * 1000 / (now - lastFpsAt));
                frames = 0;
                lastFpsAt = now;
                onStats({
                    fps: fps, width: w, height: h, latency: latency,
                    elapsed: firstTs === null ? 0 : Math.max(0, (ts - firstTs) / 1e6)
                });
            }
        }

        function initDecoder(init) {
            var bin = atob(init.description || '');
            var desc = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) desc[i] = bin.charCodeAt(i);
            decoder = new VideoDecoder({
                output: drawFrame,
                error: function (err) {
                    decodeFailed = true;
                    running = false;
                    onState('error', { message: '解码错误：' + (err && err.message ? err.message : err) });
                    if (controller) { try { controller.abort(); } catch (_) { /* ignore */ } }
                }
            });
            decoderConfig = { codec: init.codec, description: desc, optimizeForLatency: true };
            decoder.configure(decoderConfig);
            configured = true;
        }

        function onChunk(type, payload) {
            if (type === 1) {
                if (!configured) initDecoder(JSON.parse(new TextDecoder().decode(payload)));
                return;
            }
            if (type !== 2 || !configured) return;
            var view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
            var timestamp = Number(view.getBigInt64(0));
            var duration = view.getUint32(8);
            var key = view.getUint8(12) === 1;
            var data = payload.subarray(13);
            if (!key && (decoder.decodeQueueSize > 12 || needsReconfig)) {
                if (decoder.decodeQueueSize > 20 && !needsReconfig) {
                    needsReconfig = true;
                    try { decoder.reset(); } catch (_) { /* ignore */ }
                }
                return; // 积压时丢弃非关键帧，等下一个关键帧重置解码
            }
            if (needsReconfig) {
                if (!key) return;
                decoder.configure(decoderConfig);
                needsReconfig = false;
            }
            decoder.decode(new EncodedVideoChunk({
                type: key ? 'key' : 'delta',
                timestamp: timestamp,
                duration: duration,
                data: data
            }));
        }

        function concat(a, b) {
            var out = new Uint8Array(a.length + b.length);
            out.set(a, 0);
            out.set(b, a.length);
            return out;
        }

        function stop() {
            gen++;
            running = false;
            if (controller) {
                try { controller.abort(); } catch (_) { /* ignore */ }
                controller = null;
            }
            if (decoder) {
                try { decoder.close(); } catch (_) { /* ignore */ }
                decoder = null;
            }
            configured = false;
            needsReconfig = false;
            decoderConfig = null;
            decodeFailed = false;
            announced = false;
            firstTs = null;
            frames = 0;
            lastFpsAt = performance.now();
            try { ctx.clearRect(0, 0, canvas.width, canvas.height); } catch (_) { /* ignore */ }
        }

        async function start(token) {
            stop();
            var my = ++gen;
            running = true;
            onState('connecting');
            var c = new AbortController();
            controller = c;
            var res;
            try {
                res = await fetch('/device/api/play/stream', {
                    credentials: 'same-origin',
                    headers: { 'x-play-token': token, accept: 'application/octet-stream' },
                    signal: c.signal
                });
            } catch (err) {
                if (my !== gen) return;
                running = false;
                onState('error', { message: '网络中断' });
                return;
            }
            if (my !== gen) return;
            if (!res.ok) {
                var message = '播放失败（' + res.status + '）';
                try { message = (await res.json()).message || message; } catch (_) { /* ignore */ }
                running = false;
                onState('error', { status: res.status, message: message });
                return;
            }
            onState('streaming');
            var reader = res.body.getReader();
            var buf = new Uint8Array(0);
            try {
                while (running && my === gen) {
                    var step = await reader.read();
                    if (step.done) break;
                    buf = concat(buf, step.value);
                    while (buf.length >= 4) {
                        var len = (buf[0] << 24) | (buf[1] << 16) | (buf[2] << 8) | buf[3];
                        if (len < 1 || len > 4 * 1024 * 1024) {
                            running = false;
                            onState('error', { message: '媒体数据异常' });
                            return;
                        }
                        if (buf.length < 4 + len) break;
                        onChunk(buf[4], buf.subarray(5, 4 + len));
                        buf = buf.subarray(4 + len);
                    }
                }
            } catch (err) {
                if (my !== gen) return;
                if (decodeFailed) return;
                running = false;
                onState('error', { message: '播放中断：' + (err && err.message ? err.message : err) });
                return;
            }
            if (my !== gen) return;
            running = false;
            if (decodeFailed) return;
            onState('ended');
        }

        return {
            start: start,
            stop: stop,
            isRunning: function () { return running; }
        };
    };
})();
