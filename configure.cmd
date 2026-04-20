@echo off
setlocal
node scripts\configure.js %*
exit /b %errorlevel%
