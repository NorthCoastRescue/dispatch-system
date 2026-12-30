'use strict';

/**
 * 权限接线静态测试（不启动服务、不连接数据库）
 *
 * 校验关键 API / 页面 / 附件入口是否确实挂了对应权限中间件，
 * 防止后续改动把后端授权悄悄改成“仅前端隐藏按钮”。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');
function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('调度：成员面板 / 事件删除 / 导出 / 地图点位均受权限控制', () => {
    const src = read('apps/rms/index.js');
    assert.match(src, /permMiddleware\('dispatch\.terminal\.use'/, '成员面板页面缺少独立权限');
    assert.match(src, /app\.delete\('\/api\/events\/:id', permMiddleware\('dispatch\.event\.delete'/, '事件删除接口缺少权限');
    assert.match(src, /app\.post\('\/api\/export\/activity-summary', permMiddleware\('dispatch\.record\.export'/, '导出接口缺少权限');
    assert.match(src, /app\.get\('\/api\/map\/qr-points'[\s\S]{0,1600}allowedScopes\(user, 'dispatch\.view'\)/,
        '地图事件点位未按调度查看范围过滤');
});

test('成员响应面板：本人响应状态接口需面板授权', () => {
    const src = read('apps/rms/index.js');
    assert.match(src, /mine && !permissions\.hasPermission\(user, 'dispatch\.terminal\.use'\)/,
        '本人响应状态接口缺少 dispatch.terminal.use 校验');
    assert.match(src, /hasPermission\(user, 'dispatch\.terminal\.use'\)\) return user;/,
        '本人操作缺少成员面板独立授权回退');
});

test('展示页仅持有 display.view 也能读取事件详情', () => {
    const src = read('apps/rms/index.js');
    assert.match(src, /app\.get\('\/api\/events\/:id', requireAnyPerm\(\['dispatch\.view', 'display\.view'\]/);
});

test('权限收口：旧 Dispatch 权限码与任务接口已从后端移除', () => {
    const src = read('apps/rms/index.js');
    ['dispatch.event.view', 'dispatch.personnel.view', 'dispatch.event.close',
        'dispatch.event.emergency', 'dispatch.personnel.unassign',
        'dispatch.task.view', 'dispatch.task.create', 'dispatch.task.assign'].forEach((code) => {
        assert.strictEqual(src.indexOf(code), -1, '仍存在旧权限码: ' + code);
    });
    assert.strictEqual(src.indexOf("'/api/tasks"), -1, '仍存在任务接口路由');
    assert.match(src, /app\.get\('\/api\/dispatch\/subjects'/, '可直接指派成员的候选接口已丢失');
});

test('/rms/index.html 仅依赖 dispatch.terminal.use，不依赖 dispatch.view', () => {
    const src = read('apps/rms/index.js');
    assert.match(src, /const terminalPageMiddleware = permMiddleware\('dispatch\.terminal\.use'/, '成员面板页面权限不正确');
    assert.match(src, /app\.get\('\/index\.html', terminalPageMiddleware/, '成员面板页面缺少独立权限中间件');
    assert.match(src, /app\.get\('\/', terminalPageMiddleware/, '成员面板根路径缺少独立权限中间件');
});

test('Socket 实时操作使用收口后的权限码', () => {
    const src = read('apps/rms/index.js');
    assert.match(src, /socket\.on\('complete_event'[\s\S]{0,320}requirePermCode\('dispatch\.event\.update'\)/,
        '完成事件 Socket 未使用 dispatch.event.update');
    assert.match(src, /socket\.on\('trigger_emergency'[\s\S]{0,260}'dispatch\.event\.update'/,
        '触发紧急状态 Socket 未使用 dispatch.event.update');
    assert.match(src, /socket\.on\('cancel_emergency'[\s\S]{0,260}'dispatch\.event\.update'/,
        '取消紧急状态 Socket 未使用 dispatch.event.update');
    assert.match(src, /socket\.on\('unassign_event'[\s\S]{0,420}requirePermCode\('dispatch\.personnel\.dispatch'\)/,
        '撤销派遣 Socket 未使用 dispatch.personnel.dispatch');
});

test('RTLS：设备管理权限已归并到设备模块，地图管理权限独立', () => {
    const src = read('apps/rtls/app.core.js');
    assert.match(src, /function requireDeviceApi[\s\S]{0,300}device\.manage/);
    assert.doesNotMatch(src, /rtls\.device\.manage/, 'RTLS 不再引用已移除的 GPS 设备管理权限');
    assert.match(src, /function requireMapApi[\s\S]{0,300}rtls\.map\.manage/);
    assert.match(src, /uploads\/kml[\s\S]{0,300}rtls\.map\.manage/, 'KML 下载缺少地图管理权限');
    assert.match(src, /uploads\/floorplans[\s\S]{0,300}rtls\.live\.view/, '平面图下载缺少查看权限');
    assert.match(src, /function bindingAllowedFor[\s\S]{0,500}hasPermissionIn/,
        '设备绑定对象未按组织范围过滤');
    assert.match(src, /visible = visible\.filter\(\(item\) => bindingAllowedFor/,
        '当前定位未过滤跨组织绑定设备');
});

test('库存：数量调整与日志使用独立权限码', () => {
    const src = read('apps/inventory/index.js');
    assert.match(src, /\['inventory\.stock\.adjust', 'inventory\.stock\.manage'\]/);
    assert.match(src, /app\.put\('\/api\/stock\/:id', stockEdit/);
    assert.match(src, /store\.adjustStockQuantity\(db, req\.params\.id/);
    assert.match(src, /requirePerm\('inventory\.log\.view'\)/);
    assert.match(src, /app\.get\('\/api\/logs', logView/);
});

test('调度：REST 初次指派与撤销使用不同权限，响应状态代操作只接受人员派遣', () => {
    const src = read('apps/rms/index.js');
    assert.match(src, /const eventAssignOrgPerm = permMiddleware\('dispatch\.event\.assign'/);
    assert.match(src, /app\.post\('\/api\/events\/:id\/responders', eventAssignOrgPerm/);
    assert.match(src, /app\.delete\('\/api\/event-responders\/:id', dispatchOrgPerm/);
    assert.match(src, /const canManage = permissions\.hasPermission\(user, 'dispatch\.personnel\.dispatch'\);/);
    assert.doesNotMatch(src, /const canManage = canControl\(req\)/);
});

test('RTLS：全局轨迹清理只允许全局设备管理范围', () => {
    const src = read('apps/rtls/app.core.js');
    assert.match(src, /setup\/positions\/purge[\s\S]{0,500}allowedScopes\(user, 'device\.manage'\)\.all/);
});

test('表格：独立日志接口与附件查看权限', () => {
    const src = read('apps/forms/index.js');
    assert.match(src, /app\.get\('\/api\/logs', requirePerm\('forms\.log\.view'\)/);
    assert.match(src, /requireAnyPerm\(\['forms\.record\.view', 'forms\.record\.view_all'\]\)/);
    assert.match(src, /requireAnyPerm\(\['forms\.view', 'forms\.file\.view'\]\)/);
    assert.match(src, /canViewSubmission\(user, sub, 'forms\.file\.view'\)/);
    assert.match(src, /siteId: submissionSiteId\(sub\)/, '编辑表单库存时必须保留原提交站点范围');
});

test('Portal：日志种类按模块权限过滤且日志页不再只依赖系统日志权限', () => {
    const src = read('apps/portal/app.js');
    assert.match(src, /app\.get\('\/login_logs\.php', requireLogin/);
    assert.match(src, /k\.id === 'event' \|\| k\.id === 'message' \|\| k\.id === 'status'\) return canDispatchLogs/);
    assert.match(src, /k\.id === 'profile'\) return canProfileLogs/);
    assert.match(src, /href\.indexOf\('\/rms\/'\) === 0\) return 'dispatch\.terminal\.use'/);
});

test('Portal 资质修改/删除按资质所属成员反查后再做组织授权', () => {
    const src = read('apps/portal/app.js');
    assert.match(src, /body\.review_cert[\s\S]{0,700}Number\(rows\[0\]\.member_id\) !== vid/);
    assert.match(src, /body\.update_cert_info[\s\S]{0,900}Number\(certRows\[0\]\.member_id\) !== vid/);
    assert.match(src, /body\.del_cert[\s\S]{0,700}Number\(rows\[0\]\.member_id\) !== vid/);
    assert.match(src, /DELETE FROM \$\{table\} WHERE id=\? AND member_id=\?/, '删除资质必须同时限定资质与成员');
});

test('权限预览令牌始终绑定发起预览的管理员账号', () => {
    const src = read('apps/portal/app.js');
    assert.match(src, /permission_preview\.php[\s\S]{0,1200}sess\.actorUserId.*user\.id/);
    assert.match(src, /preview-session\/close[\s\S]{0,700}sess\.actorUserId.*req\.accessUser\.id/);
    assert.match(src, /preview\/action[\s\S]{0,900}sess\.actorUserId.*req\.accessUser\.id/);
});

test('审计日志查询支持组织范围过滤', () => {
    const src = read('apps/_shared/authSecurity.js');
    assert.match(src, /opts\.scope/);
    assert.match(src, /scopeCondition\(opts\.scope/);
});

test('权限审计与账号有效权限读取使用完整组织范围，不降级为分局过滤', () => {
    const src = read('apps/portal/app.js');
    assert.match(src, /app\.get\('\/api\/access\/audit'[\s\S]{0,1800}scopeCondition\(scopes, \{/);
    assert.match(src, /app\.get\('\/api\/access\/users\/:id\/effective'[\s\S]{0,1800}hasPermissionIn\(actor, 'org\.roles\.view'/);
    assert.match(src, /app\.get\('\/api\/access\/roles\/:id'[\s\S]{0,1000}角色授权不在当前查看范围/);
});

test('Socket 事件提醒按事件范围和 dispatch.view 逐人下发', () => {
    const src = read('apps/rms/index.js');
    assert.match(src, /emitDispatchAlert\('event_alert'[\s\S]{0,800}\{ eventId, excludeUserId: addUser\.id \}/);
    assert.match(src, /emitDispatchAlert\('public_report_alert'[\s\S]{0,200}\{ eventId \}/);
    assert.doesNotMatch(src, /socket\.broadcast\.emit\('event_alert'/);
    assert.doesNotMatch(src, /io\.emit\('emergency_alert_broadcast'/);
});

test('表单模板具备组织归属并在写操作时校验', () => {
    const schema = read('apps/forms/lib/schema.js');
    const src = read('apps/forms/index.js');
    assert.match(schema, /branch_id INT UNSIGNED NOT NULL DEFAULT 0/);
    assert.match(schema, /site_id INT UNSIGNED NOT NULL DEFAULT 0/);
    assert.match(src, /templateOrgForWrite\(user/);
    assert.match(src, /templateOrgAllowed\(user, row\)/);
});

test('系统设置不再向浏览器返回密钥明文', () => {
    const settings = read('apps/_shared/systemSettings.js');
    const server = read('server.js');
    assert.match(settings, /function redactSettingsForClient\(settings\)/);
    assert.match(settings, /bag\[key\] = String\(bag\[key\] \|\| ''\)\.trim\(\) \? SECRET_MASK : ''/);
    assert.match(server, /app\.get\('\/api\/runtime-config'/);
    assert.match(server, /app\.get\('\/api\/system-settings'[\s\S]{0,500}system\.settings\.view/);
});
