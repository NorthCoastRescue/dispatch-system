# AREON

**Advanced Response & Emergency Operations Network**
**先进应急响应与行动协同网络**

## 项目简介

面向 **赛事活动保障与应急响应** 的组织协同平台：队员档案、现场响应调度（RMS）、实时定位（RTLS）、热环境监测（WBGT）、设备接入与管理、库存装备与通用表单。

系统正式名称、业务边界与架构原则见 [AREON 总体架构与技术规范](_dev/docs/00_项目基准/AREON_总体架构与技术规范.md)；完整文档导航见 [_dev/docs/README.md](_dev/docs/README.md)。


## 功能

- **门户**：统一登录、队员档案、公开检索、系统设置、顶栏导航
- **RMS**：现场响应终端（手机端事件详情为独立页面，顶部返回可按站内轨迹回到上一页）、事件调度台、状态大屏、地图大屏；急救表单可配置；弱网队列在浏览器本地
- **RTLS**：实时定位与地图配置（建筑→楼层与平面图→标记与区域→二维码）；实时地图已并入调度台，`/rtls/` 会跳转到 `/rms/dispatch.html`；默认适配 OwnTracks MQTT
- **设备管理**：设备档案与位置、MQTT / GB28181 / RS232 串口接入、解析模板、设备告警规则与现场串口客户端
- **WBGT**：湿球黑球温度大屏（MQTT 订阅探头数据，并展示设备管理接入的标准化 WBGT 设备、历史趋势与热应激风险等级）
- **库存与装备**：按组织归属管理耗材、装备与装备包，记录移动流水
- **表单中心**：表单模板、现场填写、提交记录、附件与库存联动扣减
- **PWA**：整站可「添加到手机主屏幕」，只有一个入口（门户）；断网时响应终端仍可切换状态，联网后自动上传
- **首次安装**：显示安装页面，在第一次安装结束后写入lock文件
- **亮色 / 暗色**：所有页面两套主题，账户菜单里切换，也可跟随系统


## 界面

所有模块共用一套样式，入口是 `apps/_shared/public/workspace.css`：

- **颜色、边框、阴影**：用 `--work-*` 变量，亮色和暗色各一套值。旧的 `--pt-*` 变量已映射到同一组颜色，老页面不用改也能跟着变。
- **通用组件**：顶栏 `.workbar`、页面 `.work-page`、面板 `.work-panel`、按钮 `.work-button`（`.primary` / `.danger` / `.small`）、输入框 `.work-field`、表格 `.work-table`、提示 `.work-message`、弹窗 `.work-modal`。
- **模块样式**：写在各自目录里，例如 `inventory.css`、`forms.css`、`rms/public/css/console.css`。共享文件只放通用部分。
- **提示与确认框**：Toast 提示与通知中心由 `feedback.js` / `feedback.css` 负责，确认 / 提示 / 输入对话框由 `ui.js` 统一提供，配色同样取自上面的变量。
- **动画**：只用在下拉、弹窗、提示条、标签切换和按钮按下，时长都在 200ms 以内。系统开启"减少动态效果"时不播放。
- **不用 Tailwind、不用 Google Fonts**：页面里已经没有这两个外部依赖，字体用系统自带的。

新增页面时直接复用上面的 class，和其它页面保持一致即可。改了 CSS 或 JS 后，记得把页面里引用的 `?v=` 版本号改掉，否则 Service Worker 会先返回旧文件。


## WBGT 探头

平台订阅 MQTT 主题 `wbgt/#`，载荷为探头一行文本，例如：

```text
W25.3C:T28.1C:T32.4C:H42.0%LR
```

串口探头现推荐通过「设备管理」的 RS232 串口接入或 **AREON Serial Client**（`tool/areon-serial-client`）接入，按解析模板落为标准化数据；旧的 **WBGT 串口转发器** 已标记废弃（`tool/wbgt-forwarder(标记废弃)`），仅保留为旧版 `wbgt/#` 主题的来源。
WBGT大屏默认看传感器 `1`。MQTT Broker 在「系统设置 → 设备接入 → MQTT」统一配置（不再使用 `apps/wbgt/.env` 的 `MQTT_BROKER`），必须和外部 MQTT 发布端指向同一台 broker。

RTLS 旧版定位主题与 WBGT 主题共用同一系统设置 MQTT 连接参数，主题互相独立（旧版 OwnTracks 默认 `owntracks/#`，WBGT `wbgt/#`）；设备管理模块使用统一主题 `areon/{组织ID}/devices/{设备编号}/up`，同样复用该连接参数。


## 企业微信通知（自建应用）

平台通知由统一通知系统按规则投递：站内消息（右上角铃铛 / 通知中心）始终可用；
企业微信、Webhook、SMTP 邮件属于外部渠道，须在「系统设置 → 通知」中启用对应规则与「通知方式」后才会外发。
企业微信使用**自建应用消息**（[message/send](https://developer.work.weixin.qq.com/document/path/90236)）
单独发送给个人，不再使用群机器人 Webhook（群机器人配置已停用，仅作留档）。

1. 企业微信后台创建自建应用，记录 `AgentId` 与 `Secret`；在「我的企业 → 企业信息」取 `CorpID`。
2. 把本服务器出口 IP 加入「我的企业 → 安全 → 可信企业 IP」（应用消息接口要求）。
3. 门户「系统设置 → 通知 → 通知方式 → 企业微信」填写 企业ID / AgentId / Secret；
   也可在「系统设置 → RMS → 企业微信通知」维护，或写入 `apps/rms/.env` 的 `WECOM_CORP_ID`、`WECOM_AGENT_ID`、`WECOM_SECRET`。


### 家宽动态 IP 与反向代理（errcode 60020）

自建应用接口要求调用方的出口 IP 在「企业可信IP」白名单内。家宽是动态 IP，一变就报
`60020 not allow to access from your ip`。若有一台固定公网 IP 的云服务器（例如用于备案 / 隐藏端口的反代机），
可让企业微信接口调用从云服务器出去，白名单里只填云服务器 IP：

1. 企业微信后台「企业可信IP」填**云服务器**的出口 IP。
2. 云服务器 nginx 增加一段转发（把 `<随机串>` 换成自己的随机字符串，避免被外人当跳板）：

    ```nginx
    location ^~ /wecom-api-<随机串>/ {
        proxy_pass https://qyapi.weixin.qq.com/;
        proxy_ssl_server_name on;
        proxy_set_header Host qyapi.weixin.qq.com;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_read_timeout 30s;
    }
    ```

3. 门户「系统设置 → 通知 → 通知方式 → 企业微信 → 接口根地址」填 `https://你的域名/wecom-api-<随机串>`（也可在「系统设置 → RMS → 企业微信通知」维护）；
   还可填「反代校验密钥」，请求会带 `X-Proxy-Key` 头，在 nginx 里加
   `if ($http_x_proxy_key != "同一段随机串") { return 403; }` 只允许本站调用。
   留空「接口根地址」即恢复直连官方域名。
4. 队员档案里的手机号就是企业微信绑定手机号：系统用 `user/getuserid` 换取 UserID 后逐个私聊发送；
   未绑定手机号的账号收不到企业微信消息。
5. 规则决定“什么事件、通知谁、走哪些方式”：RMS 事件类通知（新事件、更新、完成、重开、指派、接受/拒绝/到场、紧急报警等）及设备告警、WBGT 风险等，按「系统设置 → 通知」里的规则启用对应渠道后才外发；未命中规则或未勾选外部渠道时只发站内消息。单呼/广播按调度台发送时选择的渠道（终端 / 企业微信 / 全部）直接发送，规则不二次外发。
6. 接收对象按事件组织范围、账号有效、成员在职与权限筛选：指派、取消指派发给被指派队员；
   单呼/广播发给选中的队员；事件发布/更新/完成/重开、接受/拒绝/到场与紧急报警
   发给事件范围内具备调度台权限的成员（动作发起人一般被排除），紧急报警不受个人静默时段限制。
   调度台的「本次指挥官」设置仅对旧版通知引擎（`rms.notification_engine=legacy`）生效，
   默认统一通知引擎以通知规则为准。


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
| RTLS 大屏 | `/rtls/`（跳转到事件调度台） |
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
  browser[浏览器] --> server["server.js 单端口"]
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
  te[终端 OwnTracks] --> mqtt
```

更完整的系统定位与组织模型见 [AREON 总体架构与技术规范](_dev/docs/00_项目基准/AREON_总体架构与技术规范.md)；
接口与实时通信见 [AREON API 技术规范](_dev/docs/00_项目基准/AREON_API技术规范.md)；
权限目录与授权规则见 [AREON 权限体系技术规范](_dev/docs/00_项目基准/AREON_权限体系技术规范.md)；
身份、令牌与安全防护见 [AREON 认证与安全技术规范](_dev/docs/00_项目基准/AREON_认证与安全技术规范.md)；
数据库结构、组织范围与迁移治理见 [AREON 数据库架构与数据治理技术规范](_dev/docs/00_项目基准/AREON_数据库架构与数据治理技术规范.md)；
设备管理、通知系统、UI/UX 与测试发布规范见 [_dev/docs/README.md](_dev/docs/README.md)。


## 部署

仓库只带 `.env.example`，不含填好的 `.env`。首次安装会在本机生成 `.env` 并写入 `SESSION_SECRET`、数据库密码等，不要把 `.env` 提交进 Git。
安装页同时支持填写可选的 WBGT 热环境数据库、MQTT / GB28181 / RS232 设备接入配置与网络/组织设置；未填写的项可在首次登录后到「系统设置」补改。

根目录 `.env` 的 `SESSION_SECRET` 必须是至少 16 位强随机串；未配置或仍是示例值时服务拒绝进入业务模式。

```bash
1.拉取仓库
2.npm install 命令用来安装模块
3.npm start 命令启动服务并在浏览器打开终端输出的网址开始初始配置（安装页会创建 .env 并建表）
4.初始配置结束后服务会自动终止
5.使用npm start 命令再次启动服务
```

已安装环境升级：不要删除现有 `.env` 和 `install.lock`。启动时不再删除旧表 `dispatch_logs`。生产库启用 `SCHEMA_MANAGED=1` 时，结构变更需先执行对应迁移脚本（应用启动会校验必需迁移）；代码更新与新增系统设置默认值需重启服务后生效。非保障期间请在系统设置里关闭公开上报；活动期建议填写上报凭证，用 `/rms/report.html?token=...` 分发。


## 开源部署与品牌信息

- 平台正式名称为 **AREON**（先进应急响应与行动协同网络）；平台名称（同时作为平台简称与登录页标题）、Logo、页脚版权与标语、公开网站与公开档案检索入口都在「系统设置 → 系统信息」维护，首次安装页也可填写平台名称、Logo、公开网站与页脚。
- 分局、站点、单位、成员属于业务数据，在「证件人员综合管理 → 组织与单位」和成员档案中维护，不写死在代码里。
- 根 `.env` 的 `DEFAULT_BRANCH_NAME` 只决定首次建库时创建的默认分局名称，之后可在后台改名。
- 主要业务页面标题在页面名后追加平台名称；平台配置为空或读取失败时回落到内置默认值，不会白屏。


## PWA（添加到手机主屏幕）

整站是**一个 PWA**，`start_url` 固定为门户 `/dashboard.php`，装上后默认进门户；有网时门户内所有功能（含 RTLS / WBGT）照常使用。

**前提**

1. **必须用 HTTPS 域名访问**（或 `localhost`）。Service Worker 与「添加到主屏幕」只在安全上下文生效，用 `http://内网IP:端口` 打开不生效。
2. 走反向代理时，把根目录 `.env` 的 `TRUST_PROXY` 设为 `1`，否则登录 Cookie 可能异常。

**图标**：只需一张 **512×512 的 PNG**，放到 `apps/_shared/public/pwa/icon-source.png`，
或在「系统设置 → PWA → 应用图标」直接上传（服务端会重新编码成标准 PNG）。启动时会自动派生
`icon-192.png`、`icon-512.png`、`icon-maskable-512.png`、`apple-touch-icon.png`（180×180），不需要自己切图。

**安装名称 / 短名称 / 主题色**：「系统设置 → PWA」里改；留空则依次回落到「平台简称」「平台名称」和 `#0056b3`。
manifest 由 `/platform/pwa/manifest.webmanifest` 动态生成。

**手机安装**：安卓 Chrome 打开会提示安装；苹果 Safari 点「分享 → 添加到主屏幕」。

**离线行为**

- Service Worker（`/sw.js`，根作用域）缓存应用外壳与静态资源，缓存策略写在 `apps/_shared/public/pwa/sw.js`。
- 断网/弱网时响应终端可继续切换状态、接受/拒绝指派、上报事件、紧急报警；操作先存本机队列，恢复后按序自动回传。
- `/api/*` 与 socket.io **永不缓存**；门户页面按需存离线快照，出现登录页时会清空快照，避免换账号后串号。
- 改动缓存策略后，请把 `sw.js` 顶部的 `VERSION` 加一，旧缓存会自动清理。


### 依赖

| 必需 | 说明 |
|------|------|
| Node.js 20.9+ | |
| MySQL | 安装页账号需要有建库权限 |

| 可选 | 说明 |
|------|------|
| PostgreSQL | 不用 WBGT 可留空 |
| MQTT Broker（如 Mosquitto、EMQX等） | RTLS / WBGT / 设备管理实时数据（MQTT 接入） |

浏览器端的地图（Leaflet）、图表（ECharts）、平面图 PDF 渲染（pdf.js）和导出 PDF（html2pdf）仍从公共 CDN 加载。内网或断网部署时，这几处地图和图表会显示不出来；如需离线使用，要先把这些库下载到本地，再改掉页面里的引用地址。


## 许可

Copyright © 2026 pqzou

本仓库按 [PolyForm Noncommercial License 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0) 授权，全文见 [`LICENSE`](./LICENSE)。

非商业用途下可以免费使用、修改与分发，须保留许可与署名。修改版须标明基于本项目，不得删除或伪造署名，也不得声称本软件由你独立开发。商业用途不允许。

欢迎通过 Issue 反馈问题，也欢迎 Pull Request。贡献者对其提交并被合并的代码保留著作权，合并不发生权利转让；该部分随本仓库按同一许可向公众提供，贡献者将出现在 Git 提交记录与贡献者列表中。

## 项目贡献者（Contributors）

<a href="https://github.com/NorthCoastMedic/dispatch-system/graphs/contributors" target="_blank">
  <img src="https://contrib.rocks/image?repo=NorthCoastMedic/dispatch-system"  alt="项目贡献者"/>
</a>

