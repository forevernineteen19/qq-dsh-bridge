@echo off
chcp 65001 >nul
cd /d "%~dp0"
title QQ - DSH 一键连接
node src\connect.mjs %*
echo.
pause
