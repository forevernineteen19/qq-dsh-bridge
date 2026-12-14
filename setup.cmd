@echo off
chcp 65001 >nul
cd /d "%~dp0"
title QQ - DSH 一键准备
node src\preflight.mjs %*
echo.
pause
