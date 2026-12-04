@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1 || (echo Install Node.js 22 or newer. & pause & exit /b 1)
if not exist workspaces mkdir workspaces
cd server
if not exist .env copy .env.example .env >nul
call npm.cmd ci
if errorlevel 1 (pause & exit /b 1)
call npm.cmd run build
if errorlevel 1 (pause & exit /b 1)
cd ..\web
call npm.cmd install
if errorlevel 1 (pause & exit /b 1)
call npm.cmd run build
if errorlevel 1 (pause & exit /b 1)
start "MLOps Backend" /D "%~dp0server" cmd /k npm.cmd start
echo Open http://127.0.0.1:5173 after Vite starts.
call npm.cmd run dev
pause
