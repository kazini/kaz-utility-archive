# Compares a local Windows location (SOURCE) against a target location (TARGET).
# Target can be a remote Linux machine via SSH or a local/network path by changing SSH mode to false. Uses 'ssh' as alias.

# =========================================================================
# CONFIGURATION: Set default values or leave as empty strings ("")
# These values can be overwritten by command-line parameters.
# .\checkDiff_ssh.ps1 -SSH_MODE $true -SSH_USER "myuser" -SSH_HOST "123.456.7.89" -SOURCE "C:\Source" -TARGET "/Remote/folder" -IGNORE_LIST ".git;temp/*" -NO_RECURSION:$true -HASH_CHECK:$false -SSH_MODE:$true -OUTPUT_LOCATION "C:\Logs\diff.txt"
# =========================================================================

param(
    [bool]$SSH_MODE = $true,
    [string]$SSH_USER = "",
    [string]$SSH_HOST = "",
    [string]$SSH_PORT = "",
	
    [string]$SOURCE = "",
    [string]$TARGET = "",
    [string]$TARGET_WRAPPER = "",
    [string]$IGNORE_LIST = ".git;temp/*;.index/*;*.disabled;.connector/*",
    [bool]$NO_RECURSION = $false,
    [bool]$HASH_CHECK = $false,
    [string]$OUTPUT_LOCATION = ""
)

# =========================================================================
# PARAMETER VALIDATION AND UTILITIES
# =========================================================================

# Ensures mandatory input values are provided, prompting the user if necessary.
function Script:Get-ValidatedInput {
    param(
        [string]$PromptText,
        [string]$CurrentValue,
        [bool]$AllowEmpty = $false
    )
    $input_val = $CurrentValue
    
    # If CurrentValue is empty and we don't allow it, loop until input is provided.
    if ([string]::IsNullOrEmpty($CurrentValue) -and -not $AllowEmpty) {
        do {
            Write-Host -NoNewline "$PromptText "
            $input_val = Read-Host
        } while ([string]::IsNullOrEmpty($input_val))
    }
    # If CurrentValue is empty and we DO allow it, just prompt once and take the input.
    elseif ([string]::IsNullOrEmpty($CurrentValue) -and $AllowEmpty) {
        Write-Host -NoNewline "$PromptText "
        $input_val = Read-Host
    }
    return $input_val
}

# --- UNIFIED TARGET CHECK AND FETCH LOGIC ---
# Handles content/list fetching for both remote (via SSH) and local targets.
function Script:Get-TargetContentOrList {
    param(
        [Parameter(Mandatory=$true)][string]$TargetPath,
        [Parameter(Mandatory=$true)][bool]$UseSsh,
        [Parameter(Mandatory=$true)][string]$ExpectedPathType,
        [Parameter(Mandatory=$true)][bool]$NoRecursionFlag,
        [Parameter(Mandatory=$true)][bool]$HashCheckFlag,
        # SSH-only parameters
        [int]$Port = 0,
        [string]$User = "",
        [string]$HostName = ""
    )

    if ($UseSsh) {
        Write-Host "Attempting to retrieve remote content/list using a single SSH call..."

        # Define the core command based on the expected path type.
        if ($ExpectedPathType -eq "Directory") {
            $maxDepth = if ($NoRecursionFlag) { "-maxdepth 1" } else { "" }
            
            if ($HashCheckFlag) {
                Write-Host "Mode: Folder Comparison with MD5 Content Hashing." -ForegroundColor Yellow
                $remoteCommand = "test -d '$TargetPath' && echo 'DIR_FOUND:' && cd '$TargetPath' && find . $maxDepth -type f -print0 2>/dev/null | xargs -0 md5sum -b 2>/dev/null | tr '\0' '\n' | sed -E 's/^([0-9a-f]{32})\s+\*?(\.\/)?(.+)/\3;\1/' || echo 'NOT_FOUND'"
            } else {
                $remoteCommand = "test -d '$TargetPath' && echo 'DIR_FOUND:' && cd '$TargetPath' && find . $maxDepth -type f -print0 2>/dev/null | tr '\0' '\n' | sed -E 's/^\.\///' || echo 'NOT_FOUND'"
            }
        } else { # Must be "File"
            Write-Host "Mode: Single File Comparison." -ForegroundColor Yellow
            $remoteCommand = "test -f '$TargetPath' && echo 'FILE_FOUND:' && cat '$TargetPath' || echo 'NOT_FOUND'"
        }

        # Execute SSH and capture all output (stdout and stderr)
        $sshOutput = ssh -p $Port "${User}@${HostName}" "$remoteCommand" 2>&1

        # Check for critical connection/auth failure indicators
        $errorPattern = "ssh:|Connection refused|timed out|Authentication failed"
        if ($sshOutput -match $errorPattern) {
            Write-Error "CRITICAL SSH ERROR: Connection or Authentication failed."
            $sshOutput | ForEach-Object { Write-Error "Remote Output: $_" }
            exit 1
        }

        # Check for Not Found marker
        if ($sshOutput -is [System.Array] -and $sshOutput[-1] -eq "NOT_FOUND") {
            Write-Error "ERROR: Remote path '$TargetPath' was not found or did not match the expected type '$ExpectedPathType'."
            exit 1
        }

        $targetData = $sshOutput | Select-Object -Skip 1

        # Check for the successful type marker to ensure the SSH command worked as expected
        if ($ExpectedPathType -eq "Directory") {
            if ($sshOutput[0] -ne "DIR_FOUND:") {
                Write-Error "ERROR: Remote path check failed or did not return 'DIR_FOUND:' as expected."
                $sshOutput | ForEach-Object { Write-Error "Remote Output: $_" }
                exit 1
            }
        } elseif ($ExpectedPathType -eq "File") {
            if ($sshOutput[0] -ne "FILE_FOUND:") {
                Write-Error "ERROR: Remote path check failed or did not return 'FILE_FOUND:' as expected."
                $sshOutput | ForEach-Object { Write-Error "Remote Output: $_" }
                exit 1
            }
        }
        return $targetData
    } 
    # --- LOCAL MODE LOGIC ---
    else {
        $foundSentinel = "NOT_FOUND"
        $targetData = @()

        if ($ExpectedPathType -eq "Directory") {
            if (-not (Test-Path -Path $TargetPath -PathType Container)) { return @("NOT_FOUND") }
            $foundSentinel = "DIR_FOUND:"

            $gciParams = @{ Path = $TargetPath; File = $true; ErrorAction = "Stop" }
            if (-not $NoRecursionFlag) { $gciParams.Recurse = $true }

            try {
                $files = Get-ChildItem @gciParams
            } catch {
                Write-Error "ERROR: Could not access local target path '$TargetPath': $($_.Exception.Message)"
                exit 1
            }
            
            $canonicalTargetRoot = (Get-Item $TargetPath).FullName
            if (-not $canonicalTargetRoot.EndsWith([System.IO.Path]::DirectorySeparatorChar)) {
                $canonicalTargetRoot += [System.IO.Path]::DirectorySeparatorChar
            }
            $targetRootLengthToStrip = $canonicalTargetRoot.Length

            foreach ($file in $files) {
                $relativePath = $file.FullName.Substring($targetRootLengthToStrip)
                $linuxPath = $relativePath -replace '\\', '/' # Use Linux path format for consistency
                
                $outputLine = $linuxPath
                if ($HashCheckFlag) {
                    try {
                        Write-Host "Calculating hash for target file (Local): $linuxPath" -ForegroundColor DarkGray
                        $hashObject = Get-FileHash -LiteralPath $file.FullName -Algorithm MD5 -ErrorAction Stop
                        $hash = $hashObject.Hash.ToLower()
                        $outputLine = "$linuxPath;$hash"
                    } catch {
                        Write-Error "Could not calculate hash for local target file '$($file.FullName)'. Skipping."
                        continue
                    }
                }
                $targetData += $outputLine
            }
        } 
        
        elseif ($ExpectedPathType -eq "File") {
            if (-not (Test-Path -Path $TargetPath -PathType Leaf)) { return @("NOT_FOUND") }
            $foundSentinel = "FILE_FOUND:"
            
            try {
                $targetData = Get-Content -Path $TargetPath -ErrorAction Stop
            } catch {
                Write-Error "ERROR: Could not read local target file '$TargetPath': $($_.Exception.Message)"
                exit 1
            }
        }
        
        # Mimic remote output format: [Sentinel], [Data lines...]
        return @($foundSentinel) + $targetData
    }
}

# =========================================================================
# MANDATORY INPUT COLLECTION
# =========================================================================

if ($SSH_MODE) {
    $SSH_USER = Script:Get-ValidatedInput "Enter SSH Username:" $SSH_USER
    $SSH_HOST = Script:Get-ValidatedInput "Enter SSH Host (IP or Domain):" $SSH_HOST
    
    # --- SSH PORT Handling: Allow empty input to default to 22 ---
    # <<< MODIFIED: Calling with -AllowEmpty:$true
    $userPortInput = Script:Get-ValidatedInput "Enter SSH Port (Press Enter for 22):" $SSH_PORT -AllowEmpty:$true
    
    if ([string]::IsNullOrEmpty($userPortInput)) {
        $SSH_PORT = "22" # <<< NEW LOGIC: Default to 22 if user presses Enter
    } else {
        $SSH_PORT = $userPortInput
    }
    
    # Validate and convert SSH Port to integer.
    try {
        $SSH_PORT_INT = [int]::Parse($SSH_PORT)
    } catch {
        Write-Error "ERROR: SSH Port '$SSH_PORT' is not a valid number."
        exit 1
    }
} else {
    $SSH_PORT_INT = 0 # Dummy value for local mode
}

$SOURCE = Script:Get-ValidatedInput "Enter Source Path (File or Folder, e.g., C:\Source):" $SOURCE
$TARGET = Script:Get-ValidatedInput "Enter Target Path (Remote or Local, e.g., /var/remote/ or C:\Local\Target):" $TARGET

# Sanity check for local SOURCE path
if (-not (Test-Path -Path $SOURCE)) {
    Write-Error "ERROR: Source path not found: '$SOURCE'. Please correct the path."
    exit 1
}

# -------------------------------------------------------------------------
# Determine Path Type and Final Target Path
# -------------------------------------------------------------------------

$localPathType = "NF"
if (Test-Path -Path $SOURCE -PathType Container) { $localPathType = "Directory" }
if (Test-Path -Path $SOURCE -PathType Leaf) { $localPathType = "File" }

if ($localPathType -eq "NF") {
    Write-Error "ERROR: Source path '$SOURCE' is not a valid file or directory."
    exit 1
}

# Calculate the final target path (handles TARGET_WRAPPER for remote or local subfolder scenarios)
$finalTargetPath = $TARGET
if (-not [string]::IsNullOrEmpty($TARGET_WRAPPER)) {
    $wrapper = $TARGET_WRAPPER.TrimEnd('\').TrimEnd('/')
    $folder = $TARGET.TrimStart('\').TrimStart('/')
    $finalTargetPath = "$wrapper/$folder"
}

$isFolderComparison = ($localPathType -eq "Directory")

Write-Host "Source Path Type: $localPathType"

# -------------------------------------------------------------------------
# IGNORE LIST & OUTPUT FILENAME SETUP
# -------------------------------------------------------------------------

$ignorePatterns = @()
if ($isFolderComparison -and -not [string]::IsNullOrEmpty($IGNORE_LIST)) {
    $ignorePatterns = $IGNORE_LIST -split ';' | Where-Object { -not [string]::IsNullOrEmpty($_.Trim()) }
    Write-Host "Ignore list: $($ignorePatterns -join ';')" -ForegroundColor DarkCyan
}

try {
    $LocalBaseName = (Get-Item $SOURCE -ErrorAction Stop).Name
    if ($localPathType -eq "File") {
        $cleanLocalName = [System.IO.Path]::GetFileNameWithoutExtension($LocalBaseName)
    } else {
        $cleanLocalName = $LocalBaseName
    }
} catch {
    $cleanLocalName = "Source"
}

$cleanLocalName = ($cleanLocalName -replace '[^a-zA-Z0-9_-]','_')
$timestamp = (Get-Date -Format "yyMMddHHmmss")
$generatedFileName = "diff_${cleanLocalName}_${timestamp}.txt"

if ([string]::IsNullOrEmpty($OUTPUT_LOCATION)) {
    $finalOutputLocation = $generatedFileName
} elseif ((Test-Path -Path $OUTPUT_LOCATION -PathType Container -ErrorAction SilentlyContinue) -or $OUTPUT_LOCATION.EndsWith('\') -or $OUTPUT_LOCATION.EndsWith('/')) {
    $outputDir = $OUTPUT_LOCATION.TrimEnd('\').TrimEnd('/')
    $finalOutputLocation = Join-Path -Path $outputDir -ChildPath $generatedFileName
} else {
    $finalOutputLocation = $OUTPUT_LOCATION
}

# =========================================================================
# SCRIPT START
# =========================================================================

$modeDisplay = if ($SSH_MODE) { "Remote (SSH) Mode" } else { "Local Filesystem Mode" }
Write-Host "`nStarting File Differential Check ($modeDisplay)..."
Write-Host "Source: $SOURCE"
if ($SSH_MODE) {
    Write-Host "Target: ${SSH_USER}@${SSH_HOST}:${finalTargetPath} (Port ${SSH_PORT_INT})"
} else {
    Write-Host "Target: $finalTargetPath (Local/Network Path)"
    
    # Fix for PathType error: Map descriptive string to the required enumeration value
    $requiredPathType = switch ($localPathType) {
        "Directory" { "Container" }
        "File" { "Leaf" }
        default { "Any" }
    }

    # Perform local check on finalTargetPath in local mode
    if (-not (Test-Path -Path $finalTargetPath -PathType $requiredPathType)) {
        Write-Error "ERROR: Local target path '$finalTargetPath' was not found or did not match the expected type '$localPathType'."
        exit 1
    }
}
Write-Host "Output File: $finalOutputLocation`n"

# -------------------------------------------------------------------------
# Comparison Logic
# -------------------------------------------------------------------------

# --- Step 1: Execute the unified target content call ---
$targetContentArray = Script:Get-TargetContentOrList `
    -TargetPath $finalTargetPath `
    -UseSsh $SSH_MODE `
    -Port $SSH_PORT_INT `
    -User $SSH_USER `
    -HostName $SSH_HOST `
    -ExpectedPathType $localPathType `
    -NoRecursionFlag $NO_RECURSION `
    -HashCheckFlag $HASH_CHECK

if ($isFolderComparison) {
    # --- DIRECTORY COMPARISON LOGIC ---
    
    # 1a. Filter target list, and prepare data structure
    $targetFileMap = @{} 
    $filteredTargetContentArray = @()
    
    # Skip the sentinel line (DIR_FOUND: or FILE_FOUND:) before processing
    $contentLines = $targetContentArray | Select-Object -Skip 1

    foreach ($line in $contentLines) { 
        $parts = $line -split ';', 2
        $relativePath = $parts[0]
        $hash = if ($HASH_CHECK -and $parts.Count -gt 1) { $parts[1] } else { $null }

        $shouldIgnore = $false
        foreach ($pattern in $ignorePatterns) {
            if ($relativePath -like $pattern -or $relativePath -like "$pattern/*") {
                $shouldIgnore = $true
                break
            }
        }
        
        if (-not $shouldIgnore) {
            $comparisonKey = if ($HASH_CHECK -and $hash) { "$relativePath;$hash" } else { $relativePath }
            $targetFileMap[$relativePath] = $hash 
            $filteredTargetContentArray += $comparisonKey
        }
    }
    
    Write-Host "Target file list retrieved. Found $($filteredTargetContentArray.Count) files/paths."
    
    # Create a HashSet of target comparison keys for fast lookups
    $targetFileSet = [System.Collections.Generic.HashSet[string]]@($filteredTargetContentArray | Where-Object { -not [string]::IsNullOrEmpty($_) })

    Write-Host "`nAnalyzing local source and target file sets for differential..."

    $sourceOnlyFiles = @()
    $targetOnlyFiles = @()
    
    # Apply NO_RECURSION to local file discovery
    $localFiles = Get-ChildItem -Path $SOURCE -File -ErrorAction Stop
    if (-not $NO_RECURSION) {
        $localFiles = Get-ChildItem -Path $SOURCE -File -Recurse -ErrorAction Stop
    }
    
    # Get the canonical, full path of the source folder, ensuring it ends with a separator
    $canonicalLocalRoot = (Get-Item $SOURCE).FullName
    if (-not $canonicalLocalRoot.EndsWith([System.IO.Path]::DirectorySeparatorChar)) {
        $canonicalLocalRoot += [System.IO.Path]::DirectorySeparatorChar
    }
    $localRootLengthToStrip = $canonicalLocalRoot.Length
    
    # Pass 1: Find SOURCE Only Files, and build a set of local paths for reverse lookup
    $localFileSet = [System.Collections.Generic.HashSet[string]]@()
    
    foreach ($file in $localFiles) {
        $relativePath = $file.FullName.Substring($localRootLengthToStrip)
        $linuxPath = $relativePath -replace '\\', '/'
        
        $shouldIgnoreLocal = $false
        foreach ($pattern in $ignorePatterns) {
            if ($linuxPath -like $pattern -or $linuxPath -like "$pattern/*") {
                $shouldIgnoreLocal = $true
                break
            }
        }
        if ($shouldIgnoreLocal) {
            continue 
        }

        $comparisonKey = $linuxPath
        $hash = $null 
        
        if ($HASH_CHECK) {
            # Calculate hash locally and use Path+Hash as the comparison key
            Write-Host "Calculating hash for local file: $linuxPath" -ForegroundColor DarkGray
            try {
                # Use MD5 for faster local calculation.
                $hashObject = Get-FileHash -LiteralPath $file.FullName -Algorithm MD5 -ErrorAction Stop
                $hash = $hashObject.Hash.ToLower()
                $comparisonKey = "$linuxPath;$hash"
            } catch {
                Write-Error "Could not calculate hash for local source file '$($file.FullName)'. Skipping file in content comparison mode."
                continue
            }
        }
        
        [void]$localFileSet.Add($comparisonKey)

        if (-not $targetFileSet.Contains($comparisonKey)) {
            $outputLine = if ($HASH_CHECK -and $hash) { "$hash /// $linuxPath" } else { $linuxPath }
            $sourceOnlyFiles += $outputLine
        }
    }

    # Pass 2: Find TARGET Only Files
    foreach ($targetKey in $targetFileSet) {
        if (-not $localFileSet.Contains($targetKey)) {
            $parts = $targetKey -split ';', 2
            $targetPathOnly = $parts[0]
            $targetHash = if ($parts.Count -gt 1) { $parts[1] } else { $null }
            
            $outputLine = if ($HASH_CHECK -and $targetHash) { "$targetHash /// $targetPathOnly" } else { $targetPathOnly }
            $targetOnlyFiles += $outputLine
        }
    }

    $sourceCount = $sourceOnlyFiles.Count
    $targetCount = $targetOnlyFiles.Count
    $totalDiffs = $sourceCount + $targetCount
    
    Write-Host "`n========================================================================="
    Write-Host "Comparison Complete! Found $totalDiffs unique files."
    Write-Host "Source Only: $sourceCount | Target Only: $targetCount"
    $mode = if ($HASH_CHECK) { "Content (MD5 Hash)" } elseif ($NO_RECURSION) { "Name (Non-Recursive)" } else { "Name (Recursive)" }
    Write-Host "Comparison Mode: $mode"
    Write-Host "========================================================================="

    # --- Output Results with Sections ---
    if ($totalDiffs -gt 0) {
        $reportContent = @()
        $reportContent += "--- DIFF REPORT ---"
        
        # Build Options Line
        $optionsLine = "Mode: $mode"
        if ($NO_RECURSION) {
            $optionsLine += " | Recursive: False"
        }
        if ($ignorePatterns.Count -gt 0) {
            $optionsLine += " | Ignore: $($ignorePatterns -join ';')"
        }
        $reportContent += $optionsLine

        $reportContent += "Source Location: $SOURCE"
        $reportContent += "Target Location: $finalTargetPath"
        $reportContent += ""
        
        # Section for Source Only Files
        $reportContent += "[SOURCE] ($sourceCount)"
        if ($HASH_CHECK) {
            $reportContent += "(Includes files with content/hash difference. Format: HASH /// PATH)"
        }
        if ($sourceCount -gt 0) {
            $sourceOnlyFiles | ForEach-Object { $reportContent += $_ }
        } else {
            $reportContent += "No files found unique to the source path."
        }
        $reportContent += ""
        
        # Section for Target Only Files (Only output if differences exist)
        if ($targetCount -gt 0) {
            $reportContent += "[TARGET] ($targetCount)"
            if ($HASH_CHECK) {
                $reportContent += "(Includes files with content/hash difference. Format: HASH /// PATH)"
            }
            $targetOnlyFiles | ForEach-Object { $reportContent += $_ }
            $reportContent += ""
        }

        $reportContent | Out-File $finalOutputLocation -Encoding UTF8 -Force
        Write-Host "The differential report has been saved to: $finalOutputLocation" -ForegroundColor Green
    } else {
        Write-Host "Comparison Complete! The folders contain an identical set of files." -ForegroundColor Green
    }


} else {
    # --- SINGLE FILE COMPARISON LOGIC ---

    Write-Host "Target file content retrieved."
    
    $targetContent = $targetContentArray -join "`n"

    Write-Host "`nComparing source file content..."
    
    $localContent = Get-Content -Path $SOURCE -Raw

    if ($localContent -eq $targetContent) {
        Write-Host "`n========================================================================="
        Write-Host "Comparison Complete! The two files are identical." -ForegroundColor Green
        Write-Host "========================================================================="
    } else {
        Write-Host "`n========================================================================="
        Write-Host "Comparison Complete! The two files are NOT identical." -ForegroundColor Red
        Write-Host "========================================================================="
        
        $comparisonOutput = Compare-Object ($localContent -split "`n") ($targetContent -split "`n")
        
        Write-Host "Saving differential report to: $finalOutputLocation" -ForegroundColor Yellow
        
        # Format the comparison output for the report file
        @("--- DIFF REPORT ---", "") | Out-File $finalOutputLocation -Encoding UTF8 -Force
        "Source Location: $SOURCE" | Add-Content $finalOutputLocation -Encoding UTF8
        "Target Location: $finalTargetPath" | Add-Content $finalOutputLocation -Encoding UTF8
        "" | Add-Content $finalOutputLocation -Encoding UTF8
        
        $comparisonOutput | ForEach-Object {
            $indicator = switch ($_.SideIndicator) {
                '<=' { '- ' }
                '=>' { '+ ' }
                default { } 
            }
            "$indicator $($_.InputObject)"
        } | Add-Content $finalOutputLocation -Encoding UTF8
        
        Write-Host "Differential report saved to: $finalOutputLocation" -ForegroundColor Green
    }
}