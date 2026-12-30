# AREON Serial Client（Windows EXE / Linux 控制台）

AREON RS232 串口设备接入客户端：通过 HTTPS/WSS 直连 AREON 服务端（不经过 RabbitMQ/MQTT 网关）。当前交付为**控制台交互客户端**，不强制桌面 UI。

| 平台 | 入口 | 运行方式 |
|---|---|---|
| Windows | `dist/areon-serial-client.exe` | 即双击运行，控制台交互（依赖系统自带 .NET Framework 4.x，Win10/11 默认内置 4.8） |
| Linux | `areon-serial-client.js` | 终端执行 `node areon-serial-client.js`（Node 18+，依赖项目已有 `ws`、`serialport`） |

> 如实说明：Windows EXE 已在本机编译并通过本地回环 HTTP/WS + com0com 虚拟串口端到端验证（12/12）与自检（8/8）；Linux 控制台脚本已在本机（Windows Node）通过同协议端到端验证（12/12）与自检（5/5），**尚未在真实 Linux 主机（`/dev/ttyUSB*`、dialout 权限、serialport 原生模块构建）验证**；两者均**未在真实串口硬件上验证**（测试使用 com0com 虚拟串口对 COM23↔COM24）。客户端对非回环地址强制 HTTPS/WSS，但本地回环测试使用 `http://127.0.0.1` 与 `ws://`，**TLS/WSS 证书链路未在本地测试覆盖**。Rust/Tauri/MSI/DEB 源码仍保留在 `crates/`、`packaging/`、`scripts/`，但本环境无工具链，未编译、未产出安装包。

## 目录结构

```
tool/areon-serial-client/
├── dist/areon-serial-client.exe       # Windows 控制台客户端（双击运行）
├── windows/Program.cs                 # Windows EXE 源码（C# / .NET Framework 4.x）
├── areon-serial-client.js             # Linux 控制台客户端（Node.js）
├── Cargo.toml / crates/ / packaging/ / scripts/   # Rust + Tauri + 服务/打包源码（未编译）
└── README.md
```

## 快速使用

Windows：

```powershell
# 双击 dist\areon-serial-client.exe；或命令行
.\dist\areon-serial-client.exe
.\dist\areon-serial-client.exe --server https://areon.example.com --name 车间1号客户端
.\dist\areon-serial-client.exe --add-instance inst-1=COM3=9600
.\dist\areon-serial-client.exe --data-dir D:\areon-client --test-seconds 20
.\dist\areon-serial-client.exe --self-test
```

Linux：

```bash
node areon-serial-client.js
node areon-serial-client.js --server https://areon.example.com --name 车间1号客户端
node areon-serial-client.js --add-instance inst-1=/dev/ttyUSB0=9600
node areon-serial-client.js --self-test
```

首次运行：输入服务端地址与客户端名称 → 自动调用 `POST /device/api/serial/register` 注册并保存 `client_no` 与令牌 → 显示「待管理员审核」。管理员在 `/device/devices.html?tab=clients` 审核授权并分配组织后，客户端自动完成 WSS `auth` → `auth_ok`，连接本地串口并开始采集上报。

控制台命令：`status`、`add`/`edit`、`remove`/`del`、`list`/`ports`、`test`、`reload`、`retry`、`quit`/`exit`、`help`。

数据目录：默认即客户端所在目录（Windows 为 EXE 所在目录，Linux 为 JS 所在目录；可用 `--data-dir` 或 `AREON_SERIAL_CLIENT_DATA_DIR` 覆盖）。目录内 `config.json`、`credential.token`、`queue/`（有界补传缓存）全部集中在一起。

### 开箱即用单文件夹（Windows + Linux）

`AREON-RS232/` 为整合后的现场交付文件夹，复制整个文件夹即可使用，无需安装依赖或另行放置配置：

```
AREON-RS232/
├── areon-serial-client.exe   # Windows 控制台客户端（Win10/11 自带 .NET Framework 4.8）
├── start-windows.bat         # Windows 双击启动
├── areon-serial-client.js    # Linux 控制台客户端（Node.js）
├── start-linux.sh            # Linux 启动：bash start-linux.sh
├── node_modules/             # Linux 依赖（ws、serialport 及多平台预编译串口绑定，无需 npm install）
├── config.json               # Windows/Linux 共用配置
└── README.txt                # 现场使用说明（首次注册/审核/串口绑定）
```

首次运行会在该文件夹内生成/更新 `config.json`、`credential.token`、`queue/`，迁移时整体拷贝即可。

## 架构要点

- **身份分离**：客户端身份（`client_no` + 令牌，首次注册后待管理员审核授权）与正式设备身份分离；一个客户端管理多个串口，一个串口实例由 AREON 管理员绑定到一台正式设备。
- **字段映射在服务端**：客户端只做串口采集、分帧（`json_stream` / `delimiter` / `fixed` / `header_footer` / `length_field` / `timeout`）、原始数据封装与上传；解析模板与标准化入库全部复用 AREON 服务端。
- **协议对齐**：首次注册为 HTTPS `POST /device/api/serial/register`；运行时数据、心跳、配置与 ACK 走同端口的 WSS 长连接 `/device/serial/ws`（`auth` / `ping` / `status` / `data` / `config_request` / `config_ack`），不是 HTTP 轮询；本机回环测试使用 `ws://`。
- **可靠性**：每帧带 `sequence_id`，服务端去重 ACK；本地有界缓存保留原始采集时间，断线重连后补传，ACK 成功后删除。
- **安全**：HTTPS/WSS 校验证书（非回环地址禁止明文）；令牌保存在数据目录 `credential.token`，不写入 `config.json` 与普通日志；远程串口写入默认关闭。

## 服务端管理入口

- 设备管理页 `/device/devices.html` → 顶部「现场客户端」入口（客户端审核授权、令牌轮换、串口实例、设备绑定、通信日志）
- 设备详情：客户端模式展示绑定来源（客户端/实例/端口/解析模板/最近通信），不把客户端当正式设备
