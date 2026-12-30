/**
 * 权限目录：业务模块 -> 具体权限（查看 / 操作）
 *
 * 权限码由开发维护、稳定唯一；管理员只能组合目录内权限，不能创建新权限码。
 * 每个模块至少有一个 *.view 权限，用于「先允许看到，再允许操作」。
 */
'use strict';

const MODULES = [
    {
        code: 'dispatch',
        label: 'Dispatch',
        desc: '调度台、事件与人员派遣',
        ops: [
            { code: 'dispatch.view', label: '进入调度台', desc: '打开调度控制台，查看事件、人员与调度总览', kind: 'view' },
            { code: 'dispatch.event.create', label: '创建事件', desc: '新建事件与二维码上报事件', kind: 'action' },
            { code: 'dispatch.event.update', label: '编辑事件', desc: '修改、关闭事件，代他人触发与取消紧急状态；不含重开事件', kind: 'action' },
            { code: 'dispatch.event.assign', label: '事件指派', desc: '把事件指派给人员；不含撤销人员派遣', kind: 'action' },
            { code: 'dispatch.event.delete', label: '删除事件', desc: '删除事件并保留审计留痕', kind: 'action' },
            { code: 'dispatch.event.reopen', label: '重开事件', desc: '重新打开已完成事件', kind: 'action' },
            { code: 'dispatch.personnel.dispatch', label: '人员派遣', desc: '按单位/成员派遣、撤销派遣', kind: 'action' },
            { code: 'dispatch.message.send', label: '消息单呼广播', desc: '发送单呼与广播消息', kind: 'action' },
            { code: 'dispatch.record.view', label: '调度日志', desc: '查看调度记录、消息历史与操作日志', kind: 'view' },
            { code: 'dispatch.record.export', label: '调度记录导出', desc: '导出本场事件汇总', kind: 'action' },
            { code: 'dispatch.terminal.use', label: '成员响应面板', desc: '使用本人响应终端并修改本人响应状态', kind: 'view' }
        ]
    },
    {
        code: 'display',
        label: 'Display',
        desc: '状态展示大屏',
        ops: [
            { code: 'display.view', label: '打开展示面板', desc: '查看状态展示大屏', kind: 'view' }
        ]
    },
    {
        code: 'rtls',
        label: '定位',
        desc: '实时定位、历史轨迹与地图设备',
        ops: [
            { code: 'rtls.live.view', label: '实时定位', desc: '查看实时定位地图与人员位置', kind: 'view' },
            { code: 'rtls.history.view', label: '历史轨迹', desc: '查询设备历史轨迹与定位采样', kind: 'view' },
            { code: 'rtls.map.manage', label: '地图与二维码管理', desc: '建筑、楼层、区域、标记与二维码点位', kind: 'action' }
        ]
    },
    {
        code: 'device',
        label: '设备管理',
        desc: '统一设备档案、接入授权与生命周期',
        ops: [
            { code: 'device.view', label: '查看设备', desc: '查看设备档案、接入信息与审计', kind: 'view' },
            { code: 'device.manage', label: '登记与维护设备', desc: '新增、编辑、停用、恢复、退役与归属变更', kind: 'action' },
            { code: 'device.delete', label: '删除设备', desc: '物理删除设备档案并保留历史追溯', kind: 'action' },
            { code: 'device.credential.manage', label: '设备接入凭据', desc: '生成、轮换、撤销设备接入凭据', kind: 'action' },
            { code: 'device.parser.manage', label: '解析模板管理', desc: '创建、编辑、发布、停用 JSON 解析模板并绑定设备', kind: 'action' },
            { code: 'device.data.view', label: '标准化设备数据', desc: '查看设备标准化数据与解析结果', kind: 'view' }
        ]
    },
    {
        code: 'inventory',
        label: '库存',
        desc: '归属与物资',
        ops: [
            { code: 'inventory.view', label: '库存查看', desc: '查看归属树与物资明细', kind: 'view' },
            { code: 'inventory.stock.adjust', label: '耗材数量调整', desc: '调整耗材实备数量并写入流水', kind: 'action' },
            { code: 'inventory.stock.manage', label: '耗材添加删除', desc: '新增 / 编辑 / 删除耗材条目', kind: 'action' },
            { code: 'inventory.asset.manage', label: '装备管理', desc: '新增 / 编辑 / 删除固定装备', kind: 'action' },
            { code: 'inventory.kit.manage', label: '装备包管理', desc: '新增 / 编辑 / 删除装备包', kind: 'action' },
            { code: 'inventory.move', label: '移动物资', desc: '把耗材、装备或装备包移动到其他归属', kind: 'action' },
            { code: 'inventory.log.view', label: '库存日志', desc: '查看授权归属范围内的库存流水与调整记录', kind: 'view' }
        ]
    },
    {
        code: 'forms',
        label: 'Forms',
        desc: '通用表单：模板、填写、提交记录与库存联动',
        ops: [
            { code: 'forms.view', label: '进入表单中心', desc: '打开表单中心与表单目录', kind: 'view' },
            { code: 'forms.template.manage', label: '管理表单模板', desc: '新建 / 编辑 / 复制 / 发布 / 停用表单', kind: 'action' },
            { code: 'forms.record.view', label: '查看我的提交', desc: '查看本人提交的表单记录', kind: 'view' },
            { code: 'forms.record.view_all', label: '查看全部提交', desc: '查看授权范围内他人的表单记录', kind: 'view' },
            { code: 'forms.record.edit', label: '修改提交记录', desc: '修改本人或授权范围内的提交记录', kind: 'action' },
            { code: 'forms.record.void', label: '作废提交记录', desc: '作废提交记录并保留审计', kind: 'action' },
            { code: 'forms.file.view', label: '查看表单附件', desc: '下载/查看表单中的照片与文件', kind: 'view' },
            { code: 'forms.stock.consume', label: '表单库存扣减', desc: '提交表单时执行库存消耗与流水', kind: 'action' },
            { code: 'forms.log.view', label: '表格日志', desc: '查看授权组织范围内的表单审计日志', kind: 'view' }
        ]
    },
    {
        code: 'org',
        label: '组织与人员',
        desc: '分局、单位、人员、账号与角色',
        ops: [
            { code: 'org.people.view', label: '查看人员档案', desc: '查看队员列表与档案详情', kind: 'view' },
            { code: 'org.people.manage', label: '维护人员档案', desc: '新增 / 编辑人员、证件与归属', kind: 'action' },
            { code: 'org.accounts.view', label: '查看账号', desc: '查看人员绑定的登录账号', kind: 'view' },
            { code: 'org.accounts.manage', label: '管理账号', desc: '开通账号、重置密码、分配权限角色', kind: 'action' },
            { code: 'org.roles.view', label: '查看权限角色', desc: '查看角色与授权范围', kind: 'view' },
            { code: 'org.roles.manage', label: '管理权限角色', desc: '创建 / 编辑 / 复制 / 停用 / 删除角色与授权', kind: 'action' },
            { code: 'org.structure.manage', label: '分局单位管理', desc: '维护分局与单位结构', kind: 'action' },
            { code: 'org.log.view', label: '人员档案日志', desc: '查看授权组织范围内的人员档案变更日志', kind: 'view' }
        ]
    },
    {
        code: 'system',
        label: '系统',
        desc: '系统设置、日志、审计与 PWA',
        ops: [
            { code: 'system.settings.view', label: '查看系统设置', desc: '查看系统设置内容（只读）', kind: 'view' },
            { code: 'system.settings.manage', label: '修改系统设置', desc: '保存系统设置与导航品牌配置', kind: 'action' },
            { code: 'system.logs.view', label: '查看日志', desc: '查看登录、设置与档案操作日志', kind: 'view' },
            { code: 'system.audit.view', label: '查看权限审计', desc: '查看角色与授权变更审计', kind: 'view' },
            { code: 'system.pwa.manage', label: 'PWA 管理', desc: '维护 PWA 图标与安装配置', kind: 'action' }
        ]
    },
    {
        code: 'wbgt',
        label: 'WBGT',
        desc: '热环境监测',
        ops: [
            { code: 'wbgt.view', label: '查看 WBGT', desc: '打开 WBGT 热环境页面', kind: 'view' }
        ]
    }
];

const PERMISSIONS = {};
const PERMISSION_IDS = [];
MODULES.forEach((mod) => {
    mod.ops.forEach((op) => {
        PERMISSIONS[op.code] = {
            label: op.label,
            desc: op.desc,
            kind: op.kind,
            module: mod.code,
            moduleLabel: mod.label
        };
        PERMISSION_IDS.push(op.code);
    });
});

/** 旧权限码 -> 新权限码（用于兼容旧调用与旧数据） */
const LEGACY_ALIASES = {
    'rms.dispatch': ['dispatch.view'],
    'rms.display': ['display.view'],
    'rms.control': ['dispatch.event.create', 'dispatch.event.update', 'dispatch.event.assign', 'dispatch.personnel.dispatch'],
    'rms.logs': ['dispatch.record.view'],
    // 已归并的 Dispatch 权限：历史授权在计算时自动映射到正式权限码
    'dispatch.event.view': ['dispatch.view'],
    'dispatch.personnel.view': ['dispatch.view'],
    'dispatch.event.close': ['dispatch.event.update'],
    'dispatch.event.emergency': ['dispatch.event.update'],
    'dispatch.personnel.unassign': ['dispatch.personnel.dispatch'],
    'rtls.view': ['rtls.live.view'],
    'rtls.history': ['rtls.history.view'],
    'rtls.manage': ['device.manage', 'device.delete', 'rtls.map.manage'],
    // 旧 GPS 设备管理授权继续覆盖设备管理的维护/删除；查看权限由操作权限隐式包含
    'rtls.device.manage': ['device.manage', 'device.delete'],
    'inventory.view': ['inventory.view'],
    'inventory.manage': ['inventory.stock.adjust', 'inventory.stock.manage', 'inventory.asset.manage', 'inventory.kit.manage', 'inventory.move'],
    'people.manage': ['org.people.manage'],
    'accounts.manage': ['org.accounts.manage'],
    'settings.manage': ['system.settings.manage'],
    'logs.view': ['system.logs.view'],
    'pwa.manage': ['system.pwa.manage']
};

/** 已废弃、没有等价权限的旧码：迁移时删除，计算时忽略 */
const REMOVED_CODES = [
    'dispatch.task.view',
    'dispatch.task.create',
    'dispatch.task.assign'
];

function isRemovedCode(code) {
    return REMOVED_CODES.indexOf(String(code || '').trim()) !== -1;
}

/** 旧权限码 -> 等价的新权限码集合；新码原样返回 */
function expand(code) {
    const c = String(code || '').trim();
    if (!c) return [];
    if (PERMISSIONS[c]) return [c];
    return (LEGACY_ALIASES[c] || []).slice();
}

/**
 * 存储层权限码展开：数据库中的旧权限码在计算范围时映射成新权限码，
 * 保证升级后历史授权继续有效；新码原样返回。
 */
function storedCodes(code) {
    return expand(code);
}

/** 仅取旧码的显式映射目标（即使旧码仍在目录中），用于授权范围同时落到新码 */
function aliasTargets(code) {
    const c = String(code || '').trim();
    return (LEGACY_ALIASES[c] || []).slice();
}

function isViewCode(code) {
    const def = PERMISSIONS[code];
    return !!(def && def.kind === 'view');
}

/** 模块 -> 用于导航/页面可见性的查看权限码 */
const MODULE_VIEW = {};
MODULES.forEach((mod) => {
    const view = mod.ops.find((op) => op.kind === 'view');
    if (view) MODULE_VIEW[mod.code] = view.code;
});

function moduleOf(code) {
    const def = PERMISSIONS[code];
    return def ? def.module : '';
}

/**
 * 查看权限被同模块的操作权限隐式包含：
 * 拥有 dispatch.event.create 即视为拥有 dispatch.view。
 * 存储层不自动写入，取消最后一个操作权限后查看权限自然消失。
 */
const IMPLIED_BY = {};
MODULES.forEach((mod) => {
    const view = MODULE_VIEW[mod.code];
    if (!view) return;
    IMPLIED_BY[view] = mod.ops.filter((op) => op.kind !== 'view').map((op) => op.code);
});

function impliedCodes(code) {
    return (IMPLIED_BY[code] || []).slice();
}

module.exports = {
    MODULES,
    PERMISSIONS,
    PERMISSION_IDS,
    LEGACY_ALIASES,
    REMOVED_CODES,
    isRemovedCode,
    MODULE_VIEW,
    IMPLIED_BY,
    expand,
    storedCodes,
    aliasTargets,
    impliedCodes,
    isViewCode,
    moduleOf
};
