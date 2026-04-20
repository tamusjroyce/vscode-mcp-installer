@echo off
setlocal
node scripts\build.js %*
exit /b %errorlevel%
