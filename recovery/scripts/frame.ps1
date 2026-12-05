function New-HerdrResumeFrame {
    param([int] $Owner, [string[]] $Command, [string] $Folder)
    if ($Owner -le 0 -or $env:OSC7577_TOKEN -notmatch '^[0-9a-f]{32}$') { return }
    $encoding = [Text.Encoding]::UTF8
    $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $body = "pid=${Owner}:time=${stamp}"
    if ($Command.Count) {
        if ($Command.Count -gt 64 -or !$Command[0] -or @($Command | Where-Object { $_ -match '\p{Cc}' }).Count) { return }
        $encodedArgs = foreach ($argument in $Command) { [Convert]::ToBase64String($encoding.GetBytes($argument)) }
        $body += ":argv=$($encodedArgs -join ',')"
        if ([IO.Path]::IsPathFullyQualified($Folder)) { $body += ":cwd=$([Convert]::ToBase64String($encoding.GetBytes($Folder)))" }
    } else {
        $body += ':clear=1'
    }
    $digest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData(
        $encoding.GetBytes("${body}:$env:OSC7577_TOKEN"))).ToLowerInvariant()
    $frame = "$([char]27)]7577;${body}:mac=$digest$([char]7)"
    if ($frame.Length -le 8192) { $frame }
}
