param([string]$InitialFolder)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms

$picker = [System.Windows.Forms.FolderBrowserDialog]::new()
try {
    $picker.Description = 'Choose the starting folder for the new Space'
    $picker.ShowNewFolderButton = $false
    if ([IO.Directory]::Exists($InitialFolder)) {
        $picker.SelectedPath = $InitialFolder
    }
    if ($picker.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        [Console]::Write($picker.SelectedPath)
    }
} finally {
    $picker.Dispose()
}
