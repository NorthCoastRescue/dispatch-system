/**
 * 平台统一交互层：主题化确认框 / 提示框 / 输入框，以及既有弹窗的可访问性增强。
 *
 * 设计约束：
 * - 不改变业务调用点语义：confirm/alert/prompt 返回 Promise，调用方按需 await。
 * - 不替换 window.confirm（同步返回，无法安全改写）；只统一覆盖 window.alert。
 * - 不修改既有弹窗的 DOM 结构与事件绑定，只补 role/aria/焦点/Esc。
 */
(function () {
    'use strict';
    if (window.UI && window.UI.__ready) return;

    var MASK_ID = 'ui-dialog-mask';
    var STYLE_ID = 'ui-dialog-style';
    var active = null; // { mask, prevFocus, resolve, type }
    var managed = [];  // 既有弹窗：{ el, wasVisible, prevFocus }

    function injectStyle() {
        if (document.getElementById(STYLE_ID)) return;
        var css = '' +
            '#ui-dialog-mask{position:fixed;inset:0;z-index:10050;display:flex;align-items:flex-start;justify-content:center;' +
            'padding:12vh 16px 16px;background:rgba(20,28,38,.5);}' +
            '#ui-dialog-mask[hidden]{display:none;}' +
            '.ui-dialog{width:100%;max-width:420px;max-height:80vh;overflow:auto;box-sizing:border-box;padding:0;' +
            'border-radius:4px;border:1px solid rgba(0,0,0,.2);background:var(--work-panel,#fff);' +
            'color:var(--work-text,#25313d);box-shadow:0 10px 32px rgba(0,0,0,.3);font-family:var(--work-font,inherit);}' +
            '.ui-dialog h2{margin:0;padding:12px 16px;border-bottom:1px solid var(--work-line,#d6dce2);font-size:15px;line-height:1.4;font-weight:600;}' +
            '.ui-dialog p{margin:0;padding:14px 16px 0;font-size:13px;line-height:1.6;white-space:pre-wrap;word-break:break-word;color:var(--pt-text-2,#3b4855);}' +
            '.ui-dialog-input{display:block;width:calc(100% - 32px);box-sizing:border-box;margin:12px 16px 0;padding:6px 9px;min-height:34px;font-size:14px;font-family:inherit;' +
            'border:1px solid var(--work-input,#bfc8d1);border-radius:3px;background:var(--pt-input-bg,#fff);color:var(--work-text,#25313d);box-shadow:inset 0 1px 2px rgba(0,0,0,.06);}' +
            '.ui-dialog-input:focus{outline:0;border-color:#6b9fd4;box-shadow:inset 0 1px 2px rgba(0,0,0,.06),0 0 0 3px rgba(61,128,198,.18);}' +
            '.ui-dialog-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:16px;padding:10px 16px;border-top:1px solid var(--work-line,#d6dce2);background:var(--work-subtle,#f6f8fa);}' +
            '.ui-dialog-btn{min-height:32px;padding:0 16px;font-size:13px;font-family:inherit;cursor:pointer;border-radius:3px;' +
            'border:1px solid var(--work-input,#bfc8d1);background:linear-gradient(var(--work-btn-top,#fff),var(--work-btn-bottom,#eef1f4));color:var(--work-text,#25313d);}' +
            '.ui-dialog-btn:hover{background:var(--work-btn-hover,#e6eaee);}' +
            '.ui-dialog-btn:active{box-shadow:inset 0 2px 3px rgba(0,0,0,.15);}' +
            '.ui-dialog-btn.is-primary{background:linear-gradient(var(--work-primary-top,#3d80c6),var(--work-primary,#2f6db0));border-color:var(--work-primary-line,#285f9b);color:#fff;}' +
            '.ui-dialog-btn.is-danger{background:linear-gradient(#d1503f,#b33b2d);border-color:#a33224;color:#fff;}' +
            '.ui-dialog-btn:focus-visible{outline:2px solid #7fb2ea;outline-offset:2px;}' +
            '@media (prefers-reduced-motion:no-preference){#ui-dialog-mask{animation:ui-fade .15s ease-out both;}.ui-dialog{animation:ui-drop .2s ease-out both;}}' +
            '@keyframes ui-fade{from{opacity:0;}to{opacity:1;}}' +
            '@keyframes ui-drop{from{opacity:0;transform:translateY(-14px);}to{opacity:1;transform:none;}}' +
            '@media (max-width:520px){#ui-dialog-mask{padding-top:8vh;}.ui-dialog-btn{min-height:40px;}}';
        var style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = css;
        (document.head || document.documentElement).appendChild(style);
    }

    function focusables(root) {
        return Array.prototype.slice.call(root.querySelectorAll(
            'button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])'
        )).filter(function (el) {
            return !el.disabled && el.getClientRects().length > 0;
        });
    }

    function closeDialog(result) {
        if (!active) return;
        var cur = active;
        active = null;
        cur.mask.setAttribute('hidden', 'hidden');
        if (cur.mask.parentNode) cur.mask.parentNode.removeChild(cur.mask);
        try {
            if (cur.prevFocus && cur.prevFocus.focus) cur.prevFocus.focus();
        } catch (_) { /* ignore */ }
        cur.resolve(result);
    }

    /**
     * 统一对话框。
     * opts: { title, message, type:'confirm'|'alert'|'prompt', danger, confirmText, cancelText, value, placeholder }
     */
    function openDialog(opts) {
        injectStyle();
        if (active) closeDialog(opts.type === 'prompt' ? null : false);
        var o = opts || {};
        var type = o.type || 'confirm';
        var prevFocus = document.activeElement;

        var mask = document.createElement('div');
        mask.id = MASK_ID;
        mask.setAttribute('role', 'presentation');

        var box = document.createElement('div');
        box.className = 'ui-dialog';
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.setAttribute('aria-labelledby', 'ui-dialog-title');
        if (o.message) box.setAttribute('aria-describedby', 'ui-dialog-desc');

        var html = '<h2 id="ui-dialog-title"></h2>';
        if (o.message) html += '<p id="ui-dialog-desc"></p>';
        if (type === 'prompt') {
            html += '<input class="ui-dialog-input" id="ui-dialog-input" type="text">';
        }
        if (type === 'select') {
            html += '<select class="ui-dialog-input" id="ui-dialog-select"></select>';
        }
        html += '<div class="ui-dialog-actions">' +
            (type === 'alert' ? '' : '<button type="button" class="ui-dialog-btn" data-ui-cancel>取消</button>') +
            '<button type="button" class="ui-dialog-btn ' + (o.danger ? 'is-danger' : 'is-primary') + '" data-ui-ok>' +
            (o.confirmText || (type === 'alert' ? '知道了' : '确定')) + '</button>' +
            '</div>';
        box.innerHTML = html;
        box.querySelector('#ui-dialog-title').textContent = o.title || (type === 'alert' ? '提示' : '请确认');
        if (o.message) box.querySelector('#ui-dialog-desc').textContent = o.message;

        var input = box.querySelector('#ui-dialog-input');
        if (input) {
            input.value = o.value == null ? '' : String(o.value);
            if (o.placeholder) input.placeholder = o.placeholder;
        }
        var select = box.querySelector('#ui-dialog-select');
        if (select) {
            (o.options || []).forEach(function (opt) {
                var el = document.createElement('option');
                el.value = opt.value == null ? '' : String(opt.value);
                el.textContent = opt.label == null ? el.value : String(opt.label);
                if (String(o.value == null ? '' : o.value) === el.value) el.selected = true;
                select.appendChild(el);
            });
        }

        mask.appendChild(box);
        document.body.appendChild(mask);

        var cancelBtn = box.querySelector('[data-ui-cancel]');
        var okBtn = box.querySelector('[data-ui-ok]');
        if (cancelBtn) cancelBtn.textContent = o.cancelText || '取消';

        active = {
            mask: mask,
            prevFocus: prevFocus,
            type: type,
            resolve: function () {}
        };

        var done = function (result) {
            if (!active) return;
            closeDialog(result);
        };

        if (cancelBtn) cancelBtn.addEventListener('click', function () { done(false); });
        okBtn.addEventListener('click', function () {
            if (type === 'prompt') done(input ? input.value : '');
            else if (type === 'select') done(select ? select.value : null);
            else done(true);
        });
        mask.addEventListener('mousedown', function (e) {
            if (e.target === mask) done(type === 'prompt' || type === 'select' ? null : false);
        });
        input && input.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') { e.preventDefault(); okBtn.click(); }
        });

        setTimeout(function () {
            try {
                if (input) input.focus();
                else okBtn.focus();
            } catch (_) { /* ignore */ }
        }, 0);

        return new Promise(function (resolve) {
            active.resolve = resolve;
        });
    }

    function onKeydown(e) {
        if (!active) return;
        if (e.key === 'Escape') {
            e.preventDefault();
            closeDialog(active.type === 'prompt' || active.type === 'select' ? null : false);
            return;
        }
        if (e.key !== 'Tab') return;
        var list = focusables(active.mask);
        if (!list.length) return;
        var first = list[0];
        var last = list[list.length - 1];
        if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
        }
    }
    document.addEventListener('keydown', onKeydown, true);

    /* ---------------- 既有弹窗：语义 / 焦点 / Esc ---------------- */

    function visible(el) {
        return !!(el && el.getClientRects && el.getClientRects().length);
    }

    function findCloseButton(el) {
        return el.querySelector('button[id^="btn-close"],button[data-close],.modal-close,[data-modal-close],[data-modal-cancel]')
            || el.querySelector('button[id$="-close"]')
            || el.querySelector('button[id$="-cancel"]');
    }

    function enhanceOne(el) {
        if (!el || el.__uiEnhanced) return;
        el.__uiEnhanced = true;
        if (!el.getAttribute('role')) el.setAttribute('role', 'dialog');
        el.setAttribute('aria-modal', 'true');
        if (!el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby')) {
            var title = el.querySelector('h2,h3,.modal-box > h3,.dc-panel-hd h2');
            if (title) {
                if (!title.id) title.id = 'modaltitle-' + Math.random().toString(36).slice(2, 8);
                el.setAttribute('aria-labelledby', title.id);
            } else {
                el.setAttribute('aria-label', '对话框');
            }
        }
        managed.push({ el: el, wasVisible: visible(el), prevFocus: null });
    }

    function enhanceModals(root) {
        var scope = root || document;
        Array.prototype.forEach.call(scope.querySelectorAll('[id^="modal-"],.modal-mask'), enhanceOne);
    }

    function syncManaged() {
        managed.forEach(function (item) {
            var now = visible(item.el);
            if (now && !item.wasVisible) {
                item.wasVisible = true;
                item.prevFocus = document.activeElement;
                var list = focusables(item.el);
                if (list.length) {
                    try { list[0].focus(); } catch (_) { /* ignore */ }
                }
            } else if (!now && item.wasVisible) {
                item.wasVisible = false;
                try {
                    if (item.prevFocus && item.prevFocus.focus) item.prevFocus.focus();
                } catch (_) { /* ignore */ }
            }
        });
    }

    function bootObserve() {
        enhanceModals(document);
        if (!window.MutationObserver) return;
        var ob = new MutationObserver(function () {
            syncManaged();
        });
        managed.forEach(function (item) {
            ob.observe(item.el, { attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
        });
        // 动态插入的弹窗（如后续渲染）
        var bodyOb = new MutationObserver(function (records) {
            var added = false;
            records.forEach(function (r) {
                Array.prototype.forEach.call(r.addedNodes || [], function (n) {
                    if (n.nodeType !== 1) return;
                    if (n.matches && n.matches('[id^="modal-"],.modal-mask')) { enhanceOne(n); added = true; }
                    else if (n.querySelector) {
                        var found = n.querySelectorAll('[id^="modal-"],.modal-mask');
                        if (found.length) { Array.prototype.forEach.call(found, enhanceOne); added = true; }
                    }
                });
            });
            if (added) {
                managed.forEach(function (item) { ob.observe(item.el, { attributes: true, attributeFilter: ['class', 'style', 'hidden'] }); });
                syncManaged();
            }
        });
        bodyOb.observe(document.body, { childList: true, subtree: true });
    }

    function topManagedModal() {
        for (var i = managed.length - 1; i >= 0; i--) {
            if (visible(managed[i].el)) return managed[i].el;
        }
        return null;
    }

    document.addEventListener('keydown', function (e) {
        if (active) return;
        var modal = topManagedModal();
        if (!modal) return;
        if (e.key === 'Escape') {
            var btn = findCloseButton(modal);
            if (btn) {
                e.preventDefault();
                btn.click();
            }
            return;
        }
        if (e.key !== 'Tab') return;
        var list = focusables(modal);
        if (!list.length) return;
        var first = list[0];
        var last = list[list.length - 1];
        if (!modal.contains(document.activeElement)) {
            e.preventDefault();
            first.focus();
        } else if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
        }
    }, true);

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootObserve);
    } else {
        bootObserve();
    }

    /* ---------------- 原生 alert 覆盖 ---------------- */

    function installAlert() {
        window.alert = function (message) {
            openDialog({ type: 'alert', title: '提示', message: String(message == null ? '' : message) });
        };
    }

    window.UI = {
        __ready: true,
        confirm: function (opts) {
            var o = typeof opts === 'string' ? { message: opts } : (opts || {});
            o.type = 'confirm';
            return openDialog(o);
        },
        alert: function (opts) {
            var o = typeof opts === 'string' ? { message: opts } : (opts || {});
            o.type = 'alert';
            return openDialog(o);
        },
        prompt: function (opts) {
            var o = typeof opts === 'string' ? { message: opts } : (opts || {});
            o.type = 'prompt';
            return openDialog(o);
        },
        select: function (opts) {
            var o = opts || {};
            o.type = 'select';
            return openDialog(o);
        },
        enhanceModals: enhanceModals,
        installAlert: installAlert
    };

    installAlert();
})();
