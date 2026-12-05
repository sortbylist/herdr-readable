param([int] $Owner, [string] $Frame)
$ErrorActionPreference = 'Stop'
if ($Owner -le 0 -or $Frame -notmatch '^[A-Za-z0-9+/=]+$') { exit 2 }

Add-Type @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class HerdrResumeConsole {
    [DllImport("kernel32.dll")] static extern bool FreeConsole();
    [DllImport("kernel32.dll")] static extern bool AttachConsole(uint processId);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr attributes,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll")] static extern bool GetConsoleMode(SafeFileHandle handle, out uint mode);
    [DllImport("kernel32.dll")] static extern bool SetConsoleMode(SafeFileHandle handle, uint mode);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool WriteConsoleW(SafeFileHandle handle, string text, uint size, out uint written, IntPtr reserved);

    public static bool Send(uint owner, string frame) {
        FreeConsole();
        if (!AttachConsole(owner)) return false;
        try {
            using (var console = CreateFileW("CONOUT$", 0xc0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
                uint mode, written;
                if (console.IsInvalid || !GetConsoleMode(console, out mode) ||
                    !SetConsoleMode(console, mode | 5)) return false;
                try { return WriteConsoleW(console, frame, (uint)frame.Length, out written, IntPtr.Zero)
                    && written == frame.Length; }
                finally { SetConsoleMode(console, mode); }
            }
        } finally { FreeConsole(); }
    }
}
'@

$text = [Text.Encoding]::ASCII.GetString([Convert]::FromBase64String($Frame))
if (![HerdrResumeConsole]::Send([uint32]$Owner, $text)) { exit 1 }
