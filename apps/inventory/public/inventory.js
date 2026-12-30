(function () {
    'use strict';

    var $ = function (sel, root) { return (root || document).querySelector(sel); };
    var state = {
        tree: [],
        perms: {},
        me: null,
        selected: null,
        detail: null,
        movements: [],
        movementsError: '',
        loading: false,
        treeQuery: '',
        detailQuery: '',
        detailKind: 'stock'
    };

    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
    function normalizeQuery(v) {
        return String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, ' ');
    }
    function can(action) {
        if (action === 'view') return !!state.perms.view;
        return !!state.perms[action];
    }
    function toast(msg, type) {
        if (window.Feed) { window.Feed.toast(msg, { type: type || 'success' }); return; }
        if (type === 'error') window.alert(msg); else console.log(msg);
    }
    function toastErr(e) { toast((e && e.message) || '操作失败', 'error'); }

    function confirmDialog(message, title, danger) {
        if (window.Feed && typeof window.Feed.confirm === 'function') {
            return window.Feed.confirm({ title: title || '确认', message: message, danger: !!danger, confirmText: danger ? '删除' : '确定' });
        }
        return Promise.resolve(window.confirm(message));
    }

    async function api(path, opts) {
        var o = opts || {};
        var init = { credentials: 'same-origin', headers: {} };
        if (o.body !== undefined) {
            init.method = o.method || 'POST';
            init.headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(o.body);
        } else if (o.method) {
            init.method = o.method;
        }
        var res = await fetch('/inventory/api' + path, init);
        var data = null;
        try { data = await res.json(); } catch (_) { data = null; }
        if (!res.ok || !data || data.success === false) {
            var err = new Error((data && data.message) || ('请求失败（' + res.status + '）'));
            throw err;
        }
        return data;
    }

    var TYPE_LABEL = { branch: '分局', site: '站点', agency: '单位', member: '成员', kit: '装备包' };
    var STATUS_LABEL = { normal: '正常', damaged: '损坏', repair: '维修' };
    var STATUS_CLS = { normal: 'ok', damaged: 'off', repair: 'warn' };
    var EXPIRY_LABEL = { ok: '正常', warn: '即将到期', critical: '临近到期', expired: '已过期', none: '无有效期' };
    var EXPIRY_CLS = { ok: 'ok', warn: 'warn', critical: 'warn', expired: 'off', none: 'gray' };
    var MOVEMENT_LABEL = { consume: '消耗', return: '返还', adjust: '调整', move: '移动' };
    var MOVEMENT_CLS = { consume: 'off', return: 'ok', adjust: 'blue', move: 'warn' };
    var SOURCE_LABEL = {
        form: '表单',
        stock_create: '新增耗材',
        stock_edit: '编辑耗材',
        move: '归属移动'
    };

    function flattenTree(tree, typeHint) {
        var out = [];
        function walk(nodes, type) {
            (nodes || []).forEach(function (n) {
                if (!n || n.id == null) return;
                out.push({ node: n, type: type, id: Number(n.id), name: String(n.name || '') });
                if (type === 'branch' || type === 'site' || type === 'agency') {
                    walk(n.sites, 'site');
                    walk(n.units, 'agency');
                    walk(n.members, 'member');
                }
                walk(n.kits, 'kit');
            });
        }
        walk(tree, typeHint || 'branch');
        return out;
    }

    function matchTreeNode(item, query) {
        var q = normalizeQuery(query);
        if (!q) return true;
        return normalizeQuery((TYPE_LABEL[item.type] || item.type) + ' ' + item.name).indexOf(q) !== -1;
    }

    function filterTreeItems(tree, query) {
        return flattenTree(tree).filter(function (item) { return matchTreeNode(item, query); });
    }

    function movementKindLabel(kind) {
        return MOVEMENT_LABEL[kind] || kind || '变更';
    }

    function movementQtyText(item) {
        if (!item || item.kind === 'move') return '—';
        var before = num(item.before_qty);
        var after = num(item.after_qty);
        var delta = after - before;
        if (!delta) return '0';
        return (delta > 0 ? '+' : '') + delta;
    }

    function movementTime(value) {
        var d = new Date(value);
        if (!value || isNaN(d.getTime())) return String(value || '—');
        function p(n) { return String(n).padStart(2, '0'); }
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
            p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function holderKey(type, id) { return type + ':' + id; }

    function treeRow(type, id, name, node, depth, showKind) {
        var key = holderKey(type, id);
        var active = state.selected && holderKey(state.selected.type, state.selected.id) === key;
        var total = num(node.stock_count) + num(node.asset_count);
        var short = num(node.stat_short);
        var kind = showKind || type === 'kit' ? '<span class="tree-kind">' + esc(TYPE_LABEL[type] || type) + '</span>' : '';
        return '<a class="tree-row tree-' + type + (active ? ' active' : '') + '" href="#' + key + '" data-holder="' + key + '"' +
            ' style="--depth:' + (depth || 0) + '"' + (active ? ' aria-current="page"' : '') +
            ' title="' + esc(name) + '，共 ' + total + ' 项' + (short ? '，欠配 ' + short + ' 项' : '') + '">' +
            '<span class="tree-name">' + esc(name) + '</span>' + kind +
            (short ? '<span class="tree-short">缺 ' + short + '</span>' : '') +
            '<span class="tree-count">' + total + '</span>' +
            '</a>';
    }

    function kitRows(kits, depth) {
        return (kits || []).map(function (k) {
            return '<div class="tree-children">' + treeRow('kit', k.id, k.name, k, depth) + '</div>';
        }).join('');
    }

    function renderTree() {
        var host = $('#inv-tree');
        if (!host) return;
        if (!state.tree.length) {
            host.innerHTML = '<p class="inv-tree-empty">还没有任何分局，先在成员管理里建好组织架构。</p>';
            return;
        }
        var query = normalizeQuery(state.treeQuery);
        if (query) {
            var hits = filterTreeItems(state.tree, query);
            if (!hits.length) {
                host.innerHTML = '<p class="inv-tree-empty">没有找到“' + esc(state.treeQuery.trim()) + '”，换个关键字试试。</p>';
                return;
            }
            host.innerHTML = '<p class="inv-tree-result" role="status">找到 ' + hits.length + ' 个归属</p>' +
                hits.map(function (hit) {
                    return '<div class="tree-node is-search-hit">' + treeRow(hit.type, hit.id, hit.name, hit.node, 0, true) + '</div>';
                }).join('');
            return;
        }
        host.innerHTML = state.tree.map(function (b) {
            var memberRow = function (m, depth) {
                return '<div class="tree-children">' + treeRow('member', m.id, m.name, m, depth) + kitRows(m.kits, depth + 1) + '</div>';
            };
            var sites = (b.sites || []).map(function (s) {
                var units = (s.units || []).map(function (u) {
                    var members = (u.members || []).map(function (m) { return memberRow(m, 3); }).join('');
                    return '<div class="tree-children">' + treeRow('agency', u.id, u.name, u, 2) + members + kitRows(u.kits, 3) + '</div>';
                }).join('');
                var members = (s.members || []).map(function (m) { return memberRow(m, 2); }).join('');
                return '<div class="tree-children">' + treeRow('site', s.id, s.name, s, 1) + units + members + kitRows(s.kits, 2) + '</div>';
            }).join('');
            var directMembers = (b.members || []).map(function (m) { return memberRow(m, 1); }).join('');
            return '<div class="tree-node">' + treeRow('branch', b.id, b.name, b, 0) +
                sites + directMembers + kitRows(b.kits, 1) + '</div>';
        }).join('');
    }

    var EMPTY_TEXT = {
        stock: ['还没有耗材，点右上角“添加耗材”。', '这里还没有耗材。'],
        asset: ['还没有固定装备，点右上角“添加装备”。', '这里还没有固定装备。'],
        kit: ['还没有装备包，点右上角“添加装备包”。', '这里还没有装备包。']
    };

    function emptyShelf(kind) {
        return '<p class="inv-empty">' + EMPTY_TEXT[kind][can(kind) ? 0 : 1] + '</p>';
    }

    function expiryCell(s) {
        if (!s.expiry_date) return '<span class="muted">不限</span>';
        var lv = (s.expiry && s.expiry.level) || 'none';
        var days = s.expiry && s.expiry.days;
        var date = '<span class="inv-date">' + esc(s.expiry_date) + '</span>';
        if (lv === 'ok' || lv === 'none' || days == null) return date;
        var text = lv === 'expired' ? '过期 ' + Math.abs(days) + ' 天' : (days === 0 ? '今天到期' : '还剩 ' + days + ' 天');
        return date + ' <span class="tag ' + (EXPIRY_CLS[lv] || 'gray') + '" title="' + esc(EXPIRY_LABEL[lv] || '') + '">' + text + '</span>';
    }

    function stockTable(rows) {
        if (!rows.length) return emptyShelf('stock');
        return '<div class="work-table-wrap inv-scroll"><table class="work-table inv-table inv-stock-table"><thead><tr>' +
            '<th>名称</th><th class="num">应备</th><th class="num">实备</th><th class="col-unit">单位</th><th class="col-expiry">有效期</th><th>备注</th><th class="col-actions">操作</th>' +
            '</tr></thead><tbody>' + rows.map(function (s) {
                var search = [s.name, s.unit, s.note, '耗材'].join(' ');
                var short = num(s.actual_qty) < num(s.required_qty);
                return '<tr data-inv-item data-item-kind="stock" data-search="' + esc(search) + '">' +
                    '<td data-label="名称" class="inv-name">' + esc(s.name) + '</td>' +
                    '<td data-label="应备" class="num">' + num(s.required_qty) + '</td>' +
                    '<td data-label="实备" class="num' + (short ? ' is-short' : '') + '"' + (short ? ' title="欠配 ' + (num(s.required_qty) - num(s.actual_qty)) + '"' : '') + '>' + num(s.actual_qty) + '</td>' +
                    '<td data-label="单位" class="muted">' + esc(s.unit) + '</td>' +
                    '<td data-label="有效期">' + expiryCell(s) + '</td>' +
                    '<td data-label="备注" class="muted">' + esc(s.note || '—') + '</td>' +
                    '<td data-label="操作" class="col-actions">' + rowActions('stock', s.id) + '</td>' +
                    '</tr>';
            }).join('') + '</tbody></table></div>';
    }

    function assetTable(rows) {
        if (!rows.length) return emptyShelf('asset');
        return '<div class="work-table-wrap inv-scroll"><table class="work-table inv-table inv-asset-table"><thead><tr>' +
            '<th>名称</th><th class="col-serial">序列号</th><th class="col-status">状态</th><th>备注</th><th class="col-actions">操作</th>' +
            '</tr></thead><tbody>' + rows.map(function (a) {
                var search = [a.name, a.serial_no, a.note, '固定装备'].join(' ');
                return '<tr data-inv-item data-item-kind="asset" data-search="' + esc(search) + '">' +
                    '<td data-label="名称" class="inv-name">' + esc(a.name) + '</td>' +
                    '<td data-label="序列号" class="mono">' + esc(a.serial_no || '—') + '</td>' +
                    '<td data-label="状态"><span class="tag ' + (STATUS_CLS[a.status] || 'gray') + '">' + esc(STATUS_LABEL[a.status] || a.status) + '</span></td>' +
                    '<td data-label="备注" class="muted">' + esc(a.note || '—') + '</td>' +
                    '<td data-label="操作" class="col-actions">' + rowActions('asset', a.id) + '</td>' +
                    '</tr>';
            }).join('') + '</tbody></table></div>';
    }

    function actButton(act, id, label, extra) {
        return '<button type="button" class="work-button link small' + (extra ? ' ' + extra : '') + '" data-act="' + act + '" data-id="' + id + '">' + label + '</button>';
    }

    function rowActions(kind, id) {
        var canEdit = kind === 'stock' ? can('stockAdjust') : can(kind);
        var canDelete = can(kind);
        var movable = can('move');
        if (!canEdit && !canDelete && !movable) return '<span class="muted">—</span>';
        return (canEdit ? actButton('edit-' + kind, id, '编辑') : '') +
            (movable ? actButton('move-' + kind, id, '移动') : '') +
            (canDelete ? actButton('del-' + kind, id, '删除', 'inv-del') : '');
    }

    function kitCards(kits) {
        if (!kits.length) return emptyShelf('kit');
        return '<div class="kit-grid">' + kits.map(function (k) {
            var stats = state.treeStats && state.treeStats[holderKey('kit', k.id)];
            var meta = [stats ? '共 ' + stats.items + ' 项' : '', stats && stats.short ? '欠配 ' + stats.short : '', k.note ? esc(k.note) : '']
                .filter(Boolean).join('，');
            var html = '<button type="button" class="work-button small" data-act="enter-kit" data-id="' + k.id + '">打开</button>';
            if (can('kit')) html += actButton('edit-kit', k.id, '编辑');
            if (can('move')) html += actButton('move-kit', k.id, '移动');
            if (can('kit')) html += actButton('del-kit', k.id, '删除', 'inv-del');
            return '<div class="kit-card" data-inv-item data-item-kind="kit" data-search="' +
                esc([k.name, k.code, k.note, '装备包'].join(' ')) + '">' +
                '<div class="kit-top"><strong class="kit-name">' + esc(k.name) + '</strong>' +
                '<span class="kit-code">' + esc(k.code || '无编号') + '</span></div>' +
                '<div class="kit-meta">' + (meta || '空包') + '</div>' +
                '<div class="kit-actions">' + html + '</div>' +
                '</div>';
        }).join('') + '</div>';
    }

    function movementTable(rows) {
        if (state.movementsError) {
            return '<p class="inv-inline-error">流水没读出来：' + esc(state.movementsError) + '。刷新页面再试一次。</p>';
        }
        if (!rows.length) return '<p class="inv-empty">这个归属还没有出入库记录，耗材数量有变动时会记在这里。</p>';
        return '<div class="work-table-wrap inv-scroll"><table class="work-table inv-table inv-movement-table"><thead><tr>' +
            '<th>时间</th><th>类型</th><th>物资</th><th class="num">变动</th><th>数量变化</th><th>来源 / 原因</th>' +
            '</tr></thead><tbody>' + rows.map(function (m) {
                var qty = movementQtyText(m);
                var source = SOURCE_LABEL[m.source_type] || m.source_type || '—';
                var detail = m.reason || source;
                return '<tr data-inv-move>' +
                    '<td data-label="时间" class="mono">' + esc(movementTime(m.created_at)) + '</td>' +
                    '<td data-label="类型"><span class="tag ' + (MOVEMENT_CLS[m.kind] || 'gray') + '">' +
                    esc(movementKindLabel(m.kind)) + '</span></td>' +
                    '<td data-label="物资" class="inv-name">' + esc(m.name || '—') + '</td>' +
                    '<td data-label="变动" class="num ' + (qty.indexOf('+') === 0 ? 'is-add' : (qty.indexOf('-') === 0 ? 'is-remove' : '')) + '">' + esc(qty) + '</td>' +
                    '<td data-label="数量变化" class="mono">' + num(m.before_qty) + ' → ' + num(m.after_qty) + ' ' + esc(m.unit || '') + '</td>' +
                    '<td data-label="来源 / 原因" class="muted">' + esc(detail) + '</td>' +
                    '</tr>';
            }).join('') + '</tbody></table></div>';
    }

    function applyDetailFilter() {
        var host = $('#inv-detail');
        if (!host) return;
        var kind = state.detailKind;
        var query = normalizeQuery(state.detailQuery);
        var shown = 0;

        host.querySelectorAll('[data-kind-filter]').forEach(function (button) {
            var active = button.dataset.kindFilter === kind;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', String(active));
        });
        host.querySelectorAll('[data-inv-tools]').forEach(function (tool) {
            tool.hidden = tool.dataset.invTools === 'search'
                ? kind === 'movements'
                : kind !== 'all' && tool.dataset.invTools !== kind;
        });

        host.querySelectorAll('[data-inv-item]').forEach(function (item) {
            var matchesKind = kind === 'all' || item.dataset.itemKind === kind;
            var matchesQuery = !query || normalizeQuery(item.dataset.search || '').includes(query);
            item.hidden = !(matchesKind && matchesQuery);
            if (!item.hidden) shown += 1;
        });
        host.querySelectorAll('[data-cat-group]').forEach(function (group) {
            group.hidden = Boolean(query) && !group.querySelector('[data-inv-item]:not([hidden])');
        });
        host.querySelectorAll('[data-shelf]').forEach(function (shelf) {
            var visible = kind === 'all' || shelf.dataset.shelf === kind;
            if (visible && query && shelf.dataset.shelf !== 'movements') {
                visible = Boolean(shelf.querySelector('[data-inv-item]:not([hidden])'));
            }
            shelf.hidden = !visible;
        });
        $('#inv-filter-status').textContent = query && kind !== 'movements' ? '找到 ' + shown + ' 项' : '';
        var empty = $('#inv-filter-empty');
        empty.hidden = !query || shown > 0 || kind === 'movements';
        if (!empty.hidden) empty.textContent = '没有和“' + state.detailQuery.trim() + '”匹配的物资，试试名称、序列号或备注里的字。';
    }

    var collapsed = {};
    function catKey(kind, id) { return kind + ':' + (id ? id : 'none'); }

    function categoryGroups(kind, items) {
        var cats = (state.detail && state.detail.categories || []).filter(function (c) { return c.kind === kind; });
        var out = cats.map(function (c) {
            return { cat: c, items: items.filter(function (i) { return Number(i.category_id) === Number(c.id); }) };
        });
        var rest = items.filter(function (i) {
            return !i.category_id || !cats.some(function (c) { return Number(c.id) === Number(i.category_id); });
        });
        out.push({ cat: null, items: rest });
        return out.filter(function (g) { return g.cat || g.items.length; });
    }

    function catHeader(kind, group, canManage, off) {
        var name = group.cat ? esc(group.cat.name) : '未分类';
        var del = group.cat && canManage
            ? '<button type="button" class="work-button link small inv-del" data-act="del-category" data-kind="' + kind + '" data-id="' + group.cat.id + '">删除分类</button>'
            : '';
        return '<div class="inv-cat-hd">' +
            '<button type="button" class="inv-cat-toggle" data-act="cat-toggle" data-kind="' + kind + '" data-id="' + (group.cat ? group.cat.id : '') + '" aria-expanded="' + String(!off) + '">' +
            '<span class="inv-caret" aria-hidden="true"></span><strong>' + name + '</strong><span class="muted">' + group.items.length + ' 项</span></button>' +
            del + '</div>';
    }

    function grouped(kind, items, renderGroup, canManage) {
        var groups = categoryGroups(kind, items);
        if (!groups.length || (groups.length === 1 && !groups[0].cat)) return renderGroup(items);
        return groups.map(function (g) {
            var off = !!collapsed[catKey(kind, g.cat && g.cat.id)];
            var body = g.items.length ? renderGroup(g.items) : '<p class="inv-cat-empty">这个分类下还没有物品。</p>';
            return '<div class="inv-cat' + (off ? ' is-collapsed' : '') + '" data-cat-group>' + catHeader(kind, g, canManage, off) + (off ? '' : body) + '</div>';
        }).join('');
    }

    function computeStats() {
        var key = state.selected ? holderKey(state.selected.type, state.selected.id) : '';
        var agg = state.treeStats && state.treeStats[key];
        if (agg) return agg;
        var d = state.detail || {};
        var stock = d.stock || [];
        var assets = d.assets || [];
        var exp = state.expiry || { expiredDays: 30 };
        var lim = Number(exp.expiredDays) || 0;
        var near = stock.filter(function (s) {
            return s.expiry && (s.expiry.level === 'warn' || s.expiry.level === 'critical');
        }).length;
        var expired = stock.filter(function (s) {
            if (!s.expiry || s.expiry.level !== 'expired') return false;
            return lim <= 0 || Math.abs(Number(s.expiry.days) || 0) <= lim;
        }).length;
        var short = stock.filter(function (s) { return num(s.actual_qty) < num(s.required_qty); }).length;
        return {
            normal: assets.filter(function (a) { return a.status === 'normal'; }).length,
            repair: assets.filter(function (a) { return a.status === 'repair'; }).length,
            near: near,
            expired: expired,
            short: short
        };
    }

    function inventorySummary() {
        var c = computeStats();
        var items = [
            ['正常装备', c.normal, ''],
            ['维修', c.repair, 'warn'],
            ['欠配', c.short, 'warn'],
            ['临期', c.near, 'warn'],
            ['过期', c.expired, 'danger']
        ];
        return '<ul class="inv-stats" aria-label="物资概况">' + items.map(function (it) {
            var n = num(it[1]);
            return '<li class="inv-stat' + (n > 0 && it[2] ? ' is-' + it[2] : '') + '"><span>' + it[0] + '</span><b>' + n + '</b></li>';
        }).join('') + '</ul>';
    }

    function renderDetail() {
        var host = $('#inv-detail');
        if (!host) return;
        var data = state.detail;
        var current = $('#inv-side-current');
        if (current) current.textContent = data ? data.holder.name : '';
        if (!data) { host.innerHTML = '<p class="inv-empty inv-empty-page">在左侧选一个分局、站点或成员，查看它的物资。</p>'; return; }

        var holder = data.holder;
        var isKit = holder.type === 'kit';
        var sections = [
            { kind: 'stock', label: '耗材', add: '添加耗材', rows: data.stock || [], render: stockTable },
            { kind: 'asset', label: '固定装备', add: '添加装备', rows: data.assets || [], render: assetTable }
        ];
        if (!isKit) sections.push({ kind: 'kit', label: '装备包', add: '添加装备包', rows: data.kits || [], render: kitCards });
        var tabs = sections.concat([{ kind: 'movements', label: '出入库流水', rows: state.movements }, { kind: 'all', label: '全部' }]);
        var title = '<header class="inv-head"><h1 class="inv-title">' + esc(holder.name) + '</h1>' +
            '<span class="work-badge inv-type">' + esc(TYPE_LABEL[holder.type] || holder.type) + '</span>' +
            (isKit && holder.code ? '<span class="inv-code">' + esc(holder.code) + '</span>' : '') + '</header>';
        var nav = '<nav class="inv-kind-tabs" aria-label="库存分类">' + tabs.map(function (tab) {
            var count = tab.rows && tab.kind !== 'movements' ? '<span class="inv-tab-count">' + tab.rows.length + '</span>' : '';
            return '<button type="button" data-kind-filter="' + tab.kind + '">' + tab.label + count + '</button>';
        }).join('') + '</nav>';
        var search = '<div class="inv-detail-tools" data-inv-tools="search">' +
            '<span id="inv-filter-status" role="status"></span>' +
            '<input id="inv-item-search" class="work-field" type="search" autocomplete="off" value="' + esc(state.detailQuery) + '" aria-label="搜索物资" placeholder="搜索名称、序列号、备注">' +
            '</div>';
        var shelves = sections.map(function (section) {
            var editable = can(section.kind);
            var controls = editable ? '<div class="inv-toolbar" data-inv-tools="' + section.kind + '">' +
                '<button type="button" class="work-button small" data-act="add-category" data-kind="' + section.kind + '">新建分类</button>' +
                '<button type="button" class="work-button small primary" data-act="add-' + section.kind + '">' + section.add + '</button></div>' : '';
            return '<section class="work-panel inv-card" data-shelf="' + section.kind + '">' +
                '<header class="work-panel-title inv-shelf-head"><h2>' + section.label + '</h2>' + controls + '</header>' +
                '<div class="inv-card-body">' + grouped(section.kind, section.rows, section.render, editable) + '</div></section>';
        }).join('');
        host.innerHTML = title + inventorySummary() + '<div class="inv-list-controls">' + nav + search + '</div>' + shelves +
            '<p id="inv-filter-empty" class="inv-empty inv-filter-empty" hidden></p>' +
            '<section class="work-panel inv-card inv-movement-card" data-shelf="movements">' +
            '<header class="work-panel-title inv-shelf-head"><h2>出入库流水</h2><span class="inv-shelf-note">最近 30 条</span></header>' +
            '<div class="inv-card-body">' + movementTable(state.movements) + '</div></section>';
        applyDetailFilter();
    }

    function openModal(title, body, foot) {
        var old = $('#inv-modal');
        if (old) { if (old.close) old.close(); else old.remove(); }
        var mask = document.createElement('div');
        mask.id = 'inv-modal';
        mask.className = 'work-modal inv-modal';
        mask.innerHTML = '<div class="work-modal-box" role="dialog" aria-modal="true" aria-labelledby="inv-modal-title">' +
            '<h3 class="work-modal-title" id="inv-modal-title">' + esc(title) + '</h3>' + body +
            '<div class="work-modal-foot modal-actions">' + foot + '</div></div>';
        document.body.appendChild(mask);
        function onKey(e) { if (e.key === 'Escape') mask.close(); }
        mask.close = function () {
            document.removeEventListener('keydown', onKey);
            mask.remove();
        };
        document.addEventListener('keydown', onKey);
        mask.addEventListener('click', function (e) {
            if (e.target === mask || e.target.closest('[data-modal-cancel]')) mask.close();
        });
        return mask;
    }

    function cancelButton() {
        return '<button type="button" class="work-button" data-modal-cancel>取消</button>';
    }

    function modal(title, fields, onSubmit) {
        var mask = openModal(title,
            '<form id="inv-modal-form" class="work-modal-body inv-form">' + fields + '</form>',
            cancelButton() + '<button type="submit" form="inv-modal-form" class="work-button primary">保存</button>');
        var form = $('#inv-modal-form', mask);
        form.addEventListener('submit', async function (e) {
            e.preventDefault();
            var data = {};
            Array.prototype.forEach.call(form.elements, function (el) {
                if (!el.name) return;
                data[el.name] = el.value;
            });
            var btn = $('button[type="submit"]', mask);
            btn.disabled = true;
            try {
                await onSubmit(data);
                mask.close();
            } catch (err) {
                toastErr(err);
                btn.disabled = false;
            }
        });
        var first = form.querySelector('input, select, textarea');
        if (first) first.focus();
    }

    function field(label, name, opts) {
        var o = opts || {};
        var value = o.value == null ? '' : o.value;
        var input;
        var inputId = 'inv-field-' + name;
        if (o.type === 'select') {
            input = '<select class="work-field" id="' + inputId + '" name="' + name + '">' + o.options.map(function (op) {
                return '<option value="' + esc(op.value) + '"' + (String(op.value) === String(value) ? ' selected' : '') + '>' + esc(op.label) + '</option>';
            }).join('') + '</select>';
        } else {
            input = '<input class="work-field" id="' + inputId + '" name="' + name + '" type="' + (o.type || 'text') + '" value="' + esc(value) + '"' +
                (o.type === 'number' ? ' min="0" step="1" inputmode="numeric"' : '') +
                (o.placeholder ? ' placeholder="' + esc(o.placeholder) + '"' : '') + '>';
        }
        return '<div class="inv-field"><label for="' + inputId + '">' + esc(label) + '</label>' + input + '</div>';
    }

    function categoryField(kind, selected, cats) {
        return '<div class="inv-field"><label for="inv-field-category_id">分类</label>' +
            '<select class="work-field" id="inv-field-category_id" name="category_id">' + (cats || categoryOptions(kind, selected)) + '</select></div>';
    }

    function categoryOptions(kind, selected) {
        var cats = (state.detail && state.detail.categories || []).filter(function (c) { return c.kind === kind; });
        var html = '<option value="">未分类</option>';
        cats.forEach(function (c) {
            html += '<option value="' + c.id + '"' + (Number(selected) === Number(c.id) ? ' selected' : '') + '>' + esc(c.name) + '</option>';
        });
        return html;
    }

    function stockForm(s, cats) {
        s = s || {};
        return field('名称', 'name', { value: s.name || '', placeholder: '如 医用绷带' }) +
            categoryField('stock', s.category_id, cats) +
            '<div class="field-row">' +
            field('单位', 'unit', { value: s.unit || '个' }) +
            field('有效期', 'expiry_date', { type: 'date', value: s.expiry_date || '' }) +
            '</div>' +
            '<div class="field-row">' +
            field('应备数量', 'required_qty', { type: 'number', value: s.required_qty == null ? '' : s.required_qty }) +
            field('实备数量', 'actual_qty', { type: 'number', value: s.actual_qty == null ? '' : s.actual_qty }) +
            '</div>' +
            field('备注', 'note', { value: s.note || '' });
    }

    function assetForm(a, cats) {
        a = a || {};
        return field('名称', 'name', { value: a.name || '', placeholder: '如 对讲机' }) +
            categoryField('asset', a.category_id, cats) +
            '<div class="field-row">' +
            field('序列号', 'serial_no', { value: a.serial_no || '' }) +
            field('状态', 'status', {
                type: 'select',
                value: a.status || 'normal',
                options: [
                    { value: 'normal', label: '正常' },
                    { value: 'damaged', label: '损坏' },
                    { value: 'repair', label: '维修' }
                ]
            }) +
            '</div>' +
            field('备注', 'note', { value: a.note || '' });
    }

    function kitForm(k, cats) {
        k = k || {};
        return field('名称', 'name', { value: k.name || '', placeholder: '如 急救包 A' }) +
            categoryField('kit', k.category_id, cats) +
            field('编号', 'code', { value: k.code || '', placeholder: '可不填' }) +
            field('备注', 'note', { value: k.note || '' });
    }

    function holderOptions(list) {
        return list.map(function (h) { return '<option value="' + h.id + '">' + esc(h.label) + '</option>'; }).join('') ||
            '<option value="">这一类下面没有可选的归属</option>';
    }

    async function moveDialog(kind, id) {
        var types = kind === 'kit'
            ? [{ value: 'branch', label: '分局' }, { value: 'site', label: '站点' }, { value: 'agency', label: '单位' }, { value: 'member', label: '成员' }]
            : [{ value: 'branch', label: '分局' }, { value: 'site', label: '站点' }, { value: 'agency', label: '单位' }, { value: 'member', label: '成员' }, { value: 'kit', label: '装备包' }];
        var item = kind === 'stock' ? findStock(id) : (kind === 'asset' ? findAsset(id) : findKit(id));
        var options = await api('/holders?type=' + types[0].value);
        var mask = openModal(item ? '移动“' + item.name + '”' : '移动到其他归属',
            '<div class="work-modal-body inv-form">' +
            '<div class="inv-field"><label for="move-type">归属类型</label><select class="work-field" id="move-type">' +
            types.map(function (t) { return '<option value="' + t.value + '">' + t.label + '</option>'; }).join('') +
            '</select></div>' +
            '<div class="inv-field"><label for="move-target">移到</label><select class="work-field" id="move-target">' +
            holderOptions(options.holders) + '</select></div></div>',
            cancelButton() + '<button type="button" class="work-button primary" id="move-ok">移动</button>');
        var typeSel = $('#move-type', mask);
        var targetSel = $('#move-target', mask);
        typeSel.addEventListener('change', async function () {
            try {
                var r = await api('/holders?type=' + typeSel.value);
                targetSel.innerHTML = holderOptions(r.holders);
            } catch (err) { toastErr(err); }
        });
        $('#move-ok', mask).addEventListener('click', async function () {
            var holderId = Number(targetSel.value);
            if (!holderId) { toast('先选一个要移到的归属', 'error'); return; }
            try {
                await api('/move', { body: { kind: kind, id: id, holder_type: typeSel.value, holder_id: holderId } });
                mask.close();
                toast('已移动');
                await refresh();
            } catch (err) { toastErr(err); }
        });
        typeSel.focus();
    }

    function deleteCategoryDialog(cat) {
        var mask = openModal('删除分类“' + cat.name + '”',
            '<div class="work-modal-body inv-form">' +
            '<p class="work-hint">分类删掉后不能恢复。请输入分类名称确认。</p>' +
            '<div class="inv-field"><label for="cat-confirm-name">分类名称</label><input class="work-field" id="cat-confirm-name" autocomplete="off" placeholder="' + esc(cat.name) + '"></div>' +
            '<label class="inv-check"><input type="checkbox" id="cat-delete-items">同时删除这个分类下的物品（不勾选则物品移到“未分类”）</label></div>',
            cancelButton() + '<button type="button" class="work-button danger" id="cat-delete-ok">删除分类</button>');
        $('#cat-delete-ok', mask).addEventListener('click', async function () {
            var name = String($('#cat-confirm-name', mask).value || '').trim();
            if (!name) { toast('请输入分类名称', 'error'); return; }
            var delItems = $('#cat-delete-items', mask).checked;
            try {
                await api('/categories/' + cat.id, {
                    method: 'DELETE',
                    body: { confirm_name: name, delete_items: delItems }
                });
                mask.close();
                toast(delItems ? '分类及物品已删除' : '分类已删除，物品已归到“未分类”');
                await refresh();
            } catch (err) { toastErr(err); }
        });
        $('#cat-confirm-name', mask).focus();
    }

    function findStock(id) { return (state.detail && state.detail.stock || []).filter(function (x) { return Number(x.id) === Number(id); })[0]; }
    function findAsset(id) { return (state.detail && state.detail.assets || []).filter(function (x) { return Number(x.id) === Number(id); })[0]; }
    function findKit(id) { return (state.detail && state.detail.kits || []).filter(function (x) { return Number(x.id) === Number(id); })[0]; }

    function bindTree() {
        var host = $('#inv-tree');
        if (!host || host.dataset.bound) return;
        host.dataset.bound = '1';
        host.addEventListener('click', function (e) {
            var row = e.target.closest('[data-holder]');
            if (!row) return;
            e.preventDefault();
            var parts = row.getAttribute('data-holder').split(':');
            selectHolder(parts[0], Number(parts[1]));
        });
    }

    function bindDetail() {
        var host = $('#inv-detail');
        if (!host || host.dataset.bound) return;
        host.dataset.bound = '1';
        host.addEventListener('input', function (e) {
            if (e.target && e.target.id === 'inv-item-search') {
                state.detailQuery = e.target.value;
                applyDetailFilter();
            }
        });
        host.addEventListener('click', function (e) {
            var filter = e.target.closest('[data-kind-filter]');
            if (filter) {
                state.detailKind = filter.dataset.kindFilter;
                applyDetailFilter();
            }
        });
        host.addEventListener('click', async function (e) {
            var btn = e.target.closest('[data-act]');
            if (!btn) return;
            var act = btn.getAttribute('data-act');
            var id = Number(btn.getAttribute('data-id'));
            var h = state.detail && state.detail.holder;
            try {
                if (act === 'cat-toggle') {
                    var kind = btn.getAttribute('data-kind');
                    var catId = btn.getAttribute('data-id');
                    var key = catKey(kind, catId ? Number(catId) : null);
                    collapsed[key] = !collapsed[key];
                    renderDetail();
                    return;
                }
                if (act === 'add-category') {
                    var kindAdd = btn.getAttribute('data-kind');
                    modal('新建分类', field('分类名称', 'name', { placeholder: '如 急救耗材' }), async function (data) {
                        await api('/categories', {
                            body: { kind: kindAdd, holder_type: h.type, holder_id: h.id, name: String(data.name || '').trim() }
                        });
                        toast('分类已创建'); await refresh();
                    });
                    return;
                }
                if (act === 'del-category') {
                    var cat = (state.detail.categories || []).filter(function (c) { return Number(c.id) === id; })[0];
                    if (cat) deleteCategoryDialog(cat);
                    return;
                }
                if (act === 'add-stock') {
                    modal('添加耗材', stockForm(), async function (data) {
                        data.holder_type = h.type; data.holder_id = h.id;
                        await api('/stock', { body: data });
                        toast('耗材已添加'); await refresh();
                    });
                } else if (act === 'add-asset') {
                    modal('添加装备', assetForm(), async function (data) {
                        data.holder_type = h.type; data.holder_id = h.id;
                        await api('/assets', { body: data });
                        toast('装备已添加'); await refresh();
                    });
                } else if (act === 'add-kit') {
                    modal('添加装备包', kitForm(), async function (data) {
                        data.holder_type = h.type; data.holder_id = h.id;
                        await api('/kits', { body: data });
                        toast('装备包已添加'); await refresh();
                    });
                } else if (act === 'edit-stock') {
                    var s = findStock(id);
                    modal('编辑耗材', stockForm(s), async function (data) {
                        await api('/stock/' + id, { method: 'PUT', body: data });
                        toast('已保存'); await refresh();
                    });
                } else if (act === 'edit-asset') {
                    var a = findAsset(id);
                    modal('编辑装备', assetForm(a), async function (data) {
                        await api('/assets/' + id, { method: 'PUT', body: data });
                        toast('已保存'); await refresh();
                    });
                } else if (act === 'edit-kit') {
                    var k = findKit(id);
                    modal('编辑装备包', kitForm(k), async function (data) {
                        await api('/kits/' + id, { method: 'PUT', body: data });
                        toast('已保存'); await refresh();
                    });
                } else if (act === 'move-stock') {
                    await moveDialog('stock', id);
                } else if (act === 'move-asset') {
                    await moveDialog('asset', id);
                } else if (act === 'move-kit') {
                    await moveDialog('kit', id);
                } else if (act === 'del-stock') {
                    var ds = findStock(id);
                    if (await confirmDialog('确定删除“' + (ds ? ds.name : '这项耗材') + '”？删除后不能恢复。', '删除耗材', true)) {
                        await api('/stock/' + id, { method: 'DELETE' });
                        toast('已删除'); await refresh();
                    }
                } else if (act === 'del-asset') {
                    var da = findAsset(id);
                    if (await confirmDialog('确定删除“' + (da ? da.name : '这件装备') + '”？删除后不能恢复。', '删除装备', true)) {
                        await api('/assets/' + id, { method: 'DELETE' });
                        toast('已删除'); await refresh();
                    }
                } else if (act === 'del-kit') {
                    var dk = findKit(id);
                    if (await confirmDialog('确定删除“' + (dk ? dk.name : '这个装备包') + '”？包里还有物品时删不掉，需要先清空。', '删除装备包', true)) {
                        await api('/kits/' + id, { method: 'DELETE' });
                        toast('已删除'); await refresh();
                    }
                } else if (act === 'enter-kit') {
                    selectHolder('kit', id);
                }
            } catch (err) { toastErr(err); }
        });
    }

    var STATE_KEY = 'inventory';

    function saveViewState() {
        if (!window.PlatformNav) return;
        PlatformNav.saveScroll(STATE_KEY);
        var treeEl = $('#inv-tree');
        if (treeEl) PlatformNav.saveScroll(STATE_KEY + ':tree', treeEl);
    }

    function restoreViewState() {
        if (!window.PlatformNav) return;
        PlatformNav.restoreScroll(STATE_KEY);
        var treeEl = $('#inv-tree');
        if (treeEl) PlatformNav.restoreScroll(STATE_KEY + ':tree', treeEl);
    }

    async function loadDetail(type, id) {
        state.selected = { type: type, id: id };
        try {
            var result = await Promise.all([
                api('/holder?type=' + encodeURIComponent(type) + '&id=' + encodeURIComponent(id)),
                api('/movements?holder_type=' + encodeURIComponent(type) + '&holder_id=' + encodeURIComponent(id) + '&limit=30')
                    .catch(function (err) { return { error: err }; })
            ]);
            state.detail = result[0];
            state.movements = result[1].error ? [] : (result[1].movements || []);
            state.movementsError = result[1].error ? ((result[1].error && result[1].error.message) || '操作失败') : '';
        } catch (err) {
            state.detail = null;
            state.movements = [];
            state.movementsError = '';
            toastErr(err);
        }
        renderTree();
        renderDetail();
    }

    function selectHolder(type, id) {
        if (!id && type !== 'branch') return;
        saveViewState();
        state.detailQuery = '';
        state.detailKind = 'stock';
        setSideOpen(false);
        var key = holderKey(type, id);
        if (location.hash !== '#' + key) {
            state.skipHash = key;
            location.hash = '#' + key;
        }
        loadDetail(type, id);
    }

    function setSideOpen(open) {
        var side = $('#inv-side');
        var toggle = $('#inv-side-toggle');
        if (!side || !toggle) return;
        side.classList.toggle('is-open', open);
        toggle.setAttribute('aria-expanded', String(open));
    }

    async function refresh() {
        if (state.loading) return;
        state.loading = true;
        try {
            var data = await api('/bootstrap');
            state.tree = data.tree || [];
            state.treeStats = {};
            (function walk(nodes) {
                (nodes || []).forEach(function (n) {
                    if (!n) return;
                    state.treeStats[holderKey(n.type, n.id)] = {
                        normal: num(n.stat_normal),
                        repair: num(n.stat_repair),
                        near: num(n.stat_near),
                        expired: num(n.stat_expired),
                        short: num(n.stat_short),
                        items: num(n.stock_count) + num(n.asset_count),
                        required: num(n.required_qty),
                        actual: num(n.actual_qty)
                    };
                    walk(n.kits);
                    walk(n.members);
                    walk(n.units);
                    walk(n.sites);
                });
            })(state.tree);
            state.perms = data.perms || {};
            state.me = data.me || null;
            state.expiry = data.expiry || state.expiry || null;
            renderTree();
            var sel = state.selected;
            if (!sel && state.tree.length) {
                sel = { type: 'branch', id: state.tree[0].id };
            }
            if (sel) await loadDetail(sel.type, sel.id);
            else renderDetail();
        } catch (err) {
            toastErr(err);
        } finally {
            state.loading = false;
        }
    }

    function boot() {
        var userEl = $('#inv-user');
        bindTree();
        bindDetail();
        var treeSearch = $('#inv-tree-search');
        var treeClear = $('#inv-tree-search-clear');
        if (treeSearch) {
            treeSearch.addEventListener('input', function () {
                state.treeQuery = treeSearch.value;
                renderTree();
            });
            treeSearch.addEventListener('keydown', function (e) {
                if (e.key === 'Escape') {
                    treeSearch.value = '';
                    state.treeQuery = '';
                    renderTree();
                }
            });
        }
        if (treeClear) {
            treeClear.addEventListener('click', function () {
                if (treeSearch) treeSearch.value = '';
                state.treeQuery = '';
                renderTree();
                if (treeSearch) treeSearch.focus();
            });
        }
        var hash = String(location.hash || '').replace(/^#/, '');
        if (/^(branch|site|agency|member|kit):\d+$/.test(hash)) {
            var p = hash.split(':');
            state.selected = { type: p[0], id: Number(p[1]) };
        }
        window.addEventListener('hashchange', function () {
            var m = String(location.hash || '').replace(/^#/, '');
            if (/^(branch|site|agency|member|kit):\d+$/.test(m)) {
                if (state.skipHash === m) { state.skipHash = ''; return; }
                var parts = m.split(':');
                loadDetail(parts[0], Number(parts[1]));
            }
        });
        var sideToggle = $('#inv-side-toggle');
        if (sideToggle) {
            sideToggle.addEventListener('click', function () {
                setSideOpen(!$('#inv-side').classList.contains('is-open'));
            });
        }
        window.addEventListener('pagehide', saveViewState);
        refresh().then(function () {
            if (userEl && state.me) userEl.textContent = state.me.username || '';
            restoreViewState();
        });
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            normalizeQuery: normalizeQuery,
            flattenTree: flattenTree,
            matchTreeNode: matchTreeNode,
            filterTreeItems: filterTreeItems,
            movementKindLabel: movementKindLabel,
            movementQtyText: movementQtyText
        };
    }
    if (typeof document === 'undefined') return;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
