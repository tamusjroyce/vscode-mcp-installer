@echo off
setlocal
node scripts\install.js %*
exit /b %errorlevel%
