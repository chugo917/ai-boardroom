@echo off
setlocal
title AI Boardroom
cd /d "%~dp0"
call :find
if not defined NODE_EXE (
  echo Node.js 24 or later was not found. Install it from https://nodejs.org and try again.
  pause
  exit /b 1
)
"%NODE_EXE%" src\server.js --open
if errorlevel 1 pause
exit /b

rem The app's own copy first, then an installed Node.js 24+, then the one in the
rem Codex app, which is copied so that the app keeps working without Codex.
:find
set "NODE_EXE="
call :try "%~dp0runtime\node.exe"
if defined NODE_EXE exit /b
for /f "delims=" %%i in ('where node 2^>nul') do call :try "%%i"
if defined NODE_EXE exit /b
for /f "delims=" %%i in ('powershell -NoProfile -Command "Get-AppxPackage OpenAI.CodexPrimaryRuntime* | Sort-Object Version -Descending | ForEach-Object { Join-Path $_.InstallLocation 'dependencies\node\bin' } | Where-Object { Test-Path (Join-Path $_ 'node.exe') } | Select-Object -First 1" 2^>nul') do (
  robocopy "%%i" "%~dp0runtime" node.exe *.dll /r:1 /w:1 >nul
  call :try "%~dp0runtime\node.exe"
  call :try "%%i\node.exe"
)
exit /b

:try
if defined NODE_EXE exit /b
if not exist "%~1" exit /b
"%~1" -e "process.exit(parseInt(process.versions.node)>=24?0:1)" >nul 2>nul && set "NODE_EXE=%~1"
exit /b
