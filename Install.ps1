#requires -Version 7.0
param([switch]$EnableRecovery)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This installer requires Windows. See RECIPE.md for the Herdr layout files.' }
$appDir = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $env:USERPROFILE '.config\herdr-app' }
$recoveryDir = Join-Path $env:LOCALAPPDATA 'herdr-session-recovery'
$backupDir = Join-Path $env:LOCALAPPDATA ('herdr-customization-backups\' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
$recoverySource = Join-Path $PSScriptRoot 'recovery'
$settingsPath = Join-Path $appDir 'settings.json'
$coreConfigRoot = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { $env:APPDATA }
$coreConfigPath = Join-Path $coreConfigRoot 'herdr-core\config.toml'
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

function Remove-LegacySessionStart($path, $agent) {
    $config = Read-Config $path
    if ($config['hooks'] -isnot [System.Collections.IDictionary]) { return }
    $changed = $false
    $sessionStart = @(foreach ($existing in ($config['hooks']['SessionStart'] ?? @())) {
        $remaining = @($existing['hooks'] | Where-Object {
            $_.command -notmatch ('(?i)herdr-session-recovery[\\/]+register\.ps1"?\s+-Agent\s+' + $agent + '\s*$')
        })
        if ($remaining.Count -eq $existing['hooks'].Count) { $existing; continue }
        $changed = $true
        if ($remaining.Count) { $existing['hooks'] = $remaining; $existing }
    })
    if (!$changed) { return }
    if ($sessionStart.Count) { $config['hooks']['SessionStart'] = $sessionStart }
    else { $null = $config['hooks'].Remove('SessionStart') }
    if (!$config['hooks'].Count) { $null = $config.Remove('hooks') }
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
$cleanProfile = $null
$legacyRecoveryFiles = @('claude-recovery.json', 'register.ps1', 'console.ps1', 'restore-profile.ps1', 'track-codex.ps1')
$recoveryEnabled = $EnableRecovery -or (
    [IO.File]::Exists((Join-Path $recoveryDir 'shell-init.ps1')) -and [IO.File]::Exists($coreConfigPath) -and
    (Get-Content -Raw -LiteralPath $coreConfigPath) -match 'herdr-session-recovery[\\/]+shell-init\.ps1')
if ($recoveryEnabled) {
    $programsPath = Join-Path $appDir 'programs.json'
    $programsConfig = Read-Config $programsPath
    if ($null -eq $programsConfig['programs']) { $programsConfig['programs'] = @{} }
    $launcher = Join-Path $recoveryDir 'launch-agent.ps1'
    foreach ($agent in @('codex', 'claude')) {
        $hookPath = if ($agent -eq 'codex') { Join-Path $codexDir 'hooks.json' } else { Join-Path $env:USERPROFILE '.claude\settings.json' }
        $cleanHooks = Remove-LegacySessionStart $hookPath $agent
        if ($null -ne $cleanHooks) {
            $updates += @{ Path = $hookPath; Backup = "$agent\$(Split-Path -Leaf $hookPath)"; Config = $cleanHooks }
        }
        $program = $programsConfig['programs'][$agent] ?? @{}
        if ($agent -eq 'codex') {
            if ($program['run'] -contains $launcher) { $null = $program.Remove('run') }
        } elseif ((Get-Command $agent -CommandType Application,ExternalScript -ErrorAction SilentlyContinue) -and
            (!$program['run'] -or $program['run'] -contains $launcher)) {
            $program['run'] = @('pwsh.exe', '-NoLogo', '-NoProfile', '-File', $launcher, $agent)
            $programsConfig['programs'][$agent] = $program
        }
    }
    $updates += @{ Path = $programsPath; Backup = 'app\programs.json'; Config = $programsConfig }
    $profileText = if ([IO.File]::Exists($profilePath)) { Get-Content -Raw -LiteralPath $profilePath } else { '' }
    $legacyProfile = (Get-Content -Raw -LiteralPath (Join-Path $recoverySource 'profile-fragment.txt')).Trim() -split '\r?\n'
    $profilePattern = '(?m)^[ \t]*' + (($legacyProfile | ForEach-Object { [regex]::Escape($_) }) -join '\r?\n') + '(?:\r?\n|$)'
    if ($profileText -match $profilePattern) { $cleanProfile = $profileText -replace $profilePattern, '' }
    elseif ($profileText -match 'herdr-session-recovery[\\/]+restore-profile\.ps1') {
        Write-Host "The Herdr block in $profilePath was customized and needs manual cleanup."
    }
    $coreText = if ([IO.File]::Exists($coreConfigPath)) { Get-Content -Raw -LiteralPath $coreConfigPath } else { '' }
    $firstTable = [regex]::Match($coreText, '(?m)^[ \t]*\[')
    $top = if ($firstTable.Success) { $coreText.Substring(0, $firstTable.Index) } else { $coreText }
    $tail = if ($firstTable.Success) { $coreText.Substring($firstTable.Index) } else { '' }
    $restorePattern = '(?m)^([ \t]*restore_screen[ \t]*=[ \t]*)(?:true|false)(?=[ \t]*(?:#|$|\r))'
    $top = if ($top -match $restorePattern) { $top -replace $restorePattern, '${1}true' } else { "restore_screen = true`r`n" + $top }
    $init = Join-Path $recoveryDir 'shell-init.ps1'
    $shell = @('pwsh.exe', '-NoLogo', '-NoExit', '-Command', (". '" + $init.Replace("'", "''") + "'"))
    $shellLine = 'shell = ' + (ConvertTo-Json -InputObject $shell -Compress)
    $shellPattern = '(?m)^[ \t]*(?:shell|"shell"|''shell'')[ \t]*=.*$'
    if ($top -match $shellPattern) {
        if (!$top.Contains($shellLine)) { throw "Recovery needs the default shell entry in $coreConfigPath. An existing custom shell was found." }
    } else {
        $top = "$shellLine`r`n" + $top
    }
}

$layoutName = 'herdr-readable.json'
$mods = Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'mods') -Directory
$recoveryScripts = Get-ChildItem -LiteralPath (Join-Path $recoverySource 'scripts') -File
$piAgentDir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $env:USERPROFILE '.pi\agent' }
$piExtensions = Join-Path $piAgentDir 'extensions'
$piRecovery = Join-Path $piExtensions 'herdr-recovery.ts'
if (Get-Command claude -CommandType Application,ExternalScript -ErrorAction SilentlyContinue) {
    $npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue
    if ($npm) {
        Push-Location -LiteralPath (Join-Path $PSScriptRoot 'mods\agent-session-history')
        try {
            & $npm.Source ci --omit=optional --ignore-scripts --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw "Claude Agent SDK installation failed (npm exit $LASTEXITCODE)." }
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
    Save-Original (Join-Path $appDir "mods\$($mod.Name)") "app\mods\$($mod.Name)"
}
foreach ($script in $recoveryScripts) {
    Save-Original (Join-Path $recoveryDir $script.Name) "recovery\$($script.Name)"
}
if (Test-Path -LiteralPath (Split-Path -Parent $piExtensions)) { Save-Original $piRecovery 'pi\extensions\herdr-recovery.ts' }
foreach ($update in $updates) { Save-Original $update.Path $update.Backup }
if ($recoveryEnabled) {
    Save-Original $coreConfigPath 'core\config.toml'
    foreach ($legacy in $legacyRecoveryFiles) { Save-Original (Join-Path $recoveryDir $legacy) "recovery\$legacy" }
}
if ($null -ne $cleanProfile) { Save-Original $profilePath 'powershell\profile.ps1' }

$null = New-Item -ItemType Directory -Path (Join-Path $appDir 'layouts'), (Join-Path $appDir 'mods'), $recoveryDir -Force
$originalTabsStore = Join-Path $appDir 'data\sheet-tabs\store.json'
$readableTabsStore = Join-Path $appDir 'data\sheet-tabs-readable\store.json'
if ((Test-Path -LiteralPath $originalTabsStore -PathType Leaf) -and -not (Test-Path -LiteralPath $readableTabsStore)) {
    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $readableTabsStore) -Force
    Copy-Item -LiteralPath $originalTabsStore -Destination $readableTabsStore
}
foreach ($mod in $mods) {
    Copy-Item -LiteralPath $mod.FullName -Destination (Join-Path $appDir 'mods') -Recurse -Force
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
foreach ($update in $updates) { Write-Config $update.Path $update.Config }
if ($recoveryEnabled) {
    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $coreConfigPath) -Force
    Set-Content -LiteralPath $coreConfigPath -Value ($top + $tail) -NoNewline -Encoding utf8NoBOM
    foreach ($legacy in $legacyRecoveryFiles) {
        $path = Join-Path $recoveryDir $legacy
        if ([IO.File]::Exists($path)) { Remove-Item -LiteralPath $path }
    }
}
if ($null -ne $cleanProfile) {
    Set-Content -LiteralPath $profilePath -Value $cleanProfile -NoNewline -Encoding utf8NoBOM
}

if (Test-Path -LiteralPath $backupDir) { Write-Host "Previous files backed up in $backupDir" }
$stateDir = Join-Path $env:LOCALAPPDATA 'herdr-readable'
$null = New-Item -ItemType Directory -Path $stateDir -Force
Set-Content -LiteralPath (Join-Path $stateDir 'source.txt') -Value $PSScriptRoot -NoNewline -Encoding utf8NoBOM
Write-Host "Clone recorded in $(Join-Path $stateDir 'source.txt'), so an update can run Update.ps1 there."
Write-Host 'Open Herdr and select the herdr-readable layout.'
