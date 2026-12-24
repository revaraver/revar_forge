@echo off
setlocal
"%~dp0runtime\node\node.exe" "%~dp0fomp.cjs" %*
exit /b %errorlevel%
