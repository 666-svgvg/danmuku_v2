@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "app\node_modules" (
  echo 第一次运行，安装依赖...
  pushd app
  call npm install
  popd
)
node app\launcher.js start
pause