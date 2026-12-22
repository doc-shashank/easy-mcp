@echo off
cd /d "%~dp0"
node easy-mcp.js %*
if errorlevel 1 pause
