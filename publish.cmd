@echo off
setlocal
node scripts\publish.js %*
exit /b %errorlevel%
