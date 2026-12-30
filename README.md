# AREON

**Advanced Response & Emergency Operations Network**
**先进应急响应与行动协同网络**

## 项目简介

面向赛事活动保障与应急响应的组织协同平台：队员档案、现场响应调度（RMS）、实时定位（RTLS）、热环境监测（WBGT）、设备接入与管理、库存装备与通用表单。
## 功能

- **RMS**：现场响应终端、事件调度台、状态大屏、地图大屏
- **RTLS**：实时定位与地图配置dispatch.html
- **设备管理**：设备档案与位置、MQTT / GB28181 / RS232 串口接入、解析模板、设备告警模块与现场串口客户端
- **WBGT**：黑球温度大屏
- **库存与装备**：按组织归属管理耗材、装备与装备包，记录移动流水
- **表单中心**：表单模板、现场填写、提交记录、附件与库存联动扣减
- **PWA**：可以将网站添加为PWA模式，在一定程度上减少多终端适配到成本

## WBGT 探头

平台订阅 MQTT 主题，载荷为探头一行文本，例如：

```text
W25.3C:T28.1C:T32.4C:H42.0%LR
```

串口探头通过 **设备管理** 页面的 RS232 串口接入，利用 **AREON Serial Client**（`tool/areon-serial-client`）进行接入，按解析模板输出标准数据。

## 企业微信通知模块功能

平台通知由统一通知系统按规则投递：站内消息（通知中心）；
企业微信、Webhook、SMTP 邮件，须在 **系统设置-通知** 中配置参数并启用对应规则与通知方式。
企业微信使用**自建应用消息**（[message/send](https://developer.work.weixin.qq.com/document/path/90236)）

PS：可以解决小组织遇到的多种终端设备推送信息配置麻烦的问题

1.. 队员档案里的手机号就是企业微信绑定手机号：系统用 `user/getuserid` 换取 UserID 后逐个私聊发送 **未绑定手机号的账号收不到企业微信消息**。

## 页面入口

安装完成后登录，再打开：

| 模块 | 路径 |
|------|------|
| 登录 | `/login.php` |
| 门户工作台 | `/dashboard.php` |
| 响应终端（队员手机端） | `/rms/` |
| 事件调度台 | `/rms/dispatch.html` |
| 状态大屏 | `/rms/display.html` |
| 地图大屏 | `/rms/map_display.html` |
| 外部上报表格 | `/rms/report.html` |
| 呼叫详情 / 人员详情 / 终端事件详情 | `/rms/event/detail/:id`、`/rms/personnel/detail/:id`、`/rms/terminal/event/:id` |
| 设备管理、设备告警与解析模板 | `/device/devices.html`、`/device/alarms.html`、`/device/parsers.html` |
| 地图配置（建筑→楼层与平面图→标记与区域→二维码） | `/rtls/map_settings.html`，可用 `?tab=` 直达某一步 |
| 证件人员综合管理 | `/admin_edit.php` |
| 权限管理 | `/permissions.php` |
| 系统设置 | `/system_settings.php` |
| 操作日志 | `/login_logs.php` |
| 库存与装备 | `/inventory/` |
| 表单中心 | `/forms/` |
| 热环境监测（WBGT） | `/wbgt/` |
| 成员公开检索 | `/search.php` |


## 架构

```mermaid
flowchart LR
  browser[浏览器] --> server["server.js"]
  server --> portal[门户]
  server --> rms[RMS]
  server --> rtls[RTLS]
  server --> device[设备管理]
  server --> inventory[库存]
  server --> forms[表单]
  server --> wbgt[WBGT]
  portal --> mysql[(MySQL)]
  rms --> mysql
  rtls --> mysql
  device --> mysql
  inventory --> mysql
  forms --> mysql
  wbgt --> mysql
  rtls --> mqtt[MQTT]
  device --> mqtt
  wbgt --> mqtt
  wbgt --> pg[(PostgreSQL)]
  probe[探头 / 串口设备] --> fwd[RS232 串口 / 现场客户端]
  fwd --> device
  te[定位终端] --> mqtt
```

## 部署

首次安装会在本机生成 `.env` 并写入 `SESSION_SECRET`、数据库密码等。
安装页同时支持填写可选的 WBGT 热环境数据库、MQTT / GB28181 / RS232 设备接入配置与网络/组织设置；未填写的项可在首次登录后到**系统设置** 补改。

根目录 `.env` 的 `SESSION_SECRET` 必须是至少 16 位强随机串；未配置或仍是示例值时服务拒绝进入业务模式。

```bash
1.拉取仓库
2.npm install 命令用来安装模块
3.npm start 命令启动服务并在浏览器打开终端输出的网址开始初始配置（安装页会创建 .env 并建表）
4.初始配置结束后服务会自动终止
5.使用npm start 命令再次启动服务
```

已安装环境升级：不要删除现有 `.env` 和 `install.lock`。启动时不再删除旧表 `dispatch_logs`。生产库启用 `SCHEMA_MANAGED=1` 时，结构变更需先执行对应迁移脚本（应用启动会校验必需迁移）；代码更新与新增系统设置默认值需重启服务后生效。非保障期间请在系统设置里关闭公开上报。


## PWA

**前提**

1. **必须用 HTTPS 域名访问**。Service Worker 与 **添加到主屏幕** 只在安全上下文生效。
2. 走反向代理时，把根目录 `.env` 的 `TRUST_PROXY` 设为 `1`，否则登录 Cookie 可能异常。

**图标**：只需一张 **512×512 的 PNG**，放到 `apps/_shared/public/pwa/icon-source.png`，
或在 **系统设置-PWA-应用图标** 直接上传，不需要处理图片

**安装名称 / 短名称 / 主题色**：**系统设置-PWA** 更改。

**手机安装**：安卓 Chrome 打开会提示安装；苹果 Safari 点 **分享-添加到主屏幕** 。

**离线服务**

- Service Worker缓存应用外壳与静态资源，缓存策略写在 `apps/_shared/public/pwa/sw.js`。
- 断网/弱网时响应终端可继续切换状态、包括接受/拒绝指派、上报事件、紧急报警；操作先存本机队列，恢复后进行状态回传。

### 依赖

| 必需 | 说明 |
|------|------|
| Node.js 20.9+ | |
| MySQL | 账号需要有创建和修改数据库的权限 |

| 可选 | 说明 |
|------|------|
| PostgreSQL | 不用 WBGT 可留空 |
| MQTT Broker | RTLS / WBGT / 设备管理实时数据 |

## 许可

Copyright © 2026 pqzou

本仓库按 [PolyForm Noncommercial License 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0) 授权，全文见 [`LICENSE`](./LICENSE)。

非商业用途下可以免费使用、修改与分发，须保留许可与署名。修改版须标明基于本项目，不得删除或伪造署名，也不得声称本软件由你独立开发。商业用途需要授权。

欢迎通过 Issue 反馈问题，也欢迎 Pull Request。贡献者对其提交并被合并的代码保留著作权，合并不发生权利转让；该部分随本仓库按同一许可向公众提供，贡献者将出现在 Git 提交记录与贡献者列表中。

## 项目贡献者（Contributors）

<a href="https://github.com/NorthCoastMedic/dispatch-system/graphs/contributors" target="_blank">
  <img src="https://contrib.rocks/image?repo=NorthCoastMedic/dispatch-system"  alt="项目贡献者"/>
</a>

