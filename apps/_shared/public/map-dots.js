/**
 * 地图点状对象统一规范
 *
 * - 默认使用圆形彩色点表达地图上的点状业务对象，不使用人物 / 车辆 / 设备图标；
 * - 颜色按类型区分：监控/设备蓝、人员绿、二维码紫、建筑物灰褐、标记橙、报警按钮红；
 * - 事件使用三角形，按优先级红（高）/ 黄（中）/ 绿（低）分级；
 * - 外圈 / 光环 = 状态（选中、告警、离线）；
 * - Dispatch 地图、RTLS 地图、Display 大屏共用本文件的类型与颜色映射。
 *
 * 用法：
 *   AREONMapDots.dotIcon(L, { type: 'formal', badge: '1', ring: 'selected' })
 *   AREONMapDots.dotIcon(L, { type: 'incident', shape: 'triangle', color: AREONMapDots.colorOf('incidentHigh') })
 *   map.addControl(AREONMapDots.legendControl(L, ['device', 'formal', 'temporary', 'vehicle', 'incident']))
 */
(function (global) {
    'use strict';

    /** 地图点位统一色板（唯一来源，禁止各页面自行定义） */
    var PALETTE = {
        device: '#2F80ED',
        person: '#27AE60',
        qr: '#9B51E0',
        building: '#7F8C8D',
        marker: '#F2994A',
        alarm: '#EB5757',
        incidentHigh: '#EB5757',
        incidentMid: '#F2C94C',
        incidentLow: '#27AE60'
    };

    /** 对象类型 → 名称与颜色（唯一来源，禁止各页面自行定义） */
    var TYPES = {
        device: { label: '监控 / 设备', color: PALETTE.device },
        formal: { label: '人员', color: PALETTE.person },
        temporary: { label: '临时活动人员', color: PALETTE.person },
        vehicle: { label: '车辆', color: PALETTE.device },
        incident: { label: '事件', color: PALETTE.incidentMid },
        incidentHigh: { label: '高优先级事件', color: PALETTE.incidentHigh },
        incidentMid: { label: '中优先级事件', color: PALETTE.incidentMid },
        incidentLow: { label: '低优先级事件', color: PALETTE.incidentLow },
        facility: { label: '标记', color: PALETTE.marker },
        alarm: { label: '报警按钮', color: PALETTE.alarm },
        qr: { label: '二维码上报点', color: PALETTE.qr },
        building: { label: '建筑物', color: PALETTE.building }
    };

    function info(key) {
        return TYPES[key] || TYPES.facility;
    }

    function colorOf(key) {
        return info(key).color;
    }

    /**
     * 圆点 / 三角形图标
     * @param {object} L Leaflet
     * @param {object} opts
     *   type       对象类型（见 TYPES）
     *   shape      circle（默认）/ triangle（事件）
     *   color      覆盖颜色
     *   size       视觉直径，默认 14px
     *   ring       状态：selected / alert / offline
     *   badge      角标文字（如事件优先级数字）
     *   extraClass 追加类名
     */
    function dotIcon(L, opts) {
        var o = opts || {};
        var fill = o.color || colorOf(o.type);
        var size = Number(o.size) || 14;
        var badge = o.badge != null && o.badge !== '' ? '<i class="ba-dot-badge">' + String(o.badge) + '</i>' : '';
        var tail = (o.ring ? ' is-' + o.ring : '') + (o.extraClass ? ' ' + o.extraClass : '');
        var html;
        if (o.shape === 'triangle') {
            html = '<span class="ba-tri-wrap" style="--ba-dot-size:' + size + 'px">' +
                '<span class="ba-tri' + tail + '" style="--ba-dot:' + fill + '"></span>' + badge + '</span>';
        } else {
            html = '<span class="ba-dot' + tail + '" style="--ba-dot:' + fill + ';--ba-dot-size:' + size + 'px">' +
                badge + '</span>';
        }
        return L.divIcon({
            className: 'ba-dot-wrap',
            html: html,
            iconSize: [32, 32],
            iconAnchor: [16, 16],
            popupAnchor: [0, -12],
            tooltipAnchor: [0, -10]
        });
    }

    function legendHtml(keys) {
        return (keys || Object.keys(TYPES)).map(function (key) {
            var t = info(key);
            return '<span class="ba-legend-item"><i class="ba-legend-dot" style="background:' + t.color + '"></i>' +
                t.label + '</span>';
        }).join('');
    }

    /** 左下角图例（可点击穿透，不干扰地图操作） */
    function legendControl(L, keys, position) {
        var ctl = L.control({ position: position || 'bottomleft' });
        ctl.onAdd = function () {
            var box = L.DomUtil.create('div', 'ba-legend');
            box.innerHTML = legendHtml(keys);
            if (L.DomEvent && L.DomEvent.disableClickPropagation) L.DomEvent.disableClickPropagation(box);
            return box;
        };
        return ctl;
    }

    global.AREONMapDots = {
        TYPES: TYPES,
        palette: PALETTE,
        info: info,
        colorOf: colorOf,
        dotIcon: dotIcon,
        legendHtml: legendHtml,
        legendControl: legendControl
    };
    // 历史页面兼容别名；新代码统一使用 AREONMapDots。
    global.BeiAnMapDots = global.AREONMapDots;
})(window);
