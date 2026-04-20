@echo off
setlocal
node scripts\bump-version.js %*
exit /b %errorlevel%
