/**
 * 地图展示页启动配置（独立文件，避免内联脚本被 CSP 拦截）
 * 必须在 dispatch-map.js 之前执行。
 */
(function () {
    'use strict';

    var KEY = 'rms_theme';
    var fallback = document.documentElement.getAttribute('data-theme-default') || 'dark';
    var mode = fallback;
    try {
        var saved = localStorage.getItem(KEY);
        if (saved === 'light' || saved === 'dark' || saved === 'system') mode = saved;
    } catch (_) { /* ignore */ }
    var systemDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.setAttribute('data-theme', mode === 'system' ? (systemDark ? 'dark' : 'light') : mode);
    document.documentElement.setAttribute('data-theme-mode', mode);
    document.documentElement.classList.add('rms-themed');

    // 展示页使用自己的持久化键；首次从调度台继承视野/楼层/图层，且不回写调度台
    window.DispatchMapConfig = {
        viewKey: 'rms_display_map_view_v1',
        contextKey: 'rms_display_map_context_v1',
        inheritViewKey: 'rms_dispatch_map_view_v1',
        inheritContextKey: 'rms_dispatch_map_context_v1',
        restoreContext: true,
        autoLocate: false,
        fitToData: true,
        initialHint: ''
    };
})();
