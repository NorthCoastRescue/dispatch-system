/**
 * 室内平面图渲染辅助
 * - 图片：直接返回原图 URL 与尺寸
 * - PDF：用 pdf.js 在客户端渲染为 canvas，再转 dataURL，避免浏览器内联执行 PDF
 * 依赖：https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/
 */
(function () {
    'use strict';

    var PDF_BASE = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
    var pdfLibPromise = null;
    var cache = {};

    function loadPdfJs() {
        if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
        if (pdfLibPromise) return pdfLibPromise;
        pdfLibPromise = new Promise(function (resolve, reject) {
            var script = document.createElement('script');
            script.src = PDF_BASE + 'pdf.min.js';
            script.integrity = 'sha384-/1qUCSGwTur9vjf/z9lmu/eCUYbpOTgSjmpbMQZ1/CtX2v/WcAIKqRv+U1DUCG6e';
            script.crossOrigin = 'anonymous';
            script.onload = function () {
                if (!window.pdfjsLib) { reject(new Error('PDF 预览组件加载失败')); return; }
                try {
                    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_BASE + 'pdf.worker.min.js';
                } catch (_) { /* ignore */ }
                resolve(window.pdfjsLib);
            };
            script.onerror = function () { reject(new Error('PDF 预览组件加载失败（离线或 CDN 不可用）')); };
            document.head.appendChild(script);
        });
        return pdfLibPromise;
    }

    async function openDocument(plan) {
        var lib = await loadPdfJs();
        var res = await fetch(plan.image_url, { credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) throw new Error('读取 PDF 失败');
        var buffer = await res.arrayBuffer();
        return lib.getDocument({ data: buffer }).promise;
    }

    /** 渲染指定页，返回 { dataUrl, width, height, pageCount } */
    async function renderPage(plan, pageNumber, maxWidth) {
        var doc = await openDocument(plan);
        var pageCount = doc.numPages;
        var pageNo = Math.min(Math.max(1, pageNumber || 1), pageCount);
        var page = await doc.getPage(pageNo);
        var base = page.getViewport({ scale: 1 });
        var limit = maxWidth || 2400;
        var scale = Math.min(2.5, limit / Math.max(base.width, 1));
        if (scale < 0.5) scale = 0.5;
        var viewport = page.getViewport({ scale: scale });
        var canvas = document.createElement('canvas');
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        var ctx = canvas.getContext('2d');
        await page.render({ canvasContext: ctx, viewport: viewport }).promise;
        return {
            dataUrl: canvas.toDataURL('image/png'),
            width: canvas.width,
            height: canvas.height,
            pageCount: pageCount,
            pageNumber: pageNo
        };
    }

    /** 解析平面图：图片直接返回，PDF 渲染第一页 */
    async function resolve(plan) {
        if (!plan) throw new Error('缺少平面图');
        if (plan.file_type !== 'pdf') {
            return {
                url: plan.image_url,
                width: Number(plan.width) || 0,
                height: Number(plan.height) || 0,
                fileType: 'image',
                pageCount: 1
            };
        }
        var key = plan.id + ':' + (plan.version || 1);
        if (cache[key]) return cache[key];
        var rendered = await renderPage(plan, 1, 2400);
        var value = {
            url: rendered.dataUrl,
            width: rendered.width,
            height: rendered.height,
            fileType: 'pdf',
            pageCount: rendered.pageCount
        };
        cache[key] = value;
        return value;
    }

    window.RtlsPlanRender = {
        loadPdfJs: loadPdfJs,
        renderPage: renderPage,
        resolve: resolve
    };
})();
