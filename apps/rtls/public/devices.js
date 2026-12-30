(function () {
    'use strict';

    var state = {
        devices: [],
        keyword: '',
        filter: '',
        editing: null,
        loaded: false,
        known: null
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
        if (opts.body !== undefined) {
            init.headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(opts.body);
        }
        var res = await fetch(url, init);
        var data = null;
        try { data = await res.json(); } catch (_) { data = null; }
        if (!res.ok || (data && data.success === false)) {
            var err = new Error((data && (data.message || data.error)) || ('请求失败（' + res.status + '）'));
            err.status = res.status;
            throw err;
        }
        return data;
    }

    function formatTime(ms) {
        if (ms == null || ms === '') return '';
        var n = Number(ms);
        var d = isFinite(n) && n > 0 ? new Date(n) : new Date(String(ms));
        if (isNaN(d.getTime())) return '';
        var pad = function (v) { return String(v).padStart(2, '0'); };
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
            ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    function agoText(ms) {
        var n = Number(ms);
        if (!isFinite(n) || n <= 0) return '';
        var diff = Math.max(0, Date.now() - n) / 1000;
        if (diff < 60) return '刚刚';
        if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
        if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
        return Math.floor(diff / 86400) + ' 天前';
    }

    function battery(d) {
        var b = d.batt == null || d.batt === '' ? null : Number(d.batt);
        return b != null && isFinite(b) ? b : null;
    }

    function flags(d) {
        var disabled = Number(d.is_enabled) === 0;
        var b = battery(d);
        return {
            disabled: disabled,
            online: !disabled && d.isOffline === false,
            fault: String(d.health_state || '') === 'fault',
            low: b != null && b <= 20,
            unbound: !d.binding
        };
    }

    function matchesFilter(d) {
        if (!state.filter) return true;
        var f = flags(d);
        switch (state.filter) {
            case 'online': return f.online;
            case 'offline': return !f.disabled && !f.online;
            case 'low': return f.low;
            case 'fault': return f.fault;
            case 'disabled': return f.disabled;
            case 'unbound': return f.unbound;
            default: return true;
        }
    }

    function filterDevices() {
        var kw = state.keyword.toLowerCase();
        return state.devices.filter(function (d) {
            if (!matchesFilter(d)) return false;
            if (!kw) return true;
            return String(d.device_id || '').toLowerCase().indexOf(kw) !== -1 ||
                String(d.nickname || '').toLowerCase().indexOf(kw) !== -1 ||
                String(d.role || '').toLowerCase().indexOf(kw) !== -1;
        });
    }

    function summaryText() {
        var total = state.devices.length;
        if (!total) return '0 台';
        var online = 0;
        var low = 0;
        state.devices.forEach(function (d) {
            var f = flags(d);
            if (f.online) online++;
            if (f.low) low++;
        });
        return '共 ' + total + ' 台，在线 ' + online + (low ? '，低电量 ' + low : '');
    }

    function renderEmpty(el) {
        if (!state.loaded) {
            el.innerHTML = '正在读取设备…';
            return;
        }
        if (!state.devices.length) {
            el.innerHTML = '<strong>还没有登记设备</strong>点右上角“新增设备”，填上终端的硬件 ID 就能开始接收定位。';
            return;
        }
        el.innerHTML = '<strong>没有符合条件的设备</strong>换个关键词，或者' +
            '<button type="button" class="rt-act" data-clear-filter>清空筛选</button>';
    }

    function render() {
        var list = filterDevices();
        var table = $('device-table');
        var tbody = table.querySelector('tbody');
        var empty = $('device-empty');
        $('gps-count').textContent = summaryText();
        if (!list.length) {
            table.hidden = true;
            empty.hidden = false;
            renderEmpty(empty);
            return;
        }
        empty.hidden = true;
        table.hidden = false;
        var known = state.known;
        tbody.innerHTML = list.map(function (d) {
            var bind = d.binding
                ? escapeHtml(d.binding.subject_label || '') + '<span class="sub">' + escapeHtml(subjectTypeText(d.binding.subject_type)) + '</span>'
                : '<span class="hint">未绑定</span>';
            var id = escapeHtml(d.device_id);
            var actions = '<div class="rt-acts">' +
                '<button type="button" class="rt-act" data-device-edit="' + id + '">编辑</button>' +
                '<button type="button" class="rt-act" data-device-bind="' + id + '">' + (d.binding ? '改绑' : '绑定') + '</button>' +
                (d.binding ? '<button type="button" class="rt-act" data-device-unbind="' + id + '">解绑</button>' : '') +
                '<button type="button" class="rt-act" data-device-history="' + id + '">历史</button>' +
                '<button type="button" class="rt-act is-danger" data-device-del="' + id + '">删除</button>' +
            '</div>';
            var last = d.lastUpdate || d.last_update;
            var lastText = formatTime(last);
            var isNew = known && !known[String(d.device_id)];
            return '<tr' + (isNew ? ' class="is-new"' : '') + '>' +
                '<td data-label="名称"><span class="name">' + escapeHtml(d.nickname || '未命名终端') + '</span>' +
                    (d.remark ? '<span class="sub dev-remark" title="' + escapeHtml(d.remark) + '">' + escapeHtml(d.remark) + '</span>' : '') + '</td>' +
                '<td class="mono" data-label="硬件 ID">' + id + '</td>' +
                '<td data-label="角色">' + escapeHtml(d.role && d.role !== 'default' ? d.role : '未划分') + '</td>' +
                '<td data-label="绑定对象">' + bind + '</td>' +
                '<td data-label="状态">' + statusBadges(d) + '</td>' +
                '<td data-label="最后上报">' + (lastText ? lastText + '<span class="sub">' + agoText(last) + '</span>' : '<span class="hint">从未上报</span>') + '</td>' +
                '<td class="col-actions">' + actions + '</td>' +
            '</tr>';
        }).join('');
    }

    function subjectTypeText(type) {
        return { member: '队员', unit: '单位' }[type] || type || '';
    }

    function statusBadges(d) {
        var f = flags(d);
        if (f.disabled) return '<span class="rt-state is-muted">已停用</span>';
        var out = [];
        out.push(f.online ? '<span class="rt-state is-on">在线</span>' : '<span class="rt-state">离线</span>');
        if (f.fault) {
            out.push('<span class="rt-state is-bad" title="' + escapeHtml(d.health_note || '') + '">故障</span>');
        }
        if (f.low) {
            out.push('<span class="rt-state is-warn">低电量 ' + Math.round(battery(d)) + '%</span>');
        }
        return '<div class="rt-states">' + out.join('') + '</div>';
    }

    async function loadDevices() {
        try {
            var data = await api('/rtls/api/devices');
            var list = Array.isArray(data) ? data : [];
            state.known = state.loaded ? state.devices.reduce(function (m, d) { m[String(d.device_id)] = 1; return m; }, {}) : null;
            state.devices = list;
            state.loaded = true;
            render();
        } catch (err) {
            state.loaded = true;
            render();
            toast(err.message, true);
        }
    }

    function openModal(device) {
        state.editing = device || null;
        $('device-modal-title').textContent = device ? '编辑设备' : '新增设备';
        $('dev-id').value = device ? device.device_id : '';
        $('dev-id').readOnly = !!device;
        $('dev-nick').value = device ? (device.nickname || '') : '';
        $('dev-role').value = device && device.role ? device.role : 'AED';
        $('dev-icon').value = device && String(device.icon_type) === '1' ? '1' : '0';
        $('dev-remark').value = device ? (device.remark || '') : '';
        $('dev-enabled').value = device && Number(device.is_enabled) === 0 ? '0' : '1';
        $('device-modal').hidden = false;
        setTimeout(function () { (device ? $('dev-nick') : $('dev-id')).focus(); }, 30);
    }

    function closeModal() {
        state.editing = null;
        $('device-modal').hidden = true;
    }

    async function saveDevice() {
        var deviceId = $('dev-id').value.trim();
        if (!deviceId) { toast('请填写硬件 ID', true); return; }
        var payload = {
            device_id: deviceId,
            nickname: $('dev-nick').value.trim(),
            role: $('dev-role').value,
            icon_type: Number($('dev-icon').value),
            remark: $('dev-remark').value.trim(),
            is_enabled: Number($('dev-enabled').value)
        };
        var btn = $('btn-device-save');
        btn.disabled = true;
        try {
            if (state.editing) {
                await api('/rtls/api/admin/update-device', { method: 'POST', body: payload });
                toast('设备已保存');
            } else {
                await api('/rtls/api/devices', { method: 'POST', body: payload });
                toast('设备已添加');
            }
            closeModal();
            await loadDevices();
        } catch (err) {
            toast(err.message, true);
        } finally {
            btn.disabled = false;
        }
    }

    function deviceById(deviceId) {
        return state.devices.filter(function (d) { return String(d.device_id) === String(deviceId); })[0] || null;
    }

    async function deleteDevice(deviceId) {
        var dev = deviceById(deviceId);
        if (!dev) return;
        if (!(await UI.confirm({ title: '删除设备', message: '删除设备“' + (dev.nickname || dev.device_id) + '”？删除后这台设备不再上报定位。', confirmText: '删除', danger: true }))) return;
        try {
            await api('/rtls/api/devices?device_id=' + encodeURIComponent(deviceId), { method: 'DELETE' });
            toast('设备已删除');
            await loadDevices();
        } catch (err) {
            toast(err.message, true);
        }
    }

    var bindState = { deviceId: null };

    function closeBindModal() {
        bindState.deviceId = null;
        $('bind-modal').hidden = true;
    }

    async function loadBindSubjects() {
        var type = $('bind-type').value;
        var sel = $('bind-subject');
        var custom = $('bind-custom-field');
        if (type === 'vehicle') {
            sel.innerHTML = '<option value="">车辆只需填写名称</option>';
            sel.disabled = true;
            custom.hidden = false;
            return;
        }
        sel.disabled = false;
        custom.hidden = true;
        sel.innerHTML = '<option value="">正在读取…</option>';
        try {
            var data = await api('/rtls/api/bindings/subjects?type=' + encodeURIComponent(type));
            var items = (data && data.items) || [];
            sel.innerHTML = items.length
                ? items.map(function (it) {
                    return '<option value="' + it.id + '">' + escapeHtml(it.label) + (it.meta ? ' ' + escapeHtml(it.meta) : '') + '</option>';
                }).join('')
                : '<option value="">没有可绑定的对象</option>';
        } catch (err) {
            sel.innerHTML = '<option value="">读取失败</option>';
            toast(err.message, true);
        }
    }

    function openBindModal(deviceId) {
        var dev = deviceById(deviceId);
        if (!dev) return;
        bindState.deviceId = deviceId;
        $('bind-modal-title').textContent = dev.binding ? '改绑设备' : '绑定设备';
        $('bind-device-label').textContent = (dev.nickname || dev.device_id) + '（' + dev.device_id + '）' +
            (dev.binding ? '，当前绑定：' + (dev.binding.subject_label || '') : '');
        $('bind-type').value = dev.binding && ['member', 'unit'].indexOf(dev.binding.subject_type) !== -1
            ? dev.binding.subject_type : 'member';
        $('bind-reason').value = '';
        $('bind-custom').value = '';
        $('bind-modal').hidden = false;
        loadBindSubjects();
    }

    async function saveBind() {
        if (!bindState.deviceId) return;
        var type = $('bind-type').value;
        var subjectId = parseInt($('bind-subject').value, 10);
        var customName = $('bind-custom').value.trim();
        if (type === 'vehicle' && !customName) { toast('请填写车辆名称', true); return; }
        if (type !== 'vehicle' && !subjectId) { toast('请选择绑定对象', true); return; }
        var btn = $('btn-bind-save');
        btn.disabled = true;
        try {
            await api('/rtls/api/bindings', {
                method: 'POST',
                body: {
                    device_id: bindState.deviceId,
                    subject_type: type,
                    subject_id: subjectId || null,
                    subject_label: type === 'vehicle' ? customName : undefined,
                    reason: $('bind-reason').value.trim() || undefined
                }
            });
            toast('绑定已保存');
            closeBindModal();
            await loadDevices();
        } catch (err) {
            toast(err.message, true);
        } finally {
            btn.disabled = false;
        }
    }

    async function unbindDevice(deviceId) {
        var dev = deviceById(deviceId);
        if (!dev || !dev.binding) return;
        var reason = await UI.prompt({
            title: '解除绑定',
            label: '解除原因',
            placeholder: '如：设备回收、更换使用人',
            required: true
        });
        if (!reason) return;
        try {
            await api('/rtls/api/bindings/' + encodeURIComponent(dev.binding.id) + '/release', {
                method: 'POST', body: { reason: reason }
            });
            toast('已解除绑定');
            await loadDevices();
        } catch (err) {
            toast(err.message, true);
        }
    }

    async function openHistory(deviceId) {
        var dev = deviceById(deviceId);
        $('history-modal-title').textContent = '绑定历史：' + (dev ? (dev.nickname || dev.device_id) : deviceId);
        var body = $('history-body');
        body.innerHTML = '<div class="rt-empty">正在读取…</div>';
        $('history-modal').hidden = false;
        try {
            var data = await api('/rtls/api/bindings/history?device_id=' + encodeURIComponent(deviceId) + '&limit=100');
            var rows = (data && data.history) || [];
            if (!rows.length) {
                body.innerHTML = '<div class="rt-empty is-boxed">这台设备还没有绑定过任何人或单位。</div>';
                return;
            }
            body.innerHTML = '<table class="work-table rt-table"><thead><tr>' +
                '<th>对象</th><th>类型</th><th>开始</th><th>结束</th><th>原因</th><th>状态</th>' +
                '</tr></thead><tbody>' + rows.map(function (r) {
                    var active = Number(r.is_active) === 1 && !r.valid_to;
                    return '<tr>' +
                        '<td>' + escapeHtml(r.subject_label || '') + '</td>' +
                        '<td>' + escapeHtml(subjectTypeText(r.subject_type)) + '</td>' +
                        '<td>' + (formatTime(r.valid_from || r.created_at) || '—') + '</td>' +
                        '<td>' + (formatTime(r.valid_to || r.released_at) || '—') + '</td>' +
                        '<td>' + escapeHtml(r.reason || '—') + '</td>' +
                        '<td>' + (active ? '<span class="rt-state is-on">生效中</span>' : '<span class="rt-state is-muted">已结束</span>') + '</td>' +
                    '</tr>';
                }).join('') + '</tbody></table>';
        } catch (err) {
            body.innerHTML = '<div class="rt-empty is-boxed">' + escapeHtml(err.message) + '</div>';
        }
    }

    function closeHistory() {
        $('history-modal').hidden = true;
    }

    function onMaskClick(id, close) {
        $(id).addEventListener('click', function (e) {
            if (e.target === $(id)) close();
        });
    }

    async function loadUser() {
        try {
            var data = await api('/api/session');
            if (data && data.user) $('rtls-user').textContent = data.user.username || '';
        } catch (_) {}
    }

    function bind() {
        $('btn-refresh').addEventListener('click', function () { loadDevices(); });
        $('btn-add-device').addEventListener('click', function () { openModal(null); });
        $('btn-device-cancel').addEventListener('click', closeModal);
        $('btn-device-save').addEventListener('click', saveDevice);
        onMaskClick('device-modal', closeModal);
        $('device-search').addEventListener('input', function () {
            state.keyword = this.value.trim();
            render();
        });
        $('device-filter').addEventListener('change', function () {
            state.filter = this.value;
            render();
        });
        $('device-empty').addEventListener('click', function (e) {
            if (!e.target.closest('[data-clear-filter]')) return;
            state.keyword = '';
            state.filter = '';
            $('device-search').value = '';
            $('device-filter').value = '';
            render();
        });
        $('device-table').addEventListener('click', function (e) {
            var bindBtn = e.target.closest('[data-device-bind]');
            if (bindBtn) { openBindModal(bindBtn.getAttribute('data-device-bind')); return; }
            var unbindBtn = e.target.closest('[data-device-unbind]');
            if (unbindBtn) { unbindDevice(unbindBtn.getAttribute('data-device-unbind')); return; }
            var histBtn = e.target.closest('[data-device-history]');
            if (histBtn) { openHistory(histBtn.getAttribute('data-device-history')); return; }
            var edit = e.target.closest('[data-device-edit]');
            if (edit) {
                var dev = deviceById(edit.getAttribute('data-device-edit'));
                if (dev) openModal(dev);
                return;
            }
            var del = e.target.closest('[data-device-del]');
            if (del) deleteDevice(del.getAttribute('data-device-del'));
        });
        $('btn-bind-cancel').addEventListener('click', closeBindModal);
        $('btn-bind-save').addEventListener('click', saveBind);
        $('bind-type').addEventListener('change', loadBindSubjects);
        onMaskClick('bind-modal', closeBindModal);
        $('btn-history-close').addEventListener('click', closeHistory);
        onMaskClick('history-modal', closeHistory);
    }

    function start() {
        bind();
        loadDevices();
        loadUser();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();
