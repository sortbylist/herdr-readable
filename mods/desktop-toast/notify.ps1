#requires -Version 5.1
<#
  Draws one desktop notification card: borderless, always on top, no focus steal.
  Reports view, view-background, dismiss or unavailable on stdout.
  The caller owns the original Herdr action.

  -PayloadHex is the UTF-8 JSON payload as hex, so no quoting can break it.
#>
param(
    [Parameter(Mandatory = $true)][string]$PayloadHex,
    [ValidateSet('bottom-right', 'bottom-left', 'top-right', 'top-left')][string]$Position = 'bottom-right'
)

$ErrorActionPreference = 'Stop'

function ConvertFrom-Hex([string]$hex) {
    if ($hex.Length % 2 -ne 0 -or $hex.Length -gt 8192) { throw 'Invalid notification payload length' }
    $bytes = New-Object byte[] ($hex.Length / 2)
    for ($i = 0; $i -lt $bytes.Length; $i++) {
        $bytes[$i] = [Convert]::ToByte($hex.Substring($i * 2, 2), 16)
    }
    return [Text.Encoding]::UTF8.GetString($bytes)
}

$payload = ConvertFrom-Hex $PayloadHex | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace([string]$payload.title)) { throw 'Notification title is required' }

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Xaml

function Get-AppThemeIsLight {
    try {
        $value = Get-ItemPropertyValue -ErrorAction Stop `
            -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize' `
            -Name 'AppsUseLightTheme'
        return ($value -ne 0)
    } catch {
        return $true
    }
}

$isLight = Get-AppThemeIsLight
$surface = if ($isLight) { '#FBFBFB' } else { '#1F1F22' }
$border = if ($isLight) { '#1A000000' } else { '#33FFFFFF' }
$foreground = if ($isLight) { '#17171A' } else { '#F2F2F4' }
$muted = if ($isLight) { '#6B6B72' } else { '#9A9AA3' }

$accents = @{
    done    = '#16A34A'
    success = '#16A34A'
    blocked = '#D97706'
    working = '#D97706'
    warning = '#D97706'
    error   = '#DC2626'
    info    = '#4F46E5'
}
$accent = $accents[[string]$payload.level]
if (-not $accent) { $accent = $accents['info'] }

$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ShowActivated="False"
        ResizeMode="NoResize" Width="408" Height="106"
        WindowStartupLocation="Manual" FontFamily="Segoe UI, Microsoft YaHei UI"
        UseLayoutRounding="True">
  <Window.Resources>
    <Style TargetType="Button">
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Padding" Value="12,5"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="ButtonSurface" Background="{TemplateBinding Background}" CornerRadius="6" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="ButtonSurface" Property="Opacity" Value="0.8"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>
  <Border x:Name="Card" Margin="8" CornerRadius="10" BorderThickness="1" Padding="14,10">
    <Border.Effect>
      <DropShadowEffect BlurRadius="18" ShadowDepth="2" Direction="270" Opacity="0.20" Color="#000000"/>
    </Border.Effect>
    <Grid>
      <Grid.ColumnDefinitions>
        <ColumnDefinition Width="Auto"/>
        <ColumnDefinition Width="*"/>
        <ColumnDefinition Width="Auto"/>
      </Grid.ColumnDefinitions>
      <Border x:Name="Dot" Grid.Column="0" Width="8" Height="8" CornerRadius="4"
              VerticalAlignment="Top" Margin="1,6,10,0"/>
      <StackPanel Grid.Column="1" Margin="0,0,10,0" VerticalAlignment="Center">
        <TextBlock x:Name="TitleText" FontSize="13" FontWeight="SemiBold" TextTrimming="CharacterEllipsis"/>
        <TextBlock x:Name="BodyText" FontSize="12" Margin="0,2,0,0" TextWrapping="Wrap" MaxHeight="40"
                   TextTrimming="CharacterEllipsis"/>
      </StackPanel>
      <StackPanel Grid.Column="2" Orientation="Vertical" VerticalAlignment="Center" MinWidth="80">
        <Button x:Name="ViewButton" Content="View" FontSize="12" Foreground="#FFFFFF" Margin="0,0,0,3"/>
        <Button x:Name="DismissButton" Content="Dismiss" FontSize="12" Background="Transparent"/>
      </StackPanel>
    </Grid>
  </Border>
</Window>
'@

$window = [Windows.Markup.XamlReader]::Parse($xaml)
$card = $window.FindName('Card')
$dot = $window.FindName('Dot')
$titleText = $window.FindName('TitleText')
$bodyText = $window.FindName('BodyText')
$viewButton = $window.FindName('ViewButton')
$dismissButton = $window.FindName('DismissButton')

function New-Brush([string]$hex) {
    return [Windows.Media.BrushConverter]::new().ConvertFromString($hex)
}

$card.Background = New-Brush $surface
$card.BorderBrush = New-Brush $border
$titleText.Foreground = New-Brush $foreground
$bodyText.Foreground = New-Brush $muted
$dismissButton.Foreground = New-Brush $foreground
$dot.Background = New-Brush $accent
$viewButton.Background = New-Brush $accent

$window.Title = [string]$payload.title
$titleText.Text = $window.Title
$titleText.ToolTip = $titleText.Text
if ([string]::IsNullOrWhiteSpace([string]$payload.body)) {
    $bodyText.Visibility = 'Collapsed'
} else {
    $bodyText.Text = [string]$payload.body
    $bodyText.ToolTip = $bodyText.Text
}

$hasAction = [bool]$payload.hasAction
if (-not $hasAction) { $viewButton.Visibility = 'Collapsed' }

function Find-SourceHerdrWindow {
    try {
        $parentId = $PID
        for ($hop = 0; $hop -lt 4; $hop++) {
            $child = Get-CimInstance Win32_Process -Filter "ProcessId = $parentId" -OperationTimeoutSec 2
            if (!$child.ParentProcessId) { return [IntPtr]::Zero }
            $parentId = $child.ParentProcessId
            $parent = Get-Process -Id $parentId -ErrorAction Stop
            if ($parent.ProcessName -ne 'herdr-app') { continue }
            $handle = $parent.MainWindowHandle
            if ($handle -eq [IntPtr]::Zero) { return [IntPtr]::Zero }
            Add-Type -Namespace Herdr -Name NotificationWindow -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int command);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
'@
            return $handle
        }
    } catch {
        # The originating process or its window may have exited.
    }
    return [IntPtr]::Zero
}

function Focus-SourceHerdrWindow([IntPtr]$handle) {
    if ($handle -eq [IntPtr]::Zero) { return $false }
    if ([Herdr.NotificationWindow]::IsIconic($handle)) {
        [void][Herdr.NotificationWindow]::ShowWindowAsync($handle, 9)
    }
    return [Herdr.NotificationWindow]::SetForegroundWindow($handle)
}

$script:expiresAt = if ($payload.deadlineMs) { [long]$payload.deadlineMs } else { [long]::MaxValue }
$script:outcome = 'dismiss'
function Set-ViewOutcome {
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $script:expiresAt) {
        $script:outcome = if (Focus-SourceHerdrWindow $sourceWindow) { 'view' } else { 'view-background' }
    }
    $window.Close()
}
$viewButton.Add_Click({ Set-ViewOutcome })
$card.Add_MouseLeftButtonUp({ Set-ViewOutcome })
$dismissButton.Add_Click({ $window.Close() })
$window.Add_PreviewKeyDown({
    param($sender, $event)
    if ($event.Key -eq 'Escape') {
        $event.Handled = $true
        $sender.Close()
    }
})

$seconds = [double]$payload.seconds
if ($seconds -le 0) { $seconds = 10 }
$timer = [System.Windows.Threading.DispatcherTimer]::new()
$timer.Interval = [TimeSpan]::FromMilliseconds(75)
$timer.Add_Tick({
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $script:expiresAt) { $window.Close() }
})
$window.Add_Loaded({
    if (!$payload.deadlineMs) {
        $script:expiresAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + [long]([Math]::Min($seconds, 90) * 1000)
    }
    $timer.Start()
})

$area = [System.Windows.SystemParameters]::WorkArea
$margin = 24
$pitch = $window.Height + 10
$slotCount = [Math]::Min(4, [Math]::Floor(($area.Height - 2 * $margin + 10) / $pitch))
$slotMutex = $null
for ($slot = 0; $slot -lt $slotCount; $slot++) {
    $mutex = $null
    try {
        $mutex = [System.Threading.Mutex]::new($false, "Local\HerdrDesktopToast-$slot")
        if (!$mutex.WaitOne(0)) { continue }
        $slotMutex = $mutex
        break
    } catch [System.Threading.AbandonedMutexException] {
        $slotMutex = $mutex
        break
    } catch [System.UnauthorizedAccessException] {
        continue
    } finally {
        if ($mutex -and !$slotMutex) { $mutex.Dispose() }
    }
}
if (!$slotMutex) {
    Write-Output 'unavailable'
    return
}

try {
    $offset = $slot * $pitch
    $window.Left = if ($Position.EndsWith('left')) { $area.Left + $margin } else { $area.Right - $window.Width - $margin }
    $window.Top = if ($Position.StartsWith('top')) { $area.Top + $margin + $offset } else { $area.Bottom - $window.Height - $margin - $offset }

    # Resolve the target and load the native bindings before View is clickable.
    $sourceWindow = if ($hasAction) { Find-SourceHerdrWindow } else { [IntPtr]::Zero }
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $script:expiresAt - 500) {
        Write-Output 'unavailable'
        return
    }
    $app = [System.Windows.Application]::new()
    $app.ShutdownMode = 'OnMainWindowClose'
    [void]$app.Run($window)
} finally {
    $timer.Stop()
    $slotMutex.ReleaseMutex()
    $slotMutex.Dispose()
}

Write-Output $script:outcome
