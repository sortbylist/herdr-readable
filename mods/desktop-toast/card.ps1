#requires -Version 5.1
<#
  Builds one desktop notification card. The caller owns positioning,
  timers and the View/Dismiss behavior.
#>

. (Join-Path $PSScriptRoot 'icon.ps1')

function Get-ToastAppThemeIsLight {
    try {
        $value = Get-ItemPropertyValue -ErrorAction Stop `
            -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize' `
            -Name 'AppsUseLightTheme'
        return ($value -ne 0)
    } catch {
        return $true
    }
}

function New-ToastBrush([string]$hex) {
    return [Windows.Media.BrushConverter]::new().ConvertFromString($hex)
}

function New-ToastWindow {
    param([Parameter(Mandatory = $true)]$Payload)

    Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Xaml

    $isLight = Get-ToastAppThemeIsLight
    $surface = if ($isLight) { '#FBFBFB' } else { '#1F1F22' }
    $border = if ($isLight) { '#1A000000' } else { '#33FFFFFF' }
    $foreground = if ($isLight) { '#17171A' } else { '#F2F2F4' }
    $muted = if ($isLight) { '#6B6B72' } else { '#9A9AA3' }

    $accents = @{
        done    = '#16A34A'
        success = '#16A34A'
        blocked = '#DC2626'
        working = '#D97706'
        warning = '#D97706'
        idle    = '#6B6B72'
        error   = '#DC2626'
        info    = '#4F46E5'
    }
    $statusTone = if ($Payload.statusTone) { [string]$Payload.statusTone } else { [string]$Payload.level }
    $accent = $accents[$statusTone]
    if (-not $accent) { $accent = $accents[[string]$Payload.level] }
    if (-not $accent) { $accent = $accents['info'] }
    $accentHex = $accent.TrimStart('#')
    $badgeBackground = if ($isLight) { '#1A' + $accentHex } else { '#33' + $accentHex }

    $xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ShowActivated="False"
        ResizeMode="NoResize" Width="408" SizeToContent="Height"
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
  <Border x:Name="Card" Margin="8" CornerRadius="10" BorderThickness="1" Padding="14,8">
    <Border.Effect>
      <DropShadowEffect BlurRadius="18" ShadowDepth="2" Direction="270" Opacity="0.20" Color="#000000"/>
    </Border.Effect>
    <Grid>
      <Grid.ColumnDefinitions>
        <ColumnDefinition Width="*"/>
        <ColumnDefinition Width="Auto"/>
      </Grid.ColumnDefinitions>
      <Grid VerticalAlignment="Center" Margin="0,0,10,0">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="*"/>
        </Grid.ColumnDefinitions>
        <Grid x:Name="IconHost" Width="18" Height="18" VerticalAlignment="Top" Margin="0,1,10,0">
          <Border x:Name="Dot" Width="8" Height="8" CornerRadius="4"
                  HorizontalAlignment="Center" VerticalAlignment="Center"/>
          <Image x:Name="IconImage" Stretch="Uniform" Visibility="Collapsed"/>
          <Border x:Name="StatusDot" Width="7" Height="7" CornerRadius="3.5"
                  HorizontalAlignment="Right" VerticalAlignment="Top"
                  BorderThickness="1.5" Visibility="Collapsed"/>
        </Grid>
        <StackPanel Grid.Column="1">
          <TextBlock x:Name="TitleText" FontSize="13" FontWeight="SemiBold" TextTrimming="CharacterEllipsis"/>
          <StackPanel x:Name="MetaRow" Orientation="Horizontal" Margin="0,3,0,0">
            <Border x:Name="StatusBadge" CornerRadius="4" Padding="5,1" Margin="0,0,6,0"
                    VerticalAlignment="Center" Visibility="Collapsed">
              <TextBlock x:Name="StatusText" FontSize="11" FontWeight="SemiBold"/>
            </Border>
            <TextBlock x:Name="SpaceText" FontSize="12" VerticalAlignment="Center" TextTrimming="CharacterEllipsis"/>
          </StackPanel>
          <TextBlock x:Name="BodyText" FontSize="12" Margin="0,3,0,0" TextWrapping="Wrap"
                     LineHeight="18" LineStackingStrategy="BlockLineHeight" MaxHeight="36"
                     TextTrimming="CharacterEllipsis" Visibility="Collapsed"/>
        </StackPanel>
      </Grid>
      <StackPanel Grid.Column="1" Orientation="Vertical" VerticalAlignment="Center" MinWidth="80">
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
    $iconImage = $window.FindName('IconImage')
    $statusDot = $window.FindName('StatusDot')
    $titleText = $window.FindName('TitleText')
    $metaRow = $window.FindName('MetaRow')
    $statusBadge = $window.FindName('StatusBadge')
    $statusText = $window.FindName('StatusText')
    $spaceText = $window.FindName('SpaceText')
    $bodyText = $window.FindName('BodyText')
    $viewButton = $window.FindName('ViewButton')
    $dismissButton = $window.FindName('DismissButton')

    $card.Background = New-ToastBrush $surface
    $card.BorderBrush = New-ToastBrush $border
    $titleText.Foreground = New-ToastBrush $foreground
    $spaceText.Foreground = New-ToastBrush $muted
    $bodyText.Foreground = New-ToastBrush $muted
    $statusText.Foreground = New-ToastBrush $accent
    $statusBadge.Background = New-ToastBrush $badgeBackground
    $dismissButton.Foreground = New-ToastBrush $foreground
    $dot.Background = New-ToastBrush $accent
    $viewButton.Background = New-ToastBrush $accent

    $appHome = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
    $iconSource = Get-ToastIconSource -Path ([string]$Payload.icon) -Tint ([bool]$Payload.tint) -AppHome $appHome -Foreground $foreground
    if ($iconSource) {
        $iconImage.Source = $iconSource
        $iconImage.Visibility = 'Visible'
        $dot.Visibility = 'Collapsed'
    }
    if ($statusTone -eq 'blocked' -and $iconSource) {
        $statusDot.Background = New-ToastBrush '#DC2626'
        $statusDot.BorderBrush = New-ToastBrush $surface
        $statusDot.Visibility = 'Visible'
    }

    $window.Title = [string]$Payload.title
    $titleText.Text = $window.Title
    $titleText.ToolTip = $titleText.Text
    if ([string]::IsNullOrWhiteSpace([string]$Payload.status)) {
        $statusBadge.Visibility = 'Collapsed'
    } else {
        $statusText.Text = [string]$Payload.status
        $statusBadge.Visibility = 'Visible'
    }
    if ([string]::IsNullOrWhiteSpace([string]$Payload.space)) {
        $spaceText.Visibility = 'Collapsed'
    } else {
        $spaceText.Text = [string]$Payload.space
    }
    if ($statusBadge.Visibility -eq 'Collapsed' -and $spaceText.Visibility -eq 'Collapsed') {
        $metaRow.Visibility = 'Collapsed'
    }
    if (![string]::IsNullOrWhiteSpace([string]$Payload.message)) {
        if ($spaceText.Visibility -eq 'Collapsed' -and $statusBadge.Visibility -eq 'Visible') {
            # 解析后立即移入 InlineUIContainer 会丢失文字测量，先量一次。
            $statusBadge.Measure([Windows.Size]::new([double]::PositiveInfinity, [double]::PositiveInfinity))
            $metaRow.Children.Remove($statusBadge)
            $metaRow.Visibility = 'Collapsed'
            $bodyText.LineHeight = 20
            $bodyText.MaxHeight = 40
            $inlineBadge = [Windows.Documents.InlineUIContainer]::new($statusBadge)
            $inlineBadge.BaselineAlignment = 'Center'
            $bodyText.Inlines.Add($inlineBadge)
        }
        $bodyText.Inlines.Add([Windows.Documents.Run]::new([string]$Payload.message))
        $bodyText.ToolTip = [string]$Payload.message
        $bodyText.Visibility = 'Visible'
    }
    if (-not [bool]$Payload.hasAction) { $viewButton.Visibility = 'Collapsed' }

    return [pscustomobject]@{
        Window        = $window
        Card          = $card
        Dot           = $dot
        TitleText     = $titleText
        BodyText      = $bodyText
        ViewButton    = $viewButton
        DismissButton = $dismissButton
    }
}
