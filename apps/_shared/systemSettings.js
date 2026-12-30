/**
 * 系统设置（跨模块）
 * 存 org 库 settings 表（连接读取 apps/portal/.env）
 */
const fs = require('fs');
const path = require('path');
const { getOrgPool } = require('./orgDb');
const secretBox = require('./secretBox');

/** MQTT 密码落库静态加密，读取时解密；未配置密钥时兼容历史明文。 */
function encryptMqttPassword(value) {
    const text = String(value == null ? '' : value);
    if (!text || !secretBox.isConfigured()) return text;
    try { return secretBox.encrypt(text); } catch (_) { return text; }
}
function decryptMqttPassword(value) {
    const text = value == null ? '' : String(value);
    if (!text || !secretBox.isConfigured() || !secretBox.isEncrypted(text)) return text;
    try { return secretBox.decrypt(text); } catch (_) { return ''; }
}

const LEGACY_JSON = path.join(__dirname, 'data', 'system-settings.json');
const SECRET_SETTING_KEYS = new Set([
    'wecom_webhook_url', 'wecom_app_secret', 'wecom_api_key', 'public_report_token',
    'webhook_secret', 'smtp_password', 'mqtt_password'
]);
// 运行配置下发给任意登录用户，企业微信凭据/反代地址一律不下发（前端不需要）。
const RUNTIME_HIDDEN_SETTING_KEYS = new Set([
    'wecom_app_corp_id', 'wecom_app_agent_id', 'wecom_app_secret',
    'wecom_api_base', 'wecom_api_key', 'wecom_webhook_url'
]);
const SECRET_MASK = '********';

/** 分钟数字段工厂；opts.min 默认可为 0（重复提醒） */
function minField(label, defVal, opts = {}) {
    return {
        label,
        type: 'number',
        unit: '分钟',
        min: opts.min != null ? opts.min : 1,
        max: opts.max != null ? opts.max : 1440,
        default: String(defVal)
    };
}

/** 内部导航页卡片默认（与历史 dashboard 一致） */
const DEFAULT_NAV_ITEMS = [
    {
        id: 'display',
        title: '状态大屏',
        href: '/rms/display.html',
        target: '_self',
        enabled: true
    },
    {
        id: 'forms',
        title: '表单中心',
        href: '/forms/',
        target: '_self',
        enabled: true
    },
    {
        id: 'rtls',
        title: '实时定位（调度台）',
        href: '/rms/dispatch.html',
        target: '_self',
        admin_only: false,
        enabled: true,
        accent: ''
    },
    {
        id: 'rtls_setup',
        title: 'RTLS 配置',
        href: '/rtls/map_settings.html',
        target: '_self',
        admin_only: true,
        enabled: true,
        accent: ''
    },
    {
        id: 'rtls_devices',
        title: '设备管理',
        href: '/device/devices.html',
        target: '_self',
        admin_only: true,
        enabled: true,
        accent: ''
    },
    {
        id: 'inventory',
        title: '库存与装备',
        href: '/inventory/',
        target: '_self',
        admin_only: false,
        enabled: true,
        accent: ''
    },
    {
        id: 'rms',
        title: '响应终端',
        href: '/rms/',
        target: '_self',
        admin_only: false,
        enabled: true,
        accent: ''
    },
    {
        id: 'wbgt',
        title: 'WBGT 热环境',
        href: '/wbgt/',
        target: '_self',
        admin_only: false,
        enabled: true,
        accent: ''
    },
    {
        id: 'ambulance',
        title: '救护车车牌查询',
        href: '#',
        target: '_blank',
        admin_only: false,
        enabled: false,
        accent: ''
    },
    {
        id: 'firstaid_form',
        title: '电子急救表单',
        href: '#',
        target: '_blank',
        admin_only: false,
        enabled: false,
        accent: ''
    },
    {
        id: 'public_site',
        title: '组织队伍网站',
        href: '#',
        target: '_blank',
        admin_only: false,
        enabled: false,
        accent: ''
    },
    {
        id: 'dispatch',
        title: '事件调度台',
        href: '/rms/dispatch.html',
        target: '_self',
        admin_only: true,
        enabled: true,
        accent: '#28a745'
    },
    {
        id: 'admin_edit',
        title: '证件人员综合管理',
        href: '/admin_edit.php',
        target: '_self',
        admin_only: true,
        enabled: true,
        accent: '#28a745'
    },
    {
        id: 'permissions',
        title: '权限管理',
        href: '/permissions.php',
        target: '_self',
        admin_only: true,
        enabled: true,
        accent: '#28a745'
    },
    {
        id: 'system_settings',
        title: '系统设置',
        href: '/system_settings.php',
        target: '_self',
        admin_only: true,
        enabled: true,
        accent: '#28a745'
    },
    {
        id: 'login_logs',
        title: '操作日志',
        href: '/login_logs.php',
        target: '_self',
        admin_only: true,
        enabled: true,
        accent: '#0056b3'
    }
];

/** 导航分组默认（与工作台 dashboard 一致）：现场工作 / 物资与表单 / 管理 */
const DEFAULT_NAV_GROUPS = [
    { id: 'field', label: '现场工作', ids: ['dispatch', 'rtls', 'rms', 'display', 'wbgt', 'ambulance'] },
    { id: 'supply', label: '物资与表单', ids: ['inventory', 'forms', 'firstaid_form'] },
    { id: 'admin', label: '管理', ids: ['admin_edit', 'rtls_setup', 'rtls_devices', 'permissions', 'system_settings', 'login_logs'] }
];

/** 导航卡片链接只允许站内绝对路径、锚点或 http(s) 外链，阻断 javascript: 等协议 */
function safeNavHref(raw) {
    const s = String(raw == null ? '' : raw).trim().slice(0, 500);
    if (!s) return '';
    // 控制字符可被浏览器忽略，从而拼出 javascript: 等危险协议
    if (/[\u0000-\u001f\u007f]/.test(s)) return '';
    if (s.startsWith('//')) return '';
    // 带协议的只允许 http(s)，阻断 javascript:/data: 等
    if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
        return /^https?:\/\//i.test(s) ? s : '';
    }
    return s;
}

function normalizeNavItem(raw, idx) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const id = String(src.id || ('item_' + (idx + 1))).trim().slice(0, 64) || ('item_' + (idx + 1));
    let target = String(src.target || '_self').trim();
    if (target !== '_blank') target = '_self';
    let accent = String(src.accent || '').trim();
    if (accent && !/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(accent)) accent = '';
    const item = {
        id,
        title: String(src.title || '').trim().slice(0, 80),
        href: safeNavHref(src.href),
        target,
        admin_only: !!src.admin_only,
        enabled: src.enabled === false ? false : true,
        accent
    };
    // 修正历史默认标题：/rms/ 是成员响应终端，只有 /rms/dispatch.html 才是调度台
    if (item.id === 'admin_edit' && item.title === '队员档案与资质管理') item.title = '证件人员综合管理';
    if (item.id === 'login_logs' && item.title === '登录日志') item.title = '操作日志';
    if (item.id === 'rms' && item.title === '事件调度') item.title = '响应终端';
    if (item.id === 'dispatch' && item.title === '事件调度面板') item.title = '事件调度台';
    // 设备管理已迁出 RTLS：旧设置里保存的地址自动指向新模块
    if (item.id === 'rtls_devices' && item.href === '/rtls/devices.html') {
        item.href = '/device/devices.html';
    }
    return item;
}

/** 单个导航分组归一化 */
function normalizeNavGroup(raw, idx) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const id = String(src.id || ('group_' + (idx + 1))).trim().slice(0, 64) || ('group_' + (idx + 1));
    const label = String(src.label || '').trim().slice(0, 40) || ('分组 ' + (idx + 1));
    const items = Array.isArray(src.items) ? src.items.map((item, i) => normalizeNavItem(item, i)) : [];
    return { id, label, items };
}

function defaultNavGroups() {
    return DEFAULT_NAV_GROUPS.map((g) => ({
        id: g.id,
        label: g.label,
        items: DEFAULT_NAV_ITEMS
            .filter((it) => (g.ids || []).indexOf(it.id) !== -1)
            .map((it, i) => normalizeNavItem(it, i))
    })).filter((g) => g.items.length);
}

/** 旧版扁平列表按默认分组归位；未知卡片归入「其他」 */
function groupsFromFlat(items) {
    const groups = DEFAULT_NAV_GROUPS.map((g) => ({ id: g.id, label: g.label, items: [] }));
    const other = { id: 'other', label: '其他', items: [] };
    (items || []).forEach((raw, i) => {
        const item = normalizeNavItem(raw, i);
        const hit = DEFAULT_NAV_GROUPS.find((g) => (g.ids || []).indexOf(item.id) !== -1);
        (hit ? groups.find((g) => g.id === hit.id) : other).items.push(item);
    });
    const out = groups.filter((g) => g.items.length);
    if (other.items.length) out.push(other);
    return out;
}

/** 解析导航分组配置（兼容历史扁平数组） */
function parseNavGroups(raw) {
    let list = null;
    if (Array.isArray(raw)) {
        list = raw;
    } else {
        const text = String(raw == null ? '' : raw).trim();
        if (text) {
            try {
                const parsed = JSON.parse(text);
                if (Array.isArray(parsed)) list = parsed;
            } catch (_) { list = null; }
        }
    }
    let groups = [];
    if (list && list.length) {
        const isGrouped = list.some((row) => row && typeof row === 'object' && Array.isArray(row.items));
        groups = isGrouped
            ? list.map((row, i) => normalizeNavGroup(row, i))
            : groupsFromFlat(list);
    }
    if (!groups.length) groups = defaultNavGroups();
    // 分组标识去重，避免前端拖拽时 data-gid 冲突
    const seen = {};
    groups.forEach((g, i) => {
        let gid = g.id || ('group_' + (i + 1));
        while (seen[gid]) gid = gid + '_' + (i + 1);
        seen[gid] = true;
        g.id = gid;
    });
    // 「系统设置」为锁定入口，任何情况下都保留在导航里
    const flat = navGroupsToFlat(groups);
    if (!flat.some((it) => it.id === 'system_settings')) {
        const def = DEFAULT_NAV_ITEMS.find((it) => it.id === 'system_settings');
        if (def) {
            const target = groups.find((g) => g.id === 'admin') || groups[groups.length - 1];
            target.items.push(normalizeNavItem(def, target.items.length));
        }
    }
    return groups;
}

function navGroupsToFlat(groups) {
    const out = [];
    (groups || []).forEach((g) => (g.items || []).forEach((item) => out.push(item)));
    return out;
}

function parseNavItems(raw) {
    return navGroupsToFlat(parseNavGroups(raw));
}

function stringifyNavItems(raw) {
    return JSON.stringify(parseNavGroups(raw));
}

function getNavGroupsFromSettings(settings) {
    const raw = settings && settings.nav && settings.nav.nav_items;
    return parseNavGroups(raw);
}

function getNavItemsFromSettings(settings) {
    return navGroupsToFlat(getNavGroupsFromSettings(settings));
}

/**
 * 分类定义
 * - fields: 扁平字段（系统信息 / 导航）
 * - sections → groups → fields: 分组字段（RMS SLA 等）
 */
const CATEGORY_DEFS = {
    branding: {
        label: '系统信息',
        description: '平台名称、公开网站与页脚文案',
        fields: {
            internal_platform_name: {
                label: '平台名称',
                type: 'text',
                default: 'AREON'
            },
            logo_url: {
                label: 'Logo 图片地址',
                type: 'url',
                optional: true,
                default: '',
                placeholder: 'https://… 留空则只显示平台名称'
            },
            public_site_url: {
                label: '组织信息公开网站网址',
                type: 'url',
                default: 'https://example.com/'
            },
            public_site_label: {
                label: '公开网站链接文案',
                type: 'text',
                default: '组织信息公开网站'
            },
            footer_copyright: {
                label: '页脚版权行',
                type: 'text',
                default: '© 组织名称. 保留所有权利。'
            },
            footer_motto: {
                label: '页脚标语（与版权分行）',
                type: 'text',
                default: ''
            },
            public_search_enabled: {
                label: '公开档案检索',
                type: 'toggle',
                options: [
                    { value: '1', label: '打开' },
                    { value: '0', label: '关闭' }
                ],
                default: '0'
            },
            id_card_scan_base: {
                label: '证件二维码根地址（本系统）',
                type: 'url',
                optional: true,
                default: '',
                placeholder: 'http://服务器IP:12000'
            },
            id_card_found_enabled: {
                label: '显示证件拾获登记入口',
                type: 'toggle',
                options: [
                    { value: '1', label: '打开' },
                    { value: '0', label: '关闭' }
                ],
                default: '0'
            },
            id_card_found_label: {
                label: '拾获登记按钮文案',
                type: 'text',
                default: '捡到证件？登记信息'
            },
            id_card_found_url: {
                label: '拾获登记链接',
                type: 'text',
                optional: true,
                default: '',
                placeholder: 'https://... 可用 {no} 代入证件号'
            }
        }
    },
    pwa: {
        label: 'PWA / 添加到主屏幕',
        description: '手机把本站装成 App 时的名称、主题色与图标。需用 HTTPS 域名访问才生效；图标在下方单独上传。',
        fields: {
            name: {
                label: '安装后名称',
                type: 'text',
                optional: true,
                default: '',
                placeholder: '留空则用「平台名称」'
            },
            short_name: {
                label: '图标下方短名称',
                type: 'text',
                optional: true,
                default: '',
                placeholder: '留空则同上，建议不超过 6 个字'
            },
            theme_color: {
                label: '主题色',
                type: 'text',
                optional: true,
                default: '',
                placeholder: '留空则用 #0056b3，例如 #0056b3'
            }
        }
    },
    logs: {
        label: '日志保留',
        description: '各类操作日志分别设置保留天数。',
        fields: {
            retain_auth_login_logs: {
                label: '登录日志',
                type: 'number',
                unit: '天',
                min: 1,
                max: 3650,
                default: '180'
            },
            retain_rms_event_logs: {
                label: '事件上报 / 事件操作日志',
                type: 'number',
                unit: '天',
                min: 1,
                max: 3650,
                default: '180'
            },
            retain_org_settings_logs: {
                label: '系统设置日志',
                type: 'number',
                unit: '天',
                min: 1,
                max: 3650,
                default: '180'
            },
            retain_org_profile_logs: {
                label: '档案 / 证件操作日志',
                type: 'number',
                unit: '天',
                min: 1,
                max: 3650,
                default: '180'
            },
            retain_dispatch_message_logs: {
                label: '调度消息日志',
                type: 'number',
                unit: '天',
                min: 1,
                max: 3650,
                default: '180'
            },
            retain_rms_status_logs: {
                label: '人员状态日志',
                type: 'number',
                unit: '天',
                min: 1,
                max: 3650,
                default: '180'
            },
            retain_user_notifications: {
                label: '站内通知（铃铛消息）',
                type: 'number',
                unit: '天',
                min: 1,
                max: 3650,
                default: '30'
            }
        }
    },
    forms: {
        label: '表单系统',
        description: 'Forms 表单附件与上传限制（模板与提交记录由表单中心管理）。',
        fields: {
            attachment_types: {
                label: '允许的附件类型',
                type: 'text',
                default: 'jpg,jpeg,png,webp,pdf'
            },
            attachment_max_mb: {
                label: '单个附件大小上限',
                type: 'number',
                unit: 'MB',
                min: 1,
                max: 100,
                default: '10'
            },
            attachment_max_count: {
                label: '每条记录附件数量上限',
                type: 'number',
                unit: '个',
                min: 1,
                max: 50,
                default: '9'
            }
        }
    },
    nav: {
        label: '导航页',
        description: '内部导航页模块卡片：图标、名称、简介、跳转链接与排序',
        fields: {
            nav_items: {
                label: '导航卡片列表',
                type: 'nav_items',
                default: JSON.stringify(DEFAULT_NAV_ITEMS)
            }
        }
    },
    records: {
        label: '档案与资质',
        description: '资质证书的到期预警等档案相关参数',
        fields: {
            cert_expiry_warn_days: {
                label: '资质到期预警天数',
                type: 'number',
                unit: '天',
                min: 1,
                max: 365,
                default: '30'
            }
        }
    },
    rtls: {
        label: 'RTLS 定位',
        description: '定位数据保留期限。保留天数为 0 表示不自动清理历史轨迹（需项目负责人确认后再设置）。',
        fields: {
            position_retention_days: {
                label: '历史定位保留天数',
                type: 'number',
                unit: '天',
                min: 0,
                max: 3650,
                default: '0'
            }
        }
    },
    device_access: {
        label: '设备接入服务',
        sections: {
            mqtt: {
                label: 'MQTT',
                fields: {
                    mqtt_broker_url: {
                        label: 'Broker 地址',
                        type: 'text',
                        optional: true,
                        default: '',
                        placeholder: '如 mqtt://192.168.1.18 或 192.168.1.18'
                    },
                    mqtt_port: {
                        label: 'MQTT 端口',
                        type: 'number',
                        unit: '端口',
                        min: 1,
                        max: 65535,
                        default: '1883'
                    },
                    mqtt_vhost: {
                        label: 'Vhost',
                        type: 'text',
                        optional: true,
                        default: '/',
                        placeholder: '默认 /；RabbitMQ 非默认 vhost 需在客户端用户名前加 vhost: 前缀'
                    },
                    mqtt_username: {
                        label: '连接用户名（AREON 服务账号）',
                        type: 'text',
                        optional: true,
                        default: '',
                        placeholder: 'AREON 服务端连接 Broker 使用的独立账号（不是设备统一账号）'
                    },
                    mqtt_password: {
                        label: '连接密码',
                        type: 'password',
                        optional: true,
                        default: '',
                        placeholder: '加密存储；接口与日志只返回掩码'
                    },
                    mqtt_client_id: {
                        label: '客户端标识',
                        type: 'text',
                        optional: true,
                        default: 'areon-device-mqtt',
                        placeholder: 'AREON 服务端 MQTT Client ID'
                    },
                    mqtt_qos: {
                        label: 'QoS',
                        type: 'select',
                        options: [
                            { value: '0', label: '0 最多一次' },
                            { value: '1', label: '1 至少一次' },
                            { value: '2', label: '2 恰好一次' }
                        ],
                        default: '1'
                    },
                    mqtt_auto_connect: {
                        label: '自动连接',
                        type: 'toggle',
                        options: [
                            { value: '1', label: '开启' },
                            { value: '0', label: '关闭' }
                        ],
                        default: '0'
                    },
                    mqtt_auto_reconnect: {
                        label: '断线自动重连',
                        type: 'toggle',
                        options: [
                            { value: '1', label: '开启' },
                            { value: '0', label: '关闭' }
                        ],
                        default: '1'
                    },
                    mqtt_reconnect_interval_ms: {
                        label: '重连间隔',
                        type: 'number',
                        unit: '毫秒',
                        min: 500,
                        max: 600000,
                        default: '5000'
                    },
                    mqtt_keepalive_sec: {
                        label: 'Keepalive',
                        type: 'number',
                        unit: '秒',
                        min: 5,
                        max: 3600,
                        default: '60'
                    },
                    mqtt_connect_timeout_ms: {
                        label: '连接超时',
                        type: 'number',
                        unit: '毫秒',
                        min: 1000,
                        max: 60000,
                        default: '10000'
                    },
                    mqtt_broker_auth_verified: {
                        label: 'Broker 已启用设备级认证与 Topic ACL',
                        type: 'toggle',
                        options: [
                            { value: '1', label: '已启用（准入通过）' },
                            { value: '0', label: '未启用（拒绝数据）' }
                        ],
                        default: '0'
                    },
                    mqtt_topic_filter: {
                        label: '旧版定位主题过滤器（兼容）',
                        type: 'text',
                        optional: true,
                        default: '',
                        placeholder: '旧版 OwnTracks 兼容，如 owntracks/#'
                    }
                }
            },
            gb28181: {
                label: 'GB28181',
                fields: {
                    gb28181_enabled: {
                        label: '启用 GB28181 接入',
                        type: 'toggle',
                        default: '0'
                    },
                    sip_server_id: {
                        label: 'SIP 服务器编号',
                        type: 'text',
                        optional: true,
                        default: '',
                        placeholder: '20 位国标平台编号'
                    },
                    sip_realm: {
                        label: 'SIP 注册域',
                        type: 'text',
                        optional: true,
                        default: '',
                        placeholder: '如 3402000000'
                    },
                    sip_port: {
                        label: 'SIP 信令端口',
                        type: 'number',
                        unit: '端口',
                        min: 1,
                        max: 65535,
                        default: '5060'
                    },
                    heartbeat_timeout_sec: {
                        label: '心跳超时',
                        type: 'number',
                        unit: '秒',
                        min: 30,
                        max: 3600,
                        default: '180'
                    },
                    sip_bind_ip: {
                        label: 'SIP 监听地址',
                        type: 'text',
                        optional: true,
                        default: '0.0.0.0',
                        placeholder: '0.0.0.0 表示监听全部网卡'
                    },
                    media_bind_ip: {
                        label: '媒体监听地址',
                        type: 'text',
                        optional: true,
                        default: '0.0.0.0',
                        placeholder: '0.0.0.0 表示监听全部网卡'
                    },
                    media_rtp_port_start: {
                        label: 'RTP 起始端口',
                        type: 'number',
                        unit: '端口',
                        min: 1,
                        max: 65535,
                        default: '30000'
                    },
                    media_rtp_port_end: {
                        label: 'RTP 结束端口',
                        type: 'number',
                        unit: '端口',
                        min: 1,
                        max: 65535,
                        default: '30100'
                    }
                }
            },
            rs232: {
                label: 'RS232 串口接入',
                fields: {
                    rs232_enabled: {
                        label: '启用 RS232 串口接入',
                        type: 'toggle',
                        options: [
                            { value: '1', label: '启用' },
                            { value: '0', label: '停用' }
                        ],
                        default: '0'
                    },
                    rs232_default_baud_rate: {
                        label: '默认波特率',
                        type: 'select',
                        options: [
                            { value: '1200', label: '1200' }, { value: '2400', label: '2400' },
                            { value: '4800', label: '4800' }, { value: '9600', label: '9600' },
                            { value: '19200', label: '19200' }, { value: '38400', label: '38400' },
                            { value: '57600', label: '57600' }, { value: '115200', label: '115200' },
                            { value: '230400', label: '230400' }, { value: '460800', label: '460800' },
                            { value: '921600', label: '921600' }
                        ],
                        default: '9600'
                    },
                    rs232_default_data_bits: {
                        label: '默认数据位',
                        type: 'select',
                        options: ['5', '6', '7', '8'].map((v) => ({ value: v, label: v + ' 位' })),
                        default: '8'
                    },
                    rs232_default_stop_bits: {
                        label: '默认停止位',
                        type: 'select',
                        options: ['1', '1.5', '2'].map((v) => ({ value: v, label: v + ' 位' })),
                        default: '1'
                    },
                    rs232_default_parity: {
                        label: '默认校验位',
                        type: 'select',
                        options: [
                            { value: 'none', label: 'None' }, { value: 'even', label: 'Even' },
                            { value: 'odd', label: 'Odd' }, { value: 'mark', label: 'Mark' },
                            { value: 'space', label: 'Space' }
                        ],
                        default: 'none'
                    },
                    rs232_default_flow_control: {
                        label: '默认流控制',
                        type: 'select',
                        options: [
                            { value: 'none', label: 'None' }, { value: 'hardware', label: 'Hardware' },
                            { value: 'software', label: 'Software' }
                        ],
                        default: 'none'
                    },
                    rs232_default_receive_timeout_ms: {
                        label: '默认接收超时',
                        type: 'number',
                        unit: '毫秒',
                        min: 10,
                        max: 60000,
                        default: '200'
                    },
                    rs232_default_auto_reconnect: {
                        label: '默认自动重连',
                        type: 'toggle',
                        options: [
                            { value: '1', label: '开启' },
                            { value: '0', label: '关闭' }
                        ],
                        default: '1'
                    },
                    rs232_default_reconnect_interval_ms: {
                        label: '默认重连间隔',
                        type: 'number',
                        unit: '毫秒',
                        min: 200,
                        max: 600000,
                        default: '5000'
                    },
                    rs232_log_retention_days: {
                        label: '串口原始日志保留',
                        type: 'number',
                        unit: '天',
                        min: 1,
                        max: 365,
                        default: '7'
                    }
                }
            },
            alarm_rules: {
                label: '设备告警规则'
            }
        }
    },
    inventory: {
        label: '库存与装备',
        description: '耗材有效期倒计时与到期提醒。此处是全局阈值；分类级、物品级的单独阈值在库存模块的「分类与物品目录」里维护，优先级：物品 > 分类 > 全局。',
        fields: {
            expiry_warn_days: {
                label: '即将到期预警阈值',
                type: 'number',
                unit: '天',
                min: 0,
                max: 3650,
                default: '30'
            },
            expiry_critical_days: {
                label: '临近到期预警阈值',
                type: 'number',
                unit: '天',
                min: 0,
                max: 3650,
                default: '7'
            },
            expiry_expired_days: {
                label: '过期统计回溯（天，0=全部过期）',
                type: 'number',
                unit: '天',
                min: 0,
                max: 3650,
                default: '30'
            },
            expiry_notify: {
                label: '启用到期提醒',
                type: 'toggle',
                options: [
                    { value: '1', label: '打开' },
                    { value: '0', label: '关闭' }
                ],
                default: '1'
            },
            expiry_repeat_hours: {
                label: '提醒间隔',
                type: 'number',
                unit: '小时',
                min: 0,
                max: 720,
                default: '24'
            }
        }
    },
    wbgt: {
        label: 'WBGT 热指数',
        description: '按 WBGT 指数划分风险等级：低于「低风险上限」为低风险，依次递进，达到「极端风险起值」为极端风险。四个阈值必须严格递增。',
        fields: {
            risk_low_max: {
                label: '低风险上限（低于此值）',
                type: 'number',
                unit: '°C',
                min: 0,
                max: 60,
                default: '18'
            },
            risk_medium_max: {
                label: '中等风险上限（低于此值）',
                type: 'number',
                unit: '°C',
                min: 0,
                max: 60,
                default: '23'
            },
            risk_high_max: {
                label: '高风险上限（低于此值）',
                type: 'number',
                unit: '°C',
                min: 0,
                max: 60,
                default: '28'
            },
            risk_very_high_max: {
                label: '极端风险起值（达到即极端）',
                type: 'number',
                unit: '°C',
                min: 0,
                max: 60,
                default: '30'
            }
        }
    },
    map: {
        label: '地图标记分类',
        description: 'RTLS 地图标记的分类：名称、图标、颜色与排序。分类仍被标记使用时不能删除，可先停用。',
        special: 'marker_categories'
    },
    rms: {
        label: 'RMS',
        description: '事件调度相关参数',
        sections: {
            sla: {
                label: '事件超时 / SLA 提醒',
                description: '按求助类型与优先级设置预告、超时、超时后重复提醒（分钟）。预告须小于超时；重复为 0 表示超时只提醒一次。任意指派人员标记「到达现场」后停止该事件 SLA。',
                groups: {
                    medical: {
                        label: '医疗事件求助',
                        report_type: '医疗事件求助',
                        fields: {
                            sla_medical_high_warn: minField('高优先级 预告', 1),
                            sla_medical_high_timeout: minField('高优先级 超时', 3),
                            sla_medical_high_repeat: minField('高优先级 超时后重复', 0, { min: 0 }),
                            sla_medical_mid_warn: minField('中优先级 预告', 3),
                            sla_medical_mid_timeout: minField('中优先级 超时', 8),
                            sla_medical_mid_repeat: minField('中优先级 超时后重复', 0, { min: 0 }),
                            sla_medical_low_warn: minField('低优先级 预告', 5),
                            sla_medical_low_timeout: minField('低优先级 超时', 15),
                            sla_medical_low_repeat: minField('低优先级 超时后重复', 0, { min: 0 })
                        }
                    },
                    safety: {
                        label: '安全问题求助',
                        report_type: '安全问题求助',
                        fields: {
                            sla_safety_high_warn: minField('高优先级 预告', 2),
                            sla_safety_high_timeout: minField('高优先级 超时', 5),
                            sla_safety_high_repeat: minField('高优先级 超时后重复', 0, { min: 0 }),
                            sla_safety_mid_warn: minField('中优先级 预告', 5),
                            sla_safety_mid_timeout: minField('中优先级 超时', 12),
                            sla_safety_mid_repeat: minField('中优先级 超时后重复', 0, { min: 0 }),
                            sla_safety_low_warn: minField('低优先级 预告', 10),
                            sla_safety_low_timeout: minField('低优先级 超时', 20),
                            sla_safety_low_repeat: minField('低优先级 超时后重复', 0, { min: 0 })
                        }
                    },
                    other: {
                        label: '其他问题求助',
                        report_type: '其他问题求助',
                        fields: {
                            sla_other_high_warn: minField('高优先级 预告', 5),
                            sla_other_high_timeout: minField('高优先级 超时', 10),
                            sla_other_high_repeat: minField('高优先级 超时后重复', 0, { min: 0 }),
                            sla_other_mid_warn: minField('中优先级 预告', 10),
                            sla_other_mid_timeout: minField('中优先级 超时', 20),
                            sla_other_mid_repeat: minField('中优先级 超时后重复', 0, { min: 0 }),
                            sla_other_low_warn: minField('低优先级 预告', 15),
                            sla_other_low_timeout: minField('低优先级 超时', 30),
                            sla_other_low_repeat: minField('低优先级 超时后重复', 0, { min: 0 })
                        }
                    }
                }
            },
            agency: {
                label: 'Agency / 分区',
                hidden: true,
                description: '已迁移到「人员管理 → 单位分类」维护。此处的列表仅作为兼容保留，单位归属请使用单位分类。',
                fields: {
                    agency_list: {
                        label: '分区名称列表',
                        type: 'textarea',
                        rows: 6,
                        placeholder: '例如：\n一区\n二区\n机动组',
                        normalize: 'agency_list',
                        default: ''
                    }
                }
            },
            command: {
                label: '本次指挥官',
                description: '在调度台「指挥官」里设置本次任务的指挥官（可多选）。设置后，新事件与事件完成的通知只发给指挥官；未设置时仍通知全体非离线成员。紧急报警不受影响。',
                fields: {
                    commander_user_ids: {
                        label: '指挥官（用户ID 列表）',
                        type: 'text',
                        optional: true,
                        placeholder: '一般不用手改：请在调度台「指挥官」中勾选（JSON 数组，如 [2,5]）',
                        default: '[]'
                    }
                }
            },
            wecom: {
                label: '企业微信通知',
                hidden: true,
                description: '自建应用消息（企业微信 API message/send）。指派、取消指派、单呼、广播、新事件、事件完成与紧急报警都按「队员档案绑定手机号 → 企业微信成员」单独发送给个人，不再发到群机器人。需在企业微信后台创建自建应用，并把本服务器 IP 加入可信企业 IP。',
                fields: {
                    wecom_app_corp_id: {
                        label: '企业ID CorpID',
                        type: 'text',
                        placeholder: '企业微信后台 → 我的企业 → 企业信息 → 企业ID',
                        default: ''
                    },
                    wecom_app_agent_id: {
                        label: '自建应用 AgentId',
                        type: 'text',
                        placeholder: '企业微信后台 → 应用管理 → 自建 → 应用 → AgentId（数字）',
                        default: ''
                    },
                    wecom_app_secret: {
                        label: '自建应用 Secret',
                        type: 'password',
                        placeholder: '企业微信后台 → 应用管理 → 自建 → 应用 → Secret',
                        default: ''
                    },
                    wecom_api_base: {
                        label: '接口根地址（反代 / 固定出口IP）',
                        type: 'text',
                        optional: true,
                        placeholder: '如 https://你的域名/wecom-api-xxxx（留空=直连官方域名）',
                        default: ''
                    },
                    wecom_api_key: {
                        label: '反代校验密钥（可选）',
                        type: 'password',
                        optional: true,
                        placeholder: '填写后请求带 X-Proxy-Key 头，配合 nginx 校验来源',
                        default: ''
                    },
                    wecom_webhook_url: {
                        label: '群机器人 Webhook（已停用，勿再使用）',
                        type: 'password',
                        optional: true,
                        placeholder: '已停用：系统不读取此值，仅保留历史留档，建议在确认无依赖后由管理员清空',
                        default: ''
                    }
                }
            },
            notify_channels: {
                label: '通知渠道参数',
                hidden: true,
                description: '在「通知」页面维护，这里仅做存储。',
                fields: {
                    webhook_url: {
                        label: 'Webhook 地址',
                        type: 'text',
                        optional: true,
                        placeholder: 'https://example.com/notify',
                        default: ''
                    },
                    webhook_secret: {
                        label: 'Webhook 校验密钥',
                        type: 'password',
                        optional: true,
                        placeholder: '可选，放在请求头 X-Notify-Secret',
                        default: ''
                    },
                    smtp_host: {
                        label: 'SMTP 服务器',
                        type: 'text',
                        optional: true,
                        placeholder: '如 smtp.example.com',
                        default: ''
                    },
                    smtp_port: {
                        label: 'SMTP 端口',
                        type: 'number',
                        min: 1,
                        max: 65535,
                        optional: true,
                        default: '465'
                    },
                    smtp_secure: {
                        label: 'SMTP 加密方式',
                        type: 'toggle',
                        options: [
                            { value: 'ssl', label: 'SSL（常用 465）' },
                            { value: 'starttls', label: 'STARTTLS（常用 587）' },
                            { value: 'plain', label: '不加密（常用 25）' }
                        ],
                        default: 'ssl'
                    },
                    smtp_user: {
                        label: 'SMTP 用户名',
                        type: 'text',
                        optional: true,
                        default: ''
                    },
                    smtp_password: {
                        label: 'SMTP 密码',
                        type: 'password',
                        optional: true,
                        default: ''
                    },
                    smtp_from: {
                        label: '发件人地址',
                        type: 'text',
                        optional: true,
                        placeholder: '如 noreply@example.com',
                        default: ''
                    }
                }
            },
            terminal: {
                label: '响应终端',
                description: '成员终端上的急救表单入口。可改显示名称与跳转链接；关闭后终端不显示该按钮。',
                fields: {
                    rms_firstaid_form_enabled: {
                        label: '显示急救表单入口',
                        type: 'toggle',
                        options: [
                            { value: '1', label: '打开' },
                            { value: '0', label: '关闭' }
                        ],
                        default: '1'
                    },
                    rms_firstaid_form_label: {
                        label: '急救表单按钮文案',
                        type: 'text',
                        default: '急救表单'
                    },
                    rms_firstaid_form_url: {
                        label: '急救表单链接',
                        type: 'url',
                        placeholder: 'https://...',
                        default: ''
                    }
                }
            },
            display: {
                label: '展示面板',
                description: '状态展示页统计图设置。数据较少时可关闭图表，或开启范围轮换轮流看进行中/已完成/全部。',
                fields: {
                    rms_display_charts_enabled: {
                        label: '显示统计图表',
                        type: 'toggle',
                        options: [
                            { value: '1', label: '打开' },
                            { value: '0', label: '关闭' }
                        ],
                        default: '1'
                    },
                    rms_display_chart_scope_default: {
                        label: '统计默认范围',
                        type: 'select',
                        options: [
                            { value: 'active', label: '进行中' },
                            { value: 'completed', label: '已完成' },
                            { value: 'all', label: '全部' }
                        ],
                        default: 'active'
                    },
                    rms_display_chart_rotate: {
                        label: '统计范围自动轮换',
                        type: 'toggle',
                        options: [
                            { value: '1', label: '打开' },
                            { value: '0', label: '关闭' }
                        ],
                        default: '0'
                    },
                    rms_display_chart_skip_empty: {
                        label: '轮换时跳过无数据范围',
                        type: 'toggle',
                        options: [
                            { value: '1', label: '打开' },
                            { value: '0', label: '关闭' }
                        ],
                        default: '1'
                    },
                    rms_display_chart_rotate_sec: {
                        label: '轮换间隔',
                        type: 'number',
                        unit: '秒',
                        min: 5,
                        max: 600,
                        default: '30'
                    }
                }
            },
            public_report: {
                label: '公开上报',
                description: '外部上报表（/rms/report.html）无需登录即可建单并通知指挥台。非保障期间请关闭；活动期建议填写上报凭证，把带 ?token= 的链接发给现场。',
                fields: {
                    public_report_enabled: {
                        label: '开放公开上报',
                        type: 'toggle',
                        options: [
                            { value: '1', label: '打开' },
                            { value: '0', label: '关闭' }
                        ],
                        default: '1'
                    },
                    public_report_token: {
                        label: '上报凭证（可选）',
                        type: 'password',
                        placeholder: '留空则不校验；填写后须在链接加 ?token=',
                        default: ''
                    }
                }
            }
        }
    },
    notify: {
        label: '通知',
        description: '决定“发生什么事时，通知谁、用什么方式发”。站内消息始终可用；企业微信、Webhook、邮件的参数在「通知方式」里点「配置参数」维护。',
        special: 'notify_admin'
    }
};

/** 优先级码与键名对应（与 RMS priority 1/2/3 一致） */
const SLA_PRIORITY_KEYS = {
    1: 'high',
    2: 'mid',
    3: 'low'
};

const SLA_TYPE_KEYS = {
    '医疗事件求助': 'medical',
    '安全问题求助': 'safety',
    '其他问题求助': 'other'
};

let cache = null;
let readyPromise = null;

/** 取出某分类下全部字段定义 { key: fieldDef } */
function collectCategoryFields(catDef) {
    const fields = {};
    if (catDef.fields) {
        Object.assign(fields, catDef.fields);
    }
    if (catDef.sections) {
        for (const section of Object.values(catDef.sections)) {
            if (section.fields) Object.assign(fields, section.fields);
            if (section.groups) {
                for (const group of Object.values(section.groups)) {
                    if (group.fields) Object.assign(fields, group.fields);
                }
            }
        }
    }
    return fields;
}

/** 名称统一：简称、登录页与终端标题都跟随平台名称，不再单独配置 */
function applyBrandingAliases(settings) {
    if (!settings || !settings.branding) return settings;
    const name = String(settings.branding.internal_platform_name || '').trim() || 'AREON';
    settings.branding.platform_short_name = name;
    settings.branding.login_title = name;
    settings.branding.rms_terminal_title = name;
    settings.branding.rms_display_title = name;
    return settings;
}

function defaults() {
    const out = {};
    for (const [cat, def] of Object.entries(CATEGORY_DEFS)) {
        out[cat] = {};
        const fields = collectCategoryFields(def);
        for (const [key, field] of Object.entries(fields)) {
            out[cat][key] = field.default;
        }
    }
    return applyBrandingAliases(out);
}

function getPool() {
    return getOrgPool();
}

function normalizeFieldValue(fieldDef, raw) {
    if (fieldDef && fieldDef.type === 'number') {
        const n = Number(raw);
        if (!Number.isFinite(n)) return fieldDef.default;
        const min = fieldDef.min != null ? fieldDef.min : 1;
        const max = fieldDef.max != null ? fieldDef.max : 1440;
        const clamped = Math.min(max, Math.max(min, Math.round(n)));
        return String(clamped);
    }
    if (fieldDef && fieldDef.normalize === 'agency_list') {
        return parseAgencyList(raw).join('\n');
    }
    if (fieldDef && fieldDef.type === 'nav_items') {
        return stringifyNavItems(raw);
    }
    if (fieldDef && fieldDef.type === 'toggle') {
        const v = String(raw == null ? '' : raw).trim().toLowerCase();
        if (v === '1' || v === 'true' || v === 'on' || v === 'yes' || v === '打开') return '1';
        if (v === '0' || v === 'false' || v === 'off' || v === 'no' || v === '关闭') return '0';
        return fieldDef.default === '0' ? '0' : '1';
    }
    return raw == null ? '' : String(raw).trim();
}

/** 分区列表：按行/逗号拆分去重 */
function parseAgencyList(raw) {
    return String(raw || '')
        .split(/[\n\r,，;；]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .filter((v, i, arr) => arr.indexOf(v) === i);
}

function getAgencyListFromSettings(settings) {
    const raw = settings && settings.rms && settings.rms.agency_list;
    return parseAgencyList(raw);
}

function deepMergeKnown(base, incoming) {
    const result = JSON.parse(JSON.stringify(base));
    if (!incoming || typeof incoming !== 'object') return result;
    for (const [cat, def] of Object.entries(CATEGORY_DEFS)) {
        if (!incoming[cat] || typeof incoming[cat] !== 'object') continue;
        if (!result[cat]) result[cat] = {};
        const fields = collectCategoryFields(def);
        for (const key of Object.keys(fields)) {
            if (Object.prototype.hasOwnProperty.call(incoming[cat], key)) {
                if (SECRET_SETTING_KEYS.has(key) && String(incoming[cat][key] == null ? '' : incoming[cat][key]) === SECRET_MASK) {
                    continue;
                }
                result[cat][key] = normalizeFieldValue(fields[key], incoming[cat][key]);
            }
        }
    }
    return result;
}

function validateSettings(settings) {
    const errors = [];
    const url = settings.branding && settings.branding.public_site_url;
    if (url) {
        try {
            const u = new URL(url);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') {
                errors.push('公开网站网址必须以 http:// 或 https:// 开头');
            }
        } catch {
            errors.push('公开网站网址格式无效');
        }
    } else {
        errors.push('公开网站网址不能为空');
    }
    const cardBase = String((settings.branding && settings.branding.id_card_scan_base) || '').trim();
    if (cardBase) {
        try {
            const u = new URL(cardBase);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') {
                errors.push('证件二维码根地址必须以 http:// 或 https:// 开头');
            }
        } catch {
            errors.push('证件二维码根地址格式无效');
        }
    }
    const foundOn = String((settings.branding && settings.branding.id_card_found_enabled) || '0') === '1';
    const foundLabel = String((settings.branding && settings.branding.id_card_found_label) || '').trim();
    const foundUrl = String((settings.branding && settings.branding.id_card_found_url) || '').trim();
    if (foundOn) {
        if (!foundLabel) errors.push('拾获登记按钮文案不能为空');
        if (!foundUrl) {
            errors.push('拾获登记链接不能为空');
        }
    }
    if (foundUrl) {
        try {
            const u = new URL(foundUrl.replace(/\{no\}/g, 'x'));
            if (u.protocol !== 'http:' && u.protocol !== 'https:') {
                errors.push('拾获登记链接必须以 http:// 或 https:// 开头');
            }
        } catch {
            errors.push('拾获登记链接格式无效');
        }
    }
    const b = settings.branding || {};
    if (!b.internal_platform_name) errors.push('平台名称不能为空');
    if (!b.footer_copyright) errors.push('页脚版权行不能为空');
    const logoUrl = String(b.logo_url || '').trim();
    if (logoUrl && !/^\/(?!\/)/.test(logoUrl)) {
        try {
            const u = new URL(logoUrl);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') {
                errors.push('Logo 图片地址必须以 http://、https:// 或 / 开头');
            }
        } catch {
            errors.push('Logo 图片地址格式无效');
        }
    }

    const navGroups = getNavGroupsFromSettings(settings);
    if (!navGroups.length) {
        errors.push('导航页至少需要一个分组');
    } else if (!navGroups.some((g) => (g.items || []).length)) {
        errors.push('导航页至少需要一张卡片');
    } else {
        navGroups.forEach((group, gi) => {
            if (!group.label) errors.push(`导航分组 #${gi + 1}：名称不能为空`);
            (group.items || []).forEach((item, i) => {
                const n = i + 1;
                if (!item.title) errors.push(`「${group.label || ('分组 ' + (gi + 1))}」卡片 #${n}：名称不能为空`);
                if (!item.href) errors.push(`「${group.label || ('分组 ' + (gi + 1))}」卡片 #${n}：跳转地址不能为空`);
            });
        });
    }

    const inv = settings.inventory || {};
    const invWarn = Number(inv.expiry_warn_days);
    const invCritical = Number(inv.expiry_critical_days);
    const invRepeat = Number(inv.expiry_repeat_hours);
    if (!Number.isFinite(invWarn) || invWarn < 0) errors.push('库存：即将到期预警阈值无效');
    if (!Number.isFinite(invCritical) || invCritical < 0) errors.push('库存：临近到期预警阈值无效');
    if (Number.isFinite(invWarn) && Number.isFinite(invCritical) && invCritical > invWarn) {
        errors.push(`库存：临近到期阈值（${invCritical} 天）不能大于即将到期阈值（${invWarn} 天）`);
    }
    if (!Number.isFinite(invRepeat) || invRepeat < 0) errors.push('库存：提醒间隔无效');

    const wbgt = settings.wbgt || {};
    const wbgtVals = ['risk_low_max', 'risk_medium_max', 'risk_high_max', 'risk_very_high_max'].map((k) => Number(wbgt[k]));
    if (wbgtVals.some((v) => !Number.isFinite(v) || v < 0)) {
        errors.push('WBGT：风险分级阈值无效');
    } else if (!(wbgtVals[0] < wbgtVals[1] && wbgtVals[1] < wbgtVals[2] && wbgtVals[2] < wbgtVals[3])) {
        errors.push('WBGT：四个风险分级阈值必须严格递增');
    }

    const mqttDa = settings.device_access || {};
    const mqttBrokerErr = validateMqttBrokerUrl(mqttDa.mqtt_broker_url);
    if (mqttBrokerErr) errors.push(mqttBrokerErr);
    const mqttPort = Number(mqttDa.mqtt_port);
    if (!Number.isInteger(mqttPort) || mqttPort < 1 || mqttPort > 65535) errors.push('MQTT 端口无效');
    const mqttVhost = String(mqttDa.mqtt_vhost || '').trim();
    if (!mqttVhost || /\s/.test(mqttVhost) || mqttVhost.length > 64) errors.push('MQTT Vhost 不能为空、不能含空白且不超过 64 字符');
    const mqttClientId = String(mqttDa.mqtt_client_id || '').trim();
    if (!mqttClientId || /\s/.test(mqttClientId) || mqttClientId.length > 128) errors.push('MQTT 客户端标识不能为空、不能含空白且不超过 128 字符');
    if (['0', '1', '2'].indexOf(String(mqttDa.mqtt_qos)) === -1) errors.push('MQTT QoS 只能是 0、1 或 2');
    ['mqtt_auto_connect', 'mqtt_auto_reconnect', 'mqtt_broker_auth_verified'].forEach((key) => {
        const v = String(mqttDa[key] == null ? '' : mqttDa[key]);
        if (v !== '0' && v !== '1') errors.push('MQTT 开关配置无效：' + key);
    });
    const mqttReconnect = Number(mqttDa.mqtt_reconnect_interval_ms);
    if (!Number.isInteger(mqttReconnect) || mqttReconnect < 500 || mqttReconnect > 600000) {
        errors.push('MQTT 重连间隔需为 500~600000 的整数毫秒');
    }
    const mqttKeepalive = Number(mqttDa.mqtt_keepalive_sec);
    if (!Number.isInteger(mqttKeepalive) || mqttKeepalive < 5 || mqttKeepalive > 3600) {
        errors.push('MQTT Keepalive 需为 5~3600 的整数秒');
    }
    const mqttConnectTimeout = Number(mqttDa.mqtt_connect_timeout_ms);
    if (!Number.isInteger(mqttConnectTimeout) || mqttConnectTimeout < 1000 || mqttConnectTimeout > 60000) {
        errors.push('MQTT 连接超时需为 1000~60000 的整数毫秒');
    }

    const gbSipId = String((settings.device_access && settings.device_access.sip_server_id) || '').trim();
    if (gbSipId && !/^\d{20}$/.test(gbSipId)) {
        errors.push('GB28181 SIP 服务器编号必须是 20 位数字');
    }
    const gbPort = Number(settings.device_access && settings.device_access.sip_port);
    if (!Number.isFinite(gbPort) || gbPort < 1 || gbPort > 65535) {
        errors.push('GB28181 SIP 信令端口无效');
    }
    const gbHeartbeat = Number(settings.device_access && settings.device_access.heartbeat_timeout_sec);
    if (!Number.isFinite(gbHeartbeat) || gbHeartbeat < 30 || gbHeartbeat > 3600) {
        errors.push('GB28181 心跳超时无效');
    }
    const isIpv4 = (v) => /^(\d{1,3}\.){3}\d{1,3}$/.test(v) && v.split('.').every((x) => Number(x) <= 255);
    const gbSipBind = String((settings.device_access && settings.device_access.sip_bind_ip) || '').trim();
    if (gbSipBind && !isIpv4(gbSipBind)) errors.push('GB28181 SIP 监听地址无效');
    const gbMediaBind = String((settings.device_access && settings.device_access.media_bind_ip) || '').trim();
    if (gbMediaBind && !isIpv4(gbMediaBind)) errors.push('GB28181 媒体监听地址无效');
    const gbRtpStart = Number(settings.device_access && settings.device_access.media_rtp_port_start);
    const gbRtpEnd = Number(settings.device_access && settings.device_access.media_rtp_port_end);
    if (!Number.isFinite(gbRtpStart) || gbRtpStart < 1 || gbRtpStart > 65535
        || !Number.isFinite(gbRtpEnd) || gbRtpEnd < 1 || gbRtpEnd > 65535) {
        errors.push('GB28181 RTP 端口范围无效');
    } else if (gbRtpStart >= gbRtpEnd) {
        errors.push('GB28181 RTP 起始端口必须小于结束端口');
    }
    const da = settings.device_access || {};
    if (String(da.rs232_enabled || '0') !== '0' && String(da.rs232_enabled || '0') !== '1') {
        errors.push('RS232：启用开关无效');
    }
    const serialPlatform = require('../device/lib/serialPlatform');
    const rs232Params = serialPlatform.validateParams({
        baud_rate: da.rs232_default_baud_rate,
        data_bits: da.rs232_default_data_bits,
        stop_bits: da.rs232_default_stop_bits,
        parity: da.rs232_default_parity,
        flow_control: da.rs232_default_flow_control,
        receive_timeout_ms: da.rs232_default_receive_timeout_ms,
        auto_reconnect: da.rs232_default_auto_reconnect,
        reconnect_interval_ms: da.rs232_default_reconnect_interval_ms
    }, { base: serialPlatform.DEFAULT_PARAMS });
    if (!rs232Params.ok) errors.push('RS232：' + rs232Params.errors.join('；'));
    const rs232Retention = Number(da.rs232_log_retention_days);
    if (!Number.isInteger(rs232Retention) || rs232Retention < 1 || rs232Retention > 365) {
        errors.push('RS232：串口原始日志保留天数须为 1~365 的整数');
    }

    const rms = settings.rms || {};
    // 企业微信自建应用：企业ID / AgentId / Secret 需同时填写
    const wecomCorp = String(rms.wecom_app_corp_id || '').trim();
    const wecomAgent = String(rms.wecom_app_agent_id || '').trim();
    const wecomSecret = String(rms.wecom_app_secret || '').trim();
    const wecomFilled = [wecomCorp, wecomAgent, wecomSecret].filter(Boolean).length;
    if (wecomFilled > 0 && wecomFilled < 3) {
        errors.push('企业微信自建应用：企业ID / AgentId / Secret 需同时填写');
    }
    if (wecomAgent && !/^\d+$/.test(wecomAgent)) {
        errors.push('企业微信 AgentId 必须是数字');
    }
    const wecomApiBase = String(rms.wecom_api_base || '').trim();
    if (wecomApiBase) {
        try {
            const u = new URL(wecomApiBase);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') {
                errors.push('企业微信接口根地址必须以 http:// 或 https:// 开头');
            }
        } catch {
            errors.push('企业微信接口根地址格式无效');
        }
    }
    // 外部通知渠道：填了才校验
    const webhookUrl = String(rms.webhook_url || '').trim();
    if (webhookUrl) {
        try {
            const u = new URL(webhookUrl);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') {
                errors.push('Webhook 地址必须以 http:// 或 https:// 开头');
            }
        } catch {
            errors.push('Webhook 地址格式无效');
        }
    }
    const smtpHost = String(rms.smtp_host || '').trim();
    if (smtpHost || String(rms.smtp_user || '').trim() || String(rms.smtp_from || '').trim()) {
        if (!smtpHost) errors.push('SMTP：请填写服务器地址');
        if (!String(rms.smtp_from || '').trim()) errors.push('SMTP：请填写发件人地址');
        if (!['ssl', 'starttls', 'plain'].includes(String(rms.smtp_secure || 'ssl'))) {
            errors.push('SMTP：加密方式无效');
        }
    }
    const firstaidOn = String(rms.rms_firstaid_form_enabled || '1') === '1';
    const firstaidLabel = String(rms.rms_firstaid_form_label || '').trim();
    const firstaidUrl = String(rms.rms_firstaid_form_url || '').trim();
    if (firstaidOn) {
        if (!firstaidLabel) errors.push('急救表单按钮文案不能为空');
        if (!firstaidUrl) {
            errors.push('急救表单链接不能为空');
        } else {
            try {
                const u = new URL(firstaidUrl);
                if (u.protocol !== 'http:' && u.protocol !== 'https:') {
                    errors.push('急救表单链接必须以 http:// 或 https:// 开头');
                }
            } catch {
                errors.push('急救表单链接格式无效');
            }
        }
    } else if (firstaidUrl) {
        try {
            const u = new URL(firstaidUrl);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') {
                errors.push('急救表单链接必须以 http:// 或 https:// 开头');
            }
        } catch {
            errors.push('急救表单链接格式无效');
        }
    }
    const chartScope = String(rms.rms_display_chart_scope_default || 'active').trim();
    if (!['active', 'completed', 'all'].includes(chartScope)) {
        errors.push('展示面板统计默认范围无效');
    }
    const rotateSec = Number(rms.rms_display_chart_rotate_sec);
    if (!Number.isFinite(rotateSec) || rotateSec < 5 || rotateSec > 600) {
        errors.push('展示面板轮换间隔须在 5～600 秒');
    }
    const pairs = [
        ['医疗事件求助', 'sla_medical'],
        ['安全问题求助', 'sla_safety'],
        ['其他问题求助', 'sla_other']
    ];
    const levels = [
        ['高优先级', 'high'],
        ['中优先级', 'mid'],
        ['低优先级', 'low']
    ];
    for (const [typeLabel, prefix] of pairs) {
        for (const [levelLabel, level] of levels) {
            const warnKey = `${prefix}_${level}_warn`;
            const timeoutKey = `${prefix}_${level}_timeout`;
            const repeatKey = `${prefix}_${level}_repeat`;
            const warn = Number(rms[warnKey]);
            const timeout = Number(rms[timeoutKey]);
            const repeat = Number(rms[repeatKey]);
            if (!Number.isFinite(warn) || warn < 1) {
                errors.push(`${typeLabel} ${levelLabel}：预告分钟无效`);
            }
            if (!Number.isFinite(timeout) || timeout < 1) {
                errors.push(`${typeLabel} ${levelLabel}：超时分钟无效`);
            }
            if (Number.isFinite(warn) && Number.isFinite(timeout) && warn >= timeout) {
                errors.push(`${typeLabel} ${levelLabel}：预告须小于超时（当前 ${warn} ≥ ${timeout}）`);
            }
            if (!Number.isFinite(repeat) || repeat < 0) {
                errors.push(`${typeLabel} ${levelLabel}：超时后重复分钟无效（可为 0）`);
            }
        }
    }
    return errors;
}

function rowsToSettings(rows) {
    const settings = defaults();
    for (const row of rows || []) {
        const cat = row.category;
        const key = row.setting_key;
        if (settings[cat] && Object.prototype.hasOwnProperty.call(settings[cat], key)) {
            const fieldDef = collectCategoryFields(CATEGORY_DEFS[cat])[key];
            const value = normalizeFieldValue(fieldDef, row.setting_value);
            settings[cat][key] = key === 'mqtt_password' ? decryptMqttPassword(value) : value;
        }
    }
    return settings;
}

async function ensureTable() {
    if (require('./schemaContract').managed()) return true;
    const db = getPool();
    await db.query(`
        CREATE TABLE IF NOT EXISTS settings (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            category VARCHAR(64) NOT NULL COMMENT '分类，如 branding / rms',
            setting_key VARCHAR(128) NOT NULL COMMENT '键名',
            setting_value TEXT NOT NULL COMMENT '值',
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uk_settings_cat_key (category, setting_key)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
          COMMENT='AREON 系统设置'
    `);
}

function readLegacyJson() {
    try {
        if (!fs.existsSync(LEGACY_JSON)) return null;
        return JSON.parse(fs.readFileSync(LEGACY_JSON, 'utf8'));
    } catch {
        return null;
    }
}

async function upsertAllDefaults(seed) {
    const db = getPool();
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        for (const [cat, fields] of Object.entries(seed)) {
            for (const [key, value] of Object.entries(fields)) {
                await conn.query(
                    `INSERT INTO settings (category, setting_key, setting_value)
                     VALUES (?, ?, ?)
                     ON DUPLICATE KEY UPDATE setting_value = setting_value`,
                    [cat, key, value]
                );
            }
        }
        await conn.commit();
    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }
}

/** 空表种子；已有表则只补缺失键（不覆盖已改值） */
async function seedDefaults() {
    const db = getPool();
    const [rows] = await db.query('SELECT COUNT(*) AS c FROM settings');
    let seed = defaults();
    if (Number(rows[0].c) === 0) {
        const legacy = readLegacyJson();
        if (legacy) {
            seed = deepMergeKnown(seed, legacy);
            console.log('[systemSettings] 已从旧 JSON 迁入默认种子（仅空表时一次）');
        }
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();
            for (const [cat, fields] of Object.entries(seed)) {
                for (const [key, value] of Object.entries(fields)) {
                    await conn.query(
                        `INSERT INTO settings (category, setting_key, setting_value)
                         VALUES (?, ?, ?)
                         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
                        [cat, key, value]
                    );
                }
            }
            await conn.commit();
        } catch (err) {
            await conn.rollback();
            throw err;
        } finally {
            conn.release();
        }
        return;
    }
    // 表已有数据：只插入缺失的新键（如本次新增的 rms SLA）
    await upsertAllDefaults(defaults());
}

async function refreshCache() {
    const db = getPool();
    const [rows] = await db.query(
        'SELECT category, setting_key, setting_value FROM settings'
    );
    cache = rowsToSettings(rows);
    return cache;
}

async function ensureReady() {
    if (require('./schemaContract').managed()) return refreshCache();
    if (!readyPromise) {
        readyPromise = (async () => {
            await ensureTable();
            await seedDefaults();
            await refreshCache();
        })().catch((err) => {
            readyPromise = null;
            console.error('[systemSettings] 初始化失败:', err.message);
            throw err;
        });
    }
    return readyPromise;
}

async function loadSettings() {
    try {
        await ensureReady();
        return await refreshCache();
    } catch (err) {
        console.error('[systemSettings] 读取失败，使用默认/缓存:', err.message);
        return cache || defaults();
    }
}

async function saveSettings(incoming, meta = {}) {
    const current = await loadSettings();
    const merged = applyBrandingAliases(deepMergeKnown(current, incoming));
    const errors = validateSettings(merged);
    if (errors.length) {
        return { ok: false, errors, settings: merged };
    }

    const db = getPool();
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        for (const [cat, def] of Object.entries(CATEGORY_DEFS)) {
            const fields = collectCategoryFields(def);
            for (const key of Object.keys(fields)) {
                const value = key === 'mqtt_password' ? encryptMqttPassword(merged[cat][key]) : merged[cat][key];
                await conn.query(
                    `INSERT INTO settings (category, setting_key, setting_value)
                     VALUES (?, ?, ?)
                     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
                    [cat, key, value]
                );
            }
        }
        await conn.commit();
    } catch (err) {
        await conn.rollback();
        console.error('[systemSettings] 保存失败:', err.message);
        return { ok: false, errors: ['数据库保存失败，请稍后重试'], settings: merged };
    } finally {
        conn.release();
    }

    cache = merged;
    try {
        const { writeSettingsLog } = require('../portal/lib/orgLog');
        await writeSettingsLog(db, {
            action: 'update_settings',
            actorUserId: meta.actorUserId != null ? meta.actorUserId : null,
            actorUsername: meta.actorUsername || null,
            summary: '保存系统设置',
            before: maskSettingsForLog(current),
            after: maskSettingsForLog(merged),
            detail: { categories: Object.keys(CATEGORY_DEFS) },
            ip: meta.ip || null
        });
    } catch (logErr) {
        console.warn('[systemSettings] 写设置日志失败:', logErr.message);
    }
    return { ok: true, errors: [], settings: merged };
}

/** 设置页分类展示顺序：日常配置在前，业务参数居中，运维与终端安装在后 */
const CATEGORY_ORDER = ['branding', 'nav', 'map', 'records', 'inventory', 'wbgt', 'device_access', 'rms', 'notify', 'logs', 'pwa'];

function getCategoryDefs() {
    const ordered = {};
    CATEGORY_ORDER.forEach((key) => {
        if (CATEGORY_DEFS[key]) ordered[key] = CATEGORY_DEFS[key];
    });
    Object.keys(CATEGORY_DEFS).forEach((key) => {
        if (!ordered[key]) ordered[key] = CATEGORY_DEFS[key];
    });
    return ordered;
}

function getBranding() {
    return (cache || defaults()).branding;
}

async function getBrandingAsync() {
    const settings = await loadSettings();
    return settings.branding;
}

/**
 * 根据求助类型文案 + 优先级(1高/2中/3低) 取 SLA 分钟
 * @returns {{ warnMinutes: number, timeoutMinutes: number, repeatMinutes: number } | null}
 */
function resolveSlaFromSettings(settings, reportTypeLabel, priority) {
    const typeKey = SLA_TYPE_KEYS[reportTypeLabel] || 'other';
    const level = SLA_PRIORITY_KEYS[Number(priority)] || 'low';
    const rms = (settings && settings.rms) || defaults().rms;
    const warn = Number(rms[`sla_${typeKey}_${level}_warn`]);
    const timeout = Number(rms[`sla_${typeKey}_${level}_timeout`]);
    const repeat = Number(rms[`sla_${typeKey}_${level}_repeat`]);
    if (!Number.isFinite(warn) || !Number.isFinite(timeout)) return null;
    return {
        warnMinutes: warn,
        timeoutMinutes: timeout,
        repeatMinutes: Number.isFinite(repeat) && repeat >= 0 ? repeat : 0
    };
}

async function detectLogsRetentionChange(incoming) {
    const current = await loadSettings();
    const merged = deepMergeKnown(current, incoming);
    const fields = (CATEGORY_DEFS.logs && CATEGORY_DEFS.logs.fields) || {};
    const diffs = [];
    Object.keys(fields).forEach((key) => {
        const before = String((current.logs && current.logs[key]) || fields[key].default || '');
        const after = String((merged.logs && merged.logs[key]) || '');
        if (before !== after) {
            diffs.push({
                key,
                label: fields[key].label || key,
                before,
                after
            });
        }
    });
    return { changed: diffs.length > 0, diffs, current, merged };
}

/** 写审计日志前脱敏：密钥只保留“已更新”语义，不落明文 */
function maskSettingsForLog(settings) {
    let out;
    try {
        out = JSON.parse(JSON.stringify(settings || {}));
    } catch (_) {
        return {};
    }
    Object.keys(out).forEach((cat) => {
        const bag = out[cat];
        if (!bag || typeof bag !== 'object') return;
        Object.keys(bag).forEach((key) => {
            if (!SECRET_SETTING_KEYS.has(key)) return;
            bag[key] = String(bag[key] || '').trim() ? '***' : '';
        });
    });
    return out;
}

/** 浏览器永远不接收密钥明文；已配置字段以掩码表示，保存时掩码会被保留。 */
function redactSettingsForClient(settings) {
    let out;
    try {
        out = JSON.parse(JSON.stringify(settings || {}));
    } catch {
        return settings;
    }
    Object.keys(out).forEach((cat) => {
        const bag = out[cat];
        if (!bag || typeof bag !== 'object') return;
        Object.keys(bag).forEach((key) => {
            if (!SECRET_SETTING_KEYS.has(key)) return;
            bag[key] = String(bag[key] || '').trim() ? SECRET_MASK : '';
        });
    });
    return out;
}

/** 匿名公开配置：只含页面品牌文案和公开联系方式。 */
function publicSettingsForClient(settings) {
    const safe = redactSettingsForClient(settings);
    const branding = safe && safe.branding && typeof safe.branding === 'object'
        ? Object.assign({}, safe.branding) : {};
    return { branding };
}

/** 已登录运行配置：页面运行需要的业务参数，不含密钥，也不含企业微信凭据。 */
function runtimeSettingsForClient(settings) {
    const safe = redactSettingsForClient(settings);
    const out = {};
    ['branding', 'rms', 'map', 'records', 'inventory', 'wbgt', 'pwa'].forEach((cat) => {
        if (safe && safe[cat] && typeof safe[cat] === 'object') out[cat] = safe[cat];
    });
    if (out.rms && typeof out.rms === 'object') {
        Object.keys(out.rms).forEach((key) => {
            if (RUNTIME_HIDDEN_SETTING_KEYS.has(key)) delete out.rms[key];
        });
    }
    return out;
}

/** 校验 MQTT Broker 地址：留空返回空串，否则返回错误消息（保存与连接测试共用）。 */
function validateMqttBrokerUrl(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return '';
    let hasCreds = false;
    let ok = false;
    try {
        const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : ('mqtt://' + text);
        const u = new URL(withProto);
        hasCreds = !!(u.username || u.password);
        ok = ['mqtt:', 'mqtts:', 'ws:', 'wss:'].indexOf(u.protocol) !== -1 && !!u.hostname && !hasCreds;
    } catch (_) { ok = false; }
    if (hasCreds) return 'MQTT Broker 地址不得包含用户名或密码，请填写下方用户名/密码';
    if (!ok) return 'MQTT Broker 地址无效，需为 mqtt://、mqtts://、ws:// 或 wss:// 地址或主机名';
    return '';
}

/**
 * MQTT 全局接入配置：唯一来源为系统设置 device_access.mqtt_*（不再读取 .env）。
 * 服务器 .env 只保留 DEVICE_AUTH_KEY 等运行密钥，不保存 Broker 业务连接参数。
 */
function resolveMqttConfig(settings) {
    const bag = (settings && settings.device_access) || {};
    const str = (v) => String(v == null ? '' : v).trim();
    const num = (v, def, min, max) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return def;
        return Math.min(max, Math.max(min, Math.trunc(n)));
    };
    const port = num(bag.mqtt_port, 1883, 1, 65535);
    const rawBroker = str(bag.mqtt_broker_url);
    let brokerUrl = '';
    if (rawBroker) {
        try {
            const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawBroker) ? rawBroker : ('mqtt://' + rawBroker);
            const u = new URL(withProto);
            if (['mqtt:', 'mqtts:', 'ws:', 'wss:'].indexOf(u.protocol) !== -1 && u.hostname && !u.username && !u.password) {
                if (!u.port) u.port = String(port);
                brokerUrl = u.toString();
            }
        } catch (_) { brokerUrl = ''; }
    }
    return {
        brokerUrl,
        port,
        vhost: str(bag.mqtt_vhost) || '/',
        username: str(bag.mqtt_username),
        password: String(bag.mqtt_password == null ? '' : bag.mqtt_password),
        clientId: str(bag.mqtt_client_id) || 'areon-device-mqtt',
        qos: num(bag.mqtt_qos, 1, 0, 2),
        autoConnect: str(bag.mqtt_auto_connect) === '1',
        autoReconnect: str(bag.mqtt_auto_reconnect) !== '0',
        reconnectIntervalMs: num(bag.mqtt_reconnect_interval_ms, 5000, 500, 600000),
        keepaliveSec: num(bag.mqtt_keepalive_sec, 60, 5, 3600),
        connectTimeoutMs: num(bag.mqtt_connect_timeout_ms, 10000, 1000, 60000),
        brokerAuthVerified: str(bag.mqtt_broker_auth_verified) === '1',
        topicFilter: str(bag.mqtt_topic_filter) || 'owntracks/#'
    };
}

/**
 * GB28181 协议服务运行配置：系统设置优先，.env 兜底。
 * 协议服务启动/刷新时通过内部接口读取，避免出现第二套配置来源。
 */
function resolveGb28181Config(settings, fallback = {}) {
    const bag = (settings && settings.device_access) || {};
    const pick = (value, fb) => String(value == null ? '' : value).trim() || String(fb == null ? '' : fb).trim();
    const num = (value, fb, def) => {
        const raw = pick(value, fb);
        if (!raw) return def;
        const n = Number(raw);
        return Number.isFinite(n) ? n : def;
    };
    const start = num(bag.media_rtp_port_start, fallback.mediaRtpPortStart, 30000);
    const end = num(bag.media_rtp_port_end, fallback.mediaRtpPortEnd, 30100);
    return {
        enabled: String(bag.gb28181_enabled == null ? '' : bag.gb28181_enabled).trim() === '1',
        sip_server_id: pick(bag.sip_server_id, fallback.sipServerId),
        sip_realm: pick(bag.sip_realm, fallback.sipRealm),
        sip_port: num(bag.sip_port, fallback.sipPort, 5060),
        sip_bind_ip: pick(bag.sip_bind_ip, fallback.sipBindIp) || '0.0.0.0',
        heartbeat_timeout_sec: num(bag.heartbeat_timeout_sec, fallback.heartbeatTimeoutSec, 180),
        media_bind_ip: pick(bag.media_bind_ip, fallback.mediaBindIp) || '0.0.0.0',
        media_rtp_port_start: start,
        media_rtp_port_end: end > start ? end : start + 100
    };
}

/**
 * 公众姓名检索是否开放。
 * 仅在明确配置为 '1' 时开放；配置缺失、异常或未设置一律按关闭处理。
 */
function isPublicSearchEnabled(settings) {
    const branding = settings && settings.branding ? settings.branding : null;
    const raw = branding ? branding.public_search_enabled : '';
    const val = raw == null ? '' : String(raw).trim();
    return val === '1';
}

module.exports = {
    CATEGORY_DEFS,
    DEFAULT_NAV_ITEMS,
    DEFAULT_NAV_GROUPS,
    SECRET_SETTING_KEYS,
    SECRET_MASK,
    getCategoryDefs,
    resolveMqttConfig,
    validateMqttBrokerUrl,
    resolveGb28181Config,
    isPublicSearchEnabled,
    loadSettings,
    saveSettings,
    redactSettingsForClient,
    publicSettingsForClient,
    runtimeSettingsForClient,
    getBranding,
    getBrandingAsync,
    ensureReady,
    defaults,
    validateSettings,
    resolveSlaFromSettings,
    parseAgencyList,
    getAgencyListFromSettings,
    parseNavItems,
    parseNavGroups,
    stringifyNavItems,
    getNavItemsFromSettings,
    getNavGroupsFromSettings,
    detectLogsRetentionChange,
    SLA_TYPE_KEYS,
    SLA_PRIORITY_KEYS
};
