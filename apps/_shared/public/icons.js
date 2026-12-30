/**
 * 全站统一 SVG 图标源（单一来源）
 *
 * 规范：24×24 viewBox，描边 1.8，linecap/linejoin=round，颜色继承 currentColor。
 * 用法：
 *   1) 静态占位：<span data-icon="device" data-icon-size="16"></span>（AppIcon.apply 自动替换）
 *   2) 脚本渲染：AppIcon.svg('online', { size: 16, title: '在线' })
 * 禁止：新增 Emoji / 位图 / 字体图标作为业务图标；新图标必须先进本文件再使用。
 * 图标几何参考 Lucide（ISC），按本项目语义精简，不引入第三方运行时依赖。
 */
(function () {
    'use strict';

    var P = {
        check: '<path d="M4 12.5l5 5L20 6.5"/>',
        x: '<path d="M6 6l12 12M18 6L6 18"/>',
        'alert-triangle': '<path d="M12 3.5L22 20H2z"/><path d="M12 9v5"/><circle cx="12" cy="17.2" r="1" fill="currentColor" stroke="none"/>',
        info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><circle cx="12" cy="7.8" r="1" fill="currentColor" stroke="none"/>',
        'x-circle': '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
        'check-circle': '<circle cx="12" cy="12" r="9"/><path d="M8 12.4l2.8 2.8L16.5 9"/>',
        refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v5h-5"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        edit: '<path d="M4 20h4L20 8l-4-4L4 16z"/>',
        trash: '<path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13"/>',
        download: '<path d="M12 3v12M7.5 10.5L12 15l4.5-4.5M4 20h16"/>',
        upload: '<path d="M12 16V4M7.5 8.5L12 4l4.5 4.5M4 20h16"/>',
        filter: '<path d="M3 5h18l-7 8.5V20l-4-2.5v-4z"/>',
        search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21"/>',
        'chevron-down': '<path d="M6 9l6 6 6-6"/>',
        'chevron-right': '<path d="M9 6l6 6-6 6"/>',
        external: '<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/>',
        user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20c1.6-3.4 4.3-5 7.5-5s5.9 1.6 7.5 5"/>',
        users: '<circle cx="9" cy="8.5" r="3.5"/><path d="M2.5 19c1.3-3 3.6-4.5 6.5-4.5s5.2 1.5 6.5 4.5"/><path d="M16 5.2a3.5 3.5 0 0 1 0 6.6"/><path d="M17.5 14.6c2 .5 3.4 1.9 4 4.4"/>',
        vehicle: '<rect x="3" y="7" width="18" height="8" rx="2"/><circle cx="7" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/>',
        ambulance: '<rect x="3" y="7" width="18" height="8" rx="2"/><circle cx="7" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/><path d="M12 9.2v3.6M10.2 11h3.6"/>',
        device: '<path d="M12 3l9 9-9 9-9-9z"/>',
        building: '<rect x="5" y="3" width="14" height="18" rx="1"/><path d="M9 7h2M13 7h2M9 11h2M13 11h2M9 15h2M13 15h2"/>',
        floor: '<path d="M3 8l9-4 9 4-9 4z"/><path d="M3 12l9 4 9-4"/><path d="M3 16l9 4 9-4"/>',
        zone: '<rect x="3.5" y="3.5" width="17" height="17" rx="1" stroke-dasharray="3 3"/>',
        qr: '<rect x="3.5" y="3.5" width="6" height="6"/><rect x="14.5" y="3.5" width="6" height="6"/><rect x="3.5" y="14.5" width="6" height="6"/><path d="M14.5 14.5h3v3h-3zM20.5 14.5v6h-6"/>',
        aed: '<path d="M12 20s-7-4.4-7-9.3A4.2 4.2 0 0 1 12 7a4.2 4.2 0 0 1 7 3.7C19 15.6 12 20 12 20z"/>',
        map: '<path d="M9 4L3 6.5v13L9 17l6 2.5 6-2.5v-13L15 7z"/><path d="M9 4v13M15 7v12.5"/>',
        layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
        locate: '<circle cx="12" cy="12" r="6"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/>',
        settings: '<path d="M4 7h9M17 7h3M4 12h4M12 12h8M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>',
        list: '<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="1" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1" fill="currentColor" stroke="none"/>',
        shield: '<path d="M12 3l8 3v6c0 5-3.5 7.5-8 9-4.5-1.5-8-4-8-9V6z"/>',
        activity: '<path d="M3 12h4l2.5-7 4 14L16 12h5"/>',
        battery: '<rect x="2.5" y="7" width="17" height="10" rx="2"/><path d="M21.5 10.5v3"/><rect x="5" y="9.5" width="7" height="5" fill="currentColor" stroke="none"/>',
        'wifi-off': '<path d="M2 2l20 20"/><path d="M8.5 15.5a5 5 0 0 1 7 0"/><path d="M5 12a10 10 0 0 1 4-2.4"/><path d="M15 9.6A10 10 0 0 1 19 12"/><circle cx="12" cy="19" r="1.2" fill="currentColor" stroke="none"/>',
        sun: '<circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M19.1 4.9l-1.8 1.8M6.7 17.3l-1.8 1.8"/>',
        moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>',
        clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
        eye: '<path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.5"/>',
        more: '<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
        close: '<path d="M6 6l12 12M18 6L6 18"/>'
    };

    /** 业务语义 → 图标名（供页面按语义取图，避免各处硬编码图形） */
    var MAP = {
        status: {
            online: 'check-circle',
            offline: 'wifi-off',
            lowBattery: 'battery',
            disabled: 'x-circle',
            warning: 'alert-triangle',
            error: 'x-circle',
            ok: 'check-circle'
        },
        object: {
            person: 'user',
            team: 'users',
            vehicle: 'vehicle',
            ambulance: 'ambulance',
            gpsDevice: 'device',
            aed: 'aed',
            building: 'building',
            floor: 'floor',
            zone: 'zone',
            qr: 'qr'
        },
        action: {
            refresh: 'refresh',
            create: 'plus',
            edit: 'edit',
            remove: 'trash',
            export: 'download',
            import: 'upload',
            filter: 'filter',
            search: 'search',
            close: 'close',
            more: 'more',
            locate: 'locate',
            layers: 'layers',
            settings: 'settings',
            logs: 'list',
            permissions: 'shield',
            external: 'external'
        }
    };

    function svg(name, opts) {
        var o = opts || {};
        var size = Number(o.size) || 16;
        var body = P[name];
        var cls = 'app-icon' + (o.className ? ' ' + o.className : '');
        if (!body) {
            // 未知图标：画一个中性圆点，避免空白
            body = '<circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>';
        }
        var label = o.title
            ? ' role="img" aria-label="' + String(o.title).replace(/"/g, '&quot;') + '"'
            : ' aria-hidden="true" focusable="false"';
        return '<svg class="' + cls + '" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" ' +
            'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"' + label + '>' +
            body + '</svg>';
    }

    function has(name) {
        return Object.prototype.hasOwnProperty.call(P, name);
    }

    /** 把 [data-icon] 占位替换为 SVG（在需要的位置调用，不做全站扫描） */
    function apply(root) {
        var scope = root || document;
        Array.prototype.forEach.call(scope.querySelectorAll('[data-icon]'), function (el) {
            if (el.getAttribute('data-icon-ready') === '1') return;
            var name = el.getAttribute('data-icon');
            var size = Number(el.getAttribute('data-icon-size')) || 16;
            var title = el.getAttribute('data-icon-title') || '';
            el.innerHTML = svg(name, { size: size, title: title });
            el.setAttribute('data-icon-ready', '1');
        });
    }

    window.AppIcon = {
        names: Object.keys(P),
        map: MAP,
        has: has,
        svg: svg,
        apply: apply,
        resolve: function (category, key) {
            return (MAP[category] && MAP[category][key]) || key || '';
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () { apply(document); });
    } else {
        apply(document);
    }
})();
