# AREON

Advanced Response & Emergency Operations Network，先进应急响应与行动协同网络。

给赛事保障和应急救援队伍用的一套网页系统。队员用手机接任务、报状态，调度员在电脑上派人、看地图，装备耗材、队员证件和现场表单也在里面管。

所有模块跑在同一个 Node.js 服务里，共用一个端口（默认 12000）和一个 MySQL 库。

## 功能

- 响应调度（RMS）：队员手机端、调度台、状态大屏、地图大屏，还有一个不用登录就能填的外部上报页
- 实时定位（RTLS）：队员和设备的位置直接显示在调度台地图上，室内可以按建筑、楼层上传平面图
- 设备管理：支持 MQTT、GB28181 和 RS232 串口设备，可以配解析模板和告警
- 热环境监测（WBGT）：显示湿球黑球温度、历史曲线和热应激风险
- 库存与装备：耗材、装备、装备包，出入库有流水
- 表单中心：自己做表单模板，现场填写，可以带附件，也可以填完自动扣库存
- 队员档案、证件和权限管理
- 通知：站内消息、企业微信、Webhook、邮件

## 安装

需要先装好：

- Node.js 20.9 或更高版本
- MySQL 8.0 或更高版本。5.7 不行，建表用的 `utf8mb4_0900_ai_ci` 排序规则它没有。账号要有建库和建表权限
- PostgreSQL，可选，用来存 WBGT 历史数据
- MQTT Broker，可选，接定位终端、WBGT 探头和其他 MQTT 设备时才需要

```bash
git clone https://github.com/NorthCoastRescue/dispatch-system.git
cd dispatch-system
npm install
npm start
```

浏览器打开 `http://localhost:12000`，会自动跳到安装页。填好平台信息、管理员账号和 MySQL 连接，其他选填项可以先空着，以后在系统设置里补。

装完后程序会自己退出，这是正常的，再运行一次 `npm start` 就能登录了。

安装页会生成 `.env`，里面有数据库密码和会话密钥，不要提交到 Git，也不要发给别人。

### 放到公网

用 nginx 或 Caddy 反向代理并配好 HTTPS，然后把根目录 `.env` 里的 `TRUST_PROXY` 改成 `1`，重启。不改的话登录可能会有问题。

外部上报页 `/rms/report.html` 默认是打开的，谁拿到地址都能提交。没有活动时去「系统设置 → RMS → 公开上报」关掉。有活动时建议设一个上报凭证，把带 `?token=凭证` 的链接发给现场的人。

### 升级

先备份数据库，再拉新代码，运行 `npm install`，然后重启。`.env` 和 `apps/_shared/data/install.lock` 不要删。

如果 `.env` 里写了 `SCHEMA_MANAGED=1`，程序启动时会检查数据库迁移，缺了就不启动，并在报错里列出缺哪几个。对应的脚本在 `scripts/migrate`，跑完再启动。

## 页面地址

| 页面 | 地址 |
|------|------|
| 登录 | `/login.php` |
| 工作台 | `/dashboard.php` |
| 队员手机端 | `/rms/` |
| 调度台 | `/rms/dispatch.html` |
| 状态大屏 | `/rms/display.html` |
| 地图大屏 | `/rms/map_display.html` |
| 外部上报 | `/rms/report.html` |
| 地图配置 | `/rtls/map_settings.html` |
| 设备管理 | `/device/devices.html` |
| 设备告警 | `/device/alarms.html` |
| 解析模板 | `/device/parsers.html` |
| WBGT 大屏 | `/wbgt/` |
| 库存与装备 | `/inventory/` |
| 表单中心 | `/forms/` |
| 人员、证件和单位 | `/admin_edit.php` |
| 成员公开检索 | `/search.php` |
| 权限管理 | `/permissions.php` |
| 系统设置 | `/system_settings.php` |
| 操作日志 | `/login_logs.php` |

成员公开检索默认关闭，需要的话在系统设置里打开。

## 接 WBGT 探头

探头走 MQTT 的话，先在「系统设置 → 设备接入服务 → MQTT」填好 Broker，然后让探头往 `wbgt/探头编号` 发数据，一次一行：

```text
W25.3C:T28.1C:T32.4C:H42.0%LR
```

四个数依次是 WBGT、气温、黑球温度和相对湿度。大屏默认显示 1 号探头，也就是 `wbgt/1`。历史数据每 5 分钟存一条，保留 12 小时。没配 PostgreSQL 时只能看实时数据。

探头走串口的话，用 `tool/areon-serial-client` 里的客户端。先在系统设置里启用 RS232，再到接探头的电脑上运行客户端，填服务器地址。客户端注册后要管理员审核，还要绑定到设备，才会开始传数据。具体步骤看[客户端说明](tool/areon-serial-client/README.md)。

## 企业微信通知

1. 在企业微信后台建一个自建应用，记下企业 ID、AgentId 和 Secret。
2. 把服务器的公网 IP 加到这个应用的「企业可信IP」里，不加会报 `60020`。
3. 打开「系统设置 → 通知 → 通知方式 → 企业微信」，点「配置参数」填进去并启用。
4. 在通知规则里勾上企业微信。

消息是按手机号一个个私聊发的，所以队员档案里的手机号要和企业微信里的一致。没填手机号的人收不到。

家里宽带这种 IP 会变的，可以找一台有固定 IP 的服务器反向代理 `https://qyapi.weixin.qq.com`，把代理地址填到「接口根地址」，可信 IP 填那台服务器的。

## 装到手机桌面

网站要用 HTTPS 打开才能装。安卓用 Chrome 打开后按提示安装，iPhone 用 Safari 打开，点「分享 → 添加到主屏幕」。

图标、名称和主题色在「系统设置 → PWA」里改，图标传一张 512×512 的 PNG 就行。

手机没网时，队员端的操作会先存在手机里，联网后自动补发。**紧急报警也一样，没联网之前调度台收不到，真出事请直接打电话或用对讲机。**

## 反馈和贡献

有问题提 Issue，改了代码欢迎提 Pull Request。你提交的代码著作权还是你的，合并后和本项目用同一个许可发布。

<a href="https://github.com/NorthCoastRescue/dispatch-system/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=NorthCoastRescue/dispatch-system" alt="贡献者">
</a>

## 许可

Copyright © 2026 pqzou

使用 [PolyForm Noncommercial License 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0)，全文见 [LICENSE](LICENSE)。

非商业用途可以免费使用、修改和分发，但要保留许可和署名。改过的版本要写明基于本项目，不能说成是自己独立开发的。商业用途需要另外取得授权。
