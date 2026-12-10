function Get-HerdrCodexLockOwners([string] $CodexHome) {
    $directory = Join-Path $CodexHome 'thread-writer-locks'
    if (![IO.Directory]::Exists($directory)) { return }
    if (!('HerdrCodexLocks' -as [type])) {
        Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class HerdrCodexLocks {
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessKey { public int Pid; public System.Runtime.InteropServices.ComTypes.FILETIME Started; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessInfo {
        public ProcessKey Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
        public uint Type, Status, Session;
        [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
    }

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    static extern int RmStartSession(out uint session, int flags, StringBuilder key);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    static extern int RmRegisterResources(uint session, uint count, string[] paths,
        uint processes, IntPtr keys, uint services, IntPtr names);
    [DllImport("rstrtmgr.dll")]
    static extern int RmGetList(uint session, out uint needed, ref uint count,
        [In, Out] ProcessInfo[] result, ref uint reason);
    [DllImport("rstrtmgr.dll")]
    static extern int RmEndSession(uint session);

    public static IEnumerable<int> Owners(string path) {
        if (RmStartSession(out uint session, 0, new StringBuilder(33)) != 0) yield break;
        try {
            if (RmRegisterResources(session, 1, new[] { path }, 0, IntPtr.Zero, 0, IntPtr.Zero) != 0) yield break;
            uint count = 0, reason = 0;
            if (RmGetList(session, out uint needed, ref count, null, ref reason) != 234) yield break;
            for (int attempt = 0; attempt < 3; attempt++) {
                count = needed;
                var owners = new ProcessInfo[count];
                int result = RmGetList(session, out needed, ref count, owners, ref reason);
                if (result == 234) continue;
                if (result != 0) yield break;
                for (int index = 0; index < count; index++) yield return owners[index].Process.Pid;
                yield break;
            }
        } finally { RmEndSession(session); }
    }
}
'@
    }
    foreach ($file in Get-ChildItem -LiteralPath $directory -File -Filter '*.lock' -ErrorAction SilentlyContinue) {
        if ($file.BaseName -notmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { continue }
        foreach ($ownerId in [HerdrCodexLocks]::Owners($file.FullName)) {
            [pscustomobject]@{ session = $file.BaseName; owner = $ownerId; created = $file.CreationTimeUtc.Ticks }
        }
    }
}

function Get-HerdrProcessTree {
    $parents = @{}
    foreach ($process in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name) {
        $parents[[int]$process.ProcessId] = $process
    }
    return $parents
}

function Find-HerdrCodexSession($Terminal, [string] $CodexHome, $Parents, $LocksByHome) {
    if ($Terminal.state -ne 'live' -or $Terminal.status.app -ne 'codex') { return }
    if (!$CodexHome) { $CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' } }
    if ($null -eq $Parents) { $Parents = Get-HerdrProcessTree }
    if ($null -eq $LocksByHome) { $LocksByHome = @{} }
    if (!$Parents[[int]$Terminal.pid]) { return }
    if (!$LocksByHome.ContainsKey($CodexHome)) { $LocksByHome[$CodexHome] = @(Get-HerdrCodexLockOwners $CodexHome) }
    foreach ($lock in $LocksByHome[$CodexHome]) {
        $ownerProcess = $parents[$lock.owner]
        if ($ownerProcess.Name -ine 'codex.exe') { continue }
        $ancestor = $ownerProcess
        for ($depth = 0; $ancestor -and $depth -lt 16; $depth++) {
            if ($ancestor.ProcessId -eq $Terminal.pid) {
                $started = (Get-Process -Id $lock.owner -ErrorAction SilentlyContinue).StartTime
                $saved = Get-HerdrCodexSessionFile $CodexHome $lock.session
                if ($started -and $saved) {
                    [pscustomobject]@{ terminal = $Terminal.address; created = $Terminal.created_ms; shell = $Terminal.pid
                        agent = 'codex'; session = $lock.session; owner = $lock.owner; lockCreated = $lock.created
                        ownerStarted = [string]$started.ToUniversalTime().Ticks; codexHome = $CodexHome
                        folder = $saved.folder; file = $saved.file }
                }
                break
            }
            $ancestor = $parents[[int]$ancestor.ParentProcessId]
        }
    }
}

function Get-HerdrCodexSessionFile([string] $CodexHome, [string] $Session) {
    $directory = Join-Path $CodexHome 'sessions'
    if (![IO.Directory]::Exists($directory)) { return }
    foreach ($file in Get-ChildItem -LiteralPath $directory -Recurse -File -Filter "*-$Session.jsonl" -ErrorAction SilentlyContinue) {
        try { $meta = Get-Content -LiteralPath $file.FullName -TotalCount 1 | ConvertFrom-Json }
        catch { continue }
        if ($meta.type -eq 'session_meta' -and $meta.payload.id -eq $Session -and
            $meta.payload.source -is [string] -and $meta.payload.source -notin @('subAgent', 'unknown') -and
            $meta.payload.thread_source -in @($null, 'user') -and
            $meta.payload.cwd -and [IO.Path]::IsPathFullyQualified($meta.payload.cwd)) {
            return @{ folder = $meta.payload.cwd; file = $file.FullName }
        }
    }
}
