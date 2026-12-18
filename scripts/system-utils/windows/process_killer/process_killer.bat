@echo off
setlocal enabledelayedexpansion

:: =========================================
:: Configuration File Setup
:: =========================================
set "config_file=%~dpn0.ini"
set "lock_file=%~dpn0.lock"
set "script_name=Process Killer"

:: =========================================
:: SECTION 0: PARAMETER HANDLING
:: =========================================
set "PARAM_OP="
set "PARAM_PROCESS="
set "PARAM_SECTION=KILL_ALWAYS"
set "PARAM_RUN=0"
set "PARAM_BOTH=0"
set "SECTION_EXPLICITLY_SET=0" :: Tracks if the user provided -once, -always, or -both

:PARSE_ARGS
if "%~1"=="" goto :ARGS_PROCESSED
if /i "%~1"=="-run" (
    set "PARAM_RUN=1"
    shift
    goto :PARSE_ARGS
)
if /i "%~1"=="-once" (
    set "PARAM_SECTION=KILL_ONCE"
    set "SECTION_EXPLICITLY_SET=1"
    shift
    goto :PARSE_ARGS
)
if /i "%~1"=="-always" (
    set "PARAM_SECTION=KILL_ALWAYS"
    set "SECTION_EXPLICITLY_SET=1"
    shift
    goto :PARSE_ARGS
)
if /i "%~1"=="-both" (
    set "PARAM_BOTH=1"
    set "SECTION_EXPLICITLY_SET=1"
    shift
    goto :PARSE_ARGS
)
if /i "%~1"=="-add" (
    if defined PARAM_OP echo [WARNING] Overriding previous operation with -add.
    set "PARAM_OP=ADD"
    set "PARAM_PROCESS=%~2"
    shift
    shift
    goto :PARSE_ARGS
)
if /i "%~1"=="-remove" (
    if defined PARAM_OP echo [WARNING] Overriding previous operation with -remove.
    set "PARAM_OP=REMOVE"
    set "PARAM_PROCESS=%~2"
    shift
    shift
    goto :PARSE_ARGS
)
shift
goto :PARSE_ARGS

:ARGS_PROCESSED

:: --- Default for REMOVE operation ---
if "%PARAM_OP%"=="REMOVE" (
    :: Default to -both only if the user did NOT explicitly specify a section.
    if "%SECTION_EXPLICITLY_SET%"=="0" (
        if "%PARAM_BOTH%"=="0" (
            set "PARAM_BOTH=1"
            echo [INFO] No section specified for REMOVE. Defaulting to -both.
        )
    )
)

:: --- Load or Create Config File ---
if not exist "%config_file%" call :CREATE_CONFIG

:: --- Apply Parameters if present ---
if defined PARAM_OP (
    if "%PARAM_PROCESS%"=="" (
        echo [ERROR] Process name required for -add or -remove.
        goto :end
    )
    
    if "%PARAM_BOTH%"=="1" (
        call :MODIFY_CONFIG "%PARAM_OP%" "KILL_ONCE" "%PARAM_PROCESS%"
        call :MODIFY_CONFIG "%PARAM_OP%" "KILL_ALWAYS" "%PARAM_PROCESS%"
    ) else (
        call :MODIFY_CONFIG "%PARAM_OP%" "%PARAM_SECTION%" "%PARAM_PROCESS%"
    )

    if "%PARAM_RUN%"=="0" goto :end
)

goto :LOAD_CONFIG

:LOAD_CONFIG
echo [INFO] Reading file: %config_file%

for /f "usebackq" %%L in ("%config_file%") do (
    set "line=%%L"

    if "!line:~0,1!" equ "#" (
        rem Skip comment line
    ) else if /i "!line:~0,1!" equ "[" (
        :: 2. SECTION HEADER IDENTIFICATION
        if /i "!line!" equ "[KILL_ONCE]" (
            set "section=KILL_ONCE"
        ) else if /i "!line!" equ "[KILL_ALWAYS]" (
            set "section=KILL_ALWAYS"
        ) else (
            set "section="
            echo WARNING: UNKNOWN SECTION "!line!"
        )
    ) else (
        echo "!line!" | findstr "=" >nul
        if not errorlevel 1 (
            for /f "tokens=1,2 delims==" %%A in ("!line!") do (
                if /i "%%A" equ "LOOP_DELAY_SEC" set "LOOP_DELAY_SEC=%%B"
                if /i "%%A" equ "TIMEOUT_LIMIT_MIN" set "TIMEOUT_LIMIT_MIN=%%B"
            )
            set "section=" rem Turn off list processing after a global setting
        ) else (
            if defined section (
                if "!section!" equ "KILL_ONCE" (
                    set "kill_once=!kill_once! !line!"
                ) else if "!section!" equ "KILL_ALWAYS" (
                    set "kill_always=!kill_always! !line!"
                )
            )
        )
    )
)

:: Add defaults for timing variables if not found in file (PREVENTS CRASH)
if not defined LOOP_DELAY_SEC set "LOOP_DELAY_SEC=10"
if not defined TIMEOUT_LIMIT_MIN set "TIMEOUT_LIMIT_MIN=5"

:: Calculate MAX_ITERATIONS
call set /a MAX_ITERATIONS = (%TIMEOUT_LIMIT_MIN% * 60) / %LOOP_DELAY_SEC%

:: Echo variables for verification
echo.
echo [CONFIG] LOOP_DELAY_SEC: %LOOP_DELAY_SEC%
echo [CONFIG] TIMEOUT_LIMIT_MIN: %TIMEOUT_LIMIT_MIN%
echo [CONFIG] MAX_ITERATIONS: !MAX_ITERATIONS!
echo [CONFIG] KILL_ONCE LIST: !kill_once!
echo [CONFIG] KILL_ALWAYS LIST: !kill_always!
echo.
echo [INFO] Configuration loaded successfully from file. Starting process killer.

goto :CHECK_LOCK

:: =========================================
:: SECTION 1: LOCK ESTABLISHMENT
:: =========================================

:CHECK_LOCK
if not exist "%lock_file%" goto :LOCK_FREE

set "existing_pid="
set /p existing_pid=<"%lock_file%"
    
if not defined existing_pid goto :LOCK_FREE

tasklist /FI "PID EQ !existing_pid!" /NH >NUL
        
if not errorlevel 1 (
    echo [INFO] Another instance is already running with PID: !existing_pid!.
    timeout /t 3 >NUL
    goto :eof
)

:LOCK_FREE

:: --- SECTION 2: IDENTIFY OWN PID & CREATE LOCK ---
set "UNIQUE_TITLE=%~n0_!random!"
title !UNIQUE_TITLE!

:: Try to find our PID by matching our unique window title
set "PROCESS_ID="
for /f "tokens=2" %%A in ('tasklist /V /FI "WINDOWTITLE EQ !UNIQUE_TITLE!" ^| findstr /I "!UNIQUE_TITLE!"') do (
    set "PROCESS_ID=%%A"
)

if not defined PROCESS_ID (
    echo [ERROR] Failed to obtain PID via tasklist. Aborting.
    timeout /t 3 >NUL
    goto :eof
)

echo [INFO] Current PID is: !PROCESS_ID!
echo !PROCESS_ID!>"%lock_file%"


:: =========================================
:: SECTION 3: MAIN PAYLOAD (PROCESS KILLING)
:: =========================================

set /a current_iteration = 0

:main
set /a current_iteration += 1
:: Initialize the discard list for the current loop iteration
set "KILL_ONCE_DISCARD="
    
:: --- Termination Check ---
if "%kill_always%"=="" (
    
    :: Check 1: Kill-once list is empty (all processes killed)
    set "check_empty=!kill_once!"
    set "check_empty=!check_empty: =!"
    if "!check_empty!"=="" (
        echo [INFO] Kill-once list is empty. All initial processes terminated.
        timeout /t 3 >NUL :: ADDED GRACEFUL EXIT HERE
        goto :end
    )
    
    :: Check 2: Iteration limit reached
    if !current_iteration! geq %MAX_ITERATIONS% (
        echo [INFO] Kill-once loop reached %MAX_ITERATIONS% iterations. Exiting.
        timeout /t 3 >NUL :: ADDED GRACEFUL EXIT HERE
        goto :end
    )
)
    
:: --- Step 1: Detect and Kill Processes, Add to Discard List ---
for %%p in (%kill_once%) do (
    
    :: Check if the process is running
    tasklist | find /I "%%p" > nul
    if !errorlevel! equ 0 (
        :: Suppress all output from taskkill
        taskkill /F /IM %%p >nul 2>nul
        echo Killed once: %%p
 
        :: Add the killed process to the discard list
        set "KILL_ONCE_DISCARD=!KILL_ONCE_DISCARD! %%p"
    )
)

:: --- Step 2: Modify the Primary List Outside the Loop ---
if defined KILL_ONCE_DISCARD (
    for %%r in (!KILL_ONCE_DISCARD!) do (
        :: Remove the item from the main list after the primary loop is finished
        set "kill_once=!kill_once: %%r=!"
        set "kill_once=!kill_once:%%r =!"
        set "kill_once=!kill_once:%%r=!"
    )
    
    :: Clean up leading/trailing spaces for termination check
    set "kill_once=!kill_once! "
    set "kill_once=!kill_once: =!"
    set "kill_once= !kill_once! "
    
    :: Re-evaluate immediately to exit if empty
    set "check_empty_immediate=!kill_once!"
    set "check_empty_immediate=!check_empty_immediate: =!"
    if "%kill_always%"=="" if "!check_empty_immediate!"=="" (
         echo [INFO] Kill-once list empty and no permanent tasks. Exiting immediately.
         timeout /t 3 >NUL :: ADDED GRACEFUL EXIT HERE
         goto :end
    )
)

:: Check kill_always processes
for %%p in (%kill_always%) do (
    tasklist | find /I "%%p" > nul
    if !errorlevel! equ 0 (
        :: Suppress all output from taskkill
        taskkill /F /IM %%p >nul 2>nul
        echo Killed always: %%p
    )
)

:: --- Configurable Delay ---
timeout /t %LOOP_DELAY_SEC% > nul
goto :main

:: =========================================
:: SECTION 4: CLEANUP ON EXIT
:: =========================================
:end

:: Remove the lock file
if exist "%lock_file%" (
    del "%lock_file%"
)

exit /b


:: =========================================
:: CONFIGURATION HANDLERS
:: =========================================

:CREATE_CONFIG
echo [WARNING] Configuration file "%config_file%" not found. Creating template...
echo # ====================================================== >>"%config_file%"
echo # Configuration File for %script_name% >>"%config_file%"
echo # ====================================================== >>"%config_file%"
echo.>>"%config_file%"
echo # Delay between process checks in seconds >>"%config_file%"
echo LOOP_DELAY_SEC=10>>"%config_file%"
echo.>>"%config_file%"
echo # Max runtime for startup-only clean with no permanence >>"%config_file%"
echo TIMEOUT_LIMIT_MIN=5>>"%config_file%"
echo.>>"%config_file%"
echo # List of processes to kill only once, one in each line  >>"%config_file%"
echo [KILL_ONCE]>>"%config_file%"
echo.>>"%config_file%"
echo.>>"%config_file%"
echo # List of processes to kill every loop cycle, keep empty to disable permanence >>"%config_file%"
echo [KILL_ALWAYS]>>"%config_file%"
echo.>>"%config_file%"
echo.>>"%config_file%"
echo [INFO] Template created.
if defined PARAM_OP (
    echo [INFO] Applying requested parameters to new template...
) else (
    echo [INFO] Please configure the file and run the script again.
    pause
    exit /b
)
goto :eof

:MODIFY_CONFIG
:: Usage: call :MODIFY_CONFIG [ADD|REMOVE] [SECTION_NAME] [PROCESS_NAME]
set "m_op=%~1"
set "m_sec=%~2"
set "m_proc=%~3"
set "tmp_file=%config_file%.tmp"
set "in_target_section=0"

:: --- 1. SECTION-SPECIFIC EXISTENCE CHECK (Pass 1) ---
set "found_in_section=0"
set "in_target_section_check=0"

for /f "usebackq delims=" %%L in ("%config_file%") do (
    set "line=%%L"
    set "line_check=!line!"
    if defined line_check set "line_check=!line_check: =!"

    if defined line_check (
        if /i "!line_check!" equ "[%m_sec%]" (
            set "in_target_section_check=1"
        ) else if /i "!line_check:~0,1!" equ "[" (
            set "in_target_section_check=0"
        )
    )
    if "!in_target_section_check!"=="1" if /i "!line!" equ "%m_proc%" set "found_in_section=1"
)

:: Check and exit early for ADD operation if found
if "%m_op%"=="ADD" (
    if "!found_in_section!"=="1" (
        echo [INFO] "%m_proc%" already exists in [%m_sec%]. Skipping add. >&2
        goto :eof
    )
)

:: --- 2. REWRITE THE FILE (Pass 2: Conditional Add/Remove) ---
(
    for /f "tokens=1* delims=:" %%a in ('findstr /n "^" "%config_file%"') do (
        set "line="
        set "line=%%b"
        
        :: Strip spaces for robust section header checking
        set "line_check=!line!"
        if defined line_check set "line_check=!line_check: =!"

        :: Section Tracking
        if defined line_check (
            if /i "!line_check!" equ "[%m_sec%]" (
                set "in_target_section=1"
            ) else if /i "!line_check:~0,1!" equ "[" (
                set "in_target_section=0"
            )
        )

        :: Processing Logic
        if "%m_op%"=="ADD" (
            echo(!line!
            
            :: Insert immediately after header, only if not found in Pass 1
            if defined line_check if /i "!line_check!" equ "[%m_sec%]" (
                if "!found_in_section!"=="0" (
                    echo %m_proc%
                    echo [INFO] Added "%m_proc%" to [%m_sec%] >&2
                    set "found_in_section=2" :: Prevents subsequent insertions
                )
            )
        ) else if "%m_op%"=="REMOVE" (
            set "write_line=1"
            if "!in_target_section!"=="1" (
                if defined line if /i "!line!" equ "%m_proc%" (
                    set "write_line=0"
                    echo [INFO] Removed "%m_proc%" from [%m_sec%] >&2
                )
            )
            if "!write_line!"=="1" echo(!line!
        )
    )
) > "%tmp_file%"

move /y "%tmp_file%" "%config_file%" >nul
goto :eof