@echo off
setlocal
set "FORGE_APP=%~dp0.forge-runtime-standalone"
if not exist "%FORGE_APP%\revar_forge.exe" (
  echo revar Forge standalone is missing. Run npm run build:standalone from the source directory. 1>&2
  exit /b 1
)
start "" /d "%FORGE_APP%" "%FORGE_APP%\revar_forge.exe"
