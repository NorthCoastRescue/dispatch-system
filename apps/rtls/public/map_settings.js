(function () {
    'use strict';

    var STEPS = ['buildings', 'floors', 'markers', 'qr', 'kml'];

    var state = {
        qrsLoaded: false,
        kmlsLoaded: false,
        preview: null,
        buildings: [],
        buildingId: null,
        floorId: null,
        mainTab: 'buildings',
        subTab: 'marker',
        plans: [],
        markers: [],
        zones: [],
        qrs: [],
        kmls: [],
        categories: [],
        markerPoint: null,
        markerScene: 'indoor',
        outdoorMarkers: [],
        editingOutdoorId: null,
        zonePoints: [],
        qrPoint: null,
        editingFloorId: null,
        editingMarkerId: null,
        editingZoneId: null,
        qrEditingId: null,
        kmlEditingId: null,
        mapCtx: null,
        mapTarget: 'building',
        planCtx: null
    };

    function $(id) { return document.getElementById(id); }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function toast(message, isError) {
        if (window.Feed) {
            window.Feed.toast(message, { type: isError ? 'error' : 'success' });
            return;
        }
        console.warn(message);
    }

    async function api(url, options) {
        var opts = options || {};
        var init = {
            method: opts.method || 'GET',
            credentials: 'same-origin',
            headers: { 'Accept': 'application/json' }
        };
        if (opts.body instanceof FormData) {
            init.body = opts.body;
        } else if (opts.body !== undefined) {
            init.headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(opts.body);
        }
        var res = await fetch(url, init);
        var data = null;
        try { data = await res.json(); } catch (_) { data = null; }
        if (!res.ok || (data && data.success === false)) {
            var err = new Error((data && (data.message || data.error)) || ('请求失败（' + res.status + '）'));
            err.status = res.status;
            err.data = data;
            throw err;
        }
        return data || {};
    }

    function fmtSize(n) {
        var v = Number(n) || 0;
        if (v < 1024) return v + ' B';
        if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
        return (v / 1024 / 1024).toFixed(1) + ' MB';
    }

    function fmtTime(v) {
        if (!v) return '—';
        var d = new Date(String(v).replace(' ', 'T'));
        if (isNaN(d.getTime())) return String(v);
        var p = function (x) { return String(x).padStart(2, '0'); };
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
            ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function categoryLabel(key) {
        if (!key) return '—';
        var hit = state.categories.filter(function (c) {
            return String(c.key || c.category_key || '') === String(key);
        })[0];
        return hit ? (hit.label || key) : key;
    }

    function setMainTab(name) {
        if (STEPS.indexOf(name) === -1) name = 'buildings';
        state.mainTab = name;
        Array.prototype.forEach.call(document.querySelectorAll('#main-tabs [data-main]'), function (btn) {
            var on = btn.getAttribute('data-main') === name;
            btn.classList.toggle('active', on);
            if (on) btn.setAttribute('aria-current', 'step');
            else btn.removeAttribute('aria-current');
            var nav = $('main-tabs');
            if (on && nav.scrollWidth > nav.clientWidth) nav.scrollLeft = Math.max(0, btn.offsetLeft - 24);
        });
        Array.prototype.forEach.call(document.querySelectorAll('[data-main-panel]'), function (p) {
            p.hidden = p.getAttribute('data-main-panel') !== name;
        });
        if (name === 'qr') loadQrs();
        if (name === 'kml') loadKmls();
        if (name === 'markers') {
            if (state.markerScene === 'outdoor') {
                destroyPreview();
                loadOutdoorMarkers();
            } else {
                renderPlanPreview();
            }
        } else {
            destroyPreview();
        }
    }

    function setText(id, text) {
        var el = $(id);
        if (el) el.textContent = text;
    }

    function markStep(name, done) {
        var btn = document.querySelector('#main-tabs [data-main="' + name + '"]');
        if (btn) btn.classList.toggle('is-done', !!done);
    }

    function renderStepState() {
        var n = state.buildings.length;
        setText('step-sum-buildings', n ? n + ' 栋建筑' : '还没有建筑');
        markStep('buildings', n > 0);

        var b = currentBuilding();
        var floors = (b && b.floors) || [];
        var withPlan = state.buildings.some(function (x) {
            return (x.floors || []).some(function (f) { return !!f.active_plan; });
        });
        setText('step-sum-floors', b ? b.name + '，' + floors.length + ' 层' : '先新建建筑');
        markStep('floors', withPlan);

        var f = currentFloor();
        setText('step-sum-markers', f ? f.name + '，' + state.markers.length + ' 个标记' : '先添加楼层');
        markStep('markers', state.markers.length > 0);

        setText('step-sum-qr', state.qrsLoaded ? state.qrs.length + ' 个二维码' : '现场上报码');
        markStep('qr', state.qrsLoaded && state.qrs.length > 0);

        if (state.kmlsLoaded) {
            var on = state.kmls.filter(function (k) { return !!k.is_enabled; }).length;
            setText('step-sum-kml', state.kmls.length + ' 个文件，启用 ' + on + ' 条');
        }
    }

    function renderContext() {
        var opts = state.buildings.length
            ? state.buildings.map(function (b) {
                return '<option value="' + b.id + '"' + (b.id === state.buildingId ? ' selected' : '') + '>' + escapeHtml(b.name) + '</option>';
            }).join('')
            : '<option value="">还没有建筑</option>';
        Array.prototype.forEach.call(document.querySelectorAll('[data-ctx-building]'), function (sel) {
            sel.innerHTML = opts;
            sel.disabled = !state.buildings.length;
        });
        var b = currentBuilding();
        var floors = (b && b.floors) || [];
        var fsel = $('ctx-floor');
        fsel.innerHTML = floors.length
            ? floors.map(function (f) {
                return '<option value="' + f.id + '"' + (f.id === state.floorId ? ' selected' : '') + '>' +
                    escapeHtml(f.name) + '（' + escapeHtml(f.code) + '）' + (f.active_plan ? '' : '，无平面图') + '</option>';
            }).join('')
            : '<option value="">没有楼层</option>';
        fsel.disabled = !floors.length;
    }

    function selectBuilding(id) {
        state.buildingId = id;
        state.floorId = null;
        var b = currentBuilding();
        if (b && b.floors && b.floors.length) state.floorId = b.floors[0].id;
        resetFloorForm();
        renderBuildingTabs();
        fillBuildingForm(b);
        renderFloors();
        renderContext();
        renderFloorConfig();
    }

    function currentBuilding() {
        return state.buildings.filter(function (b) { return b.id === state.buildingId; })[0] || null;
    }

    function currentFloor() {
        var b = currentBuilding();
        if (!b || !b.floors) return null;
        return b.floors.filter(function (f) { return f.id === state.floorId; })[0] || null;
    }

    function renderBuildingTabs() {
        var box = $('building-tabs');
        if (!state.buildings.length) {
            box.innerHTML = '<div class="rt-empty"><strong>还没有建筑</strong>填好建筑名称，点“保存建筑”。</div>';
            return;
        }
        var html = state.buildings.map(function (b) {
            var floors = (b.floors || []).length;
            return '<div class="ms-bitem' + (b.id === state.buildingId ? ' active' : '') + '">' +
                '<button type="button" class="ms-bitem-main" data-bld="' + b.id + '">' +
                    escapeHtml(b.name) +
                    '<small>' + escapeHtml(b.code) + '，' + floors + ' 层' + (b.enabled ? '' : '，已停用') + '</small>' +
                '</button>' +
                '<button type="button" class="ms-bitem-del" data-bld-del="' + b.id + '" aria-label="删除建筑 ' + escapeHtml(b.name) + '" title="删除建筑">' +
                    (window.AppIcon ? AppIcon.svg('trash', { size: 14 }) : '删除') +
                '</button>' +
            '</div>';
        }).join('');
        if (!state.buildingId) {
            html += '<div class="ms-bitem active"><span class="ms-bitem-main">新建建筑<small>填写右侧表单后保存</small></span></div>';
        }
        box.innerHTML = html;
    }

    function fillBuildingForm(b) {
        $('bld-id').value = b ? b.id : '';
        $('bld-name').value = b ? b.name : '';
        $('bld-code').value = b ? b.code : '';
        $('bld-address').value = b ? (b.address || '') : '';
        $('bld-remark').value = b ? (b.description || '') : '';
        $('bld-enabled').value = b && b.enabled === 0 ? '0' : '1';
        $('bld-lat').value = b && b.lat != null ? b.lat : '';
        $('bld-lng').value = b && b.lng != null ? b.lng : '';
        $('building-title').textContent = b ? ('编辑建筑：' + b.name) : '新建建筑';
        $('btn-del-building').hidden = !b;
    }

    async function loadBuildings() {
        var data = await api('/api/indoor/buildings');
        state.buildings = data.buildings || [];
        if (!state.buildings.some(function (b) { return b.id === state.buildingId; })) {
            state.buildingId = state.buildings.length ? state.buildings[0].id : null;
            state.floorId = null;
        }
        var b = currentBuilding();
        if (b && b.floors && b.floors.length && !b.floors.some(function (f) { return f.id === state.floorId; })) {
            state.floorId = b.floors[0].id;
        }
        if (!b || !b.floors || !b.floors.length) state.floorId = null;
        renderBuildingTabs();
        fillBuildingForm(b);
        renderFloors();
        renderContext();
        renderStepState();
        await renderFloorConfig();
    }

    async function saveBuilding(e) {
        e.preventDefault();
        var name = $('bld-name').value.trim();
        if (!name) { toast('请填写建筑名称', true); return; }
        var id = $('bld-id').value ? Number($('bld-id').value) : 0;
        var code = $('bld-code').value.trim().toUpperCase();
        if (!code) code = 'BLD-' + String(Date.now()).slice(-6);
        var old = id ? state.buildings.filter(function (x) { return x.id === id; })[0] : null;
        var payload = {
            name: name,
            code: code,
            address: $('bld-address').value.trim(),
            description: $('bld-remark').value.trim(),
            enabled: Number($('bld-enabled').value),
            lat: $('bld-lat').value === '' ? null : Number($('bld-lat').value),
            lng: $('bld-lng').value === '' ? null : Number($('bld-lng').value),
            icon: old ? old.icon : 'building',
            boundary: old ? old.boundary : null,
            entrance_lat: old ? old.entrance_lat : null,
            entrance_lng: old ? old.entrance_lng : null
        };
        try {
            var btn = $('btn-save-building');
            btn.disabled = true;
            var res = await api(id ? '/api/indoor/buildings/' + id : '/api/indoor/buildings', {
                method: id ? 'PUT' : 'POST',
                body: payload
            });
            state.buildingId = Number(res.id) || id || state.buildingId;
            toast(id ? '建筑已保存' : '建筑已创建');
            await loadBuildings();
        } catch (err) {
            toast(err.message, true);
        } finally {
            $('btn-save-building').disabled = false;
        }
    }

    async function deleteBuilding(id) {
        var b = state.buildings.filter(function (x) { return x.id === id; })[0];
        if (!b) return;
        if (!(await UI.confirm({ title: '删除建筑', message: '删除建筑「' + b.name + '」？将同时删除其下所有楼层、平面图、标记与区域，且无法恢复。', confirmText: '删除', danger: true }))) return;
        try {
            await api('/api/indoor/buildings/' + id, { method: 'DELETE' });
            if (state.buildingId === id) {
                state.buildingId = null;
                state.floorId = null;
            }
            toast('建筑已删除');
            await loadBuildings();
        } catch (err) {
            toast(err.message, true);
        }
    }

    function renderFloors() {
        var b = currentBuilding();
        var table = $('floor-table');
        var tbody = table.querySelector('tbody');
        var empty = $('floor-empty');
        $('floor-form').hidden = !b;
        var floors = (b && b.floors) || [];
        if (!b || !floors.length) {
            table.hidden = true;
            tbody.innerHTML = '';
            empty.hidden = false;
            empty.innerHTML = b
                ? '<strong>' + escapeHtml(b.name) + ' 还没有楼层</strong>在上面填好编号和名称，点“添加楼层”。'
                : '<strong>还没有建筑</strong>楼层要挂在建筑下面。<br><button type="button" class="work-button" data-goto="buildings">去新建建筑</button>';
            return;
        }
        empty.hidden = true;
        table.hidden = false;
        tbody.innerHTML = floors.map(function (f) {
            var plan = f.active_plan;
            var current = f.id === state.floorId;
            return '<tr data-floor="' + f.id + '"' + (current ? ' class="is-current"' : '') + '>' +
                '<td class="mono">' + escapeHtml(f.code) + '</td>' +
                '<td>' + escapeHtml(f.name) + '</td>' +
                '<td>' + f.level + '</td>' +
                '<td>' + (plan ? '<span class="rt-state is-on">已上传</span>' : '<span class="rt-state is-warn">未上传</span>') + '</td>' +
                '<td class="col-actions"><div class="rt-acts">' +
                    (current ? '<span class="hint">正在配置</span>' : '<button type="button" class="rt-act" data-floor-config="' + f.id + '">配置平面图</button>') +
                    '<button type="button" class="rt-act" data-floor-edit="' + f.id + '">编辑</button>' +
                    '<button type="button" class="rt-act is-danger" data-floor-del="' + f.id + '">删除</button>' +
                '</div></td>' +
            '</tr>';
        }).join('');
    }

    function editFloor(id) {
        var f = ((currentBuilding() || {}).floors || []).filter(function (x) { return x.id === id; })[0];
        if (!f) return;
        state.editingFloorId = id;
        $('floor-code').value = f.code;
        $('floor-name').value = f.name;
        $('floor-level').value = f.level;
        $('btn-save-floor').textContent = '保存修改';
        $('btn-cancel-floor').hidden = false;
        $('floor-code').focus();
    }

    function resetFloorForm() {
        state.editingFloorId = null;
        $('floor-code').value = '';
        $('floor-name').value = '';
        $('floor-level').value = '1';
        $('btn-save-floor').textContent = '添加楼层';
        $('btn-cancel-floor').hidden = true;
    }

    async function saveFloor(e) {
        e.preventDefault();
        var b = currentBuilding();
        if (!b) { toast('请先选择建筑', true); return; }
        var code = $('floor-code').value.trim();
        var name = $('floor-name').value.trim();
        if (!code || !name) { toast('请填写楼层编号与名称', true); return; }
        var editing = state.editingFloorId;
        var payload = {
            building_pk: b.id,
            code: code,
            name: name,
            level: Number($('floor-level').value) || 0
        };
        try {
            var res;
            if (editing) {
                payload.id = editing;
                res = await api('/api/indoor/floors/' + editing, { method: 'PUT', body: payload });
            } else {
                res = await api('/api/indoor/floors', { method: 'POST', body: payload });
            }
            var newId = Number(res.id) || editing || 0;
            resetFloorForm();
            toast(editing ? '楼层已保存' : '楼层已添加');
            await loadBuildings();
            if (newId) selectFloor(newId);
        } catch (err) {
            toast(err.message, true);
        }
    }

    async function deleteFloor(id) {
        var target = ((currentBuilding() || {}).floors || []).filter(function (x) { return x.id === id; })[0];
        if (!target) return;
        if (!(await UI.confirm({ title: '删除楼层', message: '删除楼层「' + target.name + '」？将同时删除其平面图、标记与区域，且无法恢复。', confirmText: '删除', danger: true }))) return;
        try {
            await api('/api/indoor/floors/' + id, { method: 'DELETE' });
            if (state.floorId === id) state.floorId = null;
            toast('楼层已删除');
            await loadBuildings();
        } catch (err) {
            toast(err.message, true);
        }
    }

    async function selectFloor(id) {
        state.floorId = id;
        state.markerPoint = null;
        state.zonePoints = [];
        state.editingMarkerId = null;
        state.editingZoneId = null;
        resetMarkerForm();
        resetZoneForm();
        renderFloors();
        renderContext();
        await renderFloorConfig();
    }

    function setSubTab(name) {
        state.subTab = name;
        Array.prototype.forEach.call(document.querySelectorAll('#floor-subtabs [data-sub]'), function (btn) {
            btn.classList.toggle('active', btn.getAttribute('data-sub') === name);
        });
        Array.prototype.forEach.call(document.querySelectorAll('[data-sub-panel]'), function (p) {
            p.hidden = p.getAttribute('data-sub-panel') !== name;
        });
        setPreviewHint();
    }

    function renderMarkerPane() {
        var b = currentBuilding();
        var f = currentFloor();
        var need = $('markers-need-floor');
        $('marker-workspace').hidden = !f;
        need.hidden = !!f;
        if (!f) {
            need.innerHTML = b
                ? '<strong>' + escapeHtml(b.name) + ' 还没有楼层</strong>标记和区域要画在楼层平面图上。<br><button type="button" class="work-button" data-goto="floors">去添加楼层</button>'
                : '<strong>还没有建筑</strong>先新建建筑，再添加楼层和平面图。<br><button type="button" class="work-button" data-goto="buildings">去新建建筑</button>';
        }
    }

    async function renderFloorConfig() {
        var f = currentFloor();
        var box = $('floor-config');
        renderMarkerPane();
        if (!f) {
            box.hidden = true;
            state.markers = [];
            state.zones = [];
            renderMarkers();
            renderZones();
            renderStepState();
            destroyPreview();
            return;
        }
        box.hidden = false;
        $('floor-title').textContent = '平面图：' + (currentBuilding() || {}).name + ' / ' + f.name;
        $('plan-info').textContent = f.active_plan
            ? ('当前使用：' + (f.active_plan.name || '未命名') + '，' + f.active_plan.width + '×' + f.active_plan.height)
            : '这一层还没有平面图。选择文件后点“上传并设为默认”。';
        await Promise.all([loadPlans(), loadMarkers(), loadZones()]);
        setSubTab(state.subTab);
        renderStepState();
        if (state.mainTab === 'markers') renderPlanPreview();
    }

    async function loadPlans() {
        var f = currentFloor();
        if (!f) return;
        try {
            var data = await api('/api/indoor/floors/' + f.id + '/plans');
            state.plans = data.plans || [];
        } catch (_) {
            state.plans = [];
        }
        renderPlanTable();
    }

    function renderPlanTable() {
        var table = $('plan-table');
        var tbody = table.querySelector('tbody');
        var f = currentFloor();
        if (!state.plans.length || !f) {
            table.hidden = true;
            tbody.innerHTML = '';
            return;
        }
        table.hidden = false;
        tbody.innerHTML = state.plans.map(function (p) {
            var isDefault = !!(f.active_plan && Number(p.id) === Number(f.active_plan.id));
            return '<tr' + (isDefault ? ' class="is-current"' : '') + '>' +
                '<td>' + escapeHtml(p.name || ('平面图 #' + p.id)) + '</td>' +
                '<td class="mono">' + p.width + '×' + p.height + '</td>' +
                '<td>v' + p.version + '</td>' +
                '<td>' + (isDefault ? '<span class="rt-state is-on">默认</span>' : '<span class="rt-state is-muted">备用</span>') + '</td>' +
                '<td class="col-actions"><div class="rt-acts">' +
                    (isDefault ? '' : '<button type="button" class="rt-act" data-plan-default="' + p.id + '">设为默认</button>') +
                    '<button type="button" class="rt-act is-danger" data-plan-del="' + p.id + '">删除</button>' +
                '</div></td>' +
            '</tr>';
        }).join('');
    }

    async function uploadPlan() {
        var f = currentFloor();
        if (!f) { toast('请先选择楼层', true); return; }
        var input = $('plan-file');
        if (!input.files || !input.files.length) { toast('请先选择文件', true); return; }
        var form = new FormData();
        form.append('plan', input.files[0]);
        try {
            var btn = $('btn-upload-plan');
            btn.disabled = true;
            btn.textContent = '上传中…';
            var data = await api('/api/indoor/floors/' + f.id + '/plan', { method: 'POST', body: form });
            if (data.plan && data.plan.id) {
                await api('/api/indoor/plans/' + data.plan.id + '/activate', { method: 'PUT', body: {} });
            }
            input.value = '';
            toast('平面图已上传并设为默认');
            await loadBuildings();
        } catch (err) {
            toast(err.message, true);
        } finally {
            var b = $('btn-upload-plan');
            b.disabled = false;
            b.textContent = '上传并设为默认';
        }
    }

    async function deletePlan(id) {
        if (!(await UI.confirm({ title: '删除平面图', message: '删除这张平面图？图上的标记和区域会一起删除，无法恢复。', confirmText: '删除', danger: true }))) return;
        try {
            await api('/api/indoor/plans/' + id, { method: 'DELETE' });
            toast('平面图已删除');
            await loadBuildings();
        } catch (err) {
            toast(err.message, true);
        }
    }

    async function setDefaultPlan(id) {
        try {
            await api('/api/indoor/plans/' + id + '/default', { method: 'PUT', body: {} });
            toast('已切换默认平面图');
            await loadBuildings();
        } catch (err) {
            toast(err.message, true);
        }
    }

    async function loadMarkers() {
        var f = currentFloor();
        if (!f) { state.markers = []; renderMarkers(); return; }
        try {
            var data = await api('/api/map/markers?building_id=' + encodeURIComponent(f.building_id || '') +
                '&floor_id=' + encodeURIComponent(f.code));
            state.markers = data.markers || [];
        } catch (_) {
            state.markers = [];
        }
        renderMarkers();
    }

    function renderMarkers() {
        var table = $('marker-table');
        var tbody = table.querySelector('tbody');
        setText('marker-count', state.markers.length ? String(state.markers.length) : '');
        refreshPreviewLayers();
        if (!state.markers.length) {
            table.hidden = true;
            tbody.innerHTML = '';
            $('marker-empty').hidden = false;
            return;
        }
        $('marker-empty').hidden = true;
        table.hidden = false;
        tbody.innerHTML = state.markers.map(function (m) {
            return '<tr' + (Number(m.id) === state.editingMarkerId ? ' class="is-current"' : '') + '>' +
                '<td><span class="name">' + escapeHtml(m.name) + '</span>' +
                    '<span class="sub">' + escapeHtml(categoryLabel(m.category)) + '，' + Number(m.x).toFixed(3) + ', ' + Number(m.y).toFixed(3) + '</span></td>' +
                '<td class="col-actions"><div class="rt-acts">' +
                    '<button type="button" class="rt-act" data-marker-edit="' + m.id + '">编辑</button>' +
                    '<button type="button" class="rt-act is-danger" data-marker-del="' + m.id + '">删除</button>' +
                '</div></td>' +
            '</tr>';
        }).join('');
    }

    async function saveMarker(e) {
        e.preventDefault();
        var b = currentBuilding();
        var f = currentFloor();
        if (!b || !f) { toast('请先选择建筑与楼层', true); return; }
        if (!state.markerPoint) { toast('请先在平面图上选点', true); return; }
        var name = $('marker-name').value.trim();
        if (!name) { toast('请填写标记名称', true); return; }
        var payload = {
            name: name,
            category: $('marker-category').value || 'custom',
            description: $('marker-desc').value.trim(),
            location_type: 'indoor',
            building_id: f.building_id || b.code,
            floor_id: f.code,
            floor_plan_id: f.active_plan ? f.active_plan.id : null,
            x: state.markerPoint.x,
            y: state.markerPoint.y,
            enabled: 1
        };
        try {
            var btn = $('btn-save-marker');
            btn.disabled = true;
            if (state.editingMarkerId) {
                await api('/api/map/markers/' + state.editingMarkerId, { method: 'PUT', body: payload });
                toast('标记已保存');
            } else {
                await api('/api/map/markers', { method: 'POST', body: payload });
                toast('标记已添加');
            }
            resetMarkerForm();
            await loadMarkers();
            renderStepState();
        } catch (err) {
            toast(err.message, true);
        } finally {
            $('btn-save-marker').disabled = false;
        }
    }

    function resetMarkerForm() {
        state.editingMarkerId = null;
        state.markerPoint = null;
        $('marker-id').value = '';
        $('marker-name').value = '';
        $('marker-desc').value = '';
        $('marker-x').value = '';
        $('marker-y').value = '';
        $('btn-save-marker').textContent = '保存标记';
        $('btn-cancel-marker').hidden = true;
        showPreviewPin(null);
        markCurrentRow('marker-table', null);
    }

    function markCurrentRow(tableId, attr, id) {
        Array.prototype.forEach.call($(tableId).querySelectorAll('tbody tr'), function (tr) {
            var btn = attr ? tr.querySelector('[' + attr + ']') : null;
            tr.classList.toggle('is-current', !!btn && Number(btn.getAttribute(attr)) === Number(id));
        });
    }

    function setMarkerPoint(p) {
        state.markerPoint = p;
        $('marker-x').value = p.x;
        $('marker-y').value = p.y;
        showPreviewPin(p);
    }

    function editMarker(id) {
        var m = state.markers.filter(function (x) { return Number(x.id) === Number(id); })[0];
        if (!m) return;
        state.editingMarkerId = Number(id);
        state.markerPoint = { x: Number(m.x), y: Number(m.y) };
        $('marker-id').value = m.id;
        $('marker-name').value = m.name || '';
        $('marker-category').value = m.category || 'custom';
        $('marker-desc').value = m.description || '';
        $('marker-x').value = m.x;
        $('marker-y').value = m.y;
        $('btn-save-marker').textContent = '保存修改';
        $('btn-cancel-marker').hidden = false;
        setSubTab('marker');
        showPreviewPin(state.markerPoint);
        markCurrentRow('marker-table', 'data-marker-edit', id);
        $('marker-name').focus();
    }

    async function deleteMarker(id) {
        var m = state.markers.filter(function (x) { return Number(x.id) === Number(id); })[0];
        if (!(await UI.confirm({ title: '删除标记', message: '删除标记“' + (m ? m.name : id) + '”？', confirmText: '删除', danger: true }))) return;
        try {
            await api('/api/map/markers/' + id, { method: 'DELETE' });
            toast('标记已删除');
            if (state.editingMarkerId === Number(id)) resetMarkerForm();
            await loadMarkers();
            renderStepState();
        } catch (err) {
            toast(err.message, true);
        }
    }

    function setMarkerScene(scene) {
        state.markerScene = scene === 'outdoor' ? 'outdoor' : 'indoor';
        var indoor = state.markerScene === 'indoor';
        Array.prototype.forEach.call(document.querySelectorAll('#marker-scene [data-marker-scene]'), function (btn) {
            var on = btn.getAttribute('data-marker-scene') === state.markerScene;
            btn.classList.toggle('is-active', on);
            btn.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        if ($('marker-indoor')) $('marker-indoor').hidden = !indoor;
        if ($('marker-outdoor')) $('marker-outdoor').hidden = indoor;
        if (indoor) {
            renderPlanPreview();
        } else {
            destroyPreview();
            loadOutdoorMarkers();
        }
    }

    async function loadOutdoorMarkers() {
        try {
            var data = await api('/api/map/markers?location_type=outdoor');
            state.outdoorMarkers = data.markers || [];
        } catch (_) {
            state.outdoorMarkers = [];
        }
        renderOutdoorMarkers();
    }

    function renderOutdoorMarkers() {
        var table = $('outdoor-marker-table');
        var empty = $('outdoor-marker-empty');
        if (!table || !empty) return;
        var tbody = table.querySelector('tbody');
        if (!state.outdoorMarkers.length) {
            table.hidden = true;
            tbody.innerHTML = '';
            empty.hidden = false;
            return;
        }
        empty.hidden = true;
        table.hidden = false;
        tbody.innerHTML = state.outdoorMarkers.map(function (m) {
            var coords = (m.latitude != null && m.longitude != null)
                ? Number(m.latitude).toFixed(5) + ', ' + Number(m.longitude).toFixed(5) : '未定位';
            return '<tr' + (Number(m.id) === state.editingOutdoorId ? ' class="is-current"' : '') + '>' +
                '<td><span class="name">' + escapeHtml(m.name) + '</span>' +
                    '<span class="sub">' + escapeHtml(categoryLabel(m.category)) + '，' + escapeHtml(coords) + '</span></td>' +
                '<td class="col-actions"><div class="rt-acts">' +
                    '<button type="button" class="rt-act" data-om-edit="' + m.id + '">编辑</button>' +
                    '<button type="button" class="rt-act is-danger" data-om-del="' + m.id + '">删除</button>' +
                '</div></td></tr>';
        }).join('');
    }

    function resetOutdoorMarkerForm() {
        state.editingOutdoorId = null;
        ['om-id', 'om-name', 'om-desc', 'om-lat', 'om-lng'].forEach(function (id) {
            if ($(id)) $(id).value = '';
        });
        if ($('btn-save-om')) $('btn-save-om').textContent = '保存室外标记';
        if ($('btn-cancel-om')) $('btn-cancel-om').hidden = true;
        renderOutdoorMarkers();
    }

    function editOutdoorMarker(id) {
        var m = state.outdoorMarkers.filter(function (x) { return Number(x.id) === Number(id); })[0];
        if (!m) return;
        state.editingOutdoorId = Number(id);
        $('om-id').value = m.id;
        $('om-name').value = m.name || '';
        $('om-category').value = m.category || 'custom';
        $('om-desc').value = m.description || '';
        $('om-lat').value = m.latitude != null ? Number(m.latitude) : '';
        $('om-lng').value = m.longitude != null ? Number(m.longitude) : '';
        if ($('btn-save-om')) $('btn-save-om').textContent = '保存修改';
        if ($('btn-cancel-om')) $('btn-cancel-om').hidden = false;
        renderOutdoorMarkers();
        $('om-name').focus();
    }

    async function saveOutdoorMarker(e) {
        if (e) e.preventDefault();
        var name = $('om-name').value.trim();
        if (!name) { toast('请填写标记名称', true); return; }
        var lat = parseFloat($('om-lat').value);
        var lng = parseFloat($('om-lng').value);
        if (!isFinite(lat) || lat < -90 || lat > 90 || !isFinite(lng) || lng < -180 || lng > 180) {
            toast('请填写有效的经纬度，或在地图上选点', true);
            return;
        }
        var editing = state.editingOutdoorId;
        var payload = {
            name: name,
            category: $('om-category').value || 'custom',
            description: $('om-desc').value.trim(),
            location_type: 'outdoor',
            latitude: lat,
            longitude: lng,
            enabled: 1
        };
        try {
            var btn = $('btn-save-om');
            btn.disabled = true;
            if (editing) await api('/api/map/markers/' + editing, { method: 'PUT', body: payload });
            else await api('/api/map/markers', { method: 'POST', body: payload });
            toast(editing ? '室外标记已保存' : '室外标记已添加');
            resetOutdoorMarkerForm();
            await loadOutdoorMarkers();
        } catch (err) {
            toast(err.message, true);
        } finally {
            if ($('btn-save-om')) $('btn-save-om').disabled = false;
        }
    }

    async function deleteOutdoorMarker(id) {
        var m = state.outdoorMarkers.filter(function (x) { return Number(x.id) === Number(id); })[0];
        if (!(await UI.confirm({ title: '删除标记', message: '删除标记“' + (m ? m.name : id) + '”？', confirmText: '删除', danger: true }))) return;
        try {
            await api('/api/map/markers/' + id, { method: 'DELETE' });
            toast('标记已删除');
            if (state.editingOutdoorId === Number(id)) resetOutdoorMarkerForm();
            await loadOutdoorMarkers();
        } catch (err) {
            toast(err.message, true);
        }
    }

    async function loadZones() {
        var f = currentFloor();
        if (!f) { state.zones = []; renderZones(); return; }
        try {
            var data = await api('/api/indoor/floors/' + f.id + '/zones');
            state.zones = data.zones || [];
        } catch (_) {
            state.zones = [];
        }
        renderZones();
    }

    function renderZones() {
        var table = $('zone-table');
        var tbody = table.querySelector('tbody');
        setText('zone-count', state.zones.length ? String(state.zones.length) : '');
        refreshPreviewLayers();
        if (!state.zones.length) {
            table.hidden = true;
            tbody.innerHTML = '';
            $('zone-empty').hidden = false;
            return;
        }
        $('zone-empty').hidden = true;
        table.hidden = false;
        tbody.innerHTML = state.zones.map(function (z) {
            return '<tr' + (Number(z.id) === state.editingZoneId ? ' class="is-current"' : '') + '>' +
                '<td><span class="name">' + escapeHtml(z.name) + '</span>' +
                    '<span class="sub">' + escapeHtml(zoneTypeLabel(z.zone_type)) + '，' + (z.polygon ? z.polygon.length : 0) + ' 个顶点</span></td>' +
                '<td class="col-actions"><div class="rt-acts">' +
                    '<button type="button" class="rt-act" data-zone-edit="' + z.id + '">编辑</button>' +
                    '<button type="button" class="rt-act is-danger" data-zone-del="' + z.id + '">删除</button>' +
                '</div></td>' +
            '</tr>';
        }).join('');
    }

    function zoneTypeLabel(type) {
        var opt = $('zone-type').querySelector('option[value="' + String(type || '').replace(/"/g, '') + '"]');
        return opt ? opt.textContent : (type || '自定义');
    }

    async function saveZone(e) {
        e.preventDefault();
        var f = currentFloor();
        if (!f) { toast('请先选择楼层', true); return; }
        var name = $('zone-name').value.trim();
        if (!name) { toast('请填写区域名称', true); return; }
        if (!state.zonePoints.length || state.zonePoints.length < 3) {
            toast('请先在平面图上绘制至少 3 个点', true);
            return;
        }
        var payload = {
            floor_id: f.id,
            floor_plan_id: f.active_plan ? f.active_plan.id : null,
            name: name,
            zone_type: $('zone-type').value || 'custom',
            description: $('zone-desc').value.trim(),
            polygon: state.zonePoints,
            enabled: 1
        };
        try {
            var btn = $('btn-save-zone');
            btn.disabled = true;
            if (state.editingZoneId) {
                payload.id = state.editingZoneId;
                await api('/api/indoor/zones/' + state.editingZoneId, { method: 'PUT', body: payload });
                toast('区域已保存');
            } else {
                await api('/api/indoor/zones', { method: 'POST', body: payload });
                toast('区域已添加');
            }
            resetZoneForm();
            await loadZones();
        } catch (err) {
            toast(err.message, true);
        } finally {
            $('btn-save-zone').disabled = false;
        }
    }

    function resetZoneForm() {
        state.editingZoneId = null;
        state.zonePoints = [];
        $('zone-id').value = '';
        $('zone-name').value = '';
        $('zone-type').value = 'room';
        $('zone-desc').value = '';
        $('zone-points').value = '';
        $('btn-save-zone').textContent = '保存区域';
        $('btn-cancel-zone').hidden = true;
        markCurrentRow('zone-table', null);
    }

    function editZone(id) {
        var z = state.zones.filter(function (x) { return Number(x.id) === Number(id); })[0];
        if (!z) return;
        state.editingZoneId = Number(id);
        state.zonePoints = (z.polygon || []).map(function (p) { return [Number(p[0]), Number(p[1])]; });
        $('zone-id').value = z.id;
        $('zone-name').value = z.name || '';
        $('zone-type').value = z.zone_type || 'custom';
        $('zone-desc').value = z.description || '';
        $('zone-points').value = state.zonePoints.length + ' 个点';
        $('btn-save-zone').textContent = '保存修改';
        $('btn-cancel-zone').hidden = false;
        markCurrentRow('zone-table', 'data-zone-edit', id);
        $('zone-name').focus();
    }

    async function deleteZone(id) {
        if (!(await UI.confirm({ title: '删除区域', message: '删除这个区域？区域内的归属关系会一起移除，无法恢复。', confirmText: '删除', danger: true }))) return;
        try {
            await api('/api/indoor/zones/' + id, { method: 'DELETE' });
            toast('区域已删除');
            if (state.editingZoneId === Number(id)) resetZoneForm();
            await loadZones();
        } catch (err) {
            toast(err.message, true);
        }
    }

    function planToLatLng(ctx, x, y) {
        return [ctx.H * (1 - y), ctx.W * x];
    }

    function latLngToPlan(ctx, latlng) {
        return {
            x: Math.min(1, Math.max(0, Number((latlng.lng / ctx.W).toFixed(4)))),
            y: Math.min(1, Math.max(0, Number((1 - latlng.lat / ctx.H).toFixed(4))))
        };
    }

    async function openPlanModal(mode, opts) {
        var ctx = state.planCtx = {
            mode: mode,
            plan: null,
            onPick: opts && opts.onPick,
            points: [],
            map: null
        };
        if (opts && opts.plan) {
            ctx.plan = opts.plan;
        } else {
            var f = currentFloor();
            if (!f || !f.active_plan) { toast('这一层还没有平面图，先在第 3 步上传', true); return; }
            ctx.plan = f.active_plan;
        }
        $('plan-modal').hidden = false;
        $('btn-close-plan').hidden = mode !== 'view';
        $('plan-modal-title').textContent = mode === 'zone' ? '绘制区域'
            : (mode === 'view' ? '楼层平面图'
                : (mode === 'qr' ? '选择二维码位置' : '选择标记位置'));
        $('btn-plan-done').hidden = mode !== 'zone';
        $('btn-plan-cancel').hidden = mode === 'view';
        $('plan-modal-hint').textContent = '';
        setTimeout(function () { initPlanModal(); }, 30);
    }

    async function initPlanModal() {
        var ctx = state.planCtx;
        if (!ctx) return;
        var el = $('plan-modal-canvas');
        var resolved;
        try {
            resolved = await window.RtlsPlanRender.resolve(ctx.plan);
        } catch (err) {
            el.innerHTML = '<div class="rt-empty">' + escapeHtml(err.message || '平面图加载失败') + '</div>';
            return;
        }
        if (ctx.map) { ctx.map.remove(); ctx.map = null; }
        ctx.H = 1000;
        ctx.W = Math.max(1, Math.round(1000 * (resolved.width || 1) / (resolved.height || 1)));
        var map = L.map(el, {
            crs: L.CRS.Simple,
            minZoom: -3,
            maxZoom: 4,
            zoomSnap: 0.25,
            zoomControl: true,
            attributionControl: false
        });
        L.imageOverlay(resolved.url, [[0, 0], [ctx.H, ctx.W]]).addTo(map);
        map.fitBounds([[0, 0], [ctx.H, ctx.W]]);
        ctx.map = map;

        var existColor = (ctx.mode === 'marker' || ctx.mode === 'qr') ? '#94a3b8' : '#dc2626';
        state.markers.forEach(function (m) {
            if (!Number.isFinite(Number(m.x)) || !Number.isFinite(Number(m.y))) return;
            L.circleMarker(planToLatLng(ctx, Number(m.x), Number(m.y)), {
                radius: 6, color: existColor, weight: 2, fillColor: existColor, fillOpacity: 0.85
            }).addTo(map).bindTooltip(m.name);
        });
        if (ctx.mode === 'zone' || ctx.mode === 'view') {
            state.zones.forEach(function (z) {
                if (!z.polygon || z.polygon.length < 3) return;
                L.polygon(z.polygon.map(function (p) { return planToLatLng(ctx, p[0], p[1]); }), {
                    color: '#2563eb', weight: 1.5, fillColor: '#3b82f6', fillOpacity: 0.12
                }).addTo(map).bindTooltip(z.name);
            });
        }

        if (ctx.mode === 'marker' || ctx.mode === 'qr') {
            var pin = null;
            var initial = ctx.mode === 'qr' ? state.qrPoint : state.markerPoint;
            var showPin = function (p) {
                var latlng = planToLatLng(ctx, p.x, p.y);
                if (pin) { pin.setLatLng(latlng); return; }
                pin = L.circleMarker(latlng, {
                    radius: 8, color: '#fff', weight: 2, fillColor: '#dc2626', fillOpacity: 1
                }).addTo(map);
            };
            if (initial) showPin(initial);
            map.on('click', function (e) {
                var p = latLngToPlan(ctx, e.latlng);
                showPin(p);
                if (ctx.onPick) ctx.onPick(p);
            });
        }

        if (ctx.mode === 'zone') {
            ctx.points = state.zonePoints.map(function (p) { return [Number(p[0]), Number(p[1])]; });
            var polyline = null;
            var markers = [];
            var redraw = function () {
                var latlngs = ctx.points.map(function (p) { return planToLatLng(ctx, p[0], p[1]); });
                if (polyline) { polyline.setLatLngs(latlngs); } else { polyline = L.polyline(latlngs, { color: '#2563eb', weight: 2 }).addTo(map); }
                markers.forEach(function (mm) { mm.remove(); });
                markers = latlngs.map(function (ll) {
                    return L.circleMarker(ll, { radius: 4, color: '#2563eb', fillColor: '#fff', fillOpacity: 1, weight: 2 }).addTo(map);
                });
                $('plan-modal-hint').textContent = '已点 ' + ctx.points.length + ' 个顶点';
            };
            if (ctx.points.length) redraw();
            map.on('click', function (e) {
                var p = latLngToPlan(ctx, e.latlng);
                ctx.points.push([p.x, p.y]);
                redraw();
            });
        }

        setTimeout(function () { map.invalidateSize(); }, 120);
    }

    function closePlanModal() {
        var ctx = state.planCtx;
        if (ctx && ctx.map) { ctx.map.remove(); ctx.map = null; }
        $('plan-modal').hidden = true;
        state.planCtx = null;
    }

    function finishZoneDraw() {
        var ctx = state.planCtx;
        if (!ctx) return;
        if (ctx.points.length < 3) { toast('至少需要 3 个点', true); return; }
        state.zonePoints = ctx.points.slice();
        $('zone-points').value = state.zonePoints.length + ' 个点';
        closePlanModal();
        refreshPreviewLayers();
        toast('轮廓已画好，填写名称后保存');
    }

    function destroyPreview() {
        if (state.preview && state.preview.map) state.preview.map.remove();
        state.preview = null;
    }

    function previewEmpty(html) {
        destroyPreview();
        $('plan-preview').innerHTML = '<div class="ms-map-empty">' + html + '</div>';
    }

    function setPreviewHint() {
        var el = $('plan-preview-hint');
        if (el && !state.preview) el.textContent = '';
    }

    async function renderPlanPreview() {
        var f = currentFloor();
        if (!f) { destroyPreview(); return; }
        if (!f.active_plan) {
            previewEmpty('<strong>这一层还没有平面图</strong>' +
                '<button type="button" class="work-button" data-goto="floors">去上传平面图</button>');
            setPreviewHint();
            return;
        }
        var planId = f.active_plan.id;
        if (state.preview && state.preview.planId === planId && state.preview.map) {
            state.preview.map.invalidateSize();
            refreshPreviewLayers();
            return;
        }
        destroyPreview();
        var el = $('plan-preview');
        el.innerHTML = '<div class="ms-map-empty">正在加载平面图…</div>';
        var ticket = {};
        state.previewTicket = ticket;
        var resolved;
        try {
            resolved = await window.RtlsPlanRender.resolve(f.active_plan);
        } catch (err) {
            if (state.previewTicket === ticket) previewEmpty('<strong>平面图加载失败</strong>' + escapeHtml(err.message || ''));
            return;
        }
        if (state.previewTicket !== ticket || state.mainTab !== 'markers') return;
        el.innerHTML = '';
        var ctx = { planId: planId, H: 1000, map: null, layer: null, pin: null };
        ctx.W = Math.max(1, Math.round(1000 * (resolved.width || 1) / (resolved.height || 1)));
        var map = L.map(el, {
            crs: L.CRS.Simple,
            minZoom: -3,
            maxZoom: 4,
            zoomControl: true,
            attributionControl: false,
            zoomSnap: 0.25,
            scrollWheelZoom: 'center'
        });
        L.imageOverlay(resolved.url, [[0, 0], [ctx.H, ctx.W]]).addTo(map);
        map.fitBounds([[0, 0], [ctx.H, ctx.W]], { padding: [10, 10] });
        ctx.map = map;
        ctx.layer = L.layerGroup().addTo(map);
        state.preview = ctx;
        map.on('click', function (e) {
            if (state.subTab !== 'marker') return;
            setMarkerPoint(latLngToPlan(ctx, e.latlng));
            if (!$('marker-name').value.trim()) $('marker-name').focus();
        });
        refreshPreviewLayers();
        setPreviewHint();
        setTimeout(function () { if (state.preview === ctx) map.invalidateSize(); }, 60);
    }

    function refreshPreviewLayers() {
        var ctx = state.preview;
        if (!ctx || !ctx.layer) return;
        ctx.layer.clearLayers();
        state.zones.forEach(function (z) {
            if (!z.polygon || z.polygon.length < 3) return;
            var editing = Number(z.id) === state.editingZoneId;
            L.polygon(z.polygon.map(function (p) { return planToLatLng(ctx, p[0], p[1]); }), {
                color: '#2f6db0', weight: editing ? 2.5 : 1.5, fillColor: '#3d80c6', fillOpacity: editing ? 0.2 : 0.1
            }).addTo(ctx.layer).bindTooltip(z.name);
        });
        if (state.zonePoints.length >= 3 && !state.editingZoneId) {
            L.polygon(state.zonePoints.map(function (p) { return planToLatLng(ctx, p[0], p[1]); }), {
                color: '#e2861d', weight: 2, dashArray: '4 3', fillOpacity: 0.08
            }).addTo(ctx.layer);
        }
        state.markers.forEach(function (m) {
            if (!Number.isFinite(Number(m.x)) || !Number.isFinite(Number(m.y))) return;
            if (Number(m.id) === state.editingMarkerId) return;
            L.circleMarker(planToLatLng(ctx, Number(m.x), Number(m.y)), {
                radius: 6, color: '#fff', weight: 1.5, fillColor: '#c4362b', fillOpacity: 1
            }).addTo(ctx.layer).bindTooltip(m.name);
        });
        ctx.pin = null;
        showPreviewPin(state.markerPoint);
    }

    function showPreviewPin(p) {
        var ctx = state.preview;
        if (!ctx || !ctx.layer) return;
        if (!p) {
            if (ctx.pin) { ctx.layer.removeLayer(ctx.pin); ctx.pin = null; }
            setPreviewHint();
            return;
        }
        var latlng = planToLatLng(ctx, p.x, p.y);
        if (ctx.pin) ctx.pin.setLatLng(latlng);
        else {
            ctx.pin = L.circleMarker(latlng, {
                radius: 8, color: '#fff', weight: 2, fillColor: '#e2861d', fillOpacity: 1
            }).addTo(ctx.layer).bindTooltip('新位置');
        }
        var hint = $('plan-preview-hint');
        if (hint) hint.textContent = '已选位置 ' + p.x + ', ' + p.y;
    }

    function openMapModal(target, lat, lng) {
        state.mapTarget = target || 'building';
        $('map-modal').hidden = false;
        $('map-modal-title').textContent = state.mapTarget === 'qr' ? '二维码位置'
            : (state.mapTarget === 'marker' ? '标记位置' : '建筑位置');
        $('map-modal-hint').textContent = '';
        var ctx = state.mapCtx = { map: null, marker: null, lat: null, lng: null };
        setTimeout(function () {
            var el = $('map-modal-canvas');
            var lat0 = parseFloat(lat);
            var lng0 = parseFloat(lng);
            var center = (isFinite(lat0) && isFinite(lng0)) ? [lat0, lng0] : [38.914, 121.615];
            var map = L.map(el, { zoomControl: true }).setView(center, isFinite(lat0) ? 16 : 12);
            L.tileLayer('https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}', {
                maxZoom: 19
            }).addTo(map);
            if (isFinite(lat0) && isFinite(lng0)) {
                ctx.lat = lat0;
                ctx.lng = lng0;
                ctx.marker = L.marker([lat0, lng0]).addTo(map);
            }
            map.on('click', function (e) {
                ctx.lat = e.latlng.lat;
                ctx.lng = e.latlng.lng;
                if (ctx.marker) { ctx.marker.setLatLng(e.latlng); }
                else { ctx.marker = L.marker(e.latlng).addTo(map); }
                $('map-modal-hint').textContent = '已选：' + e.latlng.lat.toFixed(6) + ', ' + e.latlng.lng.toFixed(6);
            });
            ctx.map = map;
            setTimeout(function () { map.invalidateSize(); }, 120);
        }, 30);
    }

    function closeMapModal() {
        var ctx = state.mapCtx;
        if (ctx && ctx.map) { ctx.map.remove(); ctx.map = null; }
        $('map-modal').hidden = true;
        state.mapCtx = null;
    }

    function applyMapPoint() {
        var ctx = state.mapCtx;
        if (!ctx || ctx.lat == null) { toast('请先在地图上点击选点', true); return; }
        var lat = ctx.lat.toFixed(6);
        var lng = ctx.lng.toFixed(6);
        var target = state.mapTarget || 'building';
        if (target === 'qr') {
            if ($('qr-lat')) $('qr-lat').value = lat;
            if ($('qr-lng')) $('qr-lng').value = lng;
        } else if (target === 'marker') {
            if ($('om-lat')) $('om-lat').value = lat;
            if ($('om-lng')) $('om-lng').value = lng;
        } else {
            if ($('bld-lat')) $('bld-lat').value = lat;
            if ($('bld-lng')) $('bld-lng').value = lng;
        }
        closeMapModal();
        toast(target === 'building' ? '坐标已填入，保存建筑后生效' : '坐标已填入，保存后生效');
    }

    async function loadQrs() {
        try {
            var data = await api('/rms/api/qr/list');
            state.qrs = data.items || [];
            state.qrsLoaded = true;
        } catch (err) {
            state.qrs = [];
            toast(err.status === 403 ? '需要管理员权限才能管理二维码' : err.message, true);
        }
        renderQrs();
        renderStepState();
    }

    function qrLinked(q) {
        if (q.location_type === 'outdoor') return q.latitude != null;
        return !!(q.building_id || q.building_name);
    }

    function qrLocationText(q) {
        if (q.location_type === 'outdoor') {
            return q.latitude == null ? '室外，未定位' : ('室外 ' + Number(q.latitude).toFixed(5) + ', ' + Number(q.longitude).toFixed(5));
        }
        if (!qrLinked(q)) return '';
        return (q.building_name || q.building_id) + ' / ' + (q.floor_name || q.floor_id || '');
    }

    function renderQrs() {
        var table = $('qr-table');
        var tbody = table.querySelector('tbody');
        var empty = $('qr-empty');
        var checkAll = $('qr-check-all');
        if (checkAll) checkAll.checked = false;
        var kw = String($('qr-search').value || '').trim().toLowerCase();
        var list = state.qrs.filter(function (q) {
            if (!kw) return true;
            return String(q.name || '').toLowerCase().indexOf(kw) !== -1
                || String(q.remark || '').toLowerCase().indexOf(kw) !== -1;
        });
        if (!list.length) {
            table.hidden = true;
            empty.hidden = false;
            empty.innerHTML = state.qrs.length
                ? '<strong>没有符合“' + escapeHtml(kw) + '”的二维码</strong>换个关键词试试。'
                : (state.qrsLoaded
                    ? '<strong>还没有二维码</strong>点右上角“生成二维码”，选好建筑和楼层，打印后贴到现场。'
                    : '二维码列表没有读到，点页面右上角“刷新”重试。');
            return;
        }
        empty.hidden = true;
        table.hidden = false;
        tbody.innerHTML = list.map(function (q) {
            var revoked = q.status === 'revoked';
            var loc = qrLocationText(q);
            var acts = '<div class="rt-acts is-under">' +
                '<button type="button" class="rt-act" data-qr-edit="' + q.id + '">编辑</button>' +
                '<button type="button" class="rt-act" data-qr-print="' + q.id + '">打印</button>' +
                '<a class="rt-act" href="' + escapeHtml(q.image_url) + '?download=1" download="qr-' + q.id + '.png">下载</a>' +
                '<button type="button" class="rt-act" data-qr-records="' + q.id + '">上报记录</button>' +
                (revoked ? '' :
                    '<button type="button" class="rt-act" data-qr-toggle="' + q.id + '" data-enabled="' +
                        (q.status === 'disabled' ? '1' : '0') + '">' + (q.status === 'disabled' ? '启用' : '停用') + '</button>') +
                (qrLinked(q) ? '<button type="button" class="rt-act" data-qr-detach="' + q.id + '">解除关联</button>' : '') +
                (revoked ? '' : '<button type="button" class="rt-act is-danger" data-qr-revoke="' + q.id + '">撤销</button>') +
                '<button type="button" class="rt-act is-danger" data-qr-del="' + q.id + '">删除</button>' +
            '</div>';
            return '<tr>' +
                '<td><input type="checkbox" class="qr-check" value="' + q.id + '" aria-label="选择 ' + escapeHtml(q.name) + '"></td>' +
                '<td><img class="qr-thumb" src="' + escapeHtml(q.image_url) + '?v=' + encodeURIComponent(q.token) + '" alt="二维码 ' + escapeHtml(q.name) + '" loading="lazy"></td>' +
                '<td><span class="name">' + escapeHtml(q.name) + '</span>' +
                    (q.remark ? '<span class="sub">' + escapeHtml(q.remark) + '</span>' : '') + acts + '</td>' +
                '<td>' + (loc ? escapeHtml(loc) + (q.x != null && q.location_type !== 'outdoor' ? '<span class="sub mono">' + Number(q.x).toFixed(3) + ', ' + Number(q.y).toFixed(3) + '</span>' : '') : '<span class="hint">未关联</span>') + '</td>' +
                '<td>' + (q.report_count || 0) + '</td>' +
                '<td>' + qrStatusBadge(q.status) + '</td>' +
            '</tr>';
        }).join('');
    }

    function qrStatusBadge(status) {
        if (status === 'active') return '<span class="rt-state is-on">启用</span>';
        if (status === 'disabled') return '<span class="rt-state is-muted">已停用</span>';
        if (status === 'revoked') return '<span class="rt-state is-bad">已撤销</span>';
        return '<span class="rt-state">' + escapeHtml(status || '未知') + '</span>';
    }

    function fillQrBuildingOptions(selected) {
        var sel = $('qr-building');
        sel.innerHTML = '<option value="">未关联</option>' + state.buildings.map(function (b) {
            return '<option value="' + b.id + '"' + (String(selected) === String(b.id) ? ' selected' : '') + '>' +
                escapeHtml(b.name) + '</option>';
        }).join('');
    }

    function fillQrFloorOptions(selected) {
        var sel = $('qr-floor');
        var bid = Number($('qr-building').value) || 0;
        var b = state.buildings.filter(function (x) { return x.id === bid; })[0];
        var floors = (b && b.floors) || [];
        sel.innerHTML = '<option value="">未关联</option>' + floors.map(function (f) {
            return '<option value="' + f.id + '"' + (String(selected) === String(f.id) ? ' selected' : '') + '>' +
                escapeHtml(f.name) + '（' + escapeHtml(f.code) + '）</option>';
        }).join('');
    }

    function setQrScene(scene) {
        var outdoor = scene === 'outdoor';
        if ($('qr-scene')) $('qr-scene').value = outdoor ? 'outdoor' : 'indoor';
        if ($('qr-indoor-fields')) $('qr-indoor-fields').hidden = outdoor;
        if ($('qr-outdoor-fields')) $('qr-outdoor-fields').hidden = !outdoor;
    }

    function openQrModal(item) {
        state.qrEditingId = item ? Number(item.id) : null;
        state.qrPoint = item && item.location_type !== 'outdoor' && item.x != null
            ? { x: Number(item.x), y: Number(item.y) } : null;
        $('qr-modal-title').textContent = item ? '编辑二维码' : '生成二维码';
        $('qr-edit-id').value = item ? item.id : '';
        $('qr-name').value = item ? (item.name || '') : '';
        $('qr-remark').value = item ? (item.remark || '') : '';
        var bid = item && item.building_id
            ? ((state.buildings.filter(function (b) { return b.code === item.building_id; })[0] || {}).id || '')
            : (state.buildingId || '');
        fillQrBuildingOptions(bid);
        var fid = '';
        if (item && item.floor_id) {
            var b = state.buildings.filter(function (x) { return x.code === item.building_id; })[0];
            var f = ((b && b.floors) || []).filter(function (x) { return x.code === item.floor_id; })[0];
            fid = f ? f.id : '';
        } else if (state.floorId) {
            fid = state.floorId;
        }
        fillQrFloorOptions(fid);
        $('qr-point').value = state.qrPoint ? ('x=' + state.qrPoint.x + ', y=' + state.qrPoint.y) : '';
        if ($('qr-lat')) $('qr-lat').value = item && item.latitude != null ? Number(item.latitude) : '';
        if ($('qr-lng')) $('qr-lng').value = item && item.longitude != null ? Number(item.longitude) : '';
        setQrScene(item && item.location_type === 'outdoor' ? 'outdoor' : 'indoor');
        $('qr-modal').hidden = false;
    }

    function closeQrModal() {
        $('qr-modal').hidden = true;
        state.qrEditingId = null;
        state.qrPoint = null;
    }

    function pickedQrPlan() {
        var bid = Number($('qr-building').value) || 0;
        var fid = Number($('qr-floor').value) || 0;
        var b = state.buildings.filter(function (x) { return x.id === bid; })[0];
        var f = b ? ((b.floors || []).filter(function (x) { return x.id === fid; })[0] || null) : null;
        return { building: b || null, floor: f || null };
    }

    async function saveQr() {
        var name = $('qr-name').value.trim();
        if (!name) { toast('请填写二维码名称', true); return; }
        var scene = $('qr-scene') ? $('qr-scene').value : 'indoor';
        var payload = {
            name: name,
            remark: $('qr-remark').value.trim()
        };
        if (scene === 'outdoor') {
            var lat = parseFloat($('qr-lat').value);
            var lng = parseFloat($('qr-lng').value);
            if (!isFinite(lat) || lat < -90 || lat > 90 || !isFinite(lng) || lng < -180 || lng > 180) {
                toast('请填写有效的室外经纬度，或在地图上选点', true);
                return;
            }
            payload.location_type = 'outdoor';
            payload.latitude = lat;
            payload.longitude = lng;
        } else {
            var pick = pickedQrPlan();
            if (pick.building && pick.floor) {
                payload.location_type = 'indoor';
                payload.building_id = pick.floor.building_id || pick.building.code;
                payload.building_name = pick.building.name;
                payload.floor_id = pick.floor.code;
                payload.floor_name = pick.floor.name;
                payload.floor_plan_id = pick.floor.active_plan ? pick.floor.active_plan.id : null;
                payload.x = state.qrPoint ? state.qrPoint.x : 0.5;
                payload.y = state.qrPoint ? state.qrPoint.y : 0.5;
            } else if (state.qrEditingId) {
                toast('请选择关联的建筑与楼层；如需取消关联请使用「解除关联」', true);
                return;
            } else {
                toast('请选择关联的建筑与楼层', true);
                return;
            }
        }
        if (payload.location_type === 'indoor') delete payload.location_label;
        try {
            var btn = $('btn-qr-save');
            btn.disabled = true;
            if (state.qrEditingId) {
                await api('/rms/api/qr/' + state.qrEditingId, { method: 'PUT', body: payload });
                toast('二维码已保存');
            } else {
                payload.count = 1;
                await api('/rms/api/qr', { method: 'POST', body: payload });
                toast('二维码已生成');
            }
            closeQrModal();
            await loadQrs();
        } catch (err) {
            toast(err.status === 403 ? '需要管理员权限才能管理二维码' : err.message, true);
        } finally {
            $('btn-qr-save').disabled = false;
        }
    }

    async function deleteQr(id) {
        var q = state.qrs.filter(function (x) { return Number(x.id) === Number(id); })[0];
        if (!q) return;
        if (!(await UI.confirm({ title: '删除二维码', message: '删除二维码「' + q.name + '」？删除后已打印的二维码将无法上报。', confirmText: '删除', danger: true }))) return;
        try {
            await api('/rms/api/qr/' + id, { method: 'DELETE' });
            toast('二维码已删除');
            await loadQrs();
        } catch (err) {
            if (err.status === 409 && err.data && err.data.code === 'QR_IN_USE') {
                var n = err.data.report_count || 0;
                var m = err.data.event_count || 0;
                if (!(await UI.confirm({ title: '二维码已有上报记录', message: '该二维码已产生 ' + n + ' 条上报记录（关联 ' + m + ' 个事件）。\n\n' +
                    '删除后二维码立即失效，已打印的码不能再用；上报记录与事件历史会保留。', confirmText: '确认删除', danger: true }))) return;
                try {
                    await api('/rms/api/qr/' + id + '?force=1', { method: 'DELETE' });
                    toast('二维码已删除，上报历史已保留');
                    await loadQrs();
                } catch (e2) {
                    toast(e2.message, true);
                }
                return;
            }
            toast(err.message, true);
        }
    }

    function printQr(id) {
        var q = state.qrs.filter(function (x) { return Number(x.id) === Number(id); })[0];
        if (!q) return;
        var w = window.open(q.image_url + '?v=' + Date.now(), '_blank');
        if (!w) { toast('浏览器拦截了新窗口，请允许弹窗后重试', true); return; }
        try {
            w.addEventListener('load', function () {
                try { w.focus(); w.print(); } catch (_) {}
            });
        } catch (_) {}
    }

    async function detachQr(id) {
        var q = state.qrs.filter(function (x) { return Number(x.id) === Number(id); })[0];
        if (!q) return;
        if (!(await UI.confirm({ title: '解除位置关联', message: '解除「' + q.name + '」与当前建筑/楼层的关联？二维码本身和上报历史会保留，可稍后重新关联。', confirmText: '解除关联' }))) return;
        try {
            await api('/rms/api/qr/' + id + '/detach', { method: 'POST', body: {} });
            toast('已解除位置关联');
            await loadQrs();
        } catch (err) {
            toast(err.message, true);
        }
    }

    async function toggleQrEnabled(id, enabled) {
        var q = state.qrs.filter(function (x) { return Number(x.id) === Number(id); })[0];
        if (!q) return;
        try {
            await api('/rms/api/qr/' + id + '/enabled', { method: 'PUT', body: { enabled: !!enabled } });
            toast(enabled ? '二维码已启用' : '二维码已停用');
            await loadQrs();
        } catch (err) {
            toast(err.message, true);
        }
    }

    async function revokeQr(id) {
        var q = state.qrs.filter(function (x) { return Number(x.id) === Number(id); })[0];
        if (!q) return;
        if (!(await UI.confirm({ title: '撤销二维码', message: '撤销后「' + q.name + '」将永久失效且无法恢复，确定撤销？', confirmText: '撤销', danger: true }))) return;
        try {
            await api('/rms/api/qr/' + id + '/revoke', { method: 'POST', body: {} });
            toast('二维码已撤销');
            await loadQrs();
        } catch (err) {
            toast(err.message, true);
        }
    }

    async function openQrRecords(id) {
        var q = state.qrs.filter(function (x) { return Number(x.id) === Number(id); })[0];
        var modal = $('qr-records-modal');
        if (!modal) return;
        $('qr-records-title').textContent = '上报记录：' + (q ? q.name : '');
        $('qr-records-list').innerHTML = '<div class="rt-empty">正在读取…</div>';
        modal.hidden = false;
        try {
            var data = await api('/rms/api/qr/' + id + '/reports?limit=100');
            var items = data.items || [];
            if (!items.length) {
                $('qr-records-list').innerHTML = '<div class="rt-empty">这个二维码还没有人扫码上报过。</div>';
                return;
            }
            $('qr-records-list').innerHTML = items.map(function (r) {
                return '<div class="qr-record">' +
                    '<div><b>' + escapeHtml(r.report_no) + '</b>' +
                        '<div class="qr-record-muted">' + fmtTime(r.created_at) + '</div></div>' +
                    '<div>' + escapeHtml(r.report_type || '') + ' ' + escapeHtml(r.title || '') +
                        '<div class="qr-record-muted">' + escapeHtml(r.location_label || '') + '</div></div>' +
                    '<div>事件 #' + (r.event_id || '-') +
                        '<div class="qr-record-muted">' + escapeHtml(r.event_status || '') +
                        ' ' + escapeHtml(r.client_ip || '') + '</div></div>' +
                '</div>';
            }).join('');
        } catch (err) {
            $('qr-records-list').innerHTML = '<div class="rt-empty">' + escapeHtml(err.message) + '</div>';
        }
    }

    function closeQrRecords() {
        var modal = $('qr-records-modal');
        if (modal) modal.hidden = true;
    }

    function selectedQrIds() {
        return Array.prototype.map.call(document.querySelectorAll('.qr-check:checked'), function (el) {
            return parseInt(el.value, 10);
        }).filter(function (n) { return n > 0; });
    }

    async function batchDownloadQrs() {
        var ids = selectedQrIds();
        if (!ids.length) {
            toast('请先勾选要下载的二维码', true);
            return;
        }
        var btn = $('btn-qr-batch-download');
        var label = btn ? btn.textContent : '批量下载';
        if (btn) { btn.disabled = true; btn.textContent = '打包中…'; }
        try {
            var res = await fetch('/rms/api/qr/batch-images', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: ids })
            });
            if (!res.ok) {
                var errData = await res.json().catch(function () { return null; });
                throw new Error((errData && errData.message) || '批量下载失败');
            }
            var blob = await res.blob();
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = 'qr-codes.zip';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
            toast('已生成压缩包（' + ids.length + ' 个二维码）');
        } catch (err) {
            toast(err.message, true);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = label; }
        }
    }

    async function loadKmls() {
        try {
            var data = await api('/rtls/api/kml/list');
            state.kmls = data.items || [];
            state.kmlsLoaded = true;
        } catch (err) {
            state.kmls = [];
            toast(err.message, true);
        }
        renderKmls();
        renderStepState();
    }

    function renderKmls() {
        var table = $('kml-table');
        var tbody = table.querySelector('tbody');
        if (!state.kmls.length) {
            table.hidden = true;
            $('kml-empty').hidden = false;
            $('kml-empty').innerHTML = state.kmlsLoaded
                ? '<strong>还没有 KML 文件</strong>在上面选择文件后点“上传”。'
                : 'KML 列表没有读到，点页面右上角“刷新”重试。';
            $('kml-enable-hint').textContent = '已启用 0 条';
            return;
        }
        $('kml-empty').hidden = true;
        table.hidden = false;
        tbody.innerHTML = state.kmls.map(function (k) {
            var on = !!k.is_enabled;
            return '<tr>' +
                '<td><input type="checkbox" class="kml-check" data-kml-pick="' + k.id + '" aria-label="选择 ' + escapeHtml(k.name) + '"></td>' +
                '<td><label class="ms-switch"><input type="checkbox" data-kml-enable="' + k.id + '"' + (on ? ' checked' : '') + ' aria-label="启用 ' + escapeHtml(k.name) + '"> ' + (on ? '已启用' : '未启用') + '</label></td>' +
                '<td><span class="name">' + escapeHtml(k.name) + '</span></td>' +
                '<td>' + fmtSize(k.size) + '</td>' +
                '<td>' + (k.point_count || 0) + '</td>' +
                '<td>' + escapeHtml(k.created_by || '—') + '</td>' +
                '<td>' + fmtTime(k.created_at) + '</td>' +
                '<td class="col-actions"><div class="rt-acts">' +
                    '<button type="button" class="rt-act" data-kml-rename="' + k.id + '">重命名</button>' +
                    '<a class="rt-act" href="' + escapeHtml(k.download_url) + '">下载</a>' +
                    '<button type="button" class="rt-act is-danger" data-kml-del="' + k.id + '">删除</button>' +
                '</div></td>' +
            '</tr>';
        }).join('');
        var enabled = state.kmls.filter(function (k) { return !!k.is_enabled; }).length;
        $('kml-enable-hint').textContent = '已启用 ' + enabled + ' 条';
        var checkAll = $('kml-check-all');
        if (checkAll) checkAll.checked = false;
    }

    function pickedKmlIds() {
        return Array.prototype.slice.call(document.querySelectorAll('[data-kml-pick]:checked'))
            .map(function (el) { return Number(el.getAttribute('data-kml-pick')); });
    }

    async function setKmlEnabled(ids, enabled) {
        if (!ids.length) { toast('请先勾选 KML 文件', true); return; }
        try {
            await api('/rtls/api/kml/enable', { method: 'POST', body: { ids: ids, enabled: !!enabled } });
            toast((enabled ? '已启用 ' : '已停用 ') + ids.length + ' 条轨迹');
            await loadKmls();
        } catch (err) {
            toast(err.message, true);
            await loadKmls();
        }
    }

    async function uploadKmls() {
        var input = $('kml-file');
        var files = input.files ? Array.prototype.slice.call(input.files) : [];
        if (!files.length) { toast('请先选择 KML 文件', true); return; }
        var btn = $('btn-upload-kml');
        btn.disabled = true;
        var ok = 0;
        var failed = [];
        for (var i = 0; i < files.length; i++) {
            try {
                var form = new FormData();
                form.append('file', files[i]);
                form.append('name', files[i].name.replace(/\.(kml|xml)$/i, ''));
                await api('/rtls/api/kml/upload', { method: 'POST', body: form });
                ok++;
            } catch (err) {
                failed.push(files[i].name + '：' + err.message);
            }
        }
        input.value = '';
        btn.disabled = false;
        await loadKmls();
        if (failed.length) toast('成功 ' + ok + ' 个，失败 ' + failed.length + ' 个（' + failed[0] + '）', true);
        else toast('已上传 ' + ok + ' 个 KML 文件');
    }

    function openKmlRename(item) {
        state.kmlEditingId = Number(item.id);
        $('kml-edit-id').value = item.id;
        $('kml-new-name').value = item.name || '';
        $('kml-modal').hidden = false;
        setTimeout(function () { $('kml-new-name').focus(); }, 30);
    }

    function closeKmlModal() {
        $('kml-modal').hidden = true;
        state.kmlEditingId = null;
    }

    async function saveKmlName() {
        var id = state.kmlEditingId;
        var name = $('kml-new-name').value.trim();
        if (!id) return;
        if (!name) { toast('名称不能为空', true); return; }
        try {
            await api('/rtls/api/kml/' + id, { method: 'PUT', body: { name: name } });
            closeKmlModal();
            toast('已重命名');
            await loadKmls();
        } catch (err) {
            toast(err.message, true);
        }
    }

    async function deleteKml(id) {
        var k = state.kmls.filter(function (x) { return Number(x.id) === Number(id); })[0];
        if (!k) return;
        if (!(await UI.confirm({ title: '删除 KML', message: '删除 KML“' + k.name + '”？文件会从服务器上移除。', confirmText: '删除', danger: true }))) return;
        try {
            await api('/rtls/api/kml/' + id, { method: 'DELETE' });
            toast('KML 已删除');
            await loadKmls();
        } catch (err) {
            toast(err.message, true);
        }
    }

    function bind() {
        $('main-tabs').addEventListener('click', function (e) {
            var btn = e.target.closest('[data-main]');
            if (btn) setMainTab(btn.getAttribute('data-main'));
        });

        document.querySelector('.ms-main').addEventListener('click', function (e) {
            var go = e.target.closest('[data-goto]');
            if (!go) return;
            setMainTab(go.getAttribute('data-goto'));
            window.scrollTo(0, 0);
        });

        Array.prototype.forEach.call(document.querySelectorAll('[data-ctx-building]'), function (sel) {
            sel.addEventListener('change', function () {
                var id = Number(this.value);
                if (id) selectBuilding(id);
            });
        });
        $('ctx-floor').addEventListener('change', function () {
            var id = Number(this.value);
            if (id) selectFloor(id);
        });

        $('btn-refresh').addEventListener('click', async function () {
            try {
                await loadBuildings();
                if (state.mainTab === 'qr') await loadQrs();
                if (state.mainTab === 'kml') await loadKmls();
                toast('已刷新');
            } catch (err) { toast(err.message, true); }
        });

        $('btn-add-building').addEventListener('click', function () {
            state.buildingId = null;
            state.floorId = null;
            renderBuildingTabs();
            fillBuildingForm(null);
            renderFloors();
            renderContext();
            renderFloorConfig();
            $('bld-name').focus();
        });
        $('building-form').addEventListener('submit', saveBuilding);
        $('btn-del-building').addEventListener('click', function () {
            if (state.buildingId) deleteBuilding(state.buildingId);
        });
        $('btn-open-building-map').addEventListener('click', function () {
            openMapModal('building', $('bld-lat') ? $('bld-lat').value : '', $('bld-lng') ? $('bld-lng').value : '');
        });
        $('btn-close-map').addEventListener('click', closeMapModal);
        $('btn-apply-map').addEventListener('click', applyMapPoint);

        $('building-tabs').addEventListener('click', function (e) {
            var del = e.target.closest('[data-bld-del]');
            if (del) { deleteBuilding(Number(del.getAttribute('data-bld-del'))); return; }
            var tab = e.target.closest('[data-bld]');
            if (tab) selectBuilding(Number(tab.getAttribute('data-bld')));
        });

        $('floor-form').addEventListener('submit', saveFloor);
        $('btn-cancel-floor').addEventListener('click', resetFloorForm);
        $('floor-table').addEventListener('click', function (e) {
            var del = e.target.closest('[data-floor-del]');
            if (del) { deleteFloor(Number(del.getAttribute('data-floor-del'))); return; }
            var edit = e.target.closest('[data-floor-edit]');
            if (edit) { editFloor(Number(edit.getAttribute('data-floor-edit'))); return; }
            var cfg = e.target.closest('[data-floor-config]');
            if (cfg) selectFloor(Number(cfg.getAttribute('data-floor-config')));
        });

        $('btn-upload-plan').addEventListener('click', uploadPlan);
        $('btn-open-plan').addEventListener('click', function () {
            var f = currentFloor();
            if (!f || !f.active_plan) { toast('这一层还没有平面图', true); return; }
            openPlanModal('view', { plan: f.active_plan });
        });
        $('plan-table').addEventListener('click', function (e) {
            var del = e.target.closest('[data-plan-del]');
            if (del) { deletePlan(Number(del.getAttribute('data-plan-del'))); return; }
            var def = e.target.closest('[data-plan-default]');
            if (def) setDefaultPlan(Number(def.getAttribute('data-plan-default')));
        });

        $('floor-subtabs').addEventListener('click', function (e) {
            var btn = e.target.closest('[data-sub]');
            if (btn) setSubTab(btn.getAttribute('data-sub'));
        });

        $('btn-pick-marker').addEventListener('click', function () {
            openPlanModal('marker', {
                onPick: function (p) {
                    setMarkerPoint(p);
                    closePlanModal();
                }
            });
        });
        $('marker-form').addEventListener('submit', saveMarker);
        $('btn-cancel-marker').addEventListener('click', resetMarkerForm);
        $('marker-table').addEventListener('click', function (e) {
            var edit = e.target.closest('[data-marker-edit]');
            if (edit) { editMarker(Number(edit.getAttribute('data-marker-edit'))); return; }
            var del = e.target.closest('[data-marker-del]');
            if (del) deleteMarker(Number(del.getAttribute('data-marker-del')));
        });

        $('marker-scene').addEventListener('click', function (e) {
            var btn = e.target.closest('[data-marker-scene]');
            if (btn) setMarkerScene(btn.getAttribute('data-marker-scene'));
        });
        $('outdoor-marker-form').addEventListener('submit', saveOutdoorMarker);
        $('btn-cancel-om').addEventListener('click', resetOutdoorMarkerForm);
        $('btn-pick-om-map').addEventListener('click', function () {
            openMapModal('marker', $('om-lat').value, $('om-lng').value);
        });
        $('outdoor-marker-table').addEventListener('click', function (e) {
            var edit = e.target.closest('[data-om-edit]');
            if (edit) { editOutdoorMarker(Number(edit.getAttribute('data-om-edit'))); return; }
            var del = e.target.closest('[data-om-del]');
            if (del) deleteOutdoorMarker(Number(del.getAttribute('data-om-del')));
        });

        $('btn-draw-zone').addEventListener('click', function () {
            openPlanModal('zone');
        });
        $('zone-form').addEventListener('submit', saveZone);
        $('btn-cancel-zone').addEventListener('click', resetZoneForm);
        $('zone-table').addEventListener('click', function (e) {
            var edit = e.target.closest('[data-zone-edit]');
            if (edit) { editZone(Number(edit.getAttribute('data-zone-edit'))); return; }
            var del = e.target.closest('[data-zone-del]');
            if (del) deleteZone(Number(del.getAttribute('data-zone-del')));
        });

        $('btn-plan-done').addEventListener('click', finishZoneDraw);
        $('btn-plan-cancel').addEventListener('click', closePlanModal);
        $('btn-close-plan').addEventListener('click', closePlanModal);

        $('btn-new-qr').addEventListener('click', function () { openQrModal(null); });
        $('btn-qr-batch-download').addEventListener('click', batchDownloadQrs);
        $('qr-check-all').addEventListener('change', function () {
            var on = !!this.checked;
            Array.prototype.forEach.call(document.querySelectorAll('.qr-check'), function (el) {
                el.checked = on;
            });
        });
        $('btn-qr-records-close').addEventListener('click', closeQrRecords);
        $('qr-records-modal').addEventListener('click', function (e) {
            if (e.target === $('qr-records-modal')) closeQrRecords();
        });
        $('qr-search').addEventListener('input', renderQrs);
        $('qr-building').addEventListener('change', function () { fillQrFloorOptions(''); });
        $('qr-scene').addEventListener('change', function () { setQrScene(this.value); });
        $('btn-pick-qr-map').addEventListener('click', function () {
            openMapModal('qr', $('qr-lat').value, $('qr-lng').value);
        });
        $('btn-qr-cancel').addEventListener('click', closeQrModal);
        $('btn-qr-save').addEventListener('click', saveQr);
        $('btn-pick-qr-point').addEventListener('click', function () {
            var pick = pickedQrPlan();
            if (!pick.floor || !pick.floor.active_plan) { toast('先选一个已上传平面图的楼层', true); return; }
            openPlanModal('qr', {
                plan: pick.floor.active_plan,
                onPick: function (p) {
                    state.qrPoint = p;
                    $('qr-point').value = 'x=' + p.x + ', y=' + p.y;
                    closePlanModal();
                }
            });
        });
        $('qr-table').addEventListener('click', function (e) {
            var edit = e.target.closest('[data-qr-edit]');
            if (edit) {
                var q = state.qrs.filter(function (x) { return Number(x.id) === Number(edit.getAttribute('data-qr-edit')); })[0];
                if (q) openQrModal(q);
                return;
            }
            var toggle = e.target.closest('[data-qr-toggle]');
            if (toggle) {
                toggleQrEnabled(Number(toggle.getAttribute('data-qr-toggle')),
                    toggle.getAttribute('data-enabled') === '1');
                return;
            }
            var records = e.target.closest('[data-qr-records]');
            if (records) { openQrRecords(Number(records.getAttribute('data-qr-records'))); return; }
            var revoke = e.target.closest('[data-qr-revoke]');
            if (revoke) { revokeQr(Number(revoke.getAttribute('data-qr-revoke'))); return; }
            var detach = e.target.closest('[data-qr-detach]');
            if (detach) { detachQr(Number(detach.getAttribute('data-qr-detach'))); return; }
            var printBtn = e.target.closest('[data-qr-print]');
            if (printBtn) { printQr(Number(printBtn.getAttribute('data-qr-print'))); return; }
            var del = e.target.closest('[data-qr-del]');
            if (del) deleteQr(Number(del.getAttribute('data-qr-del')));
        });

        $('btn-upload-kml').addEventListener('click', uploadKmls);
        $('kml-table').addEventListener('change', function (e) {
            var toggle = e.target.closest('[data-kml-enable]');
            if (toggle) {
                setKmlEnabled([Number(toggle.getAttribute('data-kml-enable'))], toggle.checked);
            }
        });
        $('kml-check-all').addEventListener('change', function () {
            var on = this.checked;
            Array.prototype.slice.call(document.querySelectorAll('[data-kml-pick]'))
                .forEach(function (el) { el.checked = on; });
        });
        $('btn-kml-enable-sel').addEventListener('click', function () { setKmlEnabled(pickedKmlIds(), true); });
        $('btn-kml-disable-sel').addEventListener('click', function () { setKmlEnabled(pickedKmlIds(), false); });
        $('kml-table').addEventListener('click', function (e) {
            var rename = e.target.closest('[data-kml-rename]');
            if (rename) {
                var k = state.kmls.filter(function (x) { return Number(x.id) === Number(rename.getAttribute('data-kml-rename')); })[0];
                if (k) openKmlRename(k);
                return;
            }
            var del = e.target.closest('[data-kml-del]');
            if (del) deleteKml(Number(del.getAttribute('data-kml-del')));
        });
        $('btn-kml-cancel').addEventListener('click', closeKmlModal);
        $('btn-kml-save').addEventListener('click', saveKmlName);
        $('kml-modal').addEventListener('click', function (e) {
            if (e.target === $('kml-modal')) closeKmlModal();
        });
        $('qr-modal').addEventListener('click', function (e) {
            if (e.target === $('qr-modal')) closeQrModal();
        });
        $('map-modal').addEventListener('click', function (e) {
            if (e.target === $('map-modal')) closeMapModal();
        });
    }

    async function loadCategories() {
        try {
            var data = await api('/api/map/categories');
            state.categories = data.categories || [];
        } catch (_) {
            state.categories = [];
        }
        var list = state.categories.filter(function (c) { return Number(c.enabled) !== 0; });
        var opts = (list.length ? list : [{ key: 'custom', label: '自定义' }]).map(function (c) {
            var key = c.key || c.category_key || '';
            return '<option value="' + escapeHtml(key) + '">' + escapeHtml(c.label || key) + '</option>';
        }).join('');
        if ($('marker-category')) $('marker-category').innerHTML = opts;
        if ($('om-category')) $('om-category').innerHTML = opts;
    }

    async function loadUser() {
        try {
            var data = await api('/api/session');
            if (data && data.user) $('rtls-user').textContent = data.user.username || '';
        } catch (_) {}
    }

    async function start() {
        bind();
        loadUser();
        try {
            await loadCategories();
            await loadBuildings();
            var tab = '';
            try {
                tab = String(new URLSearchParams(location.search).get('tab') || '').toLowerCase();
            } catch (_) {}
            setMainTab(STEPS.indexOf(tab) !== -1 ? tab : 'buildings');
        } catch (err) {
            toast(err.message || '加载失败', true);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();
