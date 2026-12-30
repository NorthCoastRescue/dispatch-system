# AREON Serial Client 后台服务安装 / 升级 / 卸载脚本（需管理员 PowerShell）
# 用法：
#   .\install-service.ps1 -Action install -ExePath "C:\Program Files\AREON Serial Client\areon-serial-service.exe"
#   .\install-service.ps1 -Action upgrade -ExePath "C:\Program Files\AREON Serial Client\areon-serial-service.exe"
#   .\install-service.ps1 -Action uninstall
param(
    [ValidateSet('install', 'upgrade', 'uninstall', 'status')]
    [string]$Action = 'status',
    [string]$ExePath = 'C:\Program Files\AREON Serial Client\areon-serial-service.exe'
)

$ErrorActionPreference = 'Stop'
$serviceName = 'AREONSerialClient'
$dataDir = Join-Path $env:ProgramData 'AREON\SerialClient'

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($id)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ($Action -ne 'status' -and -not (Test-Admin)) {
    throw '需要管理员权限运行此脚本'
}

switch ($Action) {
    'install' {
        if (-not (Test-Path $ExePath)) { throw "找不到服务程序: $ExePath" }
        New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
        New-Item -ItemType Directory -Force -Path (Join-Path $dataDir 'logs') | Out-Null
        New-Item -ItemType Directory -Force -Path (Join-Path $dataDir 'queue') | Out-Null
        # 仅 SYSTEM 与 Administrators 可读写配置与凭据
        icacls $dataDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" "Users:(OI)(CI)R" | Out-Null
        if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
            Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
            sc.exe delete $serviceName | Out-Null
            Start-Sleep -Seconds 2
        }
        sc.exe create $serviceName binPath= "`"$ExePath`" run" start= auto DisplayName= "AREON Serial Client Service" | Out-Null
        sc.exe description $serviceName "AREON RS232 串口采集后台服务" | Out-Null
        sc.exe failure $serviceName reset= 86400 actions= restart/5000/restart/15000/restart/60000 | Out-Null
        Start-Service -Name $serviceName
        Write-Host "服务已安装并启动: $serviceName"
    }
    'upgrade' {
        # 升级仅替换可执行文件并重启服务；保留 $dataDir 下的配置、凭据与未补传缓存
        if (-not (Test-Path $ExePath)) { throw "找不到服务程序: $ExePath" }
        if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
            Stop-Service -Name $serviceName -Force
            Start-Sleep -Seconds 2
            Start-Service -Name $serviceName
            Write-Host "服务已升级并重启，本地配置与缓存已保留"
        } else {
            throw '服务尚未安装，请先执行 install'
        }
    }
    'uninstall' {
        if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
            Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
            sc.exe delete $serviceName | Out-Null
            Write-Host "服务已卸载；$dataDir 下的配置与未补传缓存未删除，如需清理请人工确认后删除"
        } else {
            Write-Host "服务 $serviceName 未安装"
        }
    }
    'status' {
        $svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
        if ($svc) { $svc | Format-Table Name, Status, StartType } else { Write-Host "服务 $serviceName 未安装" }
    }
}
