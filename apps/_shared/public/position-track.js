/**
 * AREON 统一轨迹图层与回放组件（Leaflet，复用现有高德底图与 GCJ-02 转换）。
 *
 * - 输入轨迹点坐标统一为 WGS84（服务端约定），绘制时转 GCJ-02；
 * - 支持多设备不同样式、起点/终点、方向箭头、节点点击详情、断点（不连线）、自动缩放；
 * - 支持播放/暂停/继续/停止、倍速、时间轴拖动、上/下一个定位点、当前时间/经纬度/速度/方向；
 * - 定位中断处不插值、不绘制连续折线；回放按原始定位时间顺序（不是数据库插入顺序）。
 */
(function () {
    'use strict';

    var TILE_URL = 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}';
    var COLORS = ['#2F80ED', '#EB5757', '#27AE60', '#F2994A', '#9B51E0', '#00A8B5', '#D97706', '#7C3AED'];
    var SPEEDS = [1, 2, 4, 8, 16];

    function esc(v) {
        return String(v == null ? '' : v)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function pad2(n) { return String(n).padStart(2, '0'); }

    function fmtTime(ms) {
        if (!ms || !isFinite(ms)) return '—';
        var d = new Date(ms);
        return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
            + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    }

    function toMs(v) {
        if (v == null || v === '') return null;
        if (typeof v === 'number') return isFinite(v) ? v : null;
        var t = new Date(v).getTime();
        return isFinite(t) ? t : null;
    }

    function wgs84ToGcj02(lat, lng) {
        var pi = 3.14159265358979324;
        var a = 6378245.0;
        var ee = 0.00669342162296594323;
        var x = Number(lng) - 105.0;
        var y = Number(lat) - 35.0;
        var dLat = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
        dLat += (20.0 * Math.sin(6.0 * x * pi) + 20.0 * Math.sin(2.0 * x * pi)) * 2.0 / 3.0;
        dLat += (20.0 * Math.sin(y * pi) + 40.0 * Math.sin(y / 3.0 * pi)) * 2.0 / 3.0;
        dLat += (160.0 * Math.sin(y / 12.0 * pi) + 320 * Math.sin(y * pi / 30.0)) * 2.0 / 3.0;
        var dLng = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
        dLng += (20.0 * Math.sin(6.0 * x * pi) + 20.0 * Math.sin(2.0 * x * pi)) * 2.0 / 3.0;
        dLng += (20.0 * Math.sin(x * pi) + 40.0 * Math.sin(x / 3.0 * pi)) * 2.0 / 3.0;
        dLng += (150.0 * Math.sin(x / 12.0 * pi) + 300.0 * Math.sin(x / 30.0 * pi)) * 2.0 / 3.0;
        var radLat = Number(lat) / 180.0 * pi;
        var magic = Math.sin(radLat);
        magic = 1 - ee * magic * magic;
        var sqrtMagic = Math.sqrt(magic);
        dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sqrtMagic) * pi);
        dLng = (dLng * 180.0) / (a / sqrtMagic * Math.cos(radLat) * pi);
        return { lat: Number(lat) + dLat, lng: Number(lng) + dLng };
    }

    function haversine(a, b) {
        var R = 6371008.8;
        var toRad = function (v) { return Number(v) * Math.PI / 180; };
        var dLat = toRad(b.lat - a.lat);
        var dLon = toRad(b.lng - a.lng);
        var h = Math.sin(dLat / 2) * Math.sin(dLat / 2)
            + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
        return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
    }

    function bearingDeg(a, b) {
        var toRad = function (v) { return Number(v) * Math.PI / 180; };
        var toDeg = function (v) { return v * 180 / Math.PI; };
        var y = Math.sin(toRad(b.lng - a.lng)) * Math.cos(toRad(b.lat));
        var x = Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat))
            - Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lng - a.lng));
        return (toDeg(Math.atan2(y, x)) + 360) % 360;
    }

    function validCoord(lat, lon) {
        return lat != null && lon != null && isFinite(Number(lat)) && isFinite(Number(lon))
            && Math.abs(Number(lat)) <= 90 && Math.abs(Number(lon)) <= 180
            && !(Math.abs(Number(lat)) < 1e-9 && Math.abs(Number(lon)) < 1e-9);
    }

    function normalizePoints(rawPoints) {
        var list = (rawPoints || []).map(function (p, i) {
            var lat = Number(p.lat != null ? p.lat : p.latitude);
            var lon = Number(p.lon != null ? p.lon : (p.lng != null ? p.lng : p.longitude));
            return { raw: p, lat: lat, lon: lon, tMs: toMs(p.captured_at || p.positioning_time || p.at), order: i };
        }).filter(function (p) { return validCoord(p.lat, p.lon); });
        list.sort(function (a, b) {
            var ta = a.tMs == null ? Number.MAX_SAFE_INTEGER : a.tMs;
            var tb = b.tMs == null ? Number.MAX_SAFE_INTEGER : b.tMs;
            if (ta !== tb) return ta - tb;
            return a.order - b.order;
        });
        return list;
    }

    function thinPoints(points, maxPoints) {
        if (!maxPoints || points.length <= maxPoints) return points;
        var step = points.length / maxPoints;
        var out = [];
        var seen = {};
        out.push(points[0]);
        for (var i = 1; i < maxPoints - 1; i += 1) {
            var idx = Math.floor(i * step);
            if (!seen[idx]) { seen[idx] = true; out.push(points[idx]); }
        }
        out.push(points[points.length - 1]);
        return out;
    }

    function splitSegments(track, gapMs) {
        var segments = [];
        var current = [];
        track.pts.forEach(function (p, i) {
            if (i > 0 && p.tMs != null && track.pts[i - 1].tMs != null
                && (p.tMs - track.pts[i - 1].tMs) > gapMs) {
                if (current.length) segments.push(current);
                current = [];
            }
            current.push(p);
        });
        if (current.length) segments.push(current);
        return segments;
    }

    function popupHtml(track, p, idx) {
        var raw = p.raw || {};
        var rows = [];
        rows.push('<div class="pt-popup-title">' + esc(track.name || track.device_id || '轨迹点') + ' · 节点 ' + (idx + 1) + '</div>');
        rows.push('<div>定位时间：' + esc(fmtTime(p.tMs)) + '</div>');
        rows.push('<div>经纬度：' + p.lat.toFixed(6) + ', ' + p.lon.toFixed(6) + '（WGS84）</div>');
        if (raw.speed != null && raw.speed !== '') rows.push('<div>速度：' + esc(raw.speed) + '</div>');
        if (raw.heading != null && raw.heading !== '') rows.push('<div>方向：' + esc(raw.heading) + '°</div>');
        if (raw.positioning_source || raw.source_label) {
            rows.push('<div>来源：' + esc(raw.source_label || raw.positioning_source) + '</div>');
        }
        if (raw.accuracy != null && raw.accuracy !== '') rows.push('<div>精度：' + esc(raw.accuracy) + ' 米</div>');
        if (raw.altitude != null && raw.altitude !== '') rows.push('<div>海拔：' + esc(raw.altitude) + ' 米</div>');
        return '<div class="pt-popup">' + rows.join('') + '</div>';
    }

    function create(map, options) {
        if (!map || !window.L) throw new Error('地图未初始化');
        var opts = options || {};
        var controlsEl = opts.controlsEl || null;
        var gapSec = Number(opts.gapSec) > 0 ? Number(opts.gapSec) : 300;
        var gapMs = gapSec * 1000;
        var maxPoints = Number(opts.maxPoints) > 0 ? Number(opts.maxPoints) : 2000;
        var showNodes = opts.showNodes !== false;
        var renderer = opts.renderer || window.L.canvas({ padding: 0.5 });
        var layer = window.L.layerGroup().addTo(map);
        var state = {
            tracks: [],
            startMs: null,
            endMs: null,
            currentMs: null,
            playing: false,
            speed: 1,
            raf: null,
            lastFrame: 0,
            activeIndex: 0,
            destroyed: false,
            empty: true,
            singlePoint: false
        };
        var controlsTimer = null;

        function clearLayers() {
            layer.clearLayers();
        }

        function trackColor(track, index) {
            return track.color || COLORS[index % COLORS.length];
        }

        function prepareTrack(input, index) {
            var rawList = normalizePoints(input.points || []);
            var thinned = thinPoints(rawList, maxPoints);
            var pts = thinned.map(function (p) {
                var ll = wgs84ToGcj02(p.lat, p.lon);
                return {
                    lat: p.lat, lon: p.lon,
                    gLat: ll.lat, gLng: ll.lng,
                    latlng: [ll.lat, ll.lng],
                    tMs: p.tMs, raw: p.raw || {}
                };
            });
            var name = input.name || input.device_id || input.id || ('设备 ' + (index + 1));
            return {
                id: input.id || input.device_id || ('track-' + index),
                device_id: input.device_id || input.id || '',
                name: name,
                color: trackColor(input, index),
                summary: input.summary || null,
                pts: pts,
                rawList: rawList,
                thinned: rawList.length > pts.length,
                segments: [],
                bounds: window.L.latLngBounds(pts.map(function (p) { return p.latlng; }))
            };
        }

        function drawTrack(track, index) {
            track.segments = splitSegments(track, gapMs);
            var segIndex = 0;
            track.segments.forEach(function (seg) {
                if (!seg.length) return;
                if (seg.length >= 2) {
                    var line = window.L.polyline(seg.map(function (p) { return p.latlng; }), {
                        color: track.color, weight: 4, opacity: 0.9, lineJoin: 'round', renderer: renderer
                    }).addTo(layer);
                    line.bindPopup('<div class="pt-popup"><b>' + esc(track.name) + '</b><div>本段 ' + seg.length + ' 个定位点</div></div>');
                    // 方向箭头：每段均匀放置若干，保留行进方向
                    var arrows = seg.length >= 2 ? Math.min(8, Math.max(1, Math.floor(seg.length / 8))) : 0;
                    for (var i = 1; i <= arrows; i += 1) {
                        var idx = Math.min(seg.length - 2, Math.floor((seg.length - 1) * i / (arrows + 1)));
                        var a = seg[idx];
                        var b = seg[idx + 1];
                        if (!a || !b) continue;
                        var deg = bearingDeg({ lat: a.lat, lng: a.lon }, { lat: b.lat, lng: b.lon });
                        window.L.marker(a.latlng, {
                            icon: window.L.divIcon({
                                className: 'pt-arrow-wrap',
                                html: '<span class="pt-arrow" style="color:' + track.color + ';transform:rotate(' + deg.toFixed(1) + 'deg)">▲</span>',
                                iconSize: [14, 14], iconAnchor: [7, 7]
                            }),
                            interactive: false, keyboard: false
                        }).addTo(layer);
                    }
                }
                // 断点标识：每段（除第一段）起点标注定位中断
                if (segIndex > 0 && seg.length) {
                    var first = seg[0];
                    var prevSeg = track.segments[segIndex - 1];
                    var prevLast = prevSeg && prevSeg.length ? prevSeg[prevSeg.length - 1] : null;
                    var gapMin = (first.tMs != null && prevLast && prevLast.tMs != null)
                        ? Math.round((first.tMs - prevLast.tMs) / 60000) : null;
                    window.L.marker(first.latlng, {
                        icon: window.L.divIcon({
                            className: 'pt-break-wrap',
                            html: '<span class="pt-break" title="定位中断">断</span>',
                            iconSize: [20, 20], iconAnchor: [10, 10]
                        }),
                        keyboard: false
                    }).bindPopup('<div class="pt-popup"><b>轨迹断点</b>'
                        + (gapMin != null ? '<div>距上一定位点中断约 ' + gapMin + ' 分钟</div>' : '<div>定位时间中断</div>')
                        + '</div>').addTo(layer);
                }
                segIndex += 1;
            });
            if (!track.pts.length) return;
            // 节点标记（可点击查看详情）
            if (showNodes) {
                track.pts.forEach(function (p, i) {
                    var marker = window.L.circleMarker(p.latlng, {
                        radius: 4, color: '#fff', weight: 1.5,
                        fillColor: track.color, fillOpacity: 1, renderer: renderer
                    });
                    marker.bindPopup(popupHtml(track, p, i));
                    marker.addTo(layer);
                });
            }
            // 起点 / 终点
            var firstPt = track.pts[0];
            var lastPt = track.pts[track.pts.length - 1];
            window.L.marker(firstPt.latlng, {
                icon: window.L.divIcon({
                    className: 'pt-endpoint-wrap',
                    html: '<span class="pt-endpoint pt-start" style="border-color:' + track.color + ';color:' + track.color + '">起</span>',
                    iconSize: [22, 22], iconAnchor: [11, 11]
                }),
                zIndexOffset: 300, keyboard: true
            }).bindPopup(popupHtml(track, firstPt, 0)).addTo(layer);
            if (lastPt !== firstPt) {
                window.L.marker(lastPt.latlng, {
                    icon: window.L.divIcon({
                        className: 'pt-endpoint-wrap',
                        html: '<span class="pt-endpoint pt-finish" style="background:' + track.color + '">终</span>',
                        iconSize: [22, 22], iconAnchor: [11, 11]
                    }),
                    zIndexOffset: 300, keyboard: true
                }).bindPopup(popupHtml(track, lastPt, track.pts.length - 1)).addTo(layer);
            }
            // 回放标记
            var replayMarker = window.L.marker(firstPt.latlng, {
                icon: window.L.divIcon({
                    className: 'pt-replay-wrap',
                    html: '<span class="pt-replay-dot" style="background:' + track.color + '"></span>',
                    iconSize: [18, 18], iconAnchor: [9, 9]
                }),
                zIndexOffset: 500, keyboard: false, interactive: false
            }).addTo(layer);
            track.replayMarker = replayMarker;
        }

        function computeRange() {
            var min = null;
            var max = null;
            var pointCount = 0;
            var validTracks = 0;
            state.tracks.forEach(function (t) {
                if (t.pts.length) {
                    validTracks += 1;
                    pointCount += t.pts.length;
                    var a = t.pts[0].tMs;
                    var b = t.pts[t.pts.length - 1].tMs;
                    if (a != null && (min == null || a < min)) min = a;
                    if (b != null && (max == null || b > max)) max = b;
                }
            });
            state.startMs = min;
            state.endMs = max;
            state.currentMs = min;
            state.empty = validTracks === 0;
            state.singlePoint = pointCount === 1 || !(max != null && min != null && max > min);
        }

        function pointAtTime(track, ms) {
            var pts = track.pts;
            if (!pts.length) return null;
            if (ms == null || pts.length === 1) {
                return { point: pts[0], index: 0, gLat: pts[0].gLat, gLng: pts[0].gLng, opacity: 1 };
            }
            if (ms < pts[0].tMs) {
                return { point: pts[0], index: 0, gLat: pts[0].gLat, gLng: pts[0].gLng, opacity: 0.45, before: true };
            }
            var last = pts[pts.length - 1];
            if (ms >= last.tMs) {
                return { point: last, index: pts.length - 1, gLat: last.gLat, gLng: last.gLng, opacity: 1 };
            }
            var lo = 0;
            var hi = pts.length - 1;
            var idx = 0;
            while (lo <= hi) {
                var mid = (lo + hi) >> 1;
                if (pts[mid].tMs <= ms) { idx = mid; lo = mid + 1; } else hi = mid - 1;
            }
            var a = pts[idx];
            var b = pts[idx + 1];
            if (!b) return { point: a, index: idx, gLat: a.gLat, gLng: a.gLng, opacity: 1 };
            var gap = b.tMs - a.tMs;
            if (gap <= 0 || gap > gapMs) {
                // 长时间定位中断：停在上一位置，到下一时刻再跳转，不插值虚假连续运动
                return { point: a, next: b, index: idx, gLat: a.gLat, gLng: a.gLng, opacity: 1, waiting: true };
            }
            var ratio = (ms - a.tMs) / gap;
            return {
                point: a, next: b, index: idx, ratio: ratio, opacity: 1,
                gLat: a.gLat + (b.gLat - a.gLat) * ratio,
                gLng: a.gLng + (b.gLng - a.gLng) * ratio
            };
        }

        function nearestTrackIndex(ms) {
            // 默认回放最近有定位点的轨迹；单轨时为 0
            if (!state.tracks.length) return 0;
            if (state.activeIndex >= 0 && state.activeIndex < state.tracks.length) return state.activeIndex;
            return 0;
        }

        function currentInfo() {
            var idx = nearestTrackIndex(state.currentMs);
            var track = state.tracks[idx] || null;
            var pos = track ? pointAtTime(track, state.currentMs) : null;
            var span = (state.endMs != null && state.startMs != null) ? (state.endMs - state.startMs) : 0;
            var ratio = span > 0 && state.currentMs != null
                ? Math.max(0, Math.min(1, (state.currentMs - state.startMs) / span)) : 0;
            var rawPoint = pos && pos.point ? pos.point : null;
            var raw = rawPoint && rawPoint.raw ? rawPoint.raw : {};
            var speedVal = raw.speed;
            var headingVal = raw.heading;
            if ((headingVal == null || headingVal === '') && pos && pos.next && pos.point && pos.ratio != null) {
                headingVal = Math.round(bearingDeg(
                    { lat: pos.point.lat, lng: pos.point.lon },
                    { lat: pos.next.lat, lng: pos.next.lon }
                ) * 10) / 10;
            }
            return {
                trackIndex: idx,
                trackName: track ? track.name : '',
                deviceId: track ? track.device_id : '',
                currentTime: state.currentMs,
                currentTimeText: fmtTime(state.currentMs),
                latitude: rawPoint ? rawPoint.lat : null,
                longitude: rawPoint ? rawPoint.lon : null,
                speed: speedVal == null || speedVal === '' ? null : Number(speedVal),
                heading: headingVal == null || headingVal === '' ? null : Number(headingVal),
                pointIndex: pos ? pos.index : -1,
                pointCount: track ? track.pts.length : 0,
                waiting: !!(pos && pos.waiting),
                ratio: ratio,
                speedMultiplier: state.speed,
                playing: state.playing,
                singlePoint: !!state.singlePoint
            };
        }

        function updateReplay() {
            var info = currentInfo();
            state.tracks.forEach(function (t) {
                if (!t.pts.length || !t.replayMarker) return;
                var pos = pointAtTime(t, state.currentMs);
                if (!pos) return;
                t.replayMarker.setLatLng([pos.gLat, pos.gLng]);
                if (pos.before) {
                    if (t.replayMarker.setOpacity) t.replayMarker.setOpacity(0.4);
                } else if (t.replayMarker.setOpacity) {
                    t.replayMarker.setOpacity(1);
                }
            });
            renderControls(info);
            if (typeof opts.onReplay === 'function') {
                try { opts.onReplay(info); } catch (_) { /* ignore */ }
            }
        }

        function renderControls(info) {
            if (!controlsEl) return;
            if (!controlsEl.querySelector('.pt-controls')) {
                controlsEl.innerHTML = '<div class="pt-controls" data-pt-controls>'
                    + '<div class="pt-row pt-actions">'
                    + '<button type="button" class="work-button small pt-btn" data-pt="play">播放</button>'
                    + '<button type="button" class="work-button small pt-btn" data-pt="pause">暂停</button>'
                    + '<button type="button" class="work-button small pt-btn" data-pt="resume">继续</button>'
                    + '<button type="button" class="work-button small pt-btn" data-pt="stop">停止</button>'
                    + '<button type="button" class="work-button small pt-btn" data-pt="prev">上一个点</button>'
                    + '<button type="button" class="work-button small pt-btn" data-pt="next">下一个点</button>'
                    + '<label class="pt-speed">倍速 <select class="work-field pt-speed-select" data-pt="speed">'
                    + SPEEDS.map(function (s) { return '<option value="' + s + '">' + s + 'x</option>'; }).join('')
                    + '</select></label>'
                    + '</div>'
                    + '<div class="pt-row pt-timeline">'
                    + '<input type="range" class="pt-slider" data-pt="slider" min="0" max="1000" value="0" aria-label="回放时间轴">'
                    + '</div>'
                    + '<div class="pt-row pt-meta">'
                    + '<span data-pt="time">时间：—</span>'
                    + '<span data-pt="coord">经纬度：—</span>'
                    + '<span data-pt="motion">速度/方向：—</span>'
                    + '</div>'
                    + '</div>';
                var controlBox = controlsEl.querySelector('.pt-controls');
                bindControls(controlBox);
                var sel = controlsEl.querySelector('[data-pt="speed"]');
                if (sel) sel.value = String(state.speed);
            }
            var playing = state.playing;
            var disabled = state.empty;
            controlsEl.querySelectorAll('.pt-btn').forEach(function (b) { b.disabled = disabled; });
            var slider = controlsEl.querySelector('[data-pt="slider"]');
            if (slider) {
                slider.disabled = disabled || state.singlePoint;
                slider.value = String(Math.round((info.ratio || 0) * 1000));
            }
            var tEl = controlsEl.querySelector('[data-pt="time"]');
            if (tEl) {
                tEl.textContent = '时间：' + (state.empty ? '—' : info.currentTimeText + (info.trackName ? '（' + info.trackName + '）' : ''))
                    + (state.playing ? ' · 播放中' : '');
            }
            var cEl = controlsEl.querySelector('[data-pt="coord"]');
            if (cEl) {
                cEl.textContent = '经纬度：' + (info.latitude != null && info.longitude != null
                    ? Number(info.latitude).toFixed(6) + ', ' + Number(info.longitude).toFixed(6) : '—');
            }
            var mEl = controlsEl.querySelector('[data-pt="motion"]');
            if (mEl) {
                var parts = [];
                parts.push('速度：' + (info.speed != null ? info.speed : '—'));
                parts.push('方向：' + (info.heading != null ? info.heading + '°' : '—'));
                if (info.waiting) parts.push('定位中断等待中');
                mEl.textContent = parts.join(' / ');
            }
        }

        function bindControls(root) {
            root.addEventListener('click', function (ev) {
                var btn = ev.target && ev.target.closest ? ev.target.closest('[data-pt]') : null;
                if (!btn || btn.tagName === 'SELECT' || btn.tagName === 'INPUT') return;
                var act = btn.getAttribute('data-pt');
                if (act === 'play') play(true);
                else if (act === 'pause') pause();
                else if (act === 'resume') play(false);
                else if (act === 'stop') stop();
                else if (act === 'prev') stepPoint(-1);
                else if (act === 'next') stepPoint(1);
            });
            root.addEventListener('change', function (ev) {
                var sel = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-pt') === 'speed'
                    ? ev.target : null;
                if (sel) state.speed = Number(sel.value) || 1;
            });
            root.addEventListener('input', function (ev) {
                var slider = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-pt') === 'slider'
                    ? ev.target : null;
                if (!slider) return;
                if (state.empty) return;
                var span = (state.endMs != null && state.startMs != null) ? (state.endMs - state.startMs) : 0;
                state.currentMs = state.startMs + span * (Number(slider.value) / 1000);
                updateReplay();
            });
        }

        function frame(ts) {
            if (!state.playing || state.destroyed) return;
            var now = ts || Date.now();
            var delta = Math.max(0, Math.min(2000, now - (state.lastFrame || now)));
            state.lastFrame = now;
            var span = (state.endMs != null && state.startMs != null) ? (state.endMs - state.startMs) : 0;
            if (span <= 0) {
                state.playing = false;
                updateReplay();
                return;
            }
            state.currentMs = (state.currentMs == null ? state.startMs : state.currentMs) + delta * state.speed;
            if (state.currentMs >= state.endMs) {
                state.currentMs = state.endMs;
                state.playing = false;
                updateReplay();
                return;
            }
            updateReplay();
            state.raf = window.requestAnimationFrame(frame);
        }

        function play(restart) {
            if (state.empty || state.destroyed) return;
            if (state.playing) return;
            if (restart || state.currentMs == null || state.currentMs >= state.endMs) {
                state.currentMs = state.startMs;
            }
            if (state.singlePoint) {
                updateReplay();
                return;
            }
            state.playing = true;
            state.lastFrame = 0;
            state.raf = window.requestAnimationFrame(frame);
            updateReplay();
        }

        function pause() {
            if (!state.playing) return;
            state.playing = false;
            if (state.raf) window.cancelAnimationFrame(state.raf);
            state.raf = null;
            updateReplay();
        }

        function stop() {
            state.playing = false;
            if (state.raf) window.cancelAnimationFrame(state.raf);
            state.raf = null;
            state.currentMs = state.startMs;
            updateReplay();
        }

        function stepPoint(dir) {
            if (state.empty) return;
            pause();
            var idx = nearestTrackIndex(state.currentMs);
            var track = state.tracks[idx];
            if (!track || !track.pts.length) return;
            var pts = track.pts;
            var cur = state.currentMs;
            var target = null;
            if (dir > 0) {
                for (var i = 0; i < pts.length; i += 1) {
                    if (pts[i].tMs != null && (cur == null || pts[i].tMs > cur)) { target = pts[i].tMs; break; }
                }
            } else {
                for (var j = pts.length - 1; j >= 0; j -= 1) {
                    if (pts[j].tMs != null && pts[j].tMs < cur) { target = pts[j].tMs; break; }
                }
            }
            if (target == null) return;
            state.currentMs = target;
            updateReplay();
        }

        function fit() {
            if (state.empty || opts.fit === false) return;
            try {
                var b = window.L.latLngBounds([]);
                state.tracks.forEach(function (t) {
                    if (t.pts.length) b.extend(t.bounds);
                });
                if (!b.isValid()) return;
                if (state.singlePoint || b.getNorthEast().equals(b.getSouthWest())) {
                    map.setView(b.getCenter(), Math.max(map.getZoom() || 15, 16));
                } else {
                    map.fitBounds(b, { padding: [40, 40], maxZoom: 18 });
                }
            } catch (_) { /* ignore */ }
        }

        function setTracks(tracks) {
            pause();
            clearLayers();
            state.tracks = (tracks || []).map(prepareTrack);
            state.tracks.forEach(function (t, i) { drawTrack(t, i); });
            state.activeIndex = state.tracks.length ? 0 : -1;
            computeRange();
            updateReplay();
            fit();
        }

        function destroy() {
            state.destroyed = true;
            pause();
            clearLayers();
            if (map && map.hasLayer && map.hasLayer(layer)) {
                try { map.removeLayer(layer); } catch (_) { /* ignore */ }
            }
            if (controlsEl) controlsEl.innerHTML = '';
            try {
                var container = map && map.getContainer && map.getContainer();
                if (container && container.__areonTrackCtl === api) container.__areonTrackCtl = null;
            } catch (_) { /* ignore */ }
        }

        function getState() {
            var info = currentInfo();
            return Object.assign({}, info, {
                empty: state.empty,
                singlePoint: state.singlePoint,
                trackCount: state.tracks.length,
                startMs: state.startMs,
                endMs: state.endMs,
                playing: state.playing,
                speed: state.speed
            });
        }

        var api = {
            setTracks: setTracks,
            clear: function () { setTracks([]); },
            fit: fit,
            play: play,
            pause: pause,
            stop: stop,
            stepPoint: stepPoint,
            destroy: destroy,
            getState: getState,
            _state: state,
            _layer: layer
        };
        try {
            var c = map.getContainer && map.getContainer();
            if (c) c.__areonTrackCtl = api;
        } catch (_) { /* ignore */ }
        return api;
    }

    window.AreonPositionTrack = {
        TILE_URL: TILE_URL,
        COLORS: COLORS,
        create: create,
        wgs84ToGcj02: wgs84ToGcj02,
        haversine: haversine,
        bearingDeg: bearingDeg,
        normalizePoints: normalizePoints,
        thinPoints: thinPoints,
        splitSegments: splitSegments
    };
})();
