@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set "PATH=%~dp0.tools\node;%PATH%"
set "PNPM=%~dp0.tools\node\pnpm.cmd"
if not exist "%PNPM%" set "PNPM=pnpm"

if not exist "node_modules" (
  echo 首次运行，正在安装依赖，请稍候...
  call "%PNPM%" install
  if errorlevel 1 goto fail
)

echo.
echo ============================================
echo   Nginx Release Kit 管理台
echo   浏览器会自动打开 http://127.0.0.1:3210
echo   配对码显示在下方，首次打开时输入它
echo   关闭这个窗口即可停止服务
echo ============================================
echo.
call "%PNPM%" dev
if errorlevel 1 goto fail
echo.
echo 服务已退出。如果上方提示“管理台已经在运行”，说明另一个窗口仍在提供服务。
pause
goto end

:fail
echo.
echo 启动失败，请把上面的错误信息发给维护者。
pause

:end
endlocal
