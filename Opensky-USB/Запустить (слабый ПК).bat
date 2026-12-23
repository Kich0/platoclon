@echo off
set "OPENSKY_PORTABLE_DIR=%~dp0"
set OPENSKY_DISABLE_GPU=1
start "" "%~dp0bin\Opensky-Portable.exe" --no-sandbox --disable-gpu
