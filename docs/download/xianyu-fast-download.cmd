@echo off
setlocal
set "PS=%TEMP%\xianyu-install-fast.ps1"
set "OK="
curl.exe -fsSL -m 30 -o "%PS%" "https://gcore.jsdelivr.net/gh/kaynai1/xianyu-assistant@dl/installer-1.1.21/install.ps1" && set "OK=1"
if not defined OK curl.exe -fsSL -m 60 -o "%PS%" "https://gh-proxy.com/https://raw.githubusercontent.com/kaynai1/xianyu-assistant/dl/installer-1.1.21/install.ps1" && set "OK=1"
if not defined OK (
  echo Failed to download the fast downloader. Please check your network and try again.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS%"
pause
