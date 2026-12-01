@echo off
rem Loopix Client control panel — double-click to start.
cd /d "%~dp0"

if not exist "data" mkdir "data"

node server.js
echo.
echo Panel stopped. Press any key to close.
pause >nul
