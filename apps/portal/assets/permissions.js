(function () {
    'use strict';

    var csrfMeta = document.querySelector('meta[name="csrf-token"]');
    var CSRF = csrfMeta ? csrfMeta.getAttribute('content') : '';
    var page = document.querySelector('.acc-page');
    var CAN_MANAGE = page && page.getAttribute('data-can-manage') === '1';

    var state = {
        boot: null,
        roles: [],
        role: null,
        renderedId: null,
        grants: [],
        savedJson: '[]',
        expanded: {},
        keyword: '',
        manageable: {},
        grantable: { all: true, codes: {} }
    };

    var elList = document.getElementById('role-list');
    var elEditor = document.getElementById('role-editor');
    var elSearch = document.getElementById('role-search');
    var elNew = document.getElementById('role-new');

    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (ch) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
        });
    }

    function toast(message, ok) {
        if (window.Feed && typeof window.Feed.toast === 'function') {
            window.Feed.toast(message, ok ? 'success' : 'error');
            return;
        }
        window.alert(message);
    }

    function api(path, opts) {
        var options = opts || {};
        var init = { method: options.method || 'GET', credentials: 'same-origin', headers: {} };
        if (init.method !== 'GET') {
            init.headers['Content-Type'] = 'application/json';
            var body = Object.assign({}, options.body || {}, { csrf_token: CSRF });
            init.body = JSON.stringify(body);
        }
        return fetch(path, init).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (json) {
                if (!res.ok || json.success === false) {
                    throw new Error(json.message || ('请求失败（' + res.status + '）'));
                }
                return json;
            });
        });
    }

    var modal = document.getElementById('acc-modal');
    var modalTitle = document.getElementById('acc-modal-title');
    var modalBody = document.getElementById('acc-modal-body');
    var modalOk = document.getElementById('acc-modal-ok');
    var modalHandler = null;

    function openModal(title, bodyHtml, onOk, okText) {
        modalTitle.textContent = title;
        modalBody.innerHTML = bodyHtml;
        modalOk.textContent = okText || '确定';
        modalOk.disabled = false;
        modal.hidden = false;
        modalHandler = onOk;
        var first = modalBody.querySelector('input, select, textarea');
        if (first) first.focus();
    }

    function closeModal() {
        modal.hidden = true;
        modalHandler = null;
    }

    modal.addEventListener('click', function (e) {
        if (e.target === modal || e.target.hasAttribute('data-modal-cancel')) closeModal();
    });
    modalOk.addEventListener('click', function () {
        if (!modalHandler) return;
        var result = modalHandler();
        if (result && typeof result.then === 'function') {
            modalOk.disabled = true;
            result.then(function () { modalOk.disabled = false; }, function () { modalOk.disabled = false; });
        }
    });

    function fieldHtml(label, inner, forId) {
        return '<div class="acc-field"><label' + (forId ? ' for="' + forId + '"' : '') + '>' + esc(label) + '</label>' + inner + '</div>';
    }

    function editorEmpty(message) {
        return '<h2 class="work-panel-title">权限配置</h2><div class="acc-empty">' + esc(message) + '</div>';
    }

    function roleItemHtml(role) {
        var off = role.status !== 'active';
        var cls = 'acc-role' + (state.role && state.role.id === role.id ? ' active' : '') + (off ? ' off' : '');
        return '<div class="' + cls + '" data-role-id="' + role.id + '">' +
            '<div class="acc-role-name"><span>' + esc(role.name) + '</span>' +
            (off ? '<span class="acc-tag off">停用</span>' : '') + '</div>' +
            '<div class="acc-role-meta">' + role.user_count + ' 个账号，' + role.branch_count + ' 个分局，' + role.grant_count + ' 项授权</div>' +
            (role.description ? '<div class="acc-role-desc" title="' + esc(role.description) + '">' + esc(role.description) + '</div>' : '') +
            '</div>';
    }

    function renderRoles() {
        var kw = state.keyword.trim().toLowerCase();
        var list = state.roles.filter(function (r) {
            if (!kw) return true;
            return (r.name + ' ' + r.description).toLowerCase().indexOf(kw) !== -1;
        });
        var empty = state.roles.length
            ? '没有名称或说明包含“' + esc(state.keyword.trim()) + '”的角色。'
            : (CAN_MANAGE ? '还没有角色，点上方“新建角色”。' : '还没有角色。');
        elList.innerHTML = list.length ? list.map(roleItemHtml).join('') : '<div class="acc-empty">' + empty + '</div>';
    }

    function loadRoles() {
        return api('/api/access/roles').then(function (json) {
            state.roles = json.roles || [];
            renderRoles();
        });
    }

    function ensureBoot() {
        if (state.boot) return Promise.resolve(state.boot);
        return api('/api/access/bootstrap').then(function (json) {
            state.boot = json;
            state.manageable = json.manageable || state.manageable;
            state.grantable = json.grantable || state.grantable;
            return json;
        });
    }

    function moduleMap() {
        var map = {};
        ((state.boot && state.boot.catalog && state.boot.catalog.modules) || []).forEach(function (m) {
            m.ops.forEach(function (op) { map[op.code] = { module: m, op: op }; });
        });
        return map;
    }

    var CODE_MAP = null;
    function codeMap() {
        if (!CODE_MAP) CODE_MAP = moduleMap();
        return CODE_MAP;
    }

    function grantKey(branchId, siteId, agencyId, code) {
        return branchId + '|' + (siteId || 0) + '|' + (agencyId || 0) + '|' + code;
    }

    function grantIndex() {
        var idx = {};
        state.grants.forEach(function (g) {
            idx[grantKey(g.branch_id, g.site_id, g.agency_id, g.permission_code)] = true;
        });
        return idx;
    }

    function selected(branchId, siteId, agencyId, code) {
        var idx = state._idx || (state._idx = grantIndex());
        if (idx[grantKey(branchId, 0, 0, code)]) return true;
        if (siteId && idx[grantKey(branchId, siteId, 0, code)]) return true;
        if (agencyId && idx[grantKey(branchId, siteId, agencyId, code)]) return true;
        if (agencyId && idx[grantKey(branchId, 0, agencyId, code)]) return true;
        return false;
    }

    function dropGrants(branchId, siteId, agencyId, code) {
        state.grants = state.grants.filter(function (g) {
            if (Number(g.branch_id) !== Number(branchId)) return true;
            if (code && g.permission_code !== code) return true;
            if (!siteId && !agencyId) return false;
            if (agencyId) {
                return !(Number(g.site_id || 0) === Number(siteId || 0) && Number(g.agency_id) === Number(agencyId));
            }
            return !(Number(g.site_id || 0) === Number(siteId) && !Number(g.agency_id));
        });
        state._idx = null;
    }

    function pushGrant(branchId, siteId, agencyId, code) {
        state.grants.push({ branch_id: branchId, site_id: siteId || 0, agency_id: agencyId || 0, permission_code: code });
        state._idx = null;
    }

    function setCode(branchId, siteId, agencyId, code, checked) {
        siteId = Number(siteId) || 0;
        agencyId = Number(agencyId) || 0;
        if (!siteId && !agencyId) {
            dropGrants(branchId, 0, 0, code);
            if (checked) pushGrant(branchId, 0, 0, code);
            return;
        }
        if (checked) {
            if (selected(branchId, siteId, agencyId, code)) return;
            pushGrant(branchId, siteId, agencyId, code);
            return;
        }
        if (agencyId) {
            var hadBranch = selected(branchId, 0, 0, code);
            var hadSite = siteId && selected(branchId, siteId, 0, code);
            if (!hadBranch && !hadSite) { dropGrants(branchId, siteId, agencyId, code); return; }
            var branch = findBranch(branchId);
            if (hadBranch) {
                dropGrants(branchId, 0, 0, code);
                ((branch && branch.sites) || []).forEach(function (s) {
                    if (s.id !== siteId) pushGrant(branchId, s.id, 0, code);
                });
            }
            if (hadSite) dropGrants(branchId, siteId, 0, code);
            var site = findSite(branchId, siteId);
            ((site && site.agencies) || []).forEach(function (a) {
                if (a.id !== agencyId) pushGrant(branchId, siteId, a.id, code);
            });
            return;
        }
        if (selected(branchId, 0, 0, code)) {
            dropGrants(branchId, 0, 0, code);
            var parent = findBranch(branchId);
            ((parent && parent.sites) || []).forEach(function (s) {
                if (s.id !== siteId) pushGrant(branchId, s.id, 0, code);
            });
            return;
        }
        dropGrants(branchId, siteId, 0, code);
    }

    function findBranch(id) {
        if (Number(id) === 0) return { id: 0, name: '全组织（所有分局）', sites: [], agencies: [] };
        var branches = (state.boot && state.boot.org) || [];
        for (var i = 0; i < branches.length; i++) {
            if (Number(branches[i].id) === Number(id)) return branches[i];
        }
        return null;
    }

    function findSite(branchId, siteId) {
        var branch = findBranch(branchId);
        var sites = (branch && branch.sites) || [];
        for (var i = 0; i < sites.length; i++) {
            if (Number(sites[i].id) === Number(siteId)) return sites[i];
        }
        return null;
    }

    function siteOfAgency(branchId, agencyId) {
        var branch = findBranch(branchId);
        var list = (branch && branch.agencies) || [];
        for (var i = 0; i < list.length; i++) {
            if (Number(list[i].id) === Number(agencyId)) return Number(list[i].site_id) || 0;
        }
        return 0;
    }

    function codesOfModule(mod) {
        return mod.ops.map(function (op) { return op.code; });
    }

    function allCodes() {
        var out = [];
        ((state.boot && state.boot.catalog && state.boot.catalog.modules) || []).forEach(function (m) { out = out.concat(codesOfModule(m)); });
        return out;
    }

    function scopeState(branchId, siteId, agencyId, codes) {
        var on = 0;
        codes.forEach(function (code) { if (selected(branchId, siteId, agencyId, code)) on += 1; });
        if (!on) return 'none';
        return on === codes.length ? 'all' : 'partial';
    }

    function branchState(branch) {
        var codes = allCodes();
        var on = 0;
        codes.forEach(function (code) {
            var allSites = branch.sites.length > 0 && branch.sites.every(function (s) {
                return selected(branch.id, s.id, 0, code) ||
                    (s.agencies.length > 0 && s.agencies.every(function (a) {
                        return selected(branch.id, s.id, a.id, code);
                    }));
            });
            if (selected(branch.id, 0, 0, code) || allSites) on += 1;
        });
        if (!on) return 'none';
        return on === codes.length ? 'all' : 'partial';
    }

    function canPick(branchId, siteId, agencyId) {
        if (state.grantable.all) {
            return function () { return true; };
        }
        var grant = state.grantable.codes || {};
        return function (code) {
            var item = grant[code];
            if (!item) return false;
            if (item.all) return true;
            var branch = item.branches && item.branches[branchId];
            if (!branch) return false;
            if (branch.all) return true;
            var site = siteId && branch.sites && branch.sites[siteId];
            if (site) {
                if (site.all) return true;
                if (agencyId && (site.agencies || []).indexOf(agencyId) !== -1) return true;
            }
            if (agencyId && (branch.agencies || []).indexOf(agencyId) !== -1) return true;
            return false;
        };
    }

    function scopePermits(branchId, siteId, agencyId) {
        return canPick(branchId, siteId, agencyId);
    }

    function isPermitted(branchId, siteId, agencyId, code) {
        return scopePermits(branchId, siteId, agencyId)(code);
    }

    function setCheckboxState(input, st) {
        input.checked = st === 'all';
        input.indeterminate = st === 'partial';
        input.setAttribute('aria-checked', st === 'all' ? 'true' : (st === 'partial' ? 'mixed' : 'false'));
    }

    function toggleOpen(key, node) {
        state.expanded[key] = !state.expanded[key];
        renderEditor();
    }

    function toggleHtml(path, open) {
        return '<button type="button" class="acc-toggle' + (open ? ' is-open' : '') + '" data-open="' + path + '"' +
            ' aria-expanded="' + (open ? 'true' : 'false') + '" aria-label="' + (open ? '收起' : '展开') + '"></button>';
    }

    function moduleNodeHtml(branchId, siteId, agencyId, mod, path) {
        var codes = codesOfModule(mod);
        var picked = codes.filter(function (c) { return isPermitted(branchId, siteId, agencyId, c); });
        var st = picked.length ? scopeState(branchId, siteId, agencyId, picked) : 'none';
        var kw = state.keyword ? state.keyword.toLowerCase() : '';
        var modHit = kw && (mod.label + ' ' + mod.code).toLowerCase().indexOf(kw) !== -1;
        var leafHit = kw && mod.ops.some(function (op) {
            return (op.label + ' ' + op.code + ' ' + (op.desc || '')).toLowerCase().indexOf(kw) !== -1;
        });
        if (kw && (modHit || leafHit)) state.expanded[path] = true;
        var open = !!state.expanded[path];
        var scopeAttrs = ' data-scope-branch="' + branchId + '" data-scope-site="' + (siteId || 0) + '" data-scope-agency="' + (agencyId || 0) + '"';
        var kids = '<div class="acc-children acc-ops"' + (open ? '' : ' hidden') + '>' + mod.ops.map(function (op) {
            var permitted = isPermitted(branchId, siteId, agencyId, op.code);
            if (kw && !modHit && (op.label + ' ' + op.code + ' ' + (op.desc || '')).toLowerCase().indexOf(kw) === -1) return '';
            return '<label class="acc-op' + (permitted ? '' : ' is-locked') + '"' + (op.desc ? ' title="' + esc(op.desc) + '"' : '') + '>' +
                '<input type="checkbox" class="acc-check"' + scopeAttrs + ' data-code="' + esc(op.code) + '"' +
                (!permitted || !CAN_MANAGE ? ' disabled' : '') + '>' +
                '<span class="acc-name">' + esc(op.label) + '</span>' +
                '<code class="acc-code">' + esc(op.code) + '</code>' +
                '</label>';
        }).join('') + '</div>';
        var row = '<div class="acc-row module">' +
            toggleHtml(path, open) +
            '<input type="checkbox" class="acc-check"' + scopeAttrs + ' data-module="' + esc(mod.code) + '"' +
            ' aria-label="' + esc(mod.label) + ' 全部操作"' +
            (!picked.length || !CAN_MANAGE ? ' disabled' : '') + '>' +
            '<span class="acc-name" data-open="' + path + '">' + esc(mod.label) + '</span>' +
            '<span class="acc-count">' + (picked.length ? picked.length + ' 项可授予' : '无可授予的操作') + '</span>' +
            '</div>';
        return '<div class="acc-node"' + (kw && !modHit && !leafHit ? ' hidden' : '') + ' data-module-node="' + esc(mod.code) + '">' + row + kids + '</div>';
    }

    function scopeChildrenHtml(branchId, siteId, agencyId, path) {
        var mods = state.boot.catalog.modules || [];
        return mods.map(function (mod) {
            return moduleNodeHtml(branchId, siteId, agencyId, mod, path + '/' + mod.code);
        }).join('');
    }

    function scopeNodeHtml(branchId, siteId, agencyId, label, tagText, path) {
        var codes = allCodes().filter(function (c) { return isPermitted(branchId, siteId, agencyId, c); });
        var st = codes.length ? scopeState(branchId, siteId, agencyId, codes) : 'none';
        var open = state.expanded[path];
        var kids = open ? scopeChildrenHtml(branchId, siteId, agencyId, path) : '';
        return '<div class="acc-node">' +
            '<div class="acc-row scope">' +
            toggleHtml(path, open) +
            '<input type="checkbox" class="acc-check" data-scope-branch="' + branchId + '" data-scope-site="' + (siteId || 0) + '" data-scope-agency="' + (agencyId || 0) + '" data-all="1"' +
            ' aria-label="' + esc(label) + ' 全部权限"' +
            (!codes.length || !CAN_MANAGE ? ' disabled' : '') + '>' +
            '<span class="acc-name" data-open="' + path + '">' + esc(label) + '</span>' +
            '<span class="acc-tag">' + esc(tagText) + '</span>' +
            '</div>' +
            '<div class="acc-children"' + (open ? '' : ' hidden') + '>' + kids + '</div>' +
            '</div>';
    }

    function branchNodeHtml(branch) {
        var path = 'b' + branch.id;
        if (state.keyword) {
            var kw = state.keyword.toLowerCase();
            var hit = (branch.name + ' ' + branch.sites.map(function (s) { return s.name; }).join(' ') +
                ' ' + branch.agencies.map(function (a) { return a.name; }).join(' ')).toLowerCase().indexOf(kw) !== -1;
            if (hit) state.expanded[path] = true;
        }
        var open = !!state.expanded[path];
        var st = branchState(branch);
        var childHtml = '';
        if (open) {
            childHtml = branch.sites.map(function (s) {
                return scopeNodeHtml(branch.id, s.id, 0, s.name, '整站点', path + '/s' + s.id);
            }).join('') + branch.agencies.map(function (a) {
                var siteName = (findSite(branch.id, a.site_id) || {}).name;
                return scopeNodeHtml(branch.id, a.site_id, a.id,
                    a.name + (siteName ? '（' + siteName + '）' : ''), '单位', path + '/s' + (a.site_id || 0) + 'a' + a.id);
            }).join('');
            if (!childHtml) {
                childHtml = '<div class="acc-none">' + (Number(branch.id) === 0
                    ? '全组织只能整体授权，勾选上面的复选框即可。'
                    : '这个分局下还没有站点或单位，直接勾选整个分局即可。') + '</div>';
            }
        }
        return '<div class="acc-node acc-branch" data-branch-node="' + branch.id + '">' +
            '<div class="acc-row scope branch">' +
            toggleHtml(path, open) +
            '<input type="checkbox" class="acc-check" data-branch-all="' + branch.id + '"' +
            ' aria-label="' + esc(branch.name) + ' 全部权限"' + (!CAN_MANAGE ? ' disabled' : '') + '>' +
            '<span class="acc-name" data-open="' + path + '">' + esc(branch.name) + '</span>' +
            (Number(branch.id) === 0 ? '' : '<span class="acc-count">' + branch.sites.length + ' 个站点，' + branch.agencies.length + ' 个单位</span>') +
            '</div>' +
            '<div class="acc-children"' + (open ? '' : ' hidden') + '>' + childHtml + '</div>' +
            '</div>';
    }

    function renderTree(container) {
        if (!state.boot) {
            container.innerHTML = '<div class="acc-empty">权限目录还没加载完，稍等几秒或刷新页面。</div>';
            return;
        }
        var branches = state.boot.org || [];
        if (state.grantable && state.grantable.all) {
            branches = [{ id: 0, name: '全组织（所有分局）', sites: [], agencies: [] }].concat(branches);
        }
        container.innerHTML = branches.length
            ? branches.map(branchNodeHtml).join('')
            : '<div class="acc-empty">还没有分局，先到「人员与证件」里建立分局。</div>';
        branches.forEach(function (branch) {
            var branchBox = container.querySelector('[data-branch-all="' + branch.id + '"]');
            if (branchBox) setCheckboxState(branchBox, branchState(branch));
            var scopes = branch.sites.map(function (s) { return [s.id, 0]; })
                .concat(branch.agencies.map(function (a) { return [a.site_id || 0, a.id]; }));
            scopes.forEach(function (scope) {
                var siteId = scope[0];
                var agencyId = scope[1];
                var sel = '[data-scope-branch="' + branch.id + '"][data-scope-site="' + siteId + '"][data-scope-agency="' + agencyId + '"]';
                var scopeBox = container.querySelector(sel + '[data-all="1"]');
                if (scopeBox) {
                    var codes = allCodes().filter(function (c) { return isPermitted(branch.id, siteId, agencyId, c); });
                    setCheckboxState(scopeBox, codes.length ? scopeState(branch.id, siteId, agencyId, codes) : 'none');
                }
                (state.boot.catalog.modules || []).forEach(function (mod) {
                    var moduleBox = container.querySelector(sel + '[data-module="' + mod.code + '"]');
                    if (!moduleBox) return;
                    var picked = codesOfModule(mod).filter(function (c) { return isPermitted(branch.id, siteId, agencyId, c); });
                    setCheckboxState(moduleBox, picked.length ? scopeState(branch.id, siteId, agencyId, picked) : 'none');
                });
                container.querySelectorAll(sel + '[data-code]').forEach(function (box) {
                    box.checked = selected(branch.id, siteId, agencyId, box.getAttribute('data-code'));
                });
            });
        });
    }

    function counters() {
        var idx = {};
        var branches = {};
        var modules = {};
        var cmap = codeMap();
        state.grants.forEach(function (g) {
            idx[g.permission_code] = true;
            branches[g.branch_id] = true;
            var item = cmap[g.permission_code];
            if (item) modules[item.module.code] = true;
        });
        return {
            branches: Object.keys(branches).length,
            modules: Object.keys(modules).length,
            perms: Object.keys(idx).length,
            users: state.role ? state.role.user_count || 0 : 0
        };
    }

    function isDirty() {
        return JSON.stringify(normalizeGrants()) !== state.savedJson;
    }

    function normalizeGrants() {
        var idx = {};
        var out = [];
        state.grants.forEach(function (g) {
            var key = grantKey(g.branch_id, g.site_id, g.agency_id, g.permission_code);
            if (idx[key]) return;
            idx[key] = true;
            out.push({
                branch_id: Number(g.branch_id),
                site_id: Number(g.site_id) || 0,
                agency_id: Number(g.agency_id) || 0,
                permission_code: g.permission_code
            });
        });
        return out.sort(function (a, b) {
            return (a.branch_id - b.branch_id) || (a.site_id - b.site_id) || (a.agency_id - b.agency_id) || a.permission_code.localeCompare(b.permission_code);
        });
    }

    function syncForm() {
        if (!state.role) return;
        var name = document.getElementById('role-name');
        if (!name) return;
        state.role.name = name.value;
        state.role.description = (document.getElementById('role-desc') || {}).value || '';
        state.role.status = (document.getElementById('role-status') || {}).value || state.role.status;
    }

    function renderEditor() {
        if (!state.role) {
            state.renderedId = null;
            elEditor.innerHTML = editorEmpty(state.roles.length
                ? '先选一个角色，这里会显示它的授权范围。'
                : (CAN_MANAGE ? '还没有角色，点“新建角色”开始。' : '还没有角色。'));
            return;
        }
        // 只在同一角色内重渲染时回读表单，避免旧表单覆盖刚加载/新建/复制的角色
        if (state.renderedId === state.role.id) syncForm();
        state.renderedId = state.role.id;
        var role = state.role;
        var c = counters();
        var dirty = isDirty();
        var manage = CAN_MANAGE && (state.manageable[role.id] !== false);
        var lock = manage ? '' : ' disabled';
        elEditor.innerHTML =
            '<div class="work-panel-title acc-editor-title">' +
            '<span class="acc-editor-name">' + esc(role.name || '未命名角色') + '</span>' +
            (role.status === 'active' ? '' : '<span class="acc-tag off">停用</span>') +
            '<span class="acc-dirty"' + (dirty ? '' : ' hidden') + '>有未保存的修改</span>' +
            '</div>' +
            '<div class="acc-section">' +
            '<div class="acc-role-head">' +
            '<div class="acc-field grow"><label for="role-name">角色名称</label><input id="role-name" class="work-field" maxlength="64" value="' + esc(role.name) + '"' + lock + '></div>' +
            '<div class="acc-field grow"><label for="role-desc">说明</label><input id="role-desc" class="work-field" maxlength="200" value="' + esc(role.description || '') + '"' + lock + ' placeholder="选填"></div>' +
            '<div class="acc-field"><label for="role-status">状态</label><select id="role-status" class="work-field"' + lock + '>' +
            '<option value="active"' + (role.status === 'active' ? ' selected' : '') + '>启用</option>' +
            '<option value="disabled"' + (role.status === 'disabled' ? ' selected' : '') + '>停用</option></select></div>' +
            '</div>' +
            (manage ? '<div class="acc-role-actions">' +
                '<button type="button" class="work-button" data-act="save-info">保存信息</button>' +
                '<button type="button" class="work-button" data-act="duplicate">复制角色</button>' +
                '<button type="button" class="work-button" data-act="preview">按此角色预览</button>' +
                '<span class="acc-spacer"></span>' +
                '<button type="button" class="work-button acc-delete" data-act="delete">删除角色</button>' +
                '</div>' : '') +
            '</div>' +
            '<dl class="acc-stats">' +
            '<div><dt>已授权分局</dt><dd>' + c.branches + '</dd></div>' +
            '<div><dt>已授权模块</dt><dd>' + c.modules + '</dd></div>' +
            '<div><dt>已授权操作</dt><dd>' + c.perms + '</dd></div>' +
            '<div><dt>关联账号</dt><dd>' + c.users + '</dd></div>' +
            '</dl>' +
            '<div class="acc-tree-tools">' +
            '<input type="search" id="perm-search" class="work-field" aria-label="筛选授权范围" placeholder="筛选分局、单位、模块或操作" value="' + esc(state.keyword) + '">' +
            (manage ? '<button type="button" class="work-button small" data-act="expand-branch">展开分局</button>' : '') +
            (manage ? '<button type="button" class="work-button small" data-act="collapse">全部折叠</button>' : '') +
            '</div>' +
            '<div class="acc-tree" id="perm-tree"></div>' +
            '<div class="acc-savebar">' +
            (manage
                ? '<button type="button" class="work-button primary" data-act="save-grants"' + (dirty ? '' : ' disabled') + '>保存授权</button>' +
                  '<button type="button" class="work-button" data-act="reset">撤销修改</button>' +
                  '<span class="acc-dirty"' + (dirty ? '' : ' hidden') + '>未保存</span>'
                : '<span class="acc-note">你只能查看这个角色，不能修改。</span>') +
            '<span class="acc-spacer"></span>' +
            '<span class="acc-note">分局、站点、单位的授权各自保存，互不影响。</span>' +
            '</div>';
        renderTree(document.getElementById('perm-tree'));
    }

    function loadRole(roleId) {
        return ensureBoot().then(function () {
            return api('/api/access/roles/' + roleId);
        }).then(function (json) {
            state.role = json.role;
            state.renderedId = null;
            state.grants = (json.grants || []).map(function (g) {
                return {
                    branch_id: Number(g.branch_id),
                    site_id: Number(g.site_id) || siteOfAgency(Number(g.branch_id), Number(g.agency_id)),
                    agency_id: Number(g.agency_id) || 0,
                    permission_code: g.permission_code
                };
            });
            state._idx = null;
            state.savedJson = JSON.stringify(normalizeGrants());
            state.expanded = {};
            renderEditor();
            renderRoles();
            if (typeof window !== 'undefined' && window.innerWidth <= 900 && elEditor.scrollIntoView) {
                try { elEditor.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_) {}
            }
        });
    }

    elList.addEventListener('click', function (e) {
        var item = e.target.closest('[data-role-id]');
        if (!item) return;
        if (isDirty() && !window.confirm('当前授权未保存，确定切换角色吗？')) return;
        loadRole(item.getAttribute('data-role-id')).catch(function (err) { toast(err.message, false); });
    });

    elSearch.addEventListener('input', function () {
        state.keyword = elSearch.value;
        renderRoles();
    });

    if (elNew) {
        elNew.hidden = !CAN_MANAGE;
        elNew.addEventListener('click', function () {
            openModal('新建角色',
                fieldHtml('角色名称', '<input id="new-role-name" class="work-field" maxlength="64" placeholder="例如：第一分局调度员">', 'new-role-name') +
                fieldHtml('说明', '<input id="new-role-desc" class="work-field" maxlength="200" placeholder="选填">', 'new-role-desc'),
                function () {
                    var name = document.getElementById('new-role-name').value.trim();
                    if (!name) { toast('请填写角色名称', false); return; }
                    var desc = document.getElementById('new-role-desc').value.trim();
                    modalOk.disabled = true;
                    return api('/api/access/roles', { method: 'POST', body: { name: name, description: desc } })
                        .then(function (json) {
                            closeModal();
                            toast('角色已创建', true);
                            var newId = json && json.role && json.role.id;
                            return loadRoles().catch(function () {}).then(function () {
                                if (newId) return loadRole(newId);
                                var nodes = Array.prototype.slice.call(elList.querySelectorAll('[data-role-id]'));
                                var match = nodes.filter(function (n) {
                                    return n.textContent.indexOf(name) !== -1;
                                })[0] || nodes[nodes.length - 1];
                                if (match) return loadRole(match.getAttribute('data-role-id'));
                            });
                        })
                        .catch(function (err) { toast(err.message, false); })
                        .then(function () { modalOk.disabled = false; });
                });
        });
    }

    elEditor.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-act]');
        if (!btn) return;
        var act = btn.getAttribute('data-act');
        if (act === 'save-info') return saveInfo();
        if (act === 'duplicate') return duplicateRole();
        if (act === 'preview') return previewRole();
        if (act === 'delete') return deleteRole();
        if (act === 'collapse') { state.expanded = {}; renderEditor(); return; }
        if (act === 'expand-branch') {
            (state.boot.org || []).forEach(function (b) {
                state.expanded['b' + b.id] = true;
                (b.sites || []).forEach(function (s) { state.expanded['b' + b.id + '/s' + s.id] = true; });
            });
            renderEditor();
            return;
        }
        if (act === 'reset') {
            loadRole(state.role.id).catch(function (err) { toast(err.message, false); });
            return;
        }
        if (act === 'save-grants') return saveGrants();
    });

    elEditor.addEventListener('change', function (e) {
        var box = e.target;
        if (!box.classList || !box.classList.contains('acc-check')) return;
        if (!CAN_MANAGE) return;
        var branchId = parseInt(box.getAttribute('data-branch-all'), 10);
        if (branchId) {
            var branch = findBranch(branchId);
            if (!branch) return;
            var checked = box.checked;
            allCodes().forEach(function (code) {
                if (!isPermitted(branchId, 0, 0, code)) return;
                setCode(branchId, 0, 0, code, checked);
            });
            state._idx = null;
            renderEditor();
            return;
        }
        var bId = parseInt(box.getAttribute('data-scope-branch'), 10);
        var sId = parseInt(box.getAttribute('data-scope-site'), 10) || 0;
        var aId = parseInt(box.getAttribute('data-scope-agency'), 10) || 0;
        var moduleCode = box.getAttribute('data-module');
        var code = box.getAttribute('data-code');
        var mods = state.boot.catalog.modules || [];
        if (moduleCode) {
            var mod = mods.filter(function (m) { return m.code === moduleCode; })[0];
            if (!mod) return;
            mod.ops.forEach(function (op) {
                if (isPermitted(bId, sId, aId, op.code)) setCode(bId, sId, aId, op.code, box.checked);
            });
        } else if (box.getAttribute('data-all') === '1') {
            allCodes().forEach(function (c) {
                if (isPermitted(bId, sId, aId, c)) setCode(bId, sId, aId, c, box.checked);
            });
        } else if (code) {
            if (!isPermitted(bId, sId, aId, code)) return;
            setCode(bId, sId, aId, code, box.checked);
        }
        state._idx = null;
        renderEditor();
    });

    elEditor.addEventListener('click', function (e) {
        var toggle = e.target.closest('[data-open]');
        if (!toggle) return;
        var key = toggle.getAttribute('data-open');
        state.expanded[key] = !state.expanded[key];
        renderEditor();
    });

    elEditor.addEventListener('input', function (e) {
        if (e.target.id !== 'perm-search') return;
        state.keyword = e.target.value;
        var tree = document.getElementById('perm-tree');
        if (tree) {
            renderTree(tree);
            var dirty = document.querySelector('.acc-savebar [data-act="save-grants"]');
            if (dirty) dirty.disabled = !isDirty();
        }
    });

    function saveInfo() {
        var name = document.getElementById('role-name').value.trim();
        var desc = document.getElementById('role-desc').value.trim();
        var status = document.getElementById('role-status').value;
        if (!name) { toast('请填写角色名称', false); return; }
        api('/api/access/roles/' + state.role.id, { method: 'PUT', body: { name: name, description: desc, status: status } })
            .then(function (json) {
                state.role = json.role;
                toast('角色信息已保存', true);
                return loadRoles();
            })
            .then(function () { renderEditor(); })
            .catch(function (err) { toast(err.message, false); });
    }

    function saveGrants() {
        var grants = normalizeGrants();
        api('/api/access/roles/' + state.role.id + '/grants', { method: 'PUT', body: { grants: grants } })
            .then(function (json) {
                state.grants = (json.grants || []).map(function (g) {
                    return {
                        branch_id: Number(g.branch_id),
                        site_id: Number(g.site_id) || siteOfAgency(Number(g.branch_id), Number(g.agency_id)),
                        agency_id: Number(g.agency_id) || 0,
                        permission_code: g.permission_code
                    };
                });
                state.savedJson = JSON.stringify(normalizeGrants());
                toast('授权已保存并立即生效', true);
                return loadRoles();
            })
            .then(function () { renderEditor(); })
            .catch(function (err) { toast(err.message, false); });
    }

    function previewRole() {
        if (!state.role) { toast('请先选择角色', false); return; }
        syncForm();
        var grants = normalizeGrants();
        api('/api/access/preview-session', {
            method: 'POST',
            body: {
                role_id: state.role.id || 0,
                role_name: state.role.name || '',
                grants: grants,
                draft: isDirty()
            }
        }).then(function (r) {
            window.open(r.url, '_blank', 'noopener');
        }).catch(function (err) { toast(err.message, false); });
    }

    function duplicateRole() {
        openModal('复制角色', fieldHtml('新角色名称', '<input id="dup-name" class="work-field" maxlength="64" value="' + esc(state.role.name + ' 副本') + '">', 'dup-name'), function () {
            var name = document.getElementById('dup-name').value.trim();
            if (!name) { toast('请填写角色名称', false); return; }
            modalOk.disabled = true;
            return api('/api/access/roles/' + state.role.id + '/duplicate', { method: 'POST', body: { name: name } })
                .then(function (json) {
                    closeModal();
                    toast('角色已复制', true);
                    return loadRoles().catch(function () {}).then(function () {
                        if (json && json.role && json.role.id) return loadRole(json.role.id);
                    });
                })
                .catch(function (err) { toast(err.message, false); })
                .then(function () { modalOk.disabled = false; });
        });
    }

    function deleteRole() {
        if (!window.confirm('确定删除角色「' + state.role.name + '」吗？仍有账号使用时会被拒绝。')) return;
        api('/api/access/roles/' + state.role.id, { method: 'DELETE' })
            .then(function () {
                toast('角色已删除', true);
                state.role = null;
                state.grants = [];
                return loadRoles();
            })
            .then(function () { renderEditor(); })
            .catch(function (err) { toast(err.message, false); });
    }

    var elViewRoles = document.getElementById('acc-view-roles');
    var elViewMembers = document.getElementById('acc-view-members');
    var elTabRoles = document.querySelector('[data-acc-tab="roles"]');
    var elTabMembers = document.getElementById('acc-tab-members');
    var elMemberBody = document.getElementById('member-body');
    var elMemberSearch = document.getElementById('member-search');
    var elMemberFilter = document.getElementById('member-role-filter');
    var elMemberCount = document.getElementById('member-count');

    var memberState = { members: [], roles: [], canAssign: false, keyword: '', roleId: '' };

    function switchTab(name) {
        var isMembers = name === 'members';
        elViewRoles.hidden = isMembers;
        elViewMembers.hidden = !isMembers;
        elTabRoles.classList.toggle('active', !isMembers);
        elTabMembers.classList.toggle('active', isMembers);
        if (isMembers) loadMembers();
    }

    function memberChips(roles) {
        if (!roles.length) return '<span class="acc-muted">未分配</span>';
        return roles.map(function (r) {
            var until = r.expires_at ? ('，至 ' + esc(String(r.expires_at).slice(0, 10))) : '';
            var expired = r.expired ? '<span class="acc-tag off">已过期</span>' : '';
            return '<span class="acc-chip">' + esc(r.name) + until + expired + '</span>';
        }).join('');
    }

    function renderMembers() {
        var kw = memberState.keyword.trim().toLowerCase();
        var rid = memberState.roleId;
        var list = memberState.members.filter(function (m) {
            if (kw) {
                var hay = (m.name + ' ' + m.username + ' ' + m.agency).toLowerCase();
                if (hay.indexOf(kw) === -1) return false;
            }
            if (rid && !m.roles.some(function (r) { return String(r.id) === String(rid); })) return false;
            return true;
        });
        elMemberCount.textContent = '共 ' + list.length + ' 人';
        if (!list.length) {
            var none = memberState.members.length
                ? '没有符合条件的成员，换个关键词或角色再试。'
                : '还没有成员账号，先到「人员与证件」里给成员开通账号。';
            elMemberBody.innerHTML = '<tr><td class="acc-empty-cell" colspan="5">' + none + '</td></tr>';
            return;
        }
        elMemberBody.innerHTML = list.map(function (m) {
            return '<tr>' +
                '<td class="acc-member-name">' + esc(m.name) + '</td>' +
                '<td class="acc-mono" data-label="登录账号">' + esc(m.username) + '</td>' +
                '<td data-label="组织归属">' + (m.agency ? esc(m.agency) : '<span class="acc-muted">未归属</span>') + '</td>' +
                '<td data-label="权限角色"><span>' + memberChips(m.roles) + '</span></td>' +
                '<td class="acc-actions">' +
                '<button type="button" class="work-button small" data-effective="' + m.user_id + '">查看权限</button>' +
                (memberState.canAssign
                    ? '<button type="button" class="work-button small" data-member-edit="' + m.user_id + '">分配角色</button>'
                    : '<span class="acc-muted">只读</span>') +
                '</td></tr>';
        }).join('');
    }

    function renderMemberRoleFilter() {
        var opts = ['<option value="">全部角色</option>'];
        memberState.roles.forEach(function (r) {
            opts.push('<option value="' + r.id + '">' + esc(r.name) + '</option>');
        });
        elMemberFilter.innerHTML = opts.join('');
        elMemberFilter.value = memberState.roleId;
    }

    function loadMembers() {
        elMemberBody.innerHTML = '<tr><td class="acc-empty-cell" colspan="5">正在读取成员…</td></tr>';
        return api('/api/access/members').then(function (json) {
            memberState.members = json.members || [];
            memberState.roles = json.roles || [];
            memberState.canAssign = !!json.canAssign;
            renderMemberRoleFilter();
            renderMembers();
        }).catch(function (err) {
            elMemberBody.innerHTML = '<tr><td class="acc-empty-cell" colspan="5">' + esc(err.message) + '</td></tr>';
        });
    }

    function openMemberRoles(member) {
        if (!memberState.canAssign) return;
        var mine = member.roles.map(function (r) { return String(r.id); });
        var body = (memberState.roles.length
            ? '<div class="acc-field"><span class="acc-label">角色</span><div class="acc-pick">' + memberState.roles.map(function (r) {
                return '<label><input type="checkbox" value="' + r.id + '"' +
                    (mine.indexOf(String(r.id)) !== -1 ? ' checked' : '') + '><span>' + esc(r.name) +
                    (r.description ? '<small class="acc-muted">' + esc(r.description) + '</small>' : '') + '</span></label>';
              }).join('') + '</div></div>' +
              '<div class="acc-field"><label for="assign-expiry">到期时间</label>' +
              '<input type="datetime-local" id="assign-expiry" class="work-field">' +
              '<span class="work-hint">选填，对这次勾选的角色生效；留空表示长期有效。</span></div>' +
              (state.boot && state.boot.isOwner
                  ? '<div class="acc-field"><span class="acc-label">超级管理员</span>' +
                    '<label class="acc-line"><input type="checkbox" id="member-super"' + (member.is_superadmin ? ' checked' : '') + '>设为 Super Admin（仅 System Owner 可改）</label></div>'
                  : '')
            : '<div class="acc-empty">还没有可分配的角色，先在「角色」页新建一个。</div>');
        openModal('分配权限角色：' + member.name, body, function () {
            var expiry = (document.getElementById('assign-expiry') || {}).value || null;
            var assignments = [];
            Array.prototype.forEach.call(modalBody.querySelectorAll('input[type="checkbox"]'), function (cb) {
                if (cb.checked && cb.id !== 'member-super') assignments.push({ role_id: Number(cb.value), expires_at: expiry || null });
            });
            var superBox = document.getElementById('member-super');
            var superChanged = superBox && (superBox.checked !== !!member.is_superadmin);
            return api('/api/access/members/' + member.user_id + '/roles', {
                method: 'PUT', body: { assignments: assignments }
            }).then(function (json) {
                member.roles = json.roles || [];
                if (!superChanged) return null;
                return api('/api/access/users/' + member.user_id + '/superadmin', {
                    method: 'PUT', body: { enabled: superBox.checked }
                }).then(function () {
                    member.is_superadmin = superBox.checked;
                    toast('超级管理员身份已更新', true);
                });
            }).then(function () {
                renderMembers();
                toast('已保存，该账号需重新登录后生效', true);
                closeModal();
            }).catch(function (err) {
                toast(err.message, false);
            });
        }, '保存');
    }

    function openEffective(uid) {
        api('/api/access/users/' + uid + '/effective').then(function (json) {
            var e = json.effective || {};
            var roleHtml = (e.roles || []).map(function (r) {
                return '<li><span>' + esc(r.name) + '</span><span class="acc-muted">' + (r.permissions || []).length + ' 项权限</span></li>';
            }).join('') || '<li class="acc-muted">没有分配角色</li>';
            var codes = (e.permissions || []).map(function (c) {
                var def = (state.boot.catalog.permissions || {})[c] || {};
                var sc = (e.scopes || {})[c] || {};
                var scopeText = e.superadmin ? '全组织' : (sc.all ? '全组织' :
                    (Object.keys(sc.branches || {}).length + ' 个分局'));
                return '<li><span>' + esc(def.label || c) + ' <code class="acc-code">' + esc(c) + '</code></span><span class="acc-muted">' + scopeText + '</span></li>';
            }).join('') || '<li class="acc-muted">没有任何业务权限</li>';
            openModal('账号权限详情：' + (e.username || uid),
                (e.superadmin ? '<p class="work-message">这是 Super Admin 账号，自动拥有全部权限和全组织范围。</p>' : '') +
                '<h4 class="acc-list-title">角色</h4><ul class="acc-list">' + roleHtml + '</ul>' +
                '<h4 class="acc-list-title">有效权限</h4><ul class="acc-list">' + codes + '</ul>',
                function () { closeModal(); }, '关闭');
        }).catch(function (err) { toast(err.message, false); });
    }

    if (elTabRoles) elTabRoles.addEventListener('click', function () { switchTab('roles'); });
    if (elTabMembers) elTabMembers.addEventListener('click', function () { switchTab('members'); });
    if (elMemberSearch) {
        elMemberSearch.addEventListener('input', function () {
            memberState.keyword = elMemberSearch.value;
            renderMembers();
        });
    }
    if (elMemberFilter) {
        elMemberFilter.addEventListener('change', function () {
            memberState.roleId = elMemberFilter.value;
            renderMembers();
        });
    }
    if (elMemberBody) {
        elMemberBody.addEventListener('click', function (e) {
            var eff = e.target.closest('[data-effective]');
            if (eff) {
                openEffective(Number(eff.getAttribute('data-effective')));
                return;
            }
            var btn = e.target.closest('[data-member-edit]');
            if (!btn) return;
            var uid = Number(btn.getAttribute('data-member-edit'));
            var member = memberState.members.filter(function (m) { return m.user_id === uid; })[0];
            if (member) openMemberRoles(member);
        });
    }

    api('/api/access/bootstrap').then(function (json) {
        if (!json.catalog || !Array.isArray(json.catalog.modules) || !json.catalog.modules.length) {
            elEditor.innerHTML = editorEmpty('权限目录是空的。刷新页面试试；还是空的话，需要重启服务。');
            return;
        }
        state.boot = json;
        state.roles = json.roles || [];
        state.manageable = json.manageable || {};
        state.grantable = json.grantable || { all: true, codes: {} };
        renderRoles();
        if (!CAN_MANAGE && elNew) elNew.hidden = true;
        if (elTabMembers && !json.canViewMembers) elTabMembers.hidden = true;
        renderEditor();
    }).catch(function (err) {
        elEditor.innerHTML = editorEmpty(err.message || '读取失败，刷新页面再试。');
    });
})();
