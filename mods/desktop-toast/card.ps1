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
        blocked = '#D97706'
        working = '#D97706'
        warning = '#D97706'
        error   = '#DC2626'
        info    = '#4F46E5'
    }
    $accent = $accents[[string]$Payload.level]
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
      <Grid x:Name="IconHost" Grid.Column="0" Width="18" Height="18"
            VerticalAlignment="Top" Margin="0,1,10,0">
        <Border x:Name="Dot" Width="8" Height="8" CornerRadius="4"
                HorizontalAlignment="Center" VerticalAlignment="Center"/>
        <Image x:Name="IconImage" Stretch="Uniform" Visibility="Collapsed"/>
      </Grid>
      <StackPanel Grid.Column="1" Margin="0,0,10,0" VerticalAlignment="Top">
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
    $iconImage = $window.FindName('IconImage')
    $titleText = $window.FindName('TitleText')
    $bodyText = $window.FindName('BodyText')
    $viewButton = $window.FindName('ViewButton')
    $dismissButton = $window.FindName('DismissButton')

    $card.Background = New-ToastBrush $surface
    $card.BorderBrush = New-ToastBrush $border
    $titleText.Foreground = New-ToastBrush $foreground
    $bodyText.Foreground = New-ToastBrush $muted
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

    $window.Title = [string]$Payload.title
    $titleText.Text = $window.Title
    $titleText.ToolTip = $titleText.Text
    if ([string]::IsNullOrWhiteSpace([string]$Payload.body)) {
        $bodyText.Visibility = 'Collapsed'
    } else {
        $bodyText.Text = [string]$Payload.body
        $bodyText.ToolTip = $bodyText.Text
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
