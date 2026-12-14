@echo off
chcp 65001 >nul
cd /d "%~dp0"
title QQ - DSH 一键断开
node src\disconnect.mjs
echo.
pause
