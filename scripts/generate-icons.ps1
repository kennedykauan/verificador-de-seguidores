Add-Type -AssemblyName System.Drawing

function New-RoundedRectPath {
    param(
        [float]$X,
        [float]$Y,
        [float]$Width,
        [float]$Height,
        [float]$Radius
    )
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $Radius * 2.0
    $path.AddArc($X, $Y, $d, $d, 180, 90)
    $path.AddArc($X + $Width - $d, $Y, $d, $d, 270, 90)
    $path.AddArc($X + $Width - $d, $Y + $Height - $d, $d, $d, 0, 90)
    $path.AddArc($X, $Y + $Height - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Save-ExtensionIcon {
    param(
        [int]$Size,
        [string]$OutPath
    )
    $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $pad = [float]($Size * 0.04)
    $drawSize = [float]($Size - 2 * $pad)
    $radius = [float]($drawSize * 0.26)

    $bgPath = New-RoundedRectPath -X $pad -Y $pad -Width $drawSize -Height $drawSize -Radius $radius
    $pStart = [System.Drawing.PointF]::new($pad, $pad)
    $pEnd = [System.Drawing.PointF]::new([float]($pad + $drawSize), [float]($pad + $drawSize))
    $c1 = [System.Drawing.Color]::FromArgb(255, 131, 58, 180)
    $c2 = [System.Drawing.Color]::FromArgb(255, 225, 48, 108)
    $c3 = [System.Drawing.Color]::FromArgb(255, 253, 125, 45)
    $brush = [System.Drawing.Drawing2D.LinearGradientBrush]::new($pStart, $pEnd, $c1, $c3)
    $cb = [System.Drawing.Drawing2D.ColorBlend]::new()
    $cb.Colors = [System.Drawing.Color[]]@($c1, $c2, $c3)
    $cb.Positions = [float[]]@(0.0, 0.52, 1.0)
    $brush.InterpolationColors = $cb
    $g.FillPath($brush, $bgPath)

    $whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)

    # Silhueta de perfil (cabeça + ombros)
    $headD = [float]($Size * 0.25)
    $headX = [float]($Size * 0.40 - $headD / 2)
    $headY = [float]($Size * 0.22)
    $g.FillEllipse($whiteBrush, $headX, $headY, $headD, $headD)

    $torsoW = [float]($Size * 0.46)
    $torsoH = [float]($Size * 0.34)
    $torsoX = [float]($Size * 0.40 - $torsoW / 2)
    $torsoY = [float]($Size * 0.52)
    $torsoPath = New-Object System.Drawing.Drawing2D.GraphicsPath
    $torsoPath.AddArc($torsoX, $torsoY, $torsoW, $torsoH * 1.4, 180, 180)
    $torsoPath.CloseFigure()
    $g.FillPath($whiteBrush, $torsoPath)

    # Checkmark nítido à direita
    $stroke = [Math]::Max(1.4, [float]($Size * 0.085))
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, $stroke)
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

    $pts = @(
        (New-Object System.Drawing.PointF([float]($Size * 0.61), [float]($Size * 0.56))),
        (New-Object System.Drawing.PointF([float]($Size * 0.70), [float]($Size * 0.66))),
        (New-Object System.Drawing.PointF([float]($Size * 0.85), [float]($Size * 0.46)))
    )
    $g.DrawLines($pen, $pts)

    $bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)

    $pen.Dispose()
    $torsoPath.Dispose()
    $whiteBrush.Dispose()
    $brush.Dispose()
    $bgPath.Dispose()
    $g.Dispose()
    $bmp.Dispose()
}

$assetsDir = Join-Path (Get-Location) "assets"
New-Item -ItemType Directory -Force -Path $assetsDir | Out-Null

foreach ($s in @(16, 32, 48, 128)) {
    Save-ExtensionIcon -Size $s -OutPath (Join-Path $assetsDir "icon-$s.png")
}

Write-Host "PNG icons generated in $assetsDir"
