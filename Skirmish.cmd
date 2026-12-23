@echo off
rem Double-click to play: builds what changed, starts the local server with one bot and opens
rem the browser client. Close this window (or press Ctrl+C) to stop. Options of
rem scripts\run-local.sh can be appended, for example: Skirmish.cmd --bots 3 --lan
setlocal
title Skirmish
cd /d "%~dp0"
set "URL=http://127.0.0.1:8080/"

rem Already running (this window was opened twice): just show the game.
curl -s -o nul -m 2 %URL% && (start "" %URL% & exit /b 0)

set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
where cargo >nul 2>nul || (echo Rust is missing. Install it from https://rustup.rs and run this again. & pause & exit /b 1)
set "BASH=%ProgramFiles%\Git\bin\bash.exe"
if not exist "%BASH%" set "BASH=%LocalAppData%\Programs\Git\bin\bash.exe"
if not exist "%BASH%" (echo Git for Windows is missing. Install it from https://git-scm.com and run this again. & pause & exit /b 1)

rem Opens the browser once the client answers; the first build can take several minutes.
start "" /min cmd /c "for /l %%i in (1,1,1800) do (curl -s -o nul -m 2 %URL% && (start "" %URL% & exit) || timeout /t 1 /nobreak >nul)"

"%BASH%" scripts/run-local.sh --bots 1 %*
echo.
echo Skirmish stopped.
pause
