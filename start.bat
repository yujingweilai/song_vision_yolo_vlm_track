@echo off
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo Install the local environment first. See SmartVision.md.
  pause
  exit /b 1
)
start "" /b powershell -NoProfile -Command "for ($i=0; $i -lt 60; $i++) { try { $r=Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:8000/api/settings' -TimeoutSec 1; if ($r.StatusCode -eq 200) { Start-Process 'http://127.0.0.1:8000'; break } } catch {} Start-Sleep -Seconds 1 }"
".venv\Scripts\python.exe" run_web.py
if errorlevel 1 pause
