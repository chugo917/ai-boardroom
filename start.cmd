@echo off
setlocal
title AI Boardroom
cd /d "%~dp0"

rem Use an installed Node.js 24+ first, then the copy shipped with the Codex app.
set "NODE_EXE="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
if not defined NODE_EXE for /f "delims=" %%i in ('powershell -NoProfile -Command "Get-AppxPackage OpenAI.CodexPrimaryRuntime* | Sort-Object Version -Descending | ForEach-Object { Join-Path $_.InstallLocation 'dependencies\node\bin\node.exe' } | Where-Object { Test-Path $_ } | Select-Object -First 1"') do set "NODE_EXE=%%i"

if not defined NODE_EXE (
  echo Node.js 24 or later was not found.
  pause
  exit /b 1
)

"%NODE_EXE%" src\server.js --open
if errorlevel 1 pause
