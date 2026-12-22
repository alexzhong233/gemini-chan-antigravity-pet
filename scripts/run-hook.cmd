@echo off
@rem Windows counterpart of run-hook.sh: prefer fast-hook.exe over the named
@rem pipe, then fall back to Node so a missing server or binary never blocks.
setlocal
set "SCRIPT_DIR=%~dp0"
set "RUNTIME="
if defined GEMINI_CHAN_DATA_DIR set "RUNTIME=%GEMINI_CHAN_DATA_DIR%"
if not defined RUNTIME goto default_runtime
set "ABS="
if "%RUNTIME:~1,1%"==":" if "%RUNTIME:~2,1%"=="\" set "ABS=1"
if "%RUNTIME:~0,2%"=="\\" set "ABS=1"
if not defined ABS goto default_runtime
goto have_runtime

:default_runtime
set "RUNTIME=%USERPROFILE%\.antigravity-gemini-chan"

:have_runtime
set "FAST_HOOK=%RUNTIME%\desktop-runtime\bin\fast-hook.exe"
if not exist "%FAST_HOOK%" set "FAST_HOOK=%SCRIPT_DIR%fast-hook.exe"
set "PIPE_FILE=%RUNTIME%\hook-pipe-name"
if not exist "%FAST_HOOK%" goto run_node
if not exist "%PIPE_FILE%" goto run_node
set "PIPE_NAME="
set /p PIPE_NAME=<"%PIPE_FILE%"
if not defined PIPE_NAME goto run_node
"%FAST_HOOK%" "%PIPE_NAME%" 58
set "FAST_RC=%ERRORLEVEL%"
if "%FAST_RC%"=="0" exit /b 0
@rem Only fall back to Node when fast-hook failed before consuming stdin (75=connect, 9009=missing).
if not "%FAST_RC%"=="75" if not "%FAST_RC%"=="9009" exit /b 0

:run_node
set "NODE_EXE="
if exist "%RUNTIME%\node-path" set /p NODE_EXE=<"%RUNTIME%\node-path"
if defined NODE_EXE if exist "%NODE_EXE%" goto exec_node
for %%I in (node.exe) do set "NODE_EXE=%%~$PATH:I"
if defined NODE_EXE if exist "%NODE_EXE%" goto exec_node
set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if exist "%NODE_EXE%" goto exec_node
if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if exist "%NODE_EXE%" goto exec_node
exit /b 0

:exec_node
"%NODE_EXE%" "%SCRIPT_DIR%hook-bridge.mjs"
exit /b %ERRORLEVEL%
