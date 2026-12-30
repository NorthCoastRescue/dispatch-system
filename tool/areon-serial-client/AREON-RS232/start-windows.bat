@echo off
chcp 65001 >nul
cd /d "%~dp0"
areon-serial-client.exe %*
echo.
pause
