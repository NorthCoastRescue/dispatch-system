(function () {
    'use strict';
    var API = '/forms/api';
    var state = {
        boot: null,
        view: 'catalog',
        eventId: 0,
        templates: [],
        catalogList: [],
        autoOpened: false,
        builder: null,
        fill: null,
        records: { page: 1, size: 20, total: 0 },
        detail: null,
        edit: null
    };

    var FIELD_LABELS = {
        text: '单行文本', textarea: '多行文本', number: '数字', int: '整数', decimal: '小数',
        date: '日期', time: '时间', datetime: '日期时间', select: '下拉选择', radio: '单选',
        checkbox: '多选', switch: '开关', rating: '评分', url: '链接',
        image: '图片', file: '文件', person: '人员', org: '单位', signature: '手写签名'
    };

    function $(sel, root) { return (root || document).querySelector(sel); }
    function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
    function esc(v) {
        return String(v == null ? '' : v)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function fmtTime(v) {
        if (!v) return '—';
        var d = new Date(v);
        if (isNaN(d.getTime())) return String(v);
        function p(n) { return String(n).padStart(2, '0'); }
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }
    function toast(msg, type) {
        if (window.Feed) window.Feed.toast(msg, { type: type || 'success' });
    }
    function alertMsg(msg, type) {
        if (window.Feed) window.Feed.toast(msg, { type: type || 'warning' });
        else window.alert(msg);
    }

    function api(path, opts) {
        var o = Object.assign({ credentials: 'same-origin', headers: { Accept: 'application/json' } }, opts || {});
        if (o.body && !(o.body instanceof FormData)) {
            o.headers['Content-Type'] = 'application/json';
            o.body = JSON.stringify(o.body);
        }
        return fetch(API + path, o).then(function (res) {
            return res.text().then(function (raw) {
                var data = null;
                try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = null; }
                if (!res.ok || !data || data.success === false) {
                    var msg = (data && data.message) || ('请求失败 HTTP ' + res.status);
                    throw new Error(msg);
                }
                return data;
            });
        });
    }

    function showView(name) {
        state.view = name;
        $$('[data-panel]').forEach(function (el) { el.hidden = el.getAttribute('data-panel') !== name; });
        var tabMap = { catalog: 'catalog', records: 'records', templates: 'templates' };
        $$('#fm-tabs button').forEach(function (b) {
            b.classList.toggle('is-active', b.getAttribute('data-view') === (tabMap[name] || name));
        });
        window.scrollTo(0, 0);
    }

    function boot() {
        var params = new URLSearchParams(location.search);
        state.eventId = parseInt(params.get('eventId'), 10) || 0;
        state.deepTemplateId = parseInt(params.get('templateId'), 10) || 0;
        state.deepSubmissionId = parseInt(params.get('submissionId'), 10) || 0;
        api('/bootstrap').then(function (data) {
            state.boot = data;
            $('#fm-me').textContent = data.me.display_name + '，' + (data.org.agencyName || '未归属单位');
            $('#tab-templates').hidden = !data.perms.manage;
            if (!data.perms.manage && state.view === 'templates') showView('catalog');
            renderPalette();
            renderBuilderSettings();
            bindEvents();
            if (state.eventId) {
                var hint = $('#event-hint');
                hint.hidden = false;
                hint.textContent = '正在为事件 #' + state.eventId + ' 填写表单，提交后自动关联该事件。';
            }
            loadCatalog().then(function () {
                if (state.deepSubmissionId) openDetail(state.deepSubmissionId);
                else if (state.deepTemplateId) openFill(state.deepTemplateId);
                else if (state.eventId && state.catalogList.length === 1 && !state.autoOpened) {
                    state.autoOpened = true;
                    openFill(state.catalogList[0].id);
                }
            });
        }).catch(function (err) {
            if (window.Feed) window.Feed.error(err.message);
            else alert(err.message);
        });
    }

    function bindEvents() {
        $('#fm-tabs').addEventListener('click', function (e) {
            var btn = e.target.closest('[data-view]');
            if (!btn) return;
            var v = btn.getAttribute('data-view');
            if (v === 'catalog') loadCatalog();
            if (v === 'records') loadRecords(1);
            if (v === 'templates') loadTemplates();
            showView(v);
        });
        $('#catalog-refresh').addEventListener('click', loadCatalog);
        $('#catalog-q').addEventListener('input', loadCatalog);
        $('#tpl-new').addEventListener('click', function () { openBuilder(null); });
        $('#tpl-q').addEventListener('input', loadTemplates);
        $('#tpl-status').addEventListener('change', loadTemplates);
        $('#builder-back').addEventListener('click', function () { showView('templates'); loadTemplates(); });
        $('#builder-save').addEventListener('click', function () { saveTemplate(false); });
        $('#builder-publish').addEventListener('click', function () { saveTemplate(true); });
        $('#builder-preview').addEventListener('click', previewBuilder);
        $('#fill-back').addEventListener('click', function () { showView('catalog'); loadCatalog(); });
        $('#fill-submit').addEventListener('click', submitFill);
        $('#rec-refresh').addEventListener('click', function () { loadRecords(1); });
        $('#rec-q').addEventListener('input', function () { loadRecords(1); });
        $('#rec-mine').addEventListener('change', function () { loadRecords(1); });
        $('#rec-status').addEventListener('change', function () { loadRecords(1); });
        $('#rec-prev').addEventListener('click', function () { loadRecords(state.records.page - 1); });
        $('#rec-next').addEventListener('click', function () { loadRecords(state.records.page + 1); });
        $('#detail-back').addEventListener('click', function () { showView('records'); loadRecords(state.records.page); });
        $('#detail-print').addEventListener('click', function () { window.print(); });
        $('#detail-edit').addEventListener('click', openEdit);
        $('#detail-void').addEventListener('click', voidDetail);
        $('#edit-back').addEventListener('click', function () { showView('detail'); });
        $('#edit-save').addEventListener('click', saveEdit);
        $('#fm-modal-close').addEventListener('click', function () { $('#fm-modal').hidden = true; });
        $('#fm-modal').addEventListener('click', function (e) { if (e.target === $('#fm-modal')) $('#fm-modal').hidden = true; });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && !$('#fm-modal').hidden) $('#fm-modal').hidden = true;
        });
    }

    function loadCatalog() {
        var q = String($('#catalog-q').value || '').trim().toLowerCase();
        return api('/catalog').then(function (data) {
            state.templates = data.templates || [];
            var list = state.templates.filter(function (t) {
                if (state.eventId && !t.allow_event) return false;
                if (state.eventId && t.show_on_terminal === false) return false;
                if (!q) return true;
                return (t.name + ' ' + t.category + ' ' + t.description).toLowerCase().indexOf(q) !== -1;
            });
            state.catalogList = q ? [] : list;
            var box = $('#catalog-list');
            if (!list.length) {
                var none = q ? '没有找到和“' + esc($('#catalog-q').value.trim()) + '”相关的表单。'
                    : (state.eventId ? '没有能关联到这个事件的表单。' : '目前没有你能填写的表单，模板发布后会出现在这里。');
                box.innerHTML = '<tr><td colspan="3" class="fm-empty">' + none + '</td></tr>';
                return;
            }
            box.innerHTML = list.map(function (t) {
                return '<tr>' +
                    '<td><strong>' + esc(t.name) + '</strong>' +
                    (t.description || t.intro ? '<small class="fm-catalog-note">' + esc(t.description || t.intro) + '</small>' : '') + '</td>' +
                    '<td class="fm-muted-cell">' + esc(t.category || '未分类') + '</td>' +
                    '<td class="fm-col-act"><button type="button" class="work-button small" data-fill="' + t.id + '" aria-label="填写 ' + esc(t.name) + '">填写</button></td>' +
                    '</tr>';
            }).join('');
            $$('[data-fill]', box).forEach(function (btn) {
                btn.addEventListener('click', function () { openFill(parseInt(btn.getAttribute('data-fill'), 10)); });
            });
        }).catch(function (err) { alertMsg(err.message, 'error'); });
    }

    function openFill(templateId) {
        var url = '/templates/' + templateId + '/fill' + (state.eventId ? ('?eventId=' + state.eventId) : '');
        api(url).then(function (data) {
            state.fill = {
                template: data.template, fields: data.fields, settings: data.settings,
                event: data.event, org: data.org, stockOptions: data.stock_options || [],
                canStock: data.can_stock, files: [], stockItems: [], location: { status: 'error', message: '尚未获取定位' },
                signatureFiles: {}
            };
            renderFill();
            showView('fill');
            requestLocation();
        }).catch(function (err) { alertMsg(err.message, 'error'); });
    }

    function draftKey() {
        return 'forms_draft_' + state.fill.template.id + '_' + (state.fill.event ? state.fill.event.id : 0);
    }

    function renderFill() {
        var f = state.fill;
        $('#fill-title').textContent = f.template.name;
        $('#fill-head').innerHTML =
            '<div class="fm-head-meta"><span class="fm-tag">v' + f.template.version + '</span>' +
            '<span>' + esc(f.template.category || '未分类') + '</span><span>' + esc(f.org.agencyName || '未归属单位') + '</span>' +
            (f.event ? ('<span>事件 ' + esc(f.event.event_no || ('#' + f.event.id)) + ' ' + esc(f.event.title) + '</span>') : '') + '</div>' +
            (f.template.intro ? '<p class="fm-head-intro">' + esc(f.template.intro) + '</p>' : '');

        var saved = loadDraft();
        $('#fill-form').innerHTML = f.fields.map(function (field) {
            return fieldHtml(field, saved ? saved[field.key] : undefined, 'fill');
        }).join('');
        bindUploads('fill');
        bindSignatures('fill');

        $('#fill-extra').innerHTML =
            '<div class="fm-group"><h4>现场定位 <span class="fm-muted">定位失败也能提交</span></h4>' +
            '<div class="fm-loc-row"><div id="loc-box" class="fm-loc is-warn">正在获取定位…</div>' +
            '<button type="button" class="work-button small" id="loc-retry">重新定位</button></div></div>' +
            stockBlock(f.stockOptions, f.settings.stock, f.stockItems, f.canStock);

        $('#loc-retry').addEventListener('click', requestLocation);
        bindStock('fill');
        bindDraftAutosave('fill');
    }

    function fieldHtml(field, value, mode) {
        var req = field.required ? ' <span class="fm-req">*</span>' : '';
        var help = field.help ? '<div class="fm-help">' + esc(field.help) + '</div>' : '';
        var name = 'data-key="' + esc(field.key) + '"';
        var v = value == null ? '' : value;
        var wide = ['textarea', 'checkbox', 'radio', 'image', 'file', 'signature'].indexOf(field.type) !== -1;
        var html = '<div class="fm-fld' + (wide ? ' fm-fld-wide' : '') + '" data-field="' + esc(field.key) + '"><label>' + esc(field.label) + req + '</label>';
        if (field.type === 'textarea') {
            html += '<textarea ' + name + ' placeholder="' + esc(field.placeholder) + '" maxlength="2000">' + esc(v) + '</textarea>';
        } else if (['number', 'int', 'decimal'].indexOf(field.type) !== -1) {
            html += '<input type="number" ' + name + ' value="' + esc(v) + '"' +
                (field.min != null ? ' min="' + field.min + '"' : '') + (field.max != null ? ' max="' + field.max + '"' : '') +
                (field.type === 'decimal' ? ' step="0.01"' : ' step="1"') + '>';
        } else if (field.type === 'date') {
            html += '<input type="date" ' + name + ' value="' + esc(v) + '">';
        } else if (field.type === 'time') {
            html += '<input type="time" ' + name + ' value="' + esc(v) + '">';
        } else if (field.type === 'datetime') {
            html += '<input type="datetime-local" ' + name + ' value="' + esc(v) + '">';
        } else if (field.type === 'url') {
            html += '<input type="url" ' + name + ' value="' + esc(v) + '" placeholder="' + esc(field.placeholder) + '">';
        } else if (field.type === 'select') {
            html += '<select ' + name + '><option value="">请选择</option>' + field.options.map(function (o) {
                return '<option value="' + esc(o) + '"' + (String(v) === o ? ' selected' : '') + '>' + esc(o) + '</option>';
            }).join('') + '</select>';
        } else if (field.type === 'radio') {
            html += '<div class="fm-opts">' + field.options.map(function (o) {
                return '<label><input type="radio" ' + name + ' value="' + esc(o) + '"' + (String(v) === o ? ' checked' : '') + '>' + esc(o) + '</label>';
            }).join('') + '</div>';
        } else if (field.type === 'checkbox') {
            var arr = Array.isArray(v) ? v : [];
            html += '<div class="fm-opts">' + field.options.map(function (o) {
                return '<label><input type="checkbox" ' + name + ' value="' + esc(o) + '"' + (arr.indexOf(o) !== -1 ? ' checked' : '') + '>' + esc(o) + '</label>';
            }).join('') + '</div>';
        } else if (field.type === 'switch') {
            html += '<label class="fm-check"><input type="checkbox" ' + name + (v === true || v === '1' || v === 1 ? ' checked' : '') + '>是</label>';
        } else if (field.type === 'rating') {
            html += '<select ' + name + '>' + [0, 1, 2, 3, 4, 5].map(function (n) {
                return '<option value="' + n + '"' + (String(v) === String(n) ? ' selected' : '') + '>' + (n ? (n + ' 星') : '未评分') + '</option>';
            }).join('') + '</select>';
        } else if (field.type === 'person') {
            var members = (state.boot && state.boot.members) || [];
            html += '<select ' + name + '><option value="">请选择人员</option>' + members.map(function (u) {
                return '<option value="' + u.id + '"' + (String(v) === String(u.id) ? ' selected' : '') + '>' + esc(u.name) + '</option>';
            }).join('') + '</select>';
        } else if (field.type === 'org') {
            var agencies = (state.boot && state.boot.agencies) || [];
            html += '<select ' + name + '><option value="">请选择单位</option>' + agencies.map(function (a) {
                return '<option value="' + a.id + '"' + (String(v) === String(a.id) ? ' selected' : '') + '>' + esc(a.name) + '</option>';
            }).join('') + '</select>';
        } else if (field.type === 'image' || field.type === 'file') {
            if (mode === 'edit') {
                html += '<div class="fm-files" data-file-list="' + esc(field.key) + '"></div><div class="fm-help">修改记录不替换历史附件</div>';
            } else {
                html += '<input type="file" data-upload="' + esc(field.key) + '" ' +
                    (field.type === 'image' ? 'accept="image/*" multiple' : 'multiple') + '>' +
                    '<div class="fm-files" data-file-list="' + esc(field.key) + '"></div>';
            }
        } else if (field.type === 'signature') {
            if (mode === 'edit') {
                html += '<div class="fm-files" data-file-list="' + esc(field.key) + '"></div><div class="fm-help">签名沿用原始记录</div>';
            } else {
                html += '<div class="fm-sign-wrap"><canvas data-sign="' + esc(field.key) + '" height="140"></canvas></div>' +
                    '<div><button type="button" class="work-button small" data-sign-clear="' + esc(field.key) + '">清除签名</button></div>';
            }
        } else {
            html += '<input type="text" ' + name + ' value="' + esc(v) + '" placeholder="' + esc(field.placeholder) + '" maxlength="2000">';
        }
        return html + help + '</div>';
    }

    function bindDraftAutosave(mode) {
        var form = mode === 'fill' ? $('#fill-form') : $('#edit-form');
        if (!form) return;
        form.addEventListener('input', function () {
            if (mode !== 'fill' || !state.fill) return;
            try { localStorage.setItem(draftKey(), JSON.stringify(collectValues(state.fill.fields, form))); } catch (_) { return; }
        });
    }

    function forgetDraft() {
        try { localStorage.removeItem(draftKey()); } catch (_) { return false; }
        return true;
    }

    function loadDraft() {
        try {
            var raw = localStorage.getItem('forms_draft_' + (state.fill.template.id) + '_' + (state.fill.event ? state.fill.event.id : 0));
            return raw ? JSON.parse(raw) : null;
        } catch (_) { return null; }
    }

    function collectValues(fields, form) {
        var out = {};
        fields.forEach(function (f) {
            var nodes = $$('[data-key="' + f.key + '"]', form);
            if (!nodes.length) return;
            if (f.type === 'checkbox') {
                out[f.key] = nodes.filter(function (n) { return n.checked; }).map(function (n) { return n.value; });
            } else if (f.type === 'switch') {
                out[f.key] = !!nodes[0].checked;
            } else if (f.type === 'radio') {
                var picked = nodes.filter(function (n) { return n.checked; })[0];
                out[f.key] = picked ? picked.value : '';
            } else if (['number', 'int', 'decimal', 'rating', 'person', 'org'].indexOf(f.type) !== -1) {
                out[f.key] = nodes[0].value === '' ? '' : Number(nodes[0].value);
            } else {
                out[f.key] = nodes[0].value;
            }
        });
        return out;
    }

    function bindUploads(mode) {
        var root = mode === 'fill' ? $('#fill-form') : $('#edit-form');
        $$('[data-upload]', root).forEach(function (input) {
            input.addEventListener('change', function () {
                var key = input.getAttribute('data-upload');
                var files = Array.prototype.slice.call(input.files || []);
                if (!files.length) return;
                var cfg = state.boot.upload;
                if (files.length + currentFiles(key).length > cfg.max_count) {
                    alertMsg('每条记录最多 ' + cfg.max_count + ' 个附件');
                    input.value = '';
                    return;
                }
                var fd = new FormData();
                fd.append('field_key', key);
                files.forEach(function (f) { fd.append('files', f); });
                api('/uploads', { method: 'POST', body: fd }).then(function (data) {
                    data.files.forEach(function (f) { state.fill.files.push({ id: f.id, fieldKey: key, name: f.name }); });
                    renderFileList(mode, key);
                    toast('附件已上传');
                }).catch(function (err) { alertMsg(err.message, 'error'); });
                input.value = '';
            });
        });
    }

    function currentFiles(key) {
        return (state.fill && state.fill.files ? state.fill.files : []).filter(function (f) { return f.fieldKey === key; });
    }

    function renderFileList(mode, key) {
        var root = mode === 'fill' ? $('#fill-form') : $('#edit-form');
        var box = $('[data-file-list="' + key + '"]', root);
        if (!box) return;
        var files = mode === 'fill' ? currentFiles(key) : (state.edit.files || []).filter(function (f) { return f.field_key === key; });
        box.innerHTML = files.map(function (f) {
            return '<div class="fm-file-row"><a href="/forms/api/files/' + f.id + '" target="_blank" rel="noopener">' + esc(f.name) + '</a></div>';
        }).join('') || '<div class="fm-muted">未上传</div>';
    }

    function bindSignatures(mode) {
        if (mode !== 'fill') return;
        $$('[data-sign]').forEach(function (canvas) {
            setupSignature(canvas);
            var key = canvas.getAttribute('data-sign');
            var clear = $('[data-sign-clear="' + key + '"]');
            if (clear) clear.addEventListener('click', function () { clearSignature(canvas); });
        });
    }

    function setupSignature(canvas) {
        var ratio = window.devicePixelRatio || 1;
        var rect = canvas.getBoundingClientRect();
        canvas.width = Math.max(300, rect.width) * ratio;
        canvas.height = 140 * ratio;
        var ctx = canvas.getContext('2d');
        ctx.scale(ratio, ratio);
        ctx.lineWidth = 2;
        ctx.lineCap = 'round';
        ctx.strokeStyle = '#111827';
        var drawing = false;
        var dirty = false;
        function pos(e) {
            var r = canvas.getBoundingClientRect();
            var p = e.touches ? e.touches[0] : e;
            return { x: p.clientX - r.left, y: p.clientY - r.top };
        }
        function start(e) { drawing = true; var p = pos(e); ctx.beginPath(); ctx.moveTo(p.x, p.y); e.preventDefault(); }
        function move(e) { if (!drawing) return; var p = pos(e); ctx.lineTo(p.x, p.y); ctx.stroke(); dirty = true; e.preventDefault(); }
        function end() { drawing = false; }
        canvas.addEventListener('mousedown', start);
        canvas.addEventListener('mousemove', move);
        window.addEventListener('mouseup', end);
        canvas.addEventListener('touchstart', start, { passive: false });
        canvas.addEventListener('touchmove', move, { passive: false });
        canvas.addEventListener('touchend', end);
        canvas.__dirty = function () { return dirty; };
    }

    function clearSignature(canvas) {
        var ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        canvas.__dirty = function () { return false; };
    }

    function stockBlock(options, stockSettings, items, canStock) {
        if (!stockSettings || stockSettings.mode === 'none') return '';
        if (!canStock) {
            return '<div class="fm-group"><h4>物资消耗</h4><div class="fm-muted">这张表单会扣减库存，你没有库存联动权限，暂时不能提交。请联系管理员开通。</div></div>';
        }
        return '<div class="fm-group"><h4>物资消耗 <span class="fm-muted">提交后从所属单位库存里扣减</span></h4>' +
            '<div id="stock-rows"></div>' +
            '<button type="button" class="work-button small" id="stock-add">添加物资</button>' +
            '<div class="fm-muted" id="stock-tip"></div></div>';
    }

    function bindStock(mode) {
        if (mode !== 'fill' || !state.fill || state.fill.settings.stock.mode === 'none') return;
        var addBtn = $('#stock-add');
        if (!addBtn) return;
        var rows = $('#stock-rows');
        function renderRows() {
            rows.innerHTML = state.fill.stockItems.map(function (item, idx) {
                return '<div class="fm-stock-row">' +
                    '<select data-stock-id="' + idx + '">' + state.fill.stockOptions.map(function (o) {
                        return '<option value="' + o.id + '"' + (Number(item.stockId) === Number(o.id) ? ' selected' : '') + '>' +
                            esc(o.name) + (o.spec ? ' / ' + esc(o.spec) : '') + '（可用 ' + o.available + '）</option>';
                    }).join('') + '</select>' +
                    '<input type="number" min="1" step="1" data-stock-qty="' + idx + '" value="' + (item.qty || 1) + '">' +
                    '<span class="fm-muted">' + esc(unitOf(item.stockId)) + '</span>' +
                    '<button type="button" class="work-button link small fm-del" data-stock-del="' + idx + '">移除</button></div>';
            }).join('') || '<div class="fm-muted fm-stock-none">还没加物资，用掉了什么就点“添加物资”。</div>';
            $$('[data-stock-id]').forEach(function (sel) {
                sel.addEventListener('change', function () {
                    var i = parseInt(sel.getAttribute('data-stock-id'), 10);
                    state.fill.stockItems[i].stockId = Number(sel.value);
                    renderRows();
                });
            });
            $$('[data-stock-qty]').forEach(function (inp) {
                inp.addEventListener('input', function () {
                    var i = parseInt(inp.getAttribute('data-stock-qty'), 10);
                    state.fill.stockItems[i].qty = Math.max(1, parseInt(inp.value, 10) || 1);
                });
            });
            $$('[data-stock-del]').forEach(function (btn) {
                btn.addEventListener('click', function () {
                    var i = parseInt(btn.getAttribute('data-stock-del'), 10);
                    state.fill.stockItems.splice(i, 1);
                    renderRows();
                });
            });
        }
        function unitOf(stockId) {
            var opt = state.fill.stockOptions.filter(function (o) { return Number(o.id) === Number(stockId); })[0];
            return opt ? opt.unit : '';
        }
        addBtn.addEventListener('click', function () {
            if (!state.fill.stockOptions.length) { alertMsg('所属单位没有可用物资'); return; }
            state.fill.stockItems.push({ stockId: state.fill.stockOptions[0].id, qty: 1 });
            renderRows();
        });
        renderRows();
    }

    function requestLocation() {
        var box = $('#loc-box');
        if (!box) return;
        if (!navigator.geolocation) {
            state.fill.location = { status: 'unsupported', message: '当前浏览器不支持定位' };
            box.className = 'fm-loc is-error';
            box.textContent = '当前浏览器不支持定位，仍可正常提交';
            return;
        }
        box.className = 'fm-loc is-warn';
        box.textContent = '正在获取定位…';
        navigator.geolocation.getCurrentPosition(function (pos) {
            state.fill.location = {
                status: 'ok',
                latitude: pos.coords.latitude,
                longitude: pos.coords.longitude,
                accuracy: Math.round(pos.coords.accuracy || 0),
                captured_at: new Date().toISOString(),
                source: 'browser'
            };
            renderLocation();
        }, function (err) {
            var status = err && err.code === 1 ? 'denied' : (err && err.code === 3 ? 'timeout' : 'error');
            state.fill.location = { status: status, message: (err && err.message) || '定位失败', source: 'browser' };
            renderLocation();
        }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
    }

    function renderLocation() {
        var box = $('#loc-box');
        if (!box) return;
        var loc = state.fill.location || {};
        if (loc.status === 'ok') {
            var acc = Number(loc.accuracy) || 0;
            var grade = acc <= 30 ? '良好' : (acc <= 100 ? '一般' : '较差');
            box.className = 'fm-loc ' + (acc <= 100 ? 'is-ok' : 'is-warn');
            box.textContent = '已定位：' + Number(loc.latitude).toFixed(5) + ', ' + Number(loc.longitude).toFixed(5) +
                '（精度 ' + (acc || '未知') + ' 米，' + grade + '）';
        } else {
            box.className = 'fm-loc is-error';
            box.textContent = '定位不可用（' + (loc.status === 'denied' ? '用户拒绝' : loc.status === 'timeout' ? '超时' : '失败') +
                '），仍可提交，记录会标记为无位置';
        }
    }

    function submitFill() {
        if (!state.fill) return;
        var f = state.fill;
        var form = $('#fill-form');
        var values = collectValues(f.fields, form);
        try {
            f.fields.forEach(function (field) {
                if (!field.required) return;
                var v = values[field.key];
                if (v == null || v === '' || (Array.isArray(v) && !v.length)) {
                    throw new Error('请填写「' + field.label + '」');
                }
            });
        } catch (err) { alertMsg(err.message, 'warning'); return; }

        var pending = [];
        $$('[data-sign]', form).forEach(function (canvas) {
            if (!canvas.__dirty || !canvas.__dirty()) return;
            var key = canvas.getAttribute('data-sign');
            pending.push(new Promise(function (resolve) {
                canvas.toBlob(function (blob) {
                    if (!blob) return resolve();
                    var fd = new FormData();
                    fd.append('field_key', key);
                    fd.append('files', blob, 'signature.png');
                    api('/uploads', { method: 'POST', body: fd }).then(function (data) {
                        data.files.forEach(function (file) { f.files.push({ id: file.id, fieldKey: key, name: file.name }); });
                        resolve();
                    }).catch(function (err) { resolve(); alertMsg('签名上传失败：' + err.message, 'error'); });
                }, 'image/png');
            }));
        });

        var btn = $('#fill-submit');
        btn.disabled = true;
        btn.textContent = '提交中…';
        Promise.all(pending).then(function () {
            f.fields.forEach(function (field) {
                if (['image', 'file', 'signature'].indexOf(field.type) === -1) return;
                var ids = f.files.filter(function (x) { return x.fieldKey === field.key; }).map(function (x) { return x.id; });
                if (ids.length) values[field.key] = ids;
            });
            return api('/submissions', {
                method: 'POST',
                body: {
                    templateId: f.template.id,
                    eventId: f.event ? f.event.id : 0,
                    values: values,
                    files: f.files.map(function (x) { return { id: x.id, fieldKey: x.fieldKey }; }),
                    stockItems: f.stockItems,
                    location: f.location
                }
            });
        }).then(function (data) {
            forgetDraft();
            alertMsg('已提交：' + data.no + (data.tip ? '（' + data.tip + '）' : ''), 'success');
            btn.disabled = false;
            btn.textContent = '提交表单';
            openDetail(data.id);
        }).catch(function (err) {
            alertMsg(err.message, 'error');
            btn.disabled = false;
            btn.textContent = '提交表单';
        });
    }

    function loadTemplates() {
        var q = String($('#tpl-q').value || '').trim();
        var status = $('#tpl-status').value;
        api('/templates?q=' + encodeURIComponent(q) + '&status=' + encodeURIComponent(status)).then(function (data) {
            var rows = data.templates || [];
            var body = $('#tpl-list');
            if (!rows.length) {
                body.innerHTML = '<tr><td colspan="6" class="fm-empty">' +
                    (q || status ? '没有符合条件的模板，换个关键字或状态试试。' : '还没有表单模板，点右上角“新建表单”开始设计。') + '</td></tr>';
                return;
            }
            body.innerHTML = rows.map(function (t) {
                return '<tr data-tpl="' + t.id + '" class="fm-row-link">' +
                    '<td><strong>' + esc(t.name) + '</strong></td>' +
                    '<td class="fm-muted-cell">' + esc(t.category || '—') + '</td>' +
                    '<td>' + statusText(t.status) + '</td>' +
                    '<td class="fm-num">v' + t.version + '</td>' +
                    '<td class="fm-time">' + fmtTime(t.updated_at) + '</td>' +
                    '<td class="fm-col-act"><button type="button" class="work-button link small" data-edit="' + t.id + '">编辑</button>' +
                    '<button type="button" class="work-button link small" data-copy="' + t.id + '">复制</button></td>' +
                    '</tr>';
            }).join('');
            $$('[data-edit]', body).forEach(function (b) {
                b.addEventListener('click', function (e) { e.stopPropagation(); openBuilder(parseInt(b.getAttribute('data-edit'), 10)); });
            });
            $$('[data-copy]', body).forEach(function (b) {
                b.addEventListener('click', function (e) {
                    e.stopPropagation();
                    api('/templates/' + b.getAttribute('data-copy') + '/copy', { method: 'POST', body: {} })
                        .then(function () { toast('已复制为草稿'); loadTemplates(); })
                        .catch(function (err) { alertMsg(err.message, 'error'); });
                });
            });
            $$('tr[data-tpl]', body).forEach(function (tr) {
                tr.addEventListener('click', function () { openBuilder(parseInt(tr.getAttribute('data-tpl'), 10)); });
            });
        }).catch(function (err) { alertMsg(err.message, 'error'); });
    }

    function statusText(s) {
        if (s === 'published') return '<span class="fm-status is-ok">已发布</span>';
        if (s === 'submitted') return '<span class="fm-status is-ok">有效</span>';
        if (s === 'disabled') return '<span class="fm-status is-void">已停用</span>';
        if (s === 'void') return '<span class="fm-status is-void">已作废</span>';
        return '<span class="fm-status is-draft">草稿</span>';
    }

    function renderPalette() {
        var box = $('#palette');
        box.innerHTML = Object.keys(FIELD_LABELS).map(function (type) {
            return '<button type="button" data-add="' + type + '">' + FIELD_LABELS[type] + '</button>';
        }).join('');
        $$('[data-add]', box).forEach(function (btn) {
            btn.addEventListener('click', function () {
                if (!state.builder) return;
                var type = btn.getAttribute('data-add');
                var field = { key: 'f_' + Date.now().toString(36).slice(-4), type: type, label: FIELD_LABELS[type], required: false, options: [], help: '', placeholder: '', width: 'full' };
                if (['select', 'radio', 'checkbox'].indexOf(type) !== -1) field.options = ['选项 1', '选项 2'];
                state.builder.fields.push(field);
                state.builder.activeIndex = state.builder.fields.length - 1;
                renderBuilderFields();
                renderBuilderConfig();
            });
        });
    }

    function openBuilder(id) {
        if (!id) {
            state.builder = {
                id: null, name: '', category: '', description: '', intro: '', submit_tip: '',
                fields: [], settings: defaultSettings(), activeIndex: -1
            };
            $('#builder-title').textContent = '新建表单';
            fillBuilderInputs();
            renderBuilderFields();
            renderBuilderConfig();
            renderBuilderSettings();
            showView('builder');
            return;
        }
        api('/templates/' + id).then(function (data) {
            state.builder = {
                id: data.template.id, name: data.template.name, category: data.template.category,
                description: data.template.description, intro: data.template.intro, submit_tip: data.template.submit_tip,
                fields: data.fields, settings: data.settings, activeIndex: -1,
                status: data.template.status, version: data.template.version
            };
            $('#builder-title').textContent = '编辑：' + data.template.name;
            fillBuilderInputs();
            renderBuilderFields();
            renderBuilderConfig();
            renderBuilderSettings();
            showView('builder');
        }).catch(function (err) { alertMsg(err.message, 'error'); });
    }

    function defaultSettings() {
        return {
            allow_event: true, require_location: true, signature: false, show_on_terminal: true,
            scope: { branch_ids: [], agency_ids: [], user_ids: [], roles: [] },
            limits: { mode: 'none', daily: 10 },
            edit: { allow: true, window_minutes: 0, reason_required: 'always' },
            stock: { mode: 'none', items: [] }
        };
    }

    function fillBuilderInputs() {
        $('#tpl-name').value = state.builder.name || '';
        $('#tpl-category').value = state.builder.category || '';
        $('#tpl-desc').value = state.builder.description || '';
        $('#tpl-tip').value = state.builder.submit_tip || '';
    }

    function renderBuilderFields() {
        var box = $('#builder-fields');
        var fields = state.builder.fields;
        $('#builder-empty').hidden = fields.length > 0;
        box.innerHTML = fields.map(function (f, i) {
            return '<div class="fm-field' + (i === state.builder.activeIndex ? ' is-active' : '') + '" data-idx="' + i + '">' +
                '<div class="fm-field-main"><div class="fm-field-label">' + esc(f.label) + (f.required ? ' <span class="fm-req">*</span>' : '') + '</div>' +
                '<div class="fm-field-meta">' + FIELD_LABELS[f.type] + '，' + esc(f.key) + (f.width === 'half' ? '，半宽' : '') + '</div></div>' +
                '<div class="fm-field-ops">' +
                '<button type="button" class="work-button link small" data-move="-1"' + (i === 0 ? ' disabled' : '') + '>上移</button>' +
                '<button type="button" class="work-button link small" data-move="1"' + (i === fields.length - 1 ? ' disabled' : '') + '>下移</button>' +
                '<button type="button" class="work-button link small" data-dup="' + i + '">复制</button>' +
                '<button type="button" class="work-button link small fm-del" data-del="' + i + '">删除</button>' +
                '</div></div>';
        }).join('');
        $$('.fm-field', box).forEach(function (el) {
            el.addEventListener('click', function (e) {
                if (e.target.closest('button')) return;
                state.builder.activeIndex = parseInt(el.getAttribute('data-idx'), 10);
                renderBuilderFields();
                renderBuilderConfig();
            });
            $$('[data-move]', el).forEach(function (b) {
                b.addEventListener('click', function (e) {
                    e.stopPropagation();
                    var i = parseInt(el.getAttribute('data-idx'), 10);
                    var d = parseInt(b.getAttribute('data-move'), 10);
                    var j = i + d;
                    if (j < 0 || j >= state.builder.fields.length) return;
                    var tmp = state.builder.fields[i];
                    state.builder.fields[i] = state.builder.fields[j];
                    state.builder.fields[j] = tmp;
                    state.builder.activeIndex = j;
                    renderBuilderFields();
                    renderBuilderConfig();
                });
            });
            var dup = $('[data-dup]', el);
            if (dup) dup.addEventListener('click', function (e) {
                e.stopPropagation();
                var i = parseInt(el.getAttribute('data-idx'), 10);
                var copy = JSON.parse(JSON.stringify(state.builder.fields[i]));
                copy.key = copy.key + '_c' + Math.random().toString(36).slice(2, 5);
                copy.label = copy.label + '（副本）';
                state.builder.fields.splice(i + 1, 0, copy);
                state.builder.activeIndex = i + 1;
                renderBuilderFields();
                renderBuilderConfig();
            });
            var del = $('[data-del]', el);
            if (del) del.addEventListener('click', function (e) {
                e.stopPropagation();
                var i = parseInt(el.getAttribute('data-idx'), 10);
                var target = state.builder.fields[i];
                if (!target) return;
                var message = '确定删除字段“' + target.label + '”？';
                var ask = window.Feed && typeof window.Feed.confirm === 'function'
                    ? window.Feed.confirm({ title: '删除字段', message: message, danger: true, confirmText: '删除' })
                    : Promise.resolve(window.confirm(message));
                ask.then(function (ok) {
                    if (!ok) return;
                    state.builder.fields.splice(state.builder.fields.indexOf(target), 1);
                    state.builder.activeIndex = -1;
                    renderBuilderFields();
                    renderBuilderConfig();
                });
            });
        });
    }

    function renderBuilderConfig() {
        var box = $('#builder-config');
        var idx = state.builder.activeIndex;
        var f = state.builder.fields[idx];
        if (!f) { box.innerHTML = '<div class="fm-empty">在中间点选一个字段，就能在这里改它的标题、类型和选项。</div>'; return; }
        box.innerHTML = '<div class="fm-cfg">' +
            '<label>标题<input data-cfg="label" value="' + esc(f.label) + '"></label>' +
            '<label>类型<select data-cfg="type">' + Object.keys(FIELD_LABELS).map(function (t) {
                return '<option value="' + t + '"' + (f.type === t ? ' selected' : '') + '>' + FIELD_LABELS[t] + '</option>';
            }).join('') + '</select></label>' +
            '<label>提示文字<input data-cfg="placeholder" value="' + esc(f.placeholder || '') + '"></label>' +
            '<label>说明<input data-cfg="help" value="' + esc(f.help || '') + '"></label>' +
            '<label class="fm-check"><input type="checkbox" data-cfg="required"' + (f.required ? ' checked' : '') + '>必填</label>' +
            '<label>宽度<select data-cfg="width"><option value="full"' + (f.width !== 'half' ? ' selected' : '') + '>整行</option>' +
            '<option value="half"' + (f.width === 'half' ? ' selected' : '') + '>半行</option></select></label>' +
            (['select', 'radio', 'checkbox'].indexOf(f.type) !== -1 ?
                '<label>选项（每行一个）<textarea data-cfg="options" rows="4">' + esc((f.options || []).join('\n')) + '</textarea></label>' : '') +
            (['number', 'int', 'decimal'].indexOf(f.type) !== -1 ?
                '<div class="fm-row2"><label>最小值<input type="number" data-cfg="min" value="' + (f.min == null ? '' : f.min) + '"></label>' +
                '<label>最大值<input type="number" data-cfg="max" value="' + (f.max == null ? '' : f.max) + '"></label></div>' : '') +
            (f.type === 'decimal' ? '<label>小数位<input type="number" min="0" max="6" data-cfg="precision" value="' + (f.precision || 0) + '"></label>' : '') +
            '</div>';
        $$('[data-cfg]', box).forEach(function (el) {
            el.addEventListener('change', function () {
                var key = el.getAttribute('data-cfg');
                var val;
                if (el.type === 'checkbox') val = el.checked;
                else if (key === 'options') val = String(el.value || '').split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
                else if (key === 'min' || key === 'max' || key === 'precision') val = el.value === '' ? null : Number(el.value);
                else val = el.value;
                f[key] = val;
                renderBuilderFields();
                if (key === 'type') renderBuilderConfig();
            });
        });
    }

    function renderBuilderSettings() {
        var box = $('#builder-settings');
        if (!box || !state.boot) return;
        var s = (state.builder && state.builder.settings) || defaultSettings();
        var stockOpts = state.boot.stock_options || [];
        box.innerHTML =
            '<label class="fm-check"><input type="checkbox" data-set="allow_event"' + (s.allow_event ? ' checked' : '') + '>允许关联 Dispatch 事件</label>' +
            '<label class="fm-check"><input type="checkbox" data-set="require_location"' + (s.require_location !== false ? ' checked' : '') + '>默认采集定位</label>' +
            '<label class="fm-check"><input type="checkbox" data-set="signature"' + (s.signature ? ' checked' : '') + '>需要手写签名</label>' +
            '<label class="fm-check"><input type="checkbox" data-set="show_on_terminal"' + (s.show_on_terminal !== false ? ' checked' : '') + '>出现在响应终端</label>' +
            '<label>提交限制<select data-set="limits.mode">' +
            '<option value="none"' + (s.limits.mode === 'none' ? ' selected' : '') + '>不限制</option>' +
            '<option value="event_person"' + (s.limits.mode === 'event_person' ? ' selected' : '') + '>每事件每人限一份</option>' +
            '<option value="daily"' + (s.limits.mode === 'daily' ? ' selected' : '') + '>每人每天限 N 份</option>' +
            '</select></label>' +
            (s.limits.mode === 'daily' ? '<label>每天份数<input type="number" min="1" data-set="limits.daily" value="' + (s.limits.daily || 10) + '"></label>' : '') +
            '<label class="fm-check"><input type="checkbox" data-set="edit.allow"' + (s.edit.allow !== false ? ' checked' : '') + '>允许修改提交记录</label>' +
            '<label>修改时限（分钟，0=不限）<input type="number" min="0" data-set="edit.window_minutes" value="' + (s.edit.window_minutes || 0) + '"></label>' +
            '<label>修改原因<select data-set="edit.reason_required">' +
            '<option value="always"' + (s.edit.reason_required === 'always' ? ' selected' : '') + '>每次必填</option>' +
            '<option value="stock"' + (s.edit.reason_required === 'stock' ? ' selected' : '') + '>仅改物资时必填</option>' +
            '<option value="never"' + (s.edit.reason_required === 'never' ? ' selected' : '') + '>不必填</option>' +
            '</select></label>' +
            '<label>库存模式<select data-set="stock.mode">' +
            '<option value="none"' + (s.stock.mode === 'none' ? ' selected' : '') + '>不关联库存</option>' +
            '<option value="free"' + (s.stock.mode === 'free' ? ' selected' : '') + '>自由选择物资</option>' +
            '<option value="fixed"' + (s.stock.mode === 'fixed' ? ' selected' : '') + '>指定物资范围</option>' +
            '</select></label>' +
            (s.stock.mode === 'fixed' ? '<div class="fm-fixed-stock">' + (stockOpts.length ? stockOpts.map(function (o) {
                return '<label class="fm-check"><input type="checkbox" data-stock-fixed="' + o.id + '"' +
                    (s.stock.items.indexOf(Number(o.id)) !== -1 ? ' checked' : '') + '>' + esc(o.name) + '（' + o.available + '）</label>';
            }).join('') : '<div class="fm-muted">所属单位没有库存物资</div>') + '</div>' : '') +
            '<div class="fm-scope"><div class="fm-side-title">填写范围（不选=所有人）</div>' +
            '<div class="fm-muted">分局</div><div class="fm-scope-list">' + (state.boot.branches || []).map(function (b) {
                return '<label class="fm-check"><input type="checkbox" data-scope="branch"' + (s.scope.branch_ids.indexOf(b.id) !== -1 ? ' checked' : '') + ' value="' + b.id + '">' + esc(b.name) + '</label>';
            }).join('') + '</div>' +
            '<div class="fm-muted">单位</div><div class="fm-scope-list">' + (state.boot.agencies || []).map(function (a) {
                return '<label class="fm-check"><input type="checkbox" data-scope="agency"' + (s.scope.agency_ids.indexOf(a.id) !== -1 ? ' checked' : '') + ' value="' + a.id + '">' + esc(a.name) + '</label>';
            }).join('') + '</div>' +
            '<div class="fm-muted">角色</div><div class="fm-scope-list">' + (state.boot.roles || []).map(function (r) {
                return '<label class="fm-check"><input type="checkbox" data-scope="role"' + (s.scope.roles.indexOf(r) !== -1 ? ' checked' : '') + ' value="' + esc(r) + '">' + esc(r) + '</label>';
            }).join('') + '</div>' +
            '<div class="fm-muted">指定成员</div><div class="fm-scope-list">' + (state.boot.users || []).map(function (u) {
                return '<label class="fm-check"><input type="checkbox" data-scope="user"' + (s.scope.user_ids.indexOf(u.id) !== -1 ? ' checked' : '') + ' value="' + u.id + '">' + esc(u.name) + '</label>';
            }).join('') + '</div></div>';
        bindBuilderSettings();
    }

    function bindBuilderSettings() {
        var box = $('#builder-settings');
        $$('[data-set]', box).forEach(function (el) {
            el.addEventListener('change', function () {
                var path = el.getAttribute('data-set').split('.');
                var val;
                if (el.type === 'checkbox') val = el.checked;
                else if (el.type === 'number') val = Math.max(0, parseInt(el.value, 10) || 0);
                else val = el.value;
                var s = state.builder.settings;
                if (path.length === 1) s[path[0]] = val;
                else s[path[0]][path[1]] = val;
                renderBuilderSettings();
            });
        });
        $$('[data-stock-fixed]', box).forEach(function (el) {
            el.addEventListener('change', function () {
                var id = parseInt(el.getAttribute('data-stock-fixed'), 10);
                var items = state.builder.settings.stock.items;
                if (el.checked) { if (items.indexOf(id) === -1) items.push(id); }
                else state.builder.settings.stock.items = items.filter(function (x) { return x !== id; });
            });
        });
        var map = { branch: 'branch_ids', agency: 'agency_ids', role: 'roles', user: 'user_ids' };
        $$('[data-scope]', box).forEach(function (el) {
            el.addEventListener('change', function () {
                var key = map[el.getAttribute('data-scope')];
                var value = el.getAttribute('data-scope') === 'role' ? el.value : Number(el.value);
                var arr = state.builder.settings.scope[key];
                if (el.checked) { if (arr.indexOf(value) === -1) arr.push(value); }
                else state.builder.settings.scope[key] = arr.filter(function (x) { return x !== value; });
            });
        });
    }

    function collectBuilder() {
        var b = state.builder;
        return {
            name: String($('#tpl-name').value || '').trim(),
            category: String($('#tpl-category').value || '').trim(),
            description: String($('#tpl-desc').value || '').trim(),
            intro: b.intro || '',
            submit_tip: String($('#tpl-tip').value || '').trim(),
            fields: b.fields,
            settings: b.settings
        };
    }

    function saveTemplate(publish) {
        if (!state.builder) return;
        var payload = collectBuilder();
        if (!payload.name) { alertMsg('请填写表单名称'); return; }
        if (!payload.fields.length) { alertMsg('请至少添加一个字段'); return; }
        var req = state.builder.id
            ? api('/templates/' + state.builder.id, { method: 'PUT', body: payload })
            : api('/templates', { method: 'POST', body: payload });
        req.then(function (data) {
            var id = state.builder.id || data.id;
            state.builder.id = id;
            if (!publish) { toast('草稿已保存'); loadTemplates(); return; }
            return api('/templates/' + id + '/publish', { method: 'POST', body: {} }).then(function (res) {
                toast('已发布 v' + res.version);
                showView('templates');
                loadTemplates();
            });
        }).catch(function (err) { alertMsg(err.message, 'error'); });
    }

    function previewBuilder() {
        var payload = collectBuilder();
        var modal = $('#fm-modal');
        $('#fm-modal-title').textContent = payload.name || '表单预览';
        $('#fm-modal-body').innerHTML = payload.fields.length ? '<div class="fm-preview-form">' + payload.fields.map(function (f) {
            return fieldHtml(f, undefined, 'preview');
        }).join('') + '</div>' : '<div class="fm-empty">还没有字段，先从左侧添加几个再预览。</div>';
        modal.hidden = false;
    }

    function loadRecords(page) {
        var p = Math.max(1, page || 1);
        var q = String($('#rec-q').value || '').trim();
        var mine = $('#rec-mine').checked ? '1' : '';
        var status = $('#rec-status').value;
        api('/submissions?page=' + p + '&size=' + state.records.size + '&mine=' + mine +
            '&q=' + encodeURIComponent(q) + '&status=' + encodeURIComponent(status)).then(function (data) {
            state.records.page = data.page;
            state.records.total = data.total;
            var rows = data.submissions || [];
            var body = $('#rec-list');
            body.innerHTML = rows.length ? rows.map(function (s) {
                return '<tr data-sub="' + s.id + '" class="fm-row-link">' +
                    '<td class="fm-mono">' + esc(s.no) + '</td><td><strong>' + esc(s.template_name) + '</strong></td>' +
                    '<td class="fm-muted-cell">' + (s.event_id ? esc(s.event_no || ('#' + s.event_id)) : '—') + '</td>' +
                    '<td>' + esc(s.submitter_name || '') + '</td><td class="fm-num">v' + s.current_version + '</td>' +
                    '<td>' + statusText(s.status) + '</td><td class="fm-time">' + fmtTime(s.submitted_at) + '</td></tr>';
            }).join('') : '<tr><td colspan="7" class="fm-empty">' +
                (q || status ? '没有符合条件的记录，换个关键字或状态试试。'
                    : (mine ? '你还没有提交过表单。到“填写表单”里选一张开始填。' : '还没有任何提交记录。')) + '</td></tr>';
            $$('tr[data-sub]', body).forEach(function (tr) {
                tr.addEventListener('click', function () { openDetail(parseInt(tr.getAttribute('data-sub'), 10)); });
            });
            var pages = Math.max(1, Math.ceil(state.records.total / state.records.size));
            $('#rec-page').textContent = '第 ' + state.records.page + ' / ' + pages + ' 页';
            $('#rec-prev').disabled = state.records.page <= 1;
            $('#rec-next').disabled = state.records.page >= pages;
        }).catch(function (err) { alertMsg(err.message, 'error'); });
    }

    function openDetail(id) {
        api('/submissions/' + id).then(function (data) {
            state.detail = data;
            renderDetail(data);
            showView('detail');
        }).catch(function (err) { alertMsg(err.message, 'error'); });
    }

    function renderDetail(data) {
        var s = data.submission;
        var snap = data.snapshot || { fields: [] };
        var values = data.values || {};
        var loc = s.location || {};
        $('#detail-title').textContent = s.template_name + '，' + s.no;
        $('#detail-edit').hidden = !data.can_edit;
        $('#detail-void').hidden = !data.can_void;

        var locHtml;
        if (loc.status === 'ok') {
            var grade = (loc.accuracy || 0) <= 30 ? '良好' : ((loc.accuracy || 0) <= 100 ? '一般' : '较差');
            locHtml = '<div>' + Number(loc.latitude).toFixed(6) + ', ' + Number(loc.longitude).toFixed(6) +
                '（精度 ' + (loc.accuracy || '未知') + ' 米，' + grade + '）</div>' +
                '<div class="fm-muted">采集时间 ' + fmtTime(loc.captured_at) + '</div>';
        } else {
            locHtml = '<div class="fm-loc is-error">未获取到有效定位（' + esc(loc.status || 'error') + '）</div>';
        }

        var fileGroups = {};
        (data.files || []).forEach(function (f) {
            if (!fileGroups[f.field_key]) fileGroups[f.field_key] = [];
            fileGroups[f.field_key].push(f);
        });

        var fieldsHtml = (snap.fields || []).map(function (f) {
            var v = values[f.key];
            var text;
            var memberName = function (id) {
                var m = ((state.boot && state.boot.members) || []).filter(function (x) { return Number(x.id) === Number(id); })[0];
                return m ? m.name : String(id);
            };
            if (f.type === 'person' && v != null && v !== '') text = memberName(v);
            else if (Array.isArray(v)) {
                text = v.map(function (x) {
                    if (['image', 'file', 'signature'].indexOf(f.type) !== -1) return '';
                    return x;
                }).filter(Boolean).join('、');
            } else if (typeof v === 'boolean') text = v ? '是' : '否';
            else text = v == null ? '' : String(v);
            var files = fileGroups[f.key] || [];
            var filesHtml = files.length ? '<div class="fm-files">' + files.map(function (file) {
                return '<div class="fm-file-row"><a href="/forms/api/files/' + file.id + '" target="_blank" rel="noopener">' + esc(file.name) + '</a></div>';
            }).join('') + '</div>' : '';
            if (f.type === 'signature' && files.length) {
                filesHtml = files.map(function (file) {
                    return '<img class="fm-sign-img" src="/forms/api/files/' + file.id + '" alt="签名">';
                }).join('');
            }
            return '<dt>' + esc(f.label) + '</dt>' +
                '<dd>' + (esc(text) || (filesHtml ? '' : '<span class="fm-muted">未填写</span>')) + filesHtml + '</dd>';
        }).join('');

        var stockHtml = (data.stock || []).length
            ? '<table class="fm-table work-table"><thead><tr><th>物资</th><th>数量</th></tr></thead><tbody>' +
            data.stock.map(function (si) {
                return '<tr><td>' + esc(si.name) + '</td><td>' + si.qty + ' ' + esc(si.unit) + '</td></tr>';
            }).join('') + '</tbody></table>'
            : '<div class="fm-muted">这条记录没有消耗物资。</div>';
        if ((data.movements || []).length) {
            stockHtml += '<div class="fm-sub-title">库存流水</div>' +
                '<table class="fm-table work-table"><thead><tr><th>类型</th><th>物资</th><th>数量</th><th>前后</th><th>时间</th></tr></thead><tbody>' +
                data.movements.map(function (m) {
                    var dq = Number(m.after_qty) - Number(m.before_qty);
                    return '<tr><td>' + (m.kind === 'consume' ? '消耗' : '返还') + '</td><td>' + esc(m.name) +
                        '</td><td>' + (dq > 0 ? '+' : '') + dq + '</td><td>' + m.before_qty + ' → ' + m.after_qty + '</td><td>' + fmtTime(m.created_at) + '</td></tr>';
                }).join('') + '</tbody></table>';
        }

        var versionsHtml = (data.versions || []).map(function (v) {
            var diffHtml = (v.diff || []).map(function (d) {
                return '<div class="fm-diff">' + esc(d.label) + '：' + esc(d.before || '空') + ' → ' + esc(d.after || '空') + '</div>';
            }).join('');
            return '<div class="fm-ver"><div class="fm-ver-hd">v' + v.version + (v.version === 1 ? '（原始提交）' : '（修改）') +
                ' <span class="fm-muted">' + fmtTime(v.created_at) + '</span></div>' +
                (v.reason ? '<div class="fm-muted">原因：' + esc(v.reason) + '</div>' : '') + diffHtml + '</div>';
        }).join('');

        var auditHtml = (data.audits || []).map(function (a) {
            return '<div class="fm-muted">' + fmtTime(a.created_at) + '，' + esc(a.actor || '系统') + '，' + esc(a.action) + '</div>';
        }).join('');

        $('#detail-body').innerHTML =
            '<div class="fm-detail"><div>' +
            '<div class="fm-sec"><h4>基本信息</h4><dl class="fm-kv">' +
            '<dt>编号</dt><dd>' + esc(s.no) + '</dd>' +
            '<dt>表单</dt><dd>' + esc(s.template_name) + ' v' + s.template_version + '</dd>' +
            '<dt>状态</dt><dd>' + statusText(s.status) + '</dd>' +
            '<dt>提交人</dt><dd>' + esc(s.submitter_name) + '</dd>' +
            '<dt>提交时间</dt><dd>' + fmtTime(s.submitted_at) + '</dd>' +
            '<dt>关联事件</dt><dd>' + (s.event_id ? ('<a class="fm-link" href="/rms/event/detail/' + s.event_id + '">' + esc(s.event_no || ('#' + s.event_id)) + ' ' + esc(s.event_title) + '</a>') : '—') + '</dd>' +
            '<dt>当前版本</dt><dd>v' + s.current_version + '</dd>' +
            (s.status === 'void' ? ('<dt>作废</dt><dd>' + esc(s.void_reason || '') + '，' + fmtTime(s.void_at) + '</dd>') : '') +
            '</dl></div>' +
            '<div class="fm-sec"><h4>提交内容</h4>' + (fieldsHtml ? '<dl class="fm-kv fm-values">' + fieldsHtml + '</dl>' : '<div class="fm-muted">这张表单没有字段。</div>') + '</div>' +
            '</div><div>' +
            '<div class="fm-sec"><h4>现场定位</h4>' + locHtml + '</div>' +
            '<div class="fm-sec"><h4>物资消耗</h4>' + stockHtml + '</div>' +
            '<div class="fm-sec"><h4>版本历史</h4>' + (versionsHtml || '<div class="fm-muted">只有原始提交。</div>') + '</div>' +
            '<div class="fm-sec"><h4>操作记录</h4>' + (auditHtml || '<div class="fm-muted">还没有操作记录。</div>') + '</div>' +
            '</div></div>';
    }

    function openEdit() {
        var data = state.detail;
        if (!data) return;
        var s = data.submission;
        var snap = data.snapshot || { fields: [] };
        var values = data.values || {};
        var settings = (snap.settings || {});
        state.edit = {
            id: s.id,
            fields: snap.fields || [],
            snapshot: snap,
            stock: (data.stock || []).map(function (x) { return { stockId: x.stock_id, qty: x.qty }; }),
            files: (data.files || []).slice()
        };
        $('#edit-title').textContent = '修改：' + s.no;
        $('#edit-head').innerHTML = '<p class="fm-head-intro">保存后会生成新版本，原始提交一直保留。' +
            (settings.edit && settings.edit.reason_required === 'always' ? '这次修改需要写原因。' : '') + '</p>';
        $('#edit-form').innerHTML = state.edit.fields.map(function (f) {
            return fieldHtml(f, values[f.key], 'edit');
        }).join('');
        $$('[data-upload]', $('#edit-form')).forEach(function (input) {
            var key = input.getAttribute('data-upload');
            renderFileList('edit', key);
        });
        state.edit.fields.filter(function (f) {
            return ['image', 'file', 'signature'].indexOf(f.type) !== -1;
        }).forEach(function (f) { renderFileList('edit', f.key); });
        var stockBox = null;
        if (settings.stock && settings.stock.mode !== 'none') {
            stockBox = document.createElement('div');
            stockBox.className = 'fm-group';
            stockBox.innerHTML = '<h4>物资消耗 <span class="fm-muted">保存后按差额纠正库存</span></h4><div id="edit-stock-rows"></div>' +
                '<button type="button" class="work-button small" id="edit-stock-add">添加物资</button>';
            $('#edit-extra').innerHTML = '';
            $('#edit-extra').appendChild(stockBox);
            bindEditStock(stockBox);
        } else {
            $('#edit-extra').innerHTML = '';
        }
        var reasonEl = $('#edit-reason');
        reasonEl.value = '';
        reasonEl.disabled = !!(settings.edit && settings.edit.reason_required === 'never');
        $('#edit-reason-required').textContent = (settings.edit && settings.edit.reason_required === 'always') ? '（必填）' : '';
        showView('edit');
    }

    function bindEditStock(root) {
        var rows = $('#edit-stock-rows', root);
        function render() {
            rows.innerHTML = state.edit.stock.map(function (item, idx) {
                return '<div class="fm-stock-row">' +
                    '<select data-estock-id="' + idx + '">' + (state.boot.stock_options || []).map(function (o) {
                        return '<option value="' + o.id + '"' + (Number(item.stockId) === Number(o.id) ? ' selected' : '') + '>' + esc(o.name) + '（可用 ' + o.available + '）</option>';
                    }).join('') + '</select>' +
                    '<input type="number" min="0" step="1" data-estock-qty="' + idx + '" value="' + item.qty + '">' +
                    '<span class="fm-muted">' + esc(unitOf(item.stockId)) + '</span>' +
                    '<button type="button" class="work-button link small fm-del" data-estock-del="' + idx + '">移除</button></div>';
            }).join('') || '<div class="fm-muted fm-stock-none">没有物资消耗。</div>';
            $$('[data-estock-id]', rows).forEach(function (sel) {
                sel.addEventListener('change', function () {
                    var i = parseInt(sel.getAttribute('data-estock-id'), 10);
                    state.edit.stock[i].stockId = Number(sel.value);
                    render();
                });
            });
            $$('[data-estock-qty]', rows).forEach(function (inp) {
                inp.addEventListener('input', function () {
                    var i = parseInt(inp.getAttribute('data-estock-qty'), 10);
                    state.edit.stock[i].qty = Math.max(0, parseInt(inp.value, 10) || 0);
                });
            });
            $$('[data-estock-del]', rows).forEach(function (btn) {
                btn.addEventListener('click', function () {
                    state.edit.stock.splice(parseInt(btn.getAttribute('data-estock-del'), 10), 1);
                    render();
                });
            });
        }
        function unitOf(stockId) {
            var opt = (state.boot.stock_options || []).filter(function (o) { return Number(o.id) === Number(stockId); })[0];
            return opt ? opt.unit : '';
        }
        $('#edit-stock-add', root).addEventListener('click', function () {
            var opts = state.boot.stock_options || [];
            if (!opts.length) { alertMsg('所属单位没有可用物资'); return; }
            state.edit.stock.push({ stockId: opts[0].id, qty: 1 });
            render();
        });
        render();
    }

    function saveEdit() {
        if (!state.edit) return;
        var values = collectValues(state.edit.fields, $('#edit-form'));
        state.edit.fields.forEach(function (f) {
            if (['image', 'file', 'signature'].indexOf(f.type) === -1) return;
            var ids = (state.edit.files || []).filter(function (x) { return x.field_key === f.key; }).map(function (x) { return x.id; });
            if (ids.length) values[f.key] = ids;
        });
        var reason = String($('#edit-reason').value || '').trim();
        var btn = $('#edit-save');
        btn.disabled = true;
        btn.textContent = '保存中…';
        api('/submissions/' + state.edit.id + '/edit', {
            method: 'POST',
            body: { values: values, reason: reason, stockItems: state.edit.stock }
        }).then(function (data) {
            toast('已保存为 v' + data.version);
            btn.disabled = false;
            btn.textContent = '保存修改';
            openDetail(state.edit.id);
        }).catch(function (err) {
            alertMsg(err.message, 'error');
            btn.disabled = false;
            btn.textContent = '保存修改';
        });
    }

    function voidDetail() {
        var data = state.detail;
        if (!data) return;
        var doVoid = function (reason) {
            api('/submissions/' + data.submission.id + '/void', { method: 'POST', body: { reason: reason } })
                .then(function () { toast('记录已作废'); openDetail(data.submission.id); })
                .catch(function (err) { alertMsg(err.message, 'error'); });
        };
        if (window.UI && window.UI.prompt) {
            window.UI.prompt({ title: '作废记录', label: '作废原因', required: true }).then(function (reason) {
                if (reason) doVoid(reason);
            });
            return;
        }
        var reason = window.prompt('作废原因');
        if (reason) doVoid(reason);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
