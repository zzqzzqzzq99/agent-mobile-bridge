@echo off
chcp 65001 >nul
title 双模工作台 - Codex x Antigravity 手机远程桥接
powershell.exe -NoExit -ExecutionPolicy Bypass -File "%~dp0start-bridge.ps1"
