@echo off
REM set utf8 for terminal qr
chcp 65001 >nul
cd /d "%~dp0"
title Web Stream Deck Server

REM check or create venv
if exist ".venv\Scripts\activate.bat" (
    call ".venv\Scripts\activate.bat"
) else if exist "venv\Scripts\activate.bat" (
    call "venv\Scripts\activate.bat"
) else (
    echo [INFO] Creating Python virtual environment ^(.venv^)...
    python -m venv .venv
    if errorlevel 1 (
        echo [ERR] Python 3.10+ not found in PATH.
        pause
        exit /b 1
    )
    call ".venv\Scripts\activate.bat"
    echo [INFO] Installing dependencies...
    pip install -r requirements.txt
)

REM ensure deps installed
python -c "import fastapi, uvicorn, psutil, pynput, pycaw, qrcode" 2>nul
if errorlevel 1 (
    echo [INFO] Installing missing dependencies...
    pip install -r requirements.txt
)

REM launch server
python server.py

if errorlevel 1 (
    echo.
    echo [ERR] Server exited with an error.
    pause
)
