#requires -Version 7.0

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This installer requires Windows. See RECIPE.md for the Herdr layout files.' }
$appDir = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $env:USERPROFILE '.config\herdr-app' }
$recoveryDir = Join-Path $env:LOCALAPPDATA 'herdr-session-recovery'
$backupDir = Join-Path $env:LOCALAPPDATA ('herdr-customization-backups\' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
$recoverySource = Join-Path $PSScriptRoot 'recovery'
$settingsPath = Join-Path $appDir 'settings.json'
$coreConfigRoot = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { $env:APPDATA }
$coreConfigPath = Join-Path $coreConfigRoot 'herdr-core\config.toml'

function Read-Config($path) {
    if (-not [IO.File]::Exists($path)) { return @{} }
    $data = Get-Content -Raw -LiteralPath $path | ConvertFrom-Json -AsHashtable
    if ($data -isnot [System.Collections.IDictionary]) { throw "Expected a JSON object in $path" }
    return $data
}

function Save-Original($path, $relative) {
    if (-not (Test-Path -LiteralPath $path)) { return }
    $backupPath = Join-Path $backupDir $relative
    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $backupPath) -Force
    Copy-Item -LiteralPath $path -Destination $backupPath -Recurse
}

function Copy-ModFiles($from, $to) {
    $null = New-Item -ItemType Directory -Path $to -Force
    Get-ChildItem -LiteralPath $from -Force | Where-Object Name -ne 'node_modules' |
        Copy-Item -Destination $to -Recurse -Force
}

function Write-Config($path, $value) {
    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $path) -Force
    $value | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $path -Encoding utf8NoBOM
}

$appSettings = Read-Config $settingsPath
$portableSettings = Read-Config (Join-Path $recoverySource 'settings.json')
$appSettings['copy_on_select'] = $portableSettings['copy_on_select']
if ($null -eq $appSettings['layouts']) { $appSettings['layouts'] = @{} }
if ($appSettings['layouts'] -isnot [System.Collections.IDictionary]) { throw "Expected a layouts object in $settingsPath" }
if (-not $appSettings['layouts'].Contains('herdr-readable')) {
    $appSettings['layouts']['herdr-readable'] = $portableSettings['layouts']['herdr-readable']
}

# Older versions pointed Herdr Core's shell and restore_screen at the recovery scripts.
if ([IO.File]::Exists($coreConfigPath)) {
    $coreText = Get-Content -Raw -LiteralPath $coreConfigPath
    $wiredShell = '(?m)^[ \t]*(?:shell|"shell"|''shell'')[ \t]*=.*herdr-session-recovery[\\/]+shell-init\.ps1.*(?:\r?\n|$)'
    if ($coreText -match $wiredShell) {
        Save-Original $coreConfigPath 'core\config.toml'
        $cleaned = $coreText -replace $wiredShell, ''
        $cleaned = $cleaned -replace '(?m)^[ \t]*restore_screen[ \t]*=[ \t]*true[ \t]*(?:(?:#.*)?\r?\n|$)'
        Set-Content -LiteralPath $coreConfigPath -Value $cleaned -NoNewline -Encoding utf8NoBOM
        Write-Host "Took the recovery shell out of $coreConfigPath; new terminals use Herdr's own shell again."
    }
}
$programsPath = Join-Path $appDir 'programs.json'
if ([IO.File]::Exists($programsPath)) {
    $programsConfig = Read-Config $programsPath
    $entries = $programsConfig['programs']
    $launcher = Join-Path $recoveryDir 'launch-agent.ps1'
    $unwired = $false
    if ($entries -is [System.Collections.IDictionary]) {
        foreach ($agent in @('codex', 'claude')) {
            $program = $entries[$agent]
            if ($program -is [System.Collections.IDictionary] -and $program['run'] -contains $launcher) {
                $null = $program.Remove('run')
                $unwired = $true
            }
        }
    }
    if ($unwired) {
        Save-Original $programsPath 'app\programs.json'
        Write-Config $programsPath $programsConfig
    }
}

$layoutName = 'herdr-readable.json'
$mods = Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'mods') -Directory
$recoveryScripts = Get-ChildItem -LiteralPath (Join-Path $recoverySource 'scripts') -File
$piAgentDir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $env:USERPROFILE '.pi\agent' }
$piExtensions = Join-Path $piAgentDir 'extensions'
$piRecovery = Join-Path $piExtensions 'herdr-recovery.ts'
$historyMod = 'agent-session-history'
$historySource = Join-Path $PSScriptRoot "mods\$historyMod"
$historyTarget = Join-Path $appDir "mods\$historyMod"
$installDeps = $false
if (Get-Command claude -CommandType Application,ExternalScript -ErrorAction SilentlyContinue) {
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $reuseDeps = $false
    if ($node -and (Test-Path -LiteralPath (Join-Path $historyTarget 'node_modules'))) {
        & $node.Source (Join-Path $historySource 'check-deps.cjs') $historyTarget
        $reuseDeps = $LASTEXITCODE -eq 0
    }
    $npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($reuseDeps) {
        Write-Host 'Reusing installed Claude session history dependencies.'
    } elseif ($npm) {
        Push-Location -LiteralPath $historySource
        try {
            & $npm.Source ci --prefer-offline --omit=optional --ignore-scripts --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw "Claude Agent SDK installation failed (npm exit $LASTEXITCODE)." }
            $installDeps = $true
        } finally {
            Pop-Location
        }
    } else {
        Write-Warning 'Claude Code session listing needs Node.js with npm. The terminal picker is still available.'
    }
}
Save-Original $settingsPath 'app\settings.json'
Save-Original (Join-Path $appDir "layouts\$layoutName") "app\layouts\$layoutName"
foreach ($mod in $mods) {
    $target = Join-Path $appDir "mods\$($mod.Name)"
    if (Test-Path -LiteralPath $target) { Copy-ModFiles $target (Join-Path $backupDir "app\mods\$($mod.Name)") }
}
foreach ($script in $recoveryScripts) {
    Save-Original (Join-Path $recoveryDir $script.Name) "recovery\$($script.Name)"
}
if (Test-Path -LiteralPath (Split-Path -Parent $piExtensions)) { Save-Original $piRecovery 'pi\extensions\herdr-recovery.ts' }

$null = New-Item -ItemType Directory -Path (Join-Path $appDir 'layouts'), (Join-Path $appDir 'mods'), $recoveryDir -Force
$originalTabsStore = Join-Path $appDir 'data\sheet-tabs\store.json'
$readableTabsStore = Join-Path $appDir 'data\sheet-tabs-readable\store.json'
if ((Test-Path -LiteralPath $originalTabsStore -PathType Leaf) -and -not (Test-Path -LiteralPath $readableTabsStore)) {
    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $readableTabsStore) -Force
    Copy-Item -LiteralPath $originalTabsStore -Destination $readableTabsStore
}
foreach ($mod in $mods) {
    $target = Join-Path $appDir "mods\$($mod.Name)"
    if ($mod.Name -eq $historyMod -and $installDeps) {
        $modules = Join-Path $target 'node_modules'
        $savedModules = Join-Path $backupDir "app\mods\$historyMod\node_modules"
        if (Test-Path -LiteralPath $modules) {
            Copy-Item -LiteralPath $modules -Destination $savedModules -Recurse -Force
            Remove-Item -LiteralPath $modules -Recurse -Force
        }
        $null = New-Item -ItemType Directory -Path $target -Force
        try { Copy-Item -LiteralPath (Join-Path $historySource 'node_modules') -Destination $target -Recurse -Force }
        catch {
            if (Test-Path -LiteralPath $modules) { Remove-Item -LiteralPath $modules -Recurse -Force }
            if (Test-Path -LiteralPath $savedModules) { Copy-Item -LiteralPath $savedModules -Destination $modules -Recurse -Force }
            throw
        }
    }
    Copy-ModFiles $mod.FullName $target
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot "layouts\$layoutName") -Destination (Join-Path $appDir 'layouts') -Force
foreach ($script in $recoveryScripts) {
    Copy-Item -LiteralPath $script.FullName -Destination $recoveryDir -Force
}
if (Test-Path -LiteralPath (Split-Path -Parent $piExtensions)) {
    $null = New-Item -ItemType Directory -Path $piExtensions -Force
    Copy-Item -LiteralPath (Join-Path $recoverySource 'scripts\herdr-recovery.ts') -Destination $piRecovery -Force
}
Write-Config $settingsPath $appSettings

if (Test-Path -LiteralPath $backupDir) { Write-Host "Previous files backed up in $backupDir" }
$stateDir = Join-Path $env:LOCALAPPDATA 'herdr-readable'
$null = New-Item -ItemType Directory -Path $stateDir -Force
Set-Content -LiteralPath (Join-Path $stateDir 'source.txt') -Value $PSScriptRoot -NoNewline -Encoding utf8NoBOM
Write-Host "Clone recorded in $(Join-Path $stateDir 'source.txt'), so an update can run Update.ps1 there."
Write-Host 'Open Herdr and select the herdr-readable layout.'
