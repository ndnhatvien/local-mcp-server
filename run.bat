@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"

title Local MCP Server

rem Verify Node.js is available
where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Khong tim thay Node.js trong PATH. Vui long cai Node.js 20+ tu https://nodejs.org/
  pause
  exit /b 1
)

rem Auto-install dependencies if missing
if not exist "node_modules" (
  echo [INFO] Dang cai dat dependencies ^(npm install^)...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install that bai.
    pause
    exit /b 1
  )
)

rem Auto-build if dist\index.js is missing
if not exist "dist\index.js" (
  echo [INFO] Dang build du an ^(npm run build^)...
  call npm run build
  if errorlevel 1 (
    echo [ERROR] npm run build that bai.
    pause
    exit /b 1
  )
)

call :load_env_hints

rem Direct CLI shortcuts when arguments are provided
if "%~1"=="" goto :menu
if /I "%~1"=="cf" goto :cmd_cf
if /I "%~1"=="cloudflare" goto :cmd_cf
if /I "%~1"=="quick" goto :cmd_quick
if /I "%~1"=="bg" goto :cmd_bg
if /I "%~1"=="stop" goto :cmd_stop
if /I "%~1"=="status" goto :cmd_status
if /I "%~1"=="logs" goto :cmd_logs
if /I "%~1"=="restart" goto :cmd_restart
if /I "%~1"=="build" goto :cmd_build
if /I "%~1"=="test" goto :cmd_test

rem Pass any other args directly to local-mcp-server
node dist\index.js %*
exit /b %errorlevel%

:cmd_cf
call :run_cloudflare_named
exit /b %errorlevel%

:cmd_quick
call :run_cloudflare_quick
exit /b %errorlevel%

:cmd_bg
call npm run start:bg
exit /b %errorlevel%

:cmd_stop
call npm run stop
exit /b %errorlevel%

:cmd_status
call npm run status
exit /b %errorlevel%

:cmd_logs
call npm run logs
exit /b %errorlevel%

:cmd_restart
call npm run restart:bg
exit /b %errorlevel%

:cmd_build
call npm run build
exit /b %errorlevel%

:cmd_test
call npm test
exit /b %errorlevel%

:menu
call :load_env_hints
cls
echo ============================================================
echo             Local Filesystem MCP Server Launcher
echo ============================================================
echo  Thu muc : %CD%
echo  Port    : %APP_PORT%
if exist ".env" (
  echo  Cau hinh: .env ^(tu dong nap o che do HTTP^)
) else (
  echo  Cau hinh: Mac dinh ^(chua co .env - xem .env.example^)
)
if not "%APP_PUBLIC_ORIGIN%"=="" (
  echo  Domain  : %APP_PUBLIC_ORIGIN%
)
echo ------------------------------------------------------------
echo  [1] Chay HTTP Server cuc bo ^(Ctrl+C de dung^)
echo  [2] Chay HTTP + Cloudflare Named Tunnel ^(domain co dinh^)
echo  [3] Chay HTTP + Cloudflare Quick Tunnel ^(*.trycloudflare.com^)
echo  [4] Chay HTTP Server che do CHI DOC ^(--read-only^)
echo  [5] Chay HTTP Server chay nen ^(start:bg^)
echo  [6] Xem trang thai ^& 30 dong log gan nhat
echo  [7] Dung HTTP Server chay nen ^(stop^)
echo  [8] Tao Temporary HTTP Token ^(TTL 4 gio^)
echo  [9] Build lai / Chay kiem thu ^(npm test^)
echo  [0] Thoat
echo ============================================================
set "CHOICE="
set /p "CHOICE=Chon chuc nang [1]: "
if "%CHOICE%"=="" set "CHOICE=1"

if "%CHOICE%"=="1" goto :opt_http
if "%CHOICE%"=="2" goto :opt_cf
if "%CHOICE%"=="3" goto :opt_quick
if "%CHOICE%"=="4" goto :opt_readonly
if "%CHOICE%"=="5" goto :opt_bg
if "%CHOICE%"=="6" goto :opt_status
if "%CHOICE%"=="7" goto :opt_stop
if "%CHOICE%"=="8" goto :opt_temptoken
if "%CHOICE%"=="9" goto :opt_test
if "%CHOICE%"=="0" exit /b 0

echo Lua chon khong hop le: %CHOICE%
pause
goto :menu

:opt_http
echo.
echo [INFO] Dang khoi dong Local MCP Server ^(HTTP^)...
node dist\index.js --http
echo.
pause
goto :menu

:opt_cf
echo.
call :run_cloudflare_named
echo.
pause
goto :menu

:opt_quick
echo.
call :run_cloudflare_quick
echo.
pause
goto :menu

:opt_readonly
echo.
echo [INFO] Dang khoi dong Local MCP Server ^(HTTP + READ-ONLY^)...
node dist\index.js --http --read-only
echo.
pause
goto :menu

:opt_bg
echo.
call npm run start:bg
echo.
pause
goto :menu

:opt_status
echo.
call npm run status
echo.
if exist "server.log" (
  echo --- 30 dong log gan nhat ^(server.log^) ---
  powershell -NoProfile -Command "Get-Content -LiteralPath 'server.log' -Tail 30"
) else (
  echo ^(Chua co file server.log^)
)
echo.
pause
goto :menu

:opt_stop
echo.
call npm run stop
echo.
pause
goto :menu

:opt_temptoken
echo.
set "TNAME="
set /p "TNAME=Ten goi nho cho token ^(bo trong neu khong can^): "
if "%TNAME%"=="" (
  node dist\index.js temp-token mint --ttl-minutes 240
) else (
  node dist\index.js temp-token mint --name "%TNAME%" --ttl-minutes 240
)
echo.
pause
goto :menu

:opt_test
echo.
call npm test
echo.
pause
goto :menu

rem ============================================================
rem Helpers
rem ============================================================

:load_env_hints
set "APP_PORT=8123"
set "APP_PUBLIC_ORIGIN="
set "CF_TOKEN="
set "CF_NAME="
if not "%PORT%"=="" set "APP_PORT=%PORT%"
if not "%MCP_PORT%"=="" set "APP_PORT=%MCP_PORT%"
if not "%MCP_PUBLIC_ORIGIN%"=="" set "APP_PUBLIC_ORIGIN=%MCP_PUBLIC_ORIGIN%"
if not "%PUBLIC_ORIGIN%"=="" set "APP_PUBLIC_ORIGIN=%PUBLIC_ORIGIN%"
if not "%CLOUDFLARE_TUNNEL_TOKEN%"=="" set "CF_TOKEN=%CLOUDFLARE_TUNNEL_TOKEN%"
if not "%CLOUDFLARE_TUNNEL_NAME%"=="" set "CF_NAME=%CLOUDFLARE_TUNNEL_NAME%"

if not exist ".env" exit /b 0
for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
  call :parse_env_pair "%%A" "%%B"
)
exit /b 0

:parse_env_pair
set "EK=%~1"
set "EV=%~2"
if "%EK%"=="" exit /b 0
if "%EK:~0,1%"=="#" exit /b 0
if "%EV%"=="" exit /b 0
if /I "%EK%"=="PORT" set "APP_PORT=%EV%"
if /I "%EK%"=="MCP_PORT" set "APP_PORT=%EV%"
if /I "%EK%"=="MCP_PUBLIC_ORIGIN" set "APP_PUBLIC_ORIGIN=%EV%"
if /I "%EK%"=="PUBLIC_ORIGIN" set "APP_PUBLIC_ORIGIN=%EV%"
if /I "%EK%"=="CLOUDFLARE_TUNNEL_TOKEN" set "CF_TOKEN=%EV%"
if /I "%EK%"=="CLOUDFLARE_TUNNEL_NAME" set "CF_NAME=%EV%"
exit /b 0

:ensure_cloudflared
set "CF_BIN="
where cloudflared >nul 2>&1
if not errorlevel 1 (
  set "CF_BIN=cloudflared"
  exit /b 0
)
if exist "%CD%\bin\cloudflared.exe" (
  set "CF_BIN=%CD%\bin\cloudflared.exe"
  exit /b 0
)
echo [!] Khong tim thay cloudflared trong PATH hoac .\bin\cloudflared.exe.
set "DL_CF="
set /p "DL_CF=Tu dong tai cloudflared.exe vao .\bin\ ngay bay gio? [Y/n]: "
if /I "%DL_CF%"=="n" (
  echo [INFO] Cai thu cong bang: winget install Cloudflare.cloudflared
  exit /b 1
)
if not exist "%CD%\bin" mkdir "%CD%\bin"
echo [INFO] Dang tai cloudflared-windows-amd64.exe...
powershell -NoProfile -Command "Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile '%CD%\bin\cloudflared.exe'"
if errorlevel 1 (
  echo [ERROR] Tai cloudflared that bai. Thu cai bang: winget install Cloudflare.cloudflared
  exit /b 1
)
set "CF_BIN=%CD%\bin\cloudflared.exe"
echo [OK] Da tai xong: %CF_BIN%
exit /b 0

:check_server_health
node -e "fetch('http://127.0.0.1:%APP_PORT%/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >nul 2>&1
exit /b %errorlevel%

:wait_server_ready
for /L %%I in (1,1,20) do (
  call :check_server_health
  if not errorlevel 1 exit /b 0
  ping -n 2 127.0.0.1 >nul
)
echo [!] Server chua phan hoi /health sau 20s ^(kiem tra cua so Local MCP Server^).
exit /b 1

:run_cloudflare_named
call :ensure_cloudflared
if errorlevel 1 exit /b 1

call :check_server_health
if errorlevel 1 (
  echo [INFO] Dang mo Local MCP Server o cua so rieng ^(port %APP_PORT%^)...
  start "Local MCP Server (HTTP :%APP_PORT%)" cmd /k "cd /d ""%CD%"" && node dist\index.js --http"
  call :wait_server_ready
) else (
  echo [OK] Phat hien Local MCP Server dang chay san tren 127.0.0.1:%APP_PORT%.
)

if not "%CF_TOKEN%"=="" (
  echo [INFO] Dang chay Cloudflare Named Tunnel bang CLOUDFLARE_TUNNEL_TOKEN...
  if not "%APP_PUBLIC_ORIGIN%"=="" echo [INFO] Public MCP URL: %APP_PUBLIC_ORIGIN%/mcp
  "%CF_BIN%" tunnel run --token "%CF_TOKEN%"
  exit /b %errorlevel%
)

if not "%CF_NAME%"=="" (
  echo [INFO] Dang chay Cloudflare Named Tunnel: %CF_NAME%...
  if not "%APP_PUBLIC_ORIGIN%"=="" echo [INFO] Public MCP URL: %APP_PUBLIC_ORIGIN%/mcp
  "%CF_BIN%" tunnel run "%CF_NAME%"
  exit /b %errorlevel%
)

echo.
echo [INFO] Chua thay CLOUDFLARE_TUNNEL_TOKEN hoac CLOUDFLARE_TUNNEL_NAME trong .env.
echo        Ban co the dan Tunnel Token ^(tu Zero Trust Dashboard^) hoac Tunnel Name ^(tu CLI^).
echo        ^(Meo: them CLOUDFLARE_TUNNEL_TOKEN=... vao .env de lan sau chay 1 click^)
set "CF_INPUT="
set /p "CF_INPUT=Nhap Tunnel Token hoac Tunnel Name: "
if "%CF_INPUT%"=="" (
  echo [!] Da huy vi chua nhap token/name.
  exit /b 1
)
if "%CF_INPUT:~0,3%"=="eyJ" (
  "%CF_BIN%" tunnel run --token "%CF_INPUT%"
) else (
  "%CF_BIN%" tunnel run "%CF_INPUT%"
)
exit /b %errorlevel%

:run_cloudflare_quick
call :ensure_cloudflared
if errorlevel 1 exit /b 1

call :check_server_health
if errorlevel 1 (
  echo [INFO] Dang mo Local MCP Server o cua so rieng ^(cho phep *.trycloudflare.com^)...
  start "Local MCP Server (Quick Tunnel :%APP_PORT%)" cmd /k "cd /d ""%CD%"" && node dist\index.js --http --allowed-hosts *.trycloudflare.com"
  call :wait_server_ready
) else (
  echo [OK] Phat hien Local MCP Server dang chay san tren 127.0.0.1:%APP_PORT%.
  echo [!] Luu y: dam bao server da bat --allowed-hosts *.trycloudflare.com neu dung Quick Tunnel.
)

echo [INFO] Dang khoi dong Cloudflare Quick Tunnel toi http://127.0.0.1:%APP_PORT%...
"%CF_BIN%" tunnel --url "http://127.0.0.1:%APP_PORT%"
exit /b %errorlevel%
