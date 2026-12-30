(function () {
    'use strict';

    var state = {
        page: 1,
        size: 20,
        total: 0,
        items: [],
        org: { branches: [], sites: [], agencies: [], can_global: false },
        orgLoaded: false,
        editingId: null,
        editingRow: null,
        testParserId: null
    };

    var STATUS_LABELS = { draft: '草稿', active: '已发布', disabled: '已停用' };
    var SCHEMA_PLACEHOLDER = '{\n  "root": "object",\n  "required": ["timestamp"],\n  "fields": {\n    "timestamp": { "type": "datetime", "required": true },\n    "data.temp": { "type": "number", "min": -100, "max": 200 }\n  }\n}';
    var MAPPING_PLACEHOLDER = '{\n  "time": { "source": "timestamp", "type": "datetime", "time_format": "auto" },\n  "fields": [\n    { "metric": "temperature", "source": "data.temp", "type": "number", "required": true, "unit": "C", "unit_from": "F" }\n  ]\n}';
    var SERIAL_SCHEMA_PLACEHOLDER = '{\n  "payload_format": "binary",\n  "frame": { "mode": "delimiter", "delimiter_hex": "0d0a", "max_frame_bytes": 4096 },\n  "checksum": { "type": "sum8", "offset": 4, "length": 1 },\n  "fields": {\n    "temp": { "type": "number", "offset": 0, "length": 2, "endian": "big", "signed": true, "number_format": "int", "scale": 0.1 }\n  }\n}';
    var NMEA_SCHEMA_PLACEHOLDER = '{\n  "sentence_types": ["GGA", "RMC", "GSA", "GSV"]\n}';
    var SERIAL_MAPPING_PLACEHOLDER = '{\n  "fields": [\n    { "metric": "temperature", "source": "temp", "type": "number", "required": true, "unit": "C" }\n  ]\n}';

    // 自动字段识别辅助：仅根据示例 JSON 的字段名/值类型给出建议（不推断坐标体系/业务语义/单位真实性），
    // 必须由管理员确认后手动“保存草稿 → 试解析 → 发布”，系统不会自动发布模板。
    var SUGGEST_METRICS = {
        lat: ['latitude', 'deg'], latitude: ['latitude', 'deg'], lat_deg: ['latitude', 'deg'],
        lng: ['longitude', 'deg'], lon: ['longitude', 'deg'], long: ['longitude', 'deg'], longitude: ['longitude', 'deg'], lng_deg: ['longitude', 'deg'],
        alt: ['altitude', 'm'], altitude: ['altitude', 'm'], elevation: ['altitude', 'm'],
        speed: ['speed', 'm/s'], gps_speed: ['speed', 'm/s'], heading: ['heading', 'deg'], course: ['heading', 'deg'],
        accuracy: ['accuracy', 'm'], hdop: ['hdop', ''], pdop: ['pdop', ''], vdop: ['vdop', ''], sats: ['satellite_count', 'count'], satellites: ['satellite_count', 'count'],
        temp: ['temperature', 'C'], temperature: ['temperature', 'C'], temp_c: ['temperature', 'C'],
        rh: ['humidity', '%'], hum: ['humidity', '%'], humidity: ['humidity', '%'], relative_humidity: ['humidity', '%'],
        pressure: ['pressure', 'hPa'], air_pressure: ['pressure', 'hPa'], press: ['pressure', 'hPa'],
        wbgt: ['wbgt', 'C'], natural_wet_bulb_temperature: ['natural_wet_bulb_temperature', 'C'], black_globe_temperature: ['black_globe_temperature', 'C'],
        dry_bulb_temperature: ['dry_bulb_temperature', 'C'], heat_stress_level: ['heat_stress_level', ''], sensor_status: ['sensor_status', ''],
        wind_speed: ['wind_speed', 'm/s'], wind_direction: ['wind_direction', 'deg'], rainfall: ['rainfall', 'mm'], illumination: ['illumination', 'lx'], air_quality: ['air_quality', ''],
        battery: ['battery_level', '%'], battery_level: ['battery_level', '%'], battery_voltage: ['battery_voltage', 'V'],
        fault_code: ['fault_code', ''], device_status: ['device_status', ''], alarm_status: ['alarm_status', '']
    };
    var TIME_FIELD_NAMES = ['ts', 'time', 'timestamp', 'datetime', 'date', 'gps_time', 'utc', 'utc_time', 'measurement_timestamp', 'measure_at'];
    var MEASUREMENT_TS_NAMES = ['measurement_timestamp', 'measure_at', 'measure_time', 'sample_time'];

    function $(id) { return document.getElementById(id); }

    function esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function toast(message, isError) {
        if (window.Feed && window.Feed.toast) {
            window.Feed.toast(message, { type: isError ? 'error' : 'success' });
        } else {
            console[isError ? 'error' : 'log'](message);
        }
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
            var err = new Error((data && data.message) || ('请求失败（' + res.status + '）'));
            err.status = res.status;
            throw err;
        }
        return data;
    }

    function fmt(value) {
        if (!value) return '—';
        var d = new Date(value);
        if (isNaN(d.getTime())) return String(value);
        function p(n) { return String(n).padStart(2, '0'); }
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
            ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function statusTag(status) {
        var cls = status === 'active' ? 'ok' : (status === 'disabled' ? 'warn' : 'muted');
        return '<span class="dev-tag ' + cls + '">' + esc(STATUS_LABELS[status] || status || '—') + '</span>';
    }

    function orgText(p) {
        if (!Number(p.branch_id)) return '全局';
        var parts = ['分局 #' + p.branch_id];
        if (p.branch_name) parts[0] += ' ' + p.branch_name;
        if (Number(p.site_id)) parts.push('站点 #' + p.site_id + (p.site_name ? ' ' + p.site_name : ''));
        if (Number(p.agency_id)) parts.push('单位 #' + p.agency_id + (p.agency_name ? ' ' + p.agency_name : ''));
        return parts.join(' / ');
    }

    function closeModal(id) {
        var el = $(id);
        if (el) el.hidden = true;
    }

    function openModal(id) {
        var el = $(id);
        if (el) el.hidden = false;
    }

    async function confirmAction(opts) {
        if (window.UI && window.UI.confirm) return window.UI.confirm(opts);
        return window.confirm((opts.title || '请确认') + '\n' + (opts.message || ''));
    }

    /* ---------------- 列表 ---------------- */
    function setEmpty(text, showRetry) {
        $('parser-empty-text').textContent = text;
        $('parser-retry').hidden = !showRetry;
    }

    async function loadParsers() {
        var empty = $('parser-empty');
        var table = $('parser-table');
        empty.hidden = false;
        setEmpty('正在读取解析模板…', false);
        var params = new URLSearchParams({ page: String(state.page), size: String(state.size) });
        var key = $('parser-key-filter').value.trim();
        if (key) params.set('parser_key', key);
        var status = $('parser-status-filter').value;
        if (status) params.set('status', status);
        try {
            var res = await api('/device/api/parsers?' + params.toString());
            state.items = (res.data && res.data.items) || [];
            state.total = (res.data && res.data.total) || 0;
            renderTable();
        } catch (err) {
            state.items = [];
            state.total = 0;
            $('parser-count').textContent = '0 个版本';
            $('parser-pager').hidden = true;
            table.hidden = true;
            empty.hidden = false;
            setEmpty(err.message || '读取解析模板失败', true);
        }
    }

    function renderTable() {
        var tbody = $('parser-table').querySelector('tbody');
        var empty = $('parser-empty');
        var table = $('parser-table');
        $('parser-count').textContent = state.total + ' 个版本';
        if (!state.items.length) {
            table.hidden = true;
            empty.hidden = false;
            setEmpty('没有符合条件的解析模板。', false);
        } else {
            empty.hidden = true;
            table.hidden = false;
            tbody.innerHTML = state.items.map(function (p) {
                var actions = '<button type="button" class="work-button small" data-act="parser-preview" data-id="' + esc(p.id) + '">试解析</button>';
                if (p.status === 'draft') {
                    actions += '<button type="button" class="work-button small" data-act="parser-edit" data-id="' + esc(p.id) + '">编辑</button>';
                }
                actions += '<button type="button" class="work-button small" data-act="parser-version" data-id="' + esc(p.id) + '">新版本</button>';
                if (p.status !== 'active') {
                    actions += '<button type="button" class="work-button small" data-act="parser-publish" data-id="' + esc(p.id) + '">发布</button>';
                }
                if (p.status === 'active') {
                    actions += '<button type="button" class="work-button small" data-act="parser-disable" data-id="' + esc(p.id) + '">停用</button>';
                }
                actions += '<button type="button" class="work-button small danger" data-act="parser-delete" data-id="' + esc(p.id) + '">删除</button>';
                return '<tr>' +
                    '<td><span class="dev-code">' + esc(p.parser_key) + '</span></td>' +
                    '<td>v' + esc(p.version) + '</td>' +
                    '<td>' + esc(p.name || '—') + (p.format === 'serial' ? ' <span class="dev-tag muted">串口</span>' : (p.format === 'nmea' ? ' <span class="dev-tag muted">NMEA</span>' : '')) + '</td>' +
                    '<td>' + esc(orgText(p)) + '</td>' +
                    '<td>' + statusTag(p.status) + '</td>' +
                    '<td>' + fmt(p.updated_at || p.created_at) + '</td>' +
                    '<td><div class="dev-actions">' + actions + '</div></td></tr>';
            }).join('');
        }
        renderPager();
    }

    function renderPager() {
        var pager = $('parser-pager');
        var pages = Math.max(Math.ceil(state.total / state.size), 1);
        pager.hidden = state.total <= state.size;
        $('parser-page-info').textContent = '第 ' + state.page + ' / ' + pages + ' 页';
        $('btn-parser-prev').disabled = state.page <= 1;
        $('btn-parser-next').disabled = state.page >= pages;
    }

    /* ---------------- 组织选项 ---------------- */
    async function loadOrgOptions() {
        if (state.orgLoaded) return;
        try {
            var res = await api('/device/api/parsers/org-options');
            state.org = res.data || { branches: [], sites: [], agencies: [], can_global: false };
            state.orgLoaded = true;
        } catch (_) {
            state.org = { branches: [], sites: [], agencies: [], can_global: false };
        }
        fillBranch();
    }

    function fillBranch(selected) {
        var el = $('parser-branch');
        var html = '';
        if (state.org.can_global) html += '<option value="0">全局（仅系统级）</option>';
        else html += '<option value="">请选择分局</option>';
        (state.org.branches || []).forEach(function (b) {
            html += '<option value="' + esc(b.id) + '">' + esc(b.name) + '</option>';
        });
        el.innerHTML = html;
        if (selected != null) el.value = String(selected);
        else if (state.org.can_global) el.value = '0';
        filterSites(el.value, null);
    }

    function filterSites(branchId, selectedSite) {
        var list = branchId && Number(branchId) > 0
            ? (state.org.sites || []).filter(function (s) { return String(s.branch_id) === String(branchId); })
            : [];
        var html = '<option value="0">不限站点</option>' + list.map(function (s) {
            return '<option value="' + esc(s.id) + '">' + esc(s.name) + '</option>';
        }).join('');
        $('parser-site').innerHTML = html;
        $('parser-site').value = selectedSite != null ? String(selectedSite) : '0';
        $('parser-site').disabled = !branchId || Number(branchId) === 0;
        filterAgencies($('parser-site').value, null);
    }

    function filterAgencies(siteId, selectedAgency) {
        var list = siteId && Number(siteId) > 0
            ? (state.org.agencies || []).filter(function (a) { return String(a.site_id) === String(siteId); })
            : [];
        var html = '<option value="0">不限单位</option>' + list.map(function (a) {
            return '<option value="' + esc(a.id) + '">' + esc(a.name) + '</option>';
        }).join('');
        $('parser-agency').innerHTML = html;
        $('parser-agency').value = selectedAgency != null ? String(selectedAgency) : '0';
        $('parser-agency').disabled = !siteId || Number(siteId) === 0;
    }

    /* ---------------- 新增/编辑 ---------------- */
    function applyFormatPlaceholders(format) {
        var serial = format === 'serial';
        var nmea = format === 'nmea';
        $('parser-schema').placeholder = nmea ? NMEA_SCHEMA_PLACEHOLDER : (serial ? SERIAL_SCHEMA_PLACEHOLDER : SCHEMA_PLACEHOLDER);
        $('parser-mapping').placeholder = nmea ? '{}' : (serial ? SERIAL_MAPPING_PLACEHOLDER : MAPPING_PLACEHOLDER);
        var box = $('parser-autodetect-box');
        if (box) box.hidden = format !== 'json';
    }

    /* ---------------- 自动字段识别辅助（只给建议，不自动发布） ---------------- */
    function detectJsonFields(sample) {
        var fields = [];
        var seen = {};
        var nodeCount = 0;
        function valueType(v) {
            if (v === null) return 'any';
            if (Array.isArray(v)) return 'array';
            if (typeof v === 'object') return 'object';
            if (typeof v === 'boolean') return 'boolean';
            if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
            if (typeof v === 'string') {
                if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?/.test(v) || /^\d{10,13}$/.test(v)) return 'datetime';
                return 'string';
            }
            return 'any';
        }
        function leafName(path) {
            var parts = String(path).split('.');
            return parts[parts.length - 1].replace(/\[\]$/g, '');
        }
        function suggest(path, value) {
            var name = leafName(path).toLowerCase();
            var out = { metric: '', unit: '', timeSource: false, measurementTime: false, type: valueType(value) };
            if (TIME_FIELD_NAMES.indexOf(name) !== -1) out.timeSource = true;
            if (MEASUREMENT_TS_NAMES.indexOf(name) !== -1) out.measurementTime = true;
            var hit = SUGGEST_METRICS[name];
            if (!hit) {
                // 常见后缀单位提示（仅建议，需管理员确认）
                var m = name.match(/^(.*)_(c|f|k|pct|percent|hpa|kpa|mm|m|ms|kmh|deg)$/);
                if (m && SUGGEST_METRICS[m[1]]) {
                    hit = SUGGEST_METRICS[m[1]].slice();
                    out.unit = ({ c: 'C', f: 'F', k: 'K', pct: '%', percent: '%', hpa: 'hPa', kpa: 'kPa', mm: 'mm', m: 'm', ms: 'm/s', kmh: 'km/h', deg: 'deg' })[m[2]] || hit[1];
                }
            }
            if (hit) {
                out.metric = hit[0];
                if (!out.unit) out.unit = hit[1] || '';
            }
            return out;
        }
        function walk(node, path, depth) {
            if (nodeCount > 2000 || depth > 8) return;
            nodeCount += 1;
            if (Array.isArray(node)) {
                if (!node.length) return;
                // 数组：仅展开第一项与基本数组类型提示（[] 通配由服务端解析器展开）
                var arrPath = path ? (path + '.[]') : '[]';
                var first = node[0];
                if (first !== null && typeof first === 'object') {
                    walk(first, arrPath, depth + 1);
                } else if (path) {
                    pushLeaf(flattenArrayPath(path), first);
                }
                return;
            }
            if (node !== null && typeof node === 'object') {
                Object.keys(node).forEach(function (k) {
                    var childPath = path ? (path + '.' + k) : k;
                    var v = node[k];
                    if (v !== null && typeof v === 'object') walk(v, childPath, depth + 1);
                    else pushLeaf(childPath, v);
                });
                return;
            }
        }
        function flattenArrayPath(p) {
            return p;
        }
        function pushLeaf(path, value) {
            if (!path || seen[path]) return;
            seen[path] = true;
            var s = suggest(path, value);
            var sample = value === null ? '' : (typeof value === 'object' ? JSON.stringify(value) : String(value));
            fields.push({
                path: path,
                type: s.type,
                sample: sample.slice(0, 80),
                metric: s.metric,
                unit: s.unit,
                timeSource: s.timeSource,
                measurementTime: s.measurementTime,
                include: !!(s.metric || s.timeSource)
            });
        }
        walk(sample, '', 0);
        return fields;
    }

    function renderDetectResult(fields) {
        if (!fields.length) {
            $('parser-autodetect-result').innerHTML = '';
            return;
        }
        var rows = fields.map(function (f, idx) {
            var typeOpts = ['string', 'number', 'integer', 'boolean', 'datetime', 'any'].map(function (t) {
                return '<option value="' + t + '"' + (t === f.type ? ' selected' : '') + '>' + t + '</option>';
            }).join('');
            return '<tr data-detect-row="' + idx + '">' +
                '<td><input type="checkbox" class="pd-include"' + (f.include ? ' checked' : '') + '></td>' +
                '<td><span class="dev-code">' + esc(f.path) + '</span>' + (f.timeSource ? ' <span class="dev-tag muted">时间字段</span>' : '') + (f.measurementTime ? ' <span class="dev-tag muted">测量时间</span>' : '') + '</td>' +
                '<td><select class="work-field pd-type">' + typeOpts + '</select></td>' +
                '<td class="pd-sample">' + esc(f.sample) + '</td>' +
                '<td><input class="work-field pd-metric" list="parser-metric-list" value="' + esc(f.metric) + '" placeholder="如 temperature"></td>' +
                '<td><input class="work-field pd-unit" value="' + esc(f.unit) + '" placeholder="单位"></td>' +
                '</tr>';
        }).join('');
        $('parser-autodetect-result').innerHTML =
            '<div class="work-table-wrap"><table class="work-table dev-table parser-suggest-table">' +
            '<thead><tr><th>采用</th><th>字段路径</th><th>类型</th><th>示例值</th><th>建议标准指标（可修改）</th><th>建议单位（需确认）</th></tr></thead>' +
            '<tbody>' + rows + '</tbody></table></div>' +
            '<datalist id="parser-metric-list">' + Object.keys(SUGGEST_METRICS).map(function (k) {
                return '<option value="' + esc(SUGGEST_METRICS[k][0]) + '"></option>';
            }).join('') + '</datalist>' +
            '<div class="dev-inline"><button type="button" class="work-button" id="btn-parser-autodetect-apply">应用为草稿内容（不发布）</button>' +
            '<span class="dev-note-inline">应用后仅填充 schema/mapping，仍需您核对单位/时间格式并“保存草稿”；发布前请先在模板列表执行“试解析”。</span></div>';
        state.detectFields = fields;
    }

    function runAutoDetect() {
        var msg = $('parser-autodetect-msg');
        msg.className = 'dev-form-msg';
        var raw = $('parser-autodetect-raw').value.trim();
        if (!raw) { msg.className = 'dev-form-msg err'; msg.textContent = '请粘贴一段设备原始 JSON'; return; }
        var parsed;
        try { parsed = JSON.parse(raw); } catch (_) {
            msg.className = 'dev-form-msg err';
            msg.textContent = '粘贴内容不是合法 JSON';
            return;
        }
        var fields = detectJsonFields(parsed);
        renderDetectResult(fields);
        msg.textContent = fields.length ? ('已提取 ' + fields.length + ' 个字段（仅建议，尚未保存或发布）') : '未提取到可映射字段';
    }

    function applyAutoDetect() {
        var root = $('parser-autodetect-result');
        if (!state.detectFields || !state.detectFields.length) { toast('请先提取字段', true); return; }
        var schemaFields = {};
        var mappingFields = [];
        var timeMapping = null;
        var taken = {};
        Array.prototype.forEach.call(root.querySelectorAll('tr[data-detect-row]'), function (tr) {
            var idx = Number(tr.getAttribute('data-detect-row'));
            var f = state.detectFields[idx];
            var include = tr.querySelector('.pd-include').checked;
            if (!include) return;
            var type = tr.querySelector('.pd-type').value;
            var metric = tr.querySelector('.pd-metric').value.trim();
            var unit = tr.querySelector('.pd-unit').value.trim();
            schemaFields[f.path] = { type: type };
            if (f.timeSource && metric === '' && !timeMapping) {
                timeMapping = { source: f.path, type: 'datetime', time_format: 'auto' };
                return;
            }
            if (f.measurementTime && metric === '') metric = 'measurement_timestamp';
            if (!metric) return;
            var key = f.path + '|' + metric;
            if (taken[key]) return;
            taken[key] = true;
            var item = { metric: metric, source: f.path, type: type === 'integer' ? 'integer' : (type === 'datetime' ? 'datetime' : type) };
            if (unit) item.unit = unit;
            mappingFields.push(item);
        });
        if (!Object.keys(schemaFields).length) { toast('请至少勾选一个字段', true); return; }
        var schema = { root: 'object', fields: schemaFields };
        var mapping = { fields: mappingFields };
        if (timeMapping) mapping.time = timeMapping;
        $('parser-schema').value = JSON.stringify(schema, null, 2);
        $('parser-mapping').value = JSON.stringify(mapping, null, 2);
        var msg = $('parser-autodetect-msg');
        msg.className = 'dev-form-msg ok';
        msg.textContent = '已填入 schema_json / mapping_json 草稿；系统不会自动发布，请确认单位/时间格式后保存草稿并试解析。';
    }

    function resetForm() {
        $('parser-key').value = '';
        $('parser-key').readOnly = false;
        $('parser-name').value = '';
        $('parser-desc').value = '';
        $('parser-format').value = 'json';
        $('parser-schema').value = '';
        $('parser-mapping').value = '';
        applyFormatPlaceholders('json');
        $('parser-form-msg').textContent = '';
        $('parser-form-msg').className = 'dev-form-msg';
        state.detectFields = [];
        if ($('parser-autodetect-raw')) $('parser-autodetect-raw').value = '';
        if ($('parser-autodetect-msg')) { $('parser-autodetect-msg').textContent = ''; $('parser-autodetect-msg').className = 'dev-form-msg'; }
        if ($('parser-autodetect-result')) $('parser-autodetect-result').innerHTML = '';
        fillBranch(state.org.can_global ? 0 : '');
    }

    async function openCreate() {
        await loadOrgOptions();
        state.editingId = null;
        state.editingRow = null;
        resetForm();
        $('parser-edit-title').textContent = '新建解析模板（草稿 v1）';
        openModal('parser-edit-modal');
    }

    async function openEdit(id) {
        try {
            var res = await api('/device/api/parsers/' + encodeURIComponent(id));
            var d = res.data || {};
            if (d.status !== 'draft') return toast('只有草稿版本可以编辑，请新建版本', true);
            await loadOrgOptions();
            state.editingId = d.id;
            state.editingRow = d;
            $('parser-edit-title').textContent = '编辑解析模板 ' + d.parser_key + ' v' + d.version;
            $('parser-key').value = d.parser_key;
            $('parser-key').readOnly = true;
            $('parser-name').value = d.name || '';
            $('parser-desc').value = d.description || '';
            $('parser-format').value = ['serial', 'nmea'].indexOf(d.format) !== -1 ? d.format : 'json';
            applyFormatPlaceholders($('parser-format').value);
            $('parser-schema').value = JSON.stringify(d.schema_json || {}, null, 2);
            $('parser-mapping').value = JSON.stringify(d.mapping_json || {}, null, 2);
            $('parser-form-msg').textContent = '';
            $('parser-form-msg').className = 'dev-form-msg';
            fillBranch(d.branch_id != null ? d.branch_id : 0);
            if (Number(d.branch_id) > 0) {
                filterSites(d.branch_id, d.site_id || 0);
                if (Number(d.site_id) > 0) filterAgencies(d.site_id, d.agency_id || 0);
            }
            openModal('parser-edit-modal');
        } catch (err) { toast(err.message, true); }
    }

    function parseJsonText(id, label) {
        var text = $(id).value.trim();
        if (!text) throw new Error(label + ' 不能为空');
        try { return JSON.parse(text); } catch (_) { throw new Error(label + ' 不是合法 JSON'); }
    }

    async function saveParser(e) {
        e.preventDefault();
        var msg = $('parser-form-msg');
        msg.className = 'dev-form-msg';
        msg.textContent = '保存中…';
        var schema;
        var mapping;
        try {
            schema = parseJsonText('parser-schema', 'schema_json');
            mapping = parseJsonText('parser-mapping', 'mapping_json');
        } catch (err) {
            msg.className = 'dev-form-msg err';
            msg.textContent = err.message;
            return;
        }
        var payload = {
            parser_key: $('parser-key').value.trim(),
            name: $('parser-name').value.trim(),
            description: $('parser-desc').value.trim(),
            format: $('parser-format').value,
            branch_id: Number($('parser-branch').value) || 0,
            site_id: Number($('parser-site').value) || 0,
            agency_id: Number($('parser-agency').value) || 0,
            schema_json: schema,
            mapping_json: mapping
        };
        try {
            if (state.editingId) {
                await api('/device/api/parsers/' + encodeURIComponent(state.editingId), { method: 'PUT', body: payload });
            } else {
                await api('/device/api/parsers', { method: 'POST', body: payload });
            }
            closeModal('parser-edit-modal');
            toast('解析模板草稿已保存');
            await loadParsers();
        } catch (err) {
            msg.className = 'dev-form-msg err';
            msg.textContent = err.message || '保存失败';
        }
    }

    /* ---------------- 生命周期操作 ---------------- */
    async function createVersion(id) {
        var ok = await confirmAction({
            title: '新建版本',
            message: '将复制当前版本内容生成新草稿版本；原版本与设备绑定保持不变。',
            confirmText: '新建版本'
        });
        if (!ok) return;
        try {
            var res = await api('/device/api/parsers/' + encodeURIComponent(id) + '/versions', { method: 'POST', body: {} });
            toast('已创建 v' + (res.data && res.data.version) + ' 草稿');
            await loadParsers();
        } catch (err) { toast(err.message, true); }
    }

    async function publishParser(id) {
        var ok = await confirmAction({
            title: '发布解析模板',
            message: '发布后该版本不可原地修改，可被设备绑定。',
            confirmText: '发布'
        });
        if (!ok) return;
        try {
            await api('/device/api/parsers/' + encodeURIComponent(id) + '/publish', { method: 'POST', body: {} });
            toast('模板版本已发布');
            await loadParsers();
        } catch (err) { toast(err.message, true); }
    }

    async function disableParser(id) {
        var ok = await confirmAction({
            title: '停用解析模板',
            message: '停用后已绑定该版本的设备将无法继续解析新数据；历史数据与审计保留。',
            danger: true, confirmText: '停用'
        });
        if (!ok) return;
        try {
            await api('/device/api/parsers/' + encodeURIComponent(id) + '/disable', { method: 'POST', body: {} });
            toast('模板版本已停用');
            await loadParsers();
        } catch (err) { toast(err.message, true); }
    }

    async function deleteParser(id) {
        var ok = await confirmAction({
            title: '删除模板版本',
            message: '仅未被设备绑定且无历史数据的模板可删除；其他情况请使用停用。',
            danger: true, confirmText: '删除'
        });
        if (!ok) return;
        try {
            await api('/device/api/parsers/' + encodeURIComponent(id), { method: 'DELETE' });
            toast('模板版本已删除');
            await loadParsers();
        } catch (err) { toast(err.message, true); }
    }

    /* ---------------- 试解析 ---------------- */
    function openTest(id) {
        state.testParserId = id;
        var item = (state.items || []).filter(function (x) { return Number(x.id) === Number(id); })[0] || null;
        state.testParserFormat = item && ['serial', 'nmea'].indexOf(item.format) !== -1 ? item.format : 'json';
        var serial = state.testParserFormat === 'serial';
        var nmea = state.testParserFormat === 'nmea';
        $('parser-test-title').textContent = serial ? '串口帧试解析' : (nmea ? 'NMEA 试解析' : '试解析');
        $('parser-test-label').textContent = serial ? '待解析串口帧（十六进制或文本）' : (nmea ? '待解析 NMEA 0183 语句' : '待解析 JSON 消息');
        $('parser-test-raw').value = '';
        $('parser-test-raw').placeholder = serial
            ? 'AA 55 00 64 6E 或 0A 0F'
            : (nmea ? '$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*47'
                : '{\n  "timestamp": "2026-12-19T10:20:30",\n  "data": { "temp": 77 }\n}');
        $('parser-test-encoding-wrap').hidden = !serial;
        $('parser-test-encoding').value = 'auto';
        $('parser-test-msg').textContent = '';
        $('parser-test-msg').className = 'dev-form-msg';
        $('parser-test-result').innerHTML = '';
        openModal('parser-test-modal');
    }

    function renderTestResult(data) {
        if (!data.ok) {
            var msg = (data.error && data.error.message) || '解析失败';
            var code = data.error && data.error.code ? ' [' + data.error.code + ']' : '';
            return '<p class="dev-form-msg err">' + esc(msg + code) + '</p>';
        }
        var rows = (data.points || []).map(function (pt) {
            return '<tr><td>' + esc(pt.metric_code) + '</td><td>' + esc(pt.value_text == null ? '—' : pt.value_text) +
                '</td><td>' + esc(pt.unit || '—') + '</td></tr>';
        }).join('');
        return '<p class="dev-form-msg ok">解析成功：' + esc((data.points || []).length) + ' 个指标；捕获时间 ' +
            esc(data.captured_at || '—') + '（' + (data.captured_at_source === 'device' ? '设备时间'
                : (data.captured_at_source === 'client' ? '客户端测量时间' : '接收时间')) + '）</p>' +
            '<div class="work-table-wrap"><table class="work-table dev-table"><thead><tr><th>指标编码</th><th>值</th><th>单位</th></tr></thead><tbody>' +
            rows + '</tbody></table></div>';
    }

    async function runTest() {
        if (!state.testParserId) return;
        var msg = $('parser-test-msg');
        msg.className = 'dev-form-msg';
        msg.textContent = '解析中…';
        $('parser-test-result').innerHTML = '';
        var raw = $('parser-test-raw').value;
        if (!raw.trim()) {
            msg.className = 'dev-form-msg err';
            msg.textContent = state.testParserFormat === 'serial' ? '请输入待解析串口帧'
                : (state.testParserFormat === 'nmea' ? '请输入待解析 NMEA 语句' : '请输入待解析 JSON');
            return;
        }
        try {
            var body = { raw: raw };
            if (state.testParserFormat === 'serial') body.raw_encoding = $('parser-test-encoding').value;
            var res = await api('/device/api/parsers/' + encodeURIComponent(state.testParserId) + '/preview', {
                method: 'POST', body: body
            });
            msg.textContent = '';
            $('parser-test-result').innerHTML = renderTestResult(res.data || {});
        } catch (err) {
            msg.className = 'dev-form-msg err';
            msg.textContent = err.message || '试解析失败';
        }
    }

    /* ---------------- 事件 ---------------- */
    document.addEventListener('click', function (e) {
        var close = e.target.closest('[data-close]');
        if (close) { closeModal(close.getAttribute('data-close')); return; }
        var btn = e.target.closest('[data-act]');
        if (!btn) return;
        var act = btn.getAttribute('data-act');
        var id = btn.getAttribute('data-id');
        if (act === 'parser-edit') openEdit(id);
        else if (act === 'parser-preview') openTest(id);
        else if (act === 'parser-version') createVersion(id);
        else if (act === 'parser-publish') publishParser(id);
        else if (act === 'parser-disable') disableParser(id);
        else if (act === 'parser-delete') deleteParser(id);
    });

    $('btn-parser-add').addEventListener('click', openCreate);
    $('btn-parser-refresh').addEventListener('click', function () { state.page = 1; loadParsers(); });
    $('parser-retry').addEventListener('click', loadParsers);
    $('btn-parser-prev').addEventListener('click', function () { if (state.page > 1) { state.page -= 1; loadParsers(); } });
    $('btn-parser-next').addEventListener('click', function () { state.page += 1; loadParsers(); });
    $('parser-status-filter').addEventListener('change', function () { state.page = 1; loadParsers(); });
    var timer = null;
    $('parser-key-filter').addEventListener('input', function () {
        clearTimeout(timer);
        timer = setTimeout(function () { state.page = 1; loadParsers(); }, 250);
    });
    $('parser-form').addEventListener('submit', saveParser);
    $('parser-format').addEventListener('change', function () { applyFormatPlaceholders(this.value); });
    $('btn-parser-autodetect').addEventListener('click', runAutoDetect);
    $('parser-autodetect-result').addEventListener('click', function (e) {
        if (e.target.closest('#btn-parser-autodetect-apply')) applyAutoDetect();
    });
    $('btn-parser-test-run').addEventListener('click', runTest);
    $('parser-branch').addEventListener('change', function () { filterSites(this.value, 0); });
    $('parser-site').addEventListener('change', function () { filterAgencies(this.value, 0); });

    loadOrgOptions();
    loadParsers();
})();
