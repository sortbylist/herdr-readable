#requires -Version 5.1
<#
  Minimal SVG/bitmap loader for notification icons. It covers the path,
  rect, circle, ellipse and line shapes used by the bundled Herdr icons.
#>

function New-SvgBrush([string]$value, [bool]$tint, [string]$foreground, $gradients) {
    if ([string]::IsNullOrWhiteSpace($value) -or $value -eq 'none' -or $value -eq 'transparent') {
        return $null
    }
    if ($tint -or $value -eq 'currentColor') {
        return [Windows.Media.BrushConverter]::new().ConvertFromString($foreground)
    }
    if ($value -match '^url\(#(.+)\)$') {
        return $gradients[$Matches[1]]
    }
    if ($value -match '^#[0-9a-fA-F]{8}$') {
        $value = '#' + $value.Substring(7, 2) + $value.Substring(1, 6)
    }
    try {
        return [Windows.Media.BrushConverter]::new().ConvertFromString($value)
    } catch {
        return $null
    }
}

function Get-SvgAttribute($element, [string]$name, [string]$fallback = '') {
    $node = $element
    while ($node -and $node.NodeType -eq 'Element') {
        if ($node.HasAttribute($name) -and $node.GetAttribute($name)) {
            return $node.GetAttribute($name)
        }
        if ($node -eq $node.OwnerDocument.DocumentElement) { break }
        $node = $node.ParentNode
    }
    return $fallback
}

function ConvertTo-SvgNumber([string]$value, [double]$fallback = 0) {
    if ([string]::IsNullOrWhiteSpace($value)) { return $fallback }
    $number = 0.0
    if ([double]::TryParse($value.Trim(), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$number)) {
        return $number
    }
    return $fallback
}

function New-SvgGradients($svg, [string]$foreground) {
    $gradients = @{}
    foreach ($gradient in $svg.SelectNodes("//*[local-name()='linearGradient']")) {
        $id = $gradient.GetAttribute('id')
        if (!$id) { continue }
        $brush = [Windows.Media.LinearGradientBrush]::new()
        $units = $gradient.GetAttribute('gradientUnits')
        if ($units -eq 'userSpaceOnUse') {
            $brush.MappingMode = 'Absolute'
            $brush.StartPoint = [Windows.Point]::new((ConvertTo-SvgNumber $gradient.GetAttribute('x1')), (ConvertTo-SvgNumber $gradient.GetAttribute('y1')))
            $brush.EndPoint = [Windows.Point]::new((ConvertTo-SvgNumber $gradient.GetAttribute('x2') 24), (ConvertTo-SvgNumber $gradient.GetAttribute('y2') 24))
        } else {
            $brush.MappingMode = 'RelativeToBoundingBox'
            $brush.StartPoint = [Windows.Point]::new((ConvertTo-SvgNumber $gradient.GetAttribute('x1')), (ConvertTo-SvgNumber $gradient.GetAttribute('y1')))
            $brush.EndPoint = [Windows.Point]::new((ConvertTo-SvgNumber $gradient.GetAttribute('x2') 1), (ConvertTo-SvgNumber $gradient.GetAttribute('y2') 1))
        }
        foreach ($stop in $gradient.SelectNodes("*[local-name()='stop']")) {
            $rawOffset = $stop.GetAttribute('offset')
            $offset = if ($rawOffset.EndsWith('%')) { (ConvertTo-SvgNumber $rawOffset.TrimEnd('%')) / 100 } else { ConvertTo-SvgNumber $rawOffset }
            $color = $stop.GetAttribute('stop-color')
            if (!$color -or $color -eq 'currentColor') { $color = $foreground }
            try {
                $colorValue = [Windows.Media.ColorConverter]::new().ConvertFromString($color)
                $brush.GradientStops.Add([Windows.Media.GradientStop]::new($colorValue, $offset))
            } catch {
            }
        }
        if ($brush.GradientStops.Count) {
            $brush.Freeze()
            $gradients[$id] = $brush
        } else {
            $brush = $null
        }
    }
    return $gradients
}

function Convert-SvgToImageSource([string]$path, [bool]$tint, [string]$foreground) {
    try {
        [xml]$svg = Get-Content -Raw -LiteralPath $path
        $root = $svg.DocumentElement
        $viewBox = @($root.GetAttribute('viewBox') -split '[\s,]+' | Where-Object { $_ } | ForEach-Object { ConvertTo-SvgNumber $_ })
        $width = if ($viewBox.Count -eq 4) { $viewBox[2] } else { ConvertTo-SvgNumber $root.GetAttribute('width') 24 }
        $height = if ($viewBox.Count -eq 4) { $viewBox[3] } else { ConvertTo-SvgNumber $root.GetAttribute('height') 24 }
        if ($width -le 0) { $width = 24 }
        if ($height -le 0) { $height = 24 }
        $gradients = New-SvgGradients $svg $foreground
        $group = [Windows.Media.DrawingGroup]::new()
        $background = [Windows.Media.GeometryDrawing]::new()
        $background.Geometry = [Windows.Media.RectangleGeometry]::new([Windows.Rect]::new(0, 0, $width, $height))
        $background.Brush = [Windows.Media.Brushes]::Transparent
        $group.Children.Add($background)

        foreach ($element in $svg.SelectNodes("//*[local-name()='path' or local-name()='rect' or local-name()='circle' or local-name()='ellipse' or local-name()='line']")) {
            $fillValue = Get-SvgAttribute $element 'fill'
            if (!$fillValue) { $fillValue = '#000' }
            $strokeValue = Get-SvgAttribute $element 'stroke'
            $fill = New-SvgBrush $fillValue $tint $foreground $gradients
            $stroke = New-SvgBrush $strokeValue $tint $foreground $gradients
            if (!$fill -and !$stroke) { continue }
            $strokeWidth = ConvertTo-SvgNumber (Get-SvgAttribute $element 'stroke-width' '1') 1
            if ($strokeWidth -le 0) { $stroke = $null }
            $geometry = $null
            switch ($element.LocalName) {
                'path' {
                    $data = $element.GetAttribute('d')
                    if ($data) { $geometry = [Windows.Media.Geometry]::Parse($data) }
                }
                'rect' {
                    $x = ConvertTo-SvgNumber $element.GetAttribute('x')
                    $y = ConvertTo-SvgNumber $element.GetAttribute('y')
                    $w = ConvertTo-SvgNumber $element.GetAttribute('width')
                    $h = ConvertTo-SvgNumber $element.GetAttribute('height')
                    $rx = ConvertTo-SvgNumber $element.GetAttribute('rx')
                    $ry = ConvertTo-SvgNumber $element.GetAttribute('ry')
                    if (!$rx) { $rx = $ry }
                    $geometry = [Windows.Media.RectangleGeometry]::new([Windows.Rect]::new($x, $y, $w, $h), $rx, $rx)
                }
                'circle' {
                    $cx = ConvertTo-SvgNumber $element.GetAttribute('cx')
                    $cy = ConvertTo-SvgNumber $element.GetAttribute('cy')
                    $r = ConvertTo-SvgNumber $element.GetAttribute('r')
                    $geometry = [Windows.Media.EllipseGeometry]::new([Windows.Point]::new($cx, $cy), $r, $r)
                }
                'ellipse' {
                    $cx = ConvertTo-SvgNumber $element.GetAttribute('cx')
                    $cy = ConvertTo-SvgNumber $element.GetAttribute('cy')
                    $rx = ConvertTo-SvgNumber $element.GetAttribute('rx')
                    $ry = ConvertTo-SvgNumber $element.GetAttribute('ry')
                    $geometry = [Windows.Media.EllipseGeometry]::new([Windows.Point]::new($cx, $cy), $rx, $ry)
                }
                'line' {
                    $x1 = ConvertTo-SvgNumber $element.GetAttribute('x1')
                    $y1 = ConvertTo-SvgNumber $element.GetAttribute('y1')
                    $x2 = ConvertTo-SvgNumber $element.GetAttribute('x2')
                    $y2 = ConvertTo-SvgNumber $element.GetAttribute('y2')
                    $geometry = [Windows.Media.LineGeometry]::new([Windows.Point]::new($x1, $y1), [Windows.Point]::new($x2, $y2))
                }
            }
            if (!$geometry) { continue }
            if ((Get-SvgAttribute $element 'fill-rule') -eq 'evenodd') {
                try {
                    $evenOdd = [Windows.Media.PathGeometry]::CreateFromGeometry($geometry)
                    $evenOdd.FillRule = 'EvenOdd'
                    $geometry = $evenOdd
                } catch {
                }
            }
            $drawing = [Windows.Media.GeometryDrawing]::new()
            $drawing.Geometry = $geometry
            $drawing.Brush = $fill
            if ($stroke) {
                $pen = [Windows.Media.Pen]::new($stroke, $strokeWidth)
                $pen.StartLineCap = (Get-SvgAttribute $element 'stroke-linecap' 'flat')
                $pen.EndLineCap = $pen.StartLineCap
                $pen.LineJoin = (Get-SvgAttribute $element 'stroke-linejoin' 'miter')
                $pen.Freeze()
                $drawing.Pen = $pen
            }
            $drawing.Freeze()
            $group.Children.Add($drawing)
        }
        $group.Freeze()
        $image = [Windows.Media.DrawingImage]::new($group)
        $image.Freeze()
        return $image
    } catch {
        return $null
    }
}

function Get-ToastIconSource([string]$path, [bool]$tint, [string]$appHome, [string]$foreground) {
    if ([string]::IsNullOrWhiteSpace($path)) { return $null }
    $candidate = $path
    if (![IO.Path]::IsPathRooted($candidate)) { $candidate = Join-Path $appHome $candidate }
    if (!(Test-Path -LiteralPath $candidate) -and !$path.Contains('.')) {
        $candidate = Join-Path $appHome ('icons/' + $path + '.svg')
    }
    if (!(Test-Path -LiteralPath $candidate)) { return $null }
    if ($candidate.EndsWith('.svg', [StringComparison]::OrdinalIgnoreCase)) {
        return Convert-SvgToImageSource $candidate $tint $foreground
    }
    try {
        $bitmap = [Windows.Media.Imaging.BitmapImage]::new()
        $bitmap.BeginInit()
        $bitmap.UriSource = [Uri]::new($candidate)
        $bitmap.CacheOption = 'OnLoad'
        $bitmap.CreateOptions = 'IgnoreImageCache'
        $bitmap.EndInit()
        $bitmap.Freeze()
        return $bitmap
    } catch {
        return $null
    }
}
