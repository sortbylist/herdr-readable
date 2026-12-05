#requires -Version 7.0
param([switch]$EnableRecovery)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This installer requires Windows. See RECIPE.md for the Herdr layout files.' }
$appDir = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $env:USERPROFILE '.config\herdr-app' }
$recoveryDir = Join-Path $env:LOCALAPPDATA 'herdr-session-recovery'
$backupDir = Join-Path $env:LOCALAPPDATA ('herdr-customization-backups\' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
$recoverySource = Join-Path $PSScriptRoot 'recovery'
$settingsPath = Join-Path $appDir 'settings.json'
$coreConfigPath = Join-Path $env:APPDATA 'herdr-core\config.toml'
$profilePath = $PROFILE.CurrentUserAllHosts
$codexDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }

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

function Write-Config($path, $value) {
    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $path) -Force
    $value | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $path -Encoding utf8NoBOM
}

function Merge-SessionStart($path, $agent, $entry) {
    $config = Read-Config $path
    if ($null -eq $config['hooks']) { $config['hooks'] = @{} }
    if ($config['hooks'] -isnot [System.Collections.IDictionary]) { throw "Expected a hooks object in $path" }
    $sessionStart = foreach ($existing in ($config['hooks']['SessionStart'] ?? @())) {
        $existing['hooks'] = @($existing['hooks'] | Where-Object {
            $_.command -notmatch ('(?i)herdr-session-recovery[\\/]+register\.ps1"?\s+-Agent\s+' + $agent + '\s*$')
        })
        if ($existing['hooks'].Count) { $existing }
    }
    foreach ($hook in $entry.hooks) {
        $hook.command = $hook.command.Replace('__HERDR_RECOVERY_SCRIPT__', (Join-Path $recoveryDir 'register.ps1'))
    }
    $config['hooks']['SessionStart'] = @($sessionStart | Where-Object { $null -ne $_ }) + @($entry)
    return $config
}

$appSettings = Read-Config $settingsPath
$portableSettings = Read-Config (Join-Path $recoverySource 'settings.json')
$appSettings['copy_on_select'] = $portableSettings['copy_on_select']
if ($null -eq $appSettings['layouts']) { $appSettings['layouts'] = @{} }
if ($appSettings['layouts'] -isnot [System.Collections.IDictionary]) { throw "Expected a layouts object in $settingsPath" }
if (-not $appSettings['layouts'].Contains('herdr-readable')) {
    $appSettings['layouts']['herdr-readable'] = $portableSettings['layouts']['herdr-readable']
}

$updates = @()
$profileAddition = ''
if ($EnableRecovery) {
    $hookTemplates = Read-Config (Join-Path $recoverySource 'session-start.json')
    foreach ($agent in @('codex', 'claude')) {
        if (-not (Get-Command $agent -ErrorAction SilentlyContinue)) {
            Write-Host "$agent was not found on PATH. Re-run with -EnableRecovery after installing it to add its hook."
            continue
        }
        $hookPath = if ($agent -eq 'codex') { Join-Path $codexDir 'hooks.json' } else { Join-Path $env:USERPROFILE '.claude\settings.json' }
        $updates += @{ Path = $hookPath; Backup = "$agent\$(Split-Path -Leaf $hookPath)"; Config = (Merge-SessionStart $hookPath $agent $hookTemplates[$agent]) }
    }
    $profileText = if ([IO.File]::Exists($profilePath)) { Get-Content -Raw -LiteralPath $profilePath } else { '' }
    if ($profileText -notmatch 'herdr-session-recovery[\\/]+restore-profile\.ps1') {
        $profileAddition = Get-Content -Raw -LiteralPath (Join-Path $recoverySource 'profile-fragment.txt')
    }
    $coreText = if ([IO.File]::Exists($coreConfigPath)) { Get-Content -Raw -LiteralPath $coreConfigPath } else { '' }
    $firstTable = [regex]::Match($coreText, '(?m)^[ \t]*\[')
    $top = if ($firstTable.Success) { $coreText.Substring(0, $firstTable.Index) } else { $coreText }
    $tail = if ($firstTable.Success) { $coreText.Substring($firstTable.Index) } else { '' }
    $restorePattern = '(?m)^([ \t]*restore_screen[ \t]*=[ \t]*)(?:true|false)(?=[ \t]*(?:#|$|\r))'
    $top = if ($top -match $restorePattern) { $top -replace $restorePattern, '${1}true' } else { "restore_screen = true`r`n" + $top }
}

$layoutName = 'herdr-readable.json'
$mods = Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'mods') -Directory
$recoveryScripts = Get-ChildItem -LiteralPath (Join-Path $recoverySource 'scripts') -Filter '*.ps1' -File
Save-Original $settingsPath 'app\settings.json'
Save-Original (Join-Path $appDir "layouts\$layoutName") "app\layouts\$layoutName"
foreach ($mod in $mods) {
    Save-Original (Join-Path $appDir "mods\$($mod.Name)") "app\mods\$($mod.Name)"
}
foreach ($script in $recoveryScripts) {
    Save-Original (Join-Path $recoveryDir $script.Name) "recovery\$($script.Name)"
}
foreach ($update in $updates) { Save-Original $update.Path $update.Backup }
if ($EnableRecovery) { Save-Original $coreConfigPath 'core\config.toml' }
if ($profileAddition) { Save-Original $profilePath 'powershell\profile.ps1' }

$null = New-Item -ItemType Directory -Path (Join-Path $appDir 'layouts'), (Join-Path $appDir 'mods'), $recoveryDir -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot "layouts\$layoutName") -Destination (Join-Path $appDir 'layouts') -Force
foreach ($mod in $mods) {
    Copy-Item -LiteralPath $mod.FullName -Destination (Join-Path $appDir 'mods') -Recurse -Force
}
foreach ($script in $recoveryScripts) {
    Copy-Item -LiteralPath $script.FullName -Destination $recoveryDir -Force
}
Write-Config $settingsPath $appSettings
foreach ($update in $updates) { Write-Config $update.Path $update.Config }
if ($EnableRecovery) {
    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $coreConfigPath) -Force
    Set-Content -LiteralPath $coreConfigPath -Value ($top + $tail) -NoNewline -Encoding utf8NoBOM
}
if ($profileAddition) {
    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $profilePath) -Force
    Add-Content -LiteralPath $profilePath -Value ("`r`n" + $profileAddition) -Encoding utf8NoBOM
}

if (Test-Path -LiteralPath $backupDir) { Write-Host "Previous files backed up in $backupDir" }
Write-Host 'Open Herdr and select the herdr-readable layout.'
