@echo off
setlocal DisableDelayedExpansion
echo Opening the Forge folder picker...
set "rc=1"
pushd "%SystemRoot%\System32" || goto failed
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0picker.ps1"
set "rc=%errorlevel%"
popd
if "%rc%"=="0" exit /b 0

:failed
echo Forge folder picker failed ^(exit code %rc%^). See the error above.
pause
exit /b %rc%
