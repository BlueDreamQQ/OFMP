@echo off
rem ASCII-only launcher: cmd.exe parses batch files with the OEM code page,
rem so any non-ASCII text here would be mangled. All messages come from the
rem PowerShell script below.
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0diagnose.ps1"
pause
