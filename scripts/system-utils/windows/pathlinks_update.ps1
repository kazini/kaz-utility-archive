# SCRIPT: Update PathLinks
# Manages command-line access by creating symbolic links and CMD wrappers
# for executables and LNK shortcuts across organized source folders.

# --- CONFIGURATION ---

# The folder that is on your PATH. Links will be created here.
$LinkFolder = "C:\Users\Kazini\Vault\Programas\Tools\.RUNTIME_SCRIPTS\.pathlinks"

# Add ALL main folders you want to scan here.
# Recursion is OFF by default (Recurse = $false).
$SourceFoldersToScan = @(
    [PSCustomObject]@{
        Path = "C:\Users\Kazini\Vault\Programas\Coding\my_programming_stuff\Archive\Tools";
        Recurse = $true
    },
    [PSCustomObject]@{
        Path = "C:\Users\Kazini\Vault\Programas\Tools\.RUNTIME_SCRIPTS";
        Recurse = $true
    }
)

# List of file extensions to include in the mirroring process.
# IMPORTANT: Include *.lnk here to process LNK files found in source folders.
$FileExtensionsToMirror = @(
    "*.exe", 
    "*.bat", 
    "*.cmd", 
    "*.ps1",
    "*.sh",
    "*.lnk"
)

# Exclusion list for specific file names/patterns (supports wildcards). Use lowercase.
$ExclusionPatterns = @(
    "test_*.exe", 
    "*setup.exe", 
    "readme.*",
    "* - Copy.*"
#    ".pathlinks/*"
)

# --- SCRIPT EXECUTION ---

# Create a list to track all valid targets found during Phase 1 and 2
$ValidCommands = @{}

# REMOVED: Initial broad clearance. We will now perform smart cleanup in Phase 3.
Write-Host "Starting path link synchronization..."

#-------------------------------------------------------------------------
## 1. Phase 1: Process Manually Placed LNKs (Explicitly defined by user in the PATH folder)
#-------------------------------------------------------------------------

Write-Host "`nPHASE 1: Processing manually placed LNK files in PATH folder..."

# Find all LNK files in the PATH folder
$LnkFiles = Get-ChildItem -Path $LinkFolder -Filter "*.lnk"

foreach ($Lnk in $LnkFiles) {
    $CommandNameWithExt = $Lnk.BaseName # e.g., "process_killer.bat"
    $LnkFileName = $Lnk.Name # e.g., "process_killer.bat.lnk"
    
    # Derivation: Strip the inner file extension (.bat, .exe, etc.) to get the clean command name.
    $TargetExtension = [System.IO.Path]::GetExtension($CommandNameWithExt) 
    $CommandBaseName = $CommandNameWithExt.Substring(0, $CommandNameWithExt.Length - $TargetExtension.Length)

    $CmdName = "$($CommandBaseName).cmd" # Desired: "process_killer.cmd"
    $CmdPath = Join-Path -Path $LinkFolder -ChildPath $CmdName
    
    # 1. Generate the CMD Wrapper
    @"
@echo off
start "" "%~dp0$($LnkFileName)" %*
"@ | Set-Content -Path $CmdPath

    Write-Host " - Generated wrapper '$CmdName' for manual LNK: $($LnkFileName)" -ForegroundColor Yellow
    
    # 2. Track the LNK and the generated wrapper as valid commands
    $ValidCommands[$LnkFileName] = $true
    $ValidCommands[$CmdName] = $true
}

#-------------------------------------------------------------------------
## 2. Phase 2: Automatic Scanning and Linking (Source Folder contents)
#-------------------------------------------------------------------------

Write-Host "`nPHASE 2: Scanning organized folders for links (Conditional Recursion)..."

foreach ($FolderObject in $SourceFoldersToScan) {
    $RootFolder = $FolderObject.Path
    # Explicitly check the Recurse property, casting to boolean to ensure $false if missing or $null.
    # This guarantees that if 'Recurse' is not specified, it defaults to $false.
    $DoRecurse = $FolderObject.Recurse -as [bool] 

    Write-Host "`nScanning source folder: $RootFolder (Recursive: $DoRecurse)"

    # Define the parameters for Get-ChildItem using splatting for conditional -Recurse
    $GciArgs = @{
        Path = $RootFolder
        Include = $FileExtensionsToMirror
        ErrorAction = 'SilentlyContinue'
    }

    # Conditionally add the -Recurse parameter based on the folder object setting
    if ($DoRecurse) {
        $GciArgs.Add('Recurse', $true)
    }

    # Execute Get-ChildItem with the defined arguments
    $Files = Get-ChildItem @GciArgs

    foreach ($File in $Files) {
        $TargetFilePath = $File.FullName
        $TargetFileName = $File.Name.ToLower() 
        $LinkName = $File.Name # Full name with extension (e.g., 'mytool.exe' or 'mytool.exe.lnk')
        $LinkPath = Join-Path -Path $LinkFolder -ChildPath $LinkName
        $FileBaseName = $File.BaseName # Name without the final extension (e.g., 'mytool' or 'mytool.exe')

        # --- NEW: LNK PRIORITY CHECK FOR REGULAR FILES ---
        if ($File.Extension.ToLower() -ne ".lnk") {
            # This is a regular file (EXE, BAT, etc.). Check if an LNK for it exists in the same directory.
            $ExpectedLnkName = "$($File.Name).lnk"
            $ExpectedLnkPath = Join-Path -Path $File.DirectoryName -ChildPath $ExpectedLnkName

            if (Test-Path $ExpectedLnkPath) {
                Write-Host " - SKIPPING (Prioritizing LNK): Found LNK '$ExpectedLnkName' for file $($File.Name)" -ForegroundColor DarkYellow
                continue # Skip the regular file, rely on the LNK being processed later in the loop.
            }
        }
        # -------------------------------------------------

        # Determine the desired command name and wrapper name
        if ($File.Extension.ToLower() -eq ".lnk") {
            # For LNK files, strip the inner extension (e.g., 'mytool.exe' from 'mytool.exe.lnk')
            $CommandNameWithExt = $FileBaseName
            $TargetExtension = [System.IO.Path]::GetExtension($CommandNameWithExt) 
            $CommandBaseName = $CommandNameWithExt.Substring(0, $CommandNameWithExt.Length - $TargetExtension.Length)
        }
        else {
            # For regular files (EXE/BAT/PS1/CMD/SH), the base name is the command name
            $CommandBaseName = $FileBaseName
        }
        
        $CmdName = "$($CommandBaseName).cmd"

        # --- EXCLUSION CHECK ---
        $IsExcluded = $false
        foreach ($Pattern in $ExclusionPatterns) {
            if ($TargetFileName -like $Pattern.ToLower()) {
                Write-Host " - SKIPPING (Excluded by pattern '$Pattern'): $($File.Name)" -ForegroundColor Magenta
                $IsExcluded = $true
                break
            }
        }
        if ($IsExcluded) { continue }
        # -----------------------

        # Check if a manual LNK or CMD wrapper for this COMMAND NAME already exists in the PATH folder. 
        if ((Test-Path (Join-Path -Path $LinkFolder -ChildPath "$($CommandBaseName).lnk")) -or (Test-Path (Join-Path -Path $LinkFolder -ChildPath $CmdName))) {
            Write-Host " - SKIPPING (Manual link/wrapper exists): $($File.Name)" -ForegroundColor Magenta
            continue
        }
        
        # --- LNK FILE FOUND IN SOURCE FOLDER ---
        if ($File.Extension.ToLower() -eq ".lnk") {
            # Create a CMD wrapper in the PATH folder that directly calls the LNK file in the source folder.
            $LnkCmdPath = Join-Path -Path $LinkFolder -ChildPath $CmdName # e.g., 'mytool.cmd'
            
            @"
@echo off
start "" "$($TargetFilePath)" %*
"@ | Set-Content -Path $LnkCmdPath

            Write-Host " - CMD Wrapper created for Source LNK: $($File.Name) -> $($CmdName)" -ForegroundColor Cyan
            $ValidCommands[$CmdName] = $true
        }
        # --- SH FILE FOUND IN SOURCE FOLDER ---
        elseif ($File.Extension.ToLower() -eq ".sh") {
            # Create a CMD wrapper in the PATH folder that calls the SH file via 'sh'.
            $CommandBaseName = $FileBaseName
            $CmdName = "$($CommandBaseName).cmd"
            $CmdPath = Join-Path -Path $LinkFolder -ChildPath $CmdName

            if (-not (Test-Path $CmdPath)) {
                @"
@echo off
sh "$($TargetFilePath)" %*
"@ | Set-Content -Path $CmdPath

                Write-Host " - CMD Wrapper created for SH: $($File.Name) -> $($CmdName)" -ForegroundColor Cyan
            } else {
                Write-Host " - SKIPPED (Duplicate wrapper): $($File.Name)" -ForegroundColor Red
            }

            $ValidCommands[$CmdName] = $true
        }
        # --- REGULAR EXECUTABLE/SCRIPT (Symlink creation) ---
        # Only create a symlink if a file with the same name doesn't already exist in the link folder.
        else {
            if (-not (Test-Path $LinkPath)) {
                New-Item -Path $LinkPath -ItemType SymbolicLink -Target $TargetFilePath -Force | Out-Null
                Write-Host " - Symlink created for: $($File.Name)" -ForegroundColor Green
                $ValidCommands[$LinkName] = $true
            }
            else {
                Write-Host " - SKIPPED (Duplicate name in Link Folder, already exists): $($File.Name)" -ForegroundColor Red
                $ValidCommands[$LinkName] = $true # Existing link is still valid
            }
        }
    }
}

#-------------------------------------------------------------------------
## 3. Phase 3: Smart Cleanup (Deleting Stale/Obsolete Links)
#-------------------------------------------------------------------------

Write-Host "`nPHASE 3: Cleaning up obsolete links/wrappers..."

# Scan the link folder for files that were *not* manually created (based on extension) 
# and were *not* generated/verified in Phase 1 or 2.

$FilesToClean = Get-ChildItem -Path $LinkFolder -Exclude "*.lnk" -Include "*.exe", "*.cmd", "*.ps1", "*.sh", "*.bat" -ErrorAction SilentlyContinue

foreach ($Item in $FilesToClean) {
    # Check if the file name was NOT found or generated in Phase 1 or 2
    if (-not $ValidCommands.ContainsKey($Item.Name)) {
        Remove-Item -Path $Item.FullName -Force -ErrorAction SilentlyContinue
        Write-Host " - DELETED stale or obsolete file: $($Item.Name)" -ForegroundColor Red
    }
}

Write-Host "`n--- Script Complete ---"