#Requires -Version 7.0
[CmdletBinding()]
param([switch]$Restore)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
    throw '仅支持 Windows x64。'
}

$hc = (Get-Command hc.exe -CommandType Application -TotalCount 1).Source
$core = Split-Path -Parent $hc
$files = @(
    @{
        Path = 'conpty\conpty.dll'
        Entry = 'runtimes/win-x64/native/conpty.dll'
        Original = '39FBA2713E2495117B1591AE8C32A3B904BEA7AA66069CF7815E2844C76D75D8'
        Patched = 'E8DF1F6736D612CE87E98F297DF525886CD2E084C63957FEF9788C514E3B4EED'
    }
    @{
        Path = 'conpty\x64\OpenConsole.exe'
        Entry = 'build/native/runtimes/x64/OpenConsole.exe'
        Original = 'B7FD936C2668B87B9ECF7B3366DC6568AFC1C6F981874CBA3E955A1C35CF8160'
        Patched = '2E5CC8D417A065B55815B5AD8E9ADE134A7FE6F964025F4CA7A81F32FD67D952'
    }
)

function Assert-Hash($Path, $Expected) {
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Expected) {
        throw "SHA-256 校验失败：$Path"
    }
}

function Get-ConPtyPackage($Path) {
    $name = 'Microsoft.Windows.Console.ConPTY.1.25.261221001.nupkg'
    $expected = '96FED34FB8BC8B48ECA8B092CA5A11EA39235938AD92827490A108877DCFF237'
    $localPackage = Join-Path $env:LOCALAPPDATA "HerdrFix\$name"
    if (Test-Path -LiteralPath $localPackage -PathType Leaf) {
        [IO.File]::Copy($localPackage, $Path, $true)
        if ((Get-FileHash -LiteralPath $Path).Hash -eq $expected) { return }
        Write-Warning '本地 ConPTY 包校验失败，重新下载。'
    }

    $release = "https://github.com/microsoft/terminal/releases/download/v1.25.3551.0/$name"
    $asset = 'https://api.github.com/repos/microsoft/terminal/releases/assets/922394976'
    $request = @{ OutFile = $Path; TimeoutSec = 30; DisableKeepAlive = $true; Headers = @{ Accept = 'application/octet-stream' } }
    if ($PSVersionTable.PSVersion -ge [version]'7.4') { $request.OperationTimeoutSeconds = 30 }
    foreach ($uri in @($release, $release, $asset)) {
        [IO.File]::Delete($Path)
        try {
            Invoke-WebRequest -Uri $uri @request
            Assert-Hash $Path $expected
            break
        } catch {
            if ($uri -eq $asset) {
                throw "ConPTY 下载或校验失败。请检查 GitHub 连接，或将官方包放入 $localPackage 后重试。$($_.Exception.GetType().Name)"
            }
            Write-Warning "ConPTY 下载或校验失败，2 秒后重试：$($_.Exception.GetType().Name)"
            Start-Sleep -Seconds 2
        }
    }
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $localPackage))
    [IO.File]::Copy($Path, $localPackage, $true)
}

$original = [version]'1.24.2607.10001'
$target = [version]'1.25.2612.21001'
foreach ($file in $files) {
    $file.Destination = Join-Path $core $file.Path
    $file.Backup = "$($file.Destination).$original.bak"
    $file.Version = [version](Get-Item -LiteralPath $file.Destination).VersionInfo.FileVersion
}
if ($files[0].Version -ne $files[1].Version) {
    throw 'ConPTY 两个文件版本不一致，停止操作。'
}
$current = $files[0].Version
if (($Restore -and $current -eq $original) -or (-not $Restore -and $current -ge $target)) {
    Write-Output "ConPTY $current 无需变更。"
    return
}
if ((& $hc --version) -ne 'hc 0.1.23') {
    throw '此补丁只适用于 herdr-core 0.1.23，不修改其他版本。'
}
if (Get-Process -Name herdr-core,hc,OpenConsole -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -like "$core\*" }) {
    throw 'Herdr Core 或终端宿主仍在运行，请先退出后再执行。'
}

$lock = [IO.File]::Open((Join-Path $core '.update.lock'), 'OpenOrCreate', 'Write', 'None')
$changed = @()
$archive = $package = $null
try {
    foreach ($file in $files) {
        Assert-Hash $file.Destination ($Restore ? $file.Patched : $file.Original)
        if (-not $Restore -and -not (Test-Path -LiteralPath $file.Backup)) {
            [IO.File]::Copy($file.Destination, $file.Backup)
        }
        Assert-Hash $file.Backup $file.Original
    }

    if (-not $Restore) {
        $package = [IO.Path]::GetTempFileName()
        Get-ConPtyPackage $package
        $archive = [IO.Compression.ZipFile]::OpenRead($package)
    }
    foreach ($file in $files) {
        $file.Stage = "$($file.Destination).$([guid]::NewGuid())$([IO.Path]::GetExtension($file.Path))"
        if ($Restore) {
            [IO.File]::Copy($file.Backup, $file.Stage)
        } else {
            [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry($file.Entry), $file.Stage)
            Assert-Hash $file.Stage $file.Patched
            $signature = Get-AuthenticodeSignature -LiteralPath $file.Stage
            if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') {
                throw "微软签名校验失败：$($file.Path)"
            }
        }
    }
    foreach ($file in $files) {
        $file.Previous = "$($file.Stage).old"
        [IO.File]::Replace($file.Stage, $file.Destination, $file.Previous)
        $changed += $file
        Assert-Hash $file.Destination ($Restore ? $file.Original : $file.Patched)
    }
} catch {
    foreach ($file in $changed) {
        [IO.File]::Move($file.Previous, $file.Destination, $true)
    }
    throw
} finally {
    $lock.Dispose()
    if ($archive) { $archive.Dispose() }
    if ($package) { [IO.File]::Delete($package) }
    foreach ($file in $files) {
        if ($file.Stage) { [IO.File]::Delete($file.Stage) }
        if ($file.Previous -and $changed.Count -eq $files.Count) { [IO.File]::Delete($file.Previous) }
    }
}
Write-Output "ConPTY $current → $($Restore ? $original : $target)"
