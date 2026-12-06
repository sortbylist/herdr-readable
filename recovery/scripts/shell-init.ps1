if (!$env:HC_TERMINAL_ID -or $env:OSC7577_TOKEN -notmatch '^[0-9a-f]{32}$') { return }

& {
    $syncDirectory = {
        param($sender, $change)

        $location = if ($change) { $change.NewPath } else { $PWD }
        if ($location.Provider.Name -eq 'FileSystem') {
            try { [Environment]::CurrentDirectory = $location.ProviderPath }
            catch [System.Management.Automation.SetValueInvocationException] {}
        }
    }

    $handler = [EventHandler[System.Management.Automation.LocationChangedEventArgs]]$syncDirectory
    $invocation = $ExecutionContext.InvokeCommand
    $previous = Get-Variable -Scope Global -Name HerdrReadableLocationHandler -ValueOnly -ErrorAction SilentlyContinue
    $invocation.LocationChangedAction = [Delegate]::Combine(
        [Delegate]::Remove($invocation.LocationChangedAction, $previous),
        $handler
    )
    $global:HerdrReadableLocationHandler = $handler
    & $syncDirectory
}

function global:herdr-reopen {
    & (Join-Path $PSScriptRoot 'reopen.ps1') @args
}
