@echo off
setlocal
cd /d "%~dp0.."
echo === UnifiedClaims Windows x64 build ===
where node >nul 2>nul || (echo Node.js is not installed. Install Node.js LTS first.& exit /b 1)
where npm >nul 2>nul || (echo npm is not available.& exit /b 1)
call npm install
if errorlevel 1 exit /b 1
call npm run dist:win
if errorlevel 1 exit /b 1
echo.
echo Build complete. See the release folder.
endlocal
