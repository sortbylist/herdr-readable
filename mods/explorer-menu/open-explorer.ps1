param(
    [Parameter(Mandatory)][string]$Target,
    [Parameter(Mandatory)][ValidateSet('folder', 'file', 'parent')][string]$Mode
)

$ErrorActionPreference = 'Stop'
$Target = [IO.Path]::GetFullPath($Target)

if ($Mode -eq 'file' -and [IO.File]::Exists($Target)) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class ExplorerSelection
{
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SHParseDisplayName(string name, IntPtr bindContext, out IntPtr item, uint mask, IntPtr attributes);

    [DllImport("shell32.dll", ExactSpelling = true)]
    private static extern int SHOpenFolderAndSelectItems(IntPtr item, uint count, IntPtr children, uint flags);

    public static void Show(string path)
    {
        IntPtr item;
        Marshal.ThrowExceptionForHR(SHParseDisplayName(path, IntPtr.Zero, out item, 0, IntPtr.Zero));
        try
        {
            Marshal.ThrowExceptionForHR(SHOpenFolderAndSelectItems(item, 0, IntPtr.Zero, 0));
        }
        finally
        {
            Marshal.FreeCoTaskMem(item);
        }
    }
}
'@
    [ExplorerSelection]::Show($Target)
    return
}

$folder = if ($Mode -eq 'folder') { $Target } else { [IO.Path]::GetDirectoryName($Target) }
while ($Mode -ne 'folder' -and $folder -and -not [IO.Directory]::Exists($folder)) {
    $folder = [IO.Path]::GetDirectoryName($folder)
}
if (-not $folder -or -not [IO.Directory]::Exists($folder)) {
    throw "Folder does not exist: $Target"
}

(New-Object -ComObject Shell.Application).Explore($folder)
