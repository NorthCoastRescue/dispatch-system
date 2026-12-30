AREON RS232 串口客户端（开箱即用单文件夹版）
============================================

本文件夹同时包含 Windows 与 Linux 客户端，所有配置文件都在本文件夹内，复制整个文件夹到现场电脑即可使用。

目录内容
--------
  areon-serial-client.exe   Windows 控制台客户端（Win10/11 自带 .NET Framework 4.8，无需安装）
  start-windows.bat         Windows 启动脚本（双击运行）
  areon-serial-client.js    Linux 控制台客户端（需要已安装 Node.js 18+/20+）
  start-linux.sh            Linux 启动脚本（bash start-linux.sh）
  node_modules/             Linux 依赖（ws、serialport 及预编译串口绑定，无需 npm install）
  config.json               配置文件（Windows/Linux 共用，首次运行会自动保存）
  credential.token          首次注册后自动生成（客户端令牌，勿外传）
  queue/                    断线补传缓存（自动创建）

使用方法
--------
Windows：
  1. 双击 start-windows.bat（或直接双击 areon-serial-client.exe）。
  2. 首次运行按提示输入 AREON 服务端地址（如 https://areon.example.com）与客户端名称。
  3. 客户端自动注册并显示「待管理员审核」。
  4. 管理员登录 AREON → 设备管理 → 现场客户端，审核授权并分配组织。
  5. 控制台输入 add 添加串口（例如 COM3 / /dev/ttyUSB0，波特率 9600），
     管理员在「现场客户端」中把串口实例绑定到正式设备后即开始采集上报。

Linux：
  1. 终端进入本文件夹，执行：bash start-linux.sh
  2. 其余步骤同 Windows（串口名如 /dev/ttyUSB0；如提示权限不足，把运行用户加入 dialout 组）。

配置说明（config.json）
-----------------------
  server_url              AREON 服务端地址（非本机地址必须 https）
  tls_verify              是否校验证书（默认 true）
  client_no / client_name 客户端编号（注册后自动写入）/ 名称
  heartbeat_sec           心跳间隔秒（默认 15）
  local_instances         本地串口实例列表（也可用控制台 add 命令或 --add-instance 添加）
  cache                   断线补传缓存上限（条数/字节/小时）
  remote_write_enabled    是否允许服务端远程写串口（默认 false）

说明：数据目录默认就是本文件夹（可用 --data-dir 目录 或环境变量 AREON_SERIAL_CLIENT_DATA_DIR 覆盖），
      因此 config.json、credential.token、queue 全部集中在本文件夹，迁移时整体拷贝即可。
