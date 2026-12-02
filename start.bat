@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set "PORT=18920"

where python >nul 2>&1
if errorlevel 1 (
  echo 未找到 python，请先安装 Python 3.9+ 并加入 PATH。
  pause
  exit /b 1
)

rem 面板已在运行：直接打开浏览器，避免重复启动导致端口冲突
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:%PORT%/api/health' -TimeoutSec 2; if ($r.Content -match 'antigravity-token-panel') { Start-Process 'http://127.0.0.1:%PORT%/'; exit 0 } } catch {}; exit 1" >nul 2>&1
if not errorlevel 1 (
  echo 面板已在运行，已为你打开浏览器。
  timeout /t 2 >nul
  exit /b 0
)

echo 正在启动 Antigravity Token 监控面板...
echo.
python server.py --port %PORT% --open
set "CODE=%errorlevel%"
if not "%CODE%"=="0" (
  echo.
  echo 启动失败（退出码 %CODE%）。请查看上方日志，或改用其它端口：
  echo   python server.py --port 18921 --open
  pause
)
endlocal
