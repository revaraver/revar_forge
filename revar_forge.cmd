@echo off
setlocal
set "FORGE_APP=%~dp0revar_forge"
if not exist "%FORGE_APP%\revar_forge.exe" (
  echo revar Forge is missing. Extract the release into "%FORGE_APP%". 1>&2
  exit /b 1
)
start "" /d "%FORGE_APP%" "%FORGE_APP%\revar_forge.exe"
