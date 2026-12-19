$ErrorActionPreference = 'Stop'

$root = (Get-Location).Path
Write-Host "=== 1. Validação estática do manifest.json ==="
$manifestPath = Join-Path $root "manifest.json"
if (-not (Test-Path $manifestPath)) { throw "manifest.json não encontrado." }
$manifest = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.manifest_version -ne 3) { throw "manifest_version deve ser 3." }

$pathsToCheck = @()
if ($manifest.background.service_worker) { $pathsToCheck += $manifest.background.service_worker }
if ($manifest.side_panel.default_path) { $pathsToCheck += $manifest.side_panel.default_path }
foreach ($p in $manifest.icons.PSObject.Properties) { $pathsToCheck += $p.Value }
foreach ($p in $manifest.action.default_icon.PSObject.Properties) { $pathsToCheck += $p.Value }
foreach ($cs in $manifest.content_scripts) {
    foreach ($js in $cs.js) { $pathsToCheck += $js }
}

foreach ($rel in $pathsToCheck | Select-Object -Unique) {
    $full = Join-Path $root $rel
    if (-not (Test-Path $full)) {
        throw "Arquivo declarado no manifest.json não existe: $rel"
    }
}
Write-Host "manifest.json válido ($($pathsToCheck.Count) referências verificadas)."

Write-Host "=== 2. Validação da assinatura dos PNGs ==="
foreach ($size in @(16, 32, 48, 128)) {
    $pngPath = Join-Path $root "assets\icon-$size.png"
    $bytes = [System.IO.File]::ReadAllBytes($pngPath)
    if ($bytes.Length -lt 24 -or $bytes[0] -ne 0x89 -or $bytes[1] -ne 0x50 -or $bytes[2] -ne 0x4E -or $bytes[3] -ne 0x47) {
        throw "Assinatura PNG inválida em $pngPath"
    }
}
Write-Host "4 ícones PNG válidos."

Write-Host "=== 3. Validação estrita de CSP em src/panel/index.html ==="
$htmlPath = Join-Path $root "src\panel\index.html"
$html = Get-Content $htmlPath -Raw -Encoding UTF8
if ($html -match '<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?\S') {
    throw "Script inline encontrado em src/panel/index.html (violação CSP)."
}
if ($html -match '\son[a-z]+\s*=') {
    throw "Handler de evento inline (on*=) encontrado em src/panel/index.html (violação CSP)."
}
Write-Host "CSP de src/panel/index.html aprovado."

Write-Host "=== 4. Executando testes no Google Chrome Headless ==="
$chromePath = "C:\Program Files\Google\Chrome\Application\chrome.exe"
if (-not (Test-Path $chromePath)) {
    throw "Google Chrome não encontrado em $chromePath"
}

$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port

$rs = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace()
$rs.Open()
$ps = [System.Management.Automation.PowerShell]::Create()
$ps.Runspace = $rs

$logFile = Join-Path $env:TEMP ("ig_checker_srv_" + [System.Guid]::NewGuid().ToString("N") + ".txt")
$resultFile = Join-Path $env:TEMP ("ig_checker_res_" + [System.Guid]::NewGuid().ToString("N") + ".json")

$serverScript = {
    param($listener, $rootDir, $srvLog, $resFile)
    $mimeMap = @{
        '.html' = 'text/html; charset=utf-8'
        '.js'   = 'application/javascript; charset=utf-8'
        '.mjs'  = 'application/javascript; charset=utf-8'
        '.css'  = 'text/css; charset=utf-8'
        '.json' = 'application/json; charset=utf-8'
        '.png'  = 'image/png'
        '.svg'  = 'image/svg+xml'
    }
    while ($true) {
        try {
            $client = $listener.AcceptTcpClient()
        } catch {
            break
        }
        try {
            $stream = $client.GetStream()
            $rawHeaderBytes = New-Object System.Collections.Generic.List[byte]
            $headerEndIdx = -1
            $tmpBuf = New-Object byte[] 4096
            $bodyInitial = [byte[]]@()

            while ($true) {
                $n = $stream.Read($tmpBuf, 0, $tmpBuf.Length)
                if ($n -le 0) { break }
                for ($i = 0; $i -lt $n; $i++) {
                    $rawHeaderBytes.Add($tmpBuf[$i])
                }
                $arr = $rawHeaderBytes.ToArray()
                for ($j = 0; $j -le $arr.Length - 4; $j++) {
                    if ($arr[$j] -eq 13 -and $arr[$j+1] -eq 10 -and $arr[$j+2] -eq 13 -and $arr[$j+3] -eq 10) {
                        $headerEndIdx = $j
                        break
                    }
                }
                if ($headerEndIdx -ge 0) {
                    $bodyStart = $headerEndIdx + 4
                    $rem = $arr.Length - $bodyStart
                    if ($rem -gt 0) {
                        $bodyInitial = New-Object byte[] $rem
                        [Array]::Copy($arr, $bodyStart, $bodyInitial, 0, $rem)
                    }
                    break
                }
            }

            if ($headerEndIdx -ge 0) {
                $headerText = [System.Text.Encoding]::ASCII.GetString($rawHeaderBytes.ToArray(), 0, $headerEndIdx)
                $headerLines = $headerText -split "`r`n"
                $reqLine = $headerLines[0]
                $contentLength = 0
                foreach ($line in $headerLines) {
                    if ($line -match '^Content-Length:\s*(\d+)') {
                        $contentLength = [int]$matches[1]
                    }
                }

                $parts = $reqLine.Split(' ')
                $method = $parts[0]
                $rawPath = if ($parts.Length -ge 2) { $parts[1] } else { '/' }
                if ($method -eq 'POST' -and $rawPath -eq '/__test_done__') {
                    $buf = New-Object byte[] $contentLength
                    $readTotal = [Math]::Min($bodyInitial.Length, $contentLength)
                    if ($readTotal -gt 0) {
                        [Array]::Copy($bodyInitial, 0, $buf, 0, $readTotal)
                    }
                    while ($readTotal -lt $contentLength) {
                        $n = $stream.Read($buf, $readTotal, $contentLength - $readTotal)
                        if ($n -le 0) { break }
                        $readTotal += $n
                    }
                    $jsonText = [System.Text.Encoding]::UTF8.GetString($buf, 0, $readTotal)
                    [System.IO.File]::WriteAllText($resFile, $jsonText, [System.Text.Encoding]::UTF8)
                    $okBytes = [System.Text.Encoding]::UTF8.GetBytes("OK")
                    $header = "HTTP/1.1 200 OK`r`nContent-Length: $($okBytes.Length)`r`nConnection: close`r`n`r`n"
                    $hBytes = [System.Text.Encoding]::ASCII.GetBytes($header)
                    $stream.Write($hBytes, 0, $hBytes.Length)
                    $stream.Write($okBytes, 0, $okBytes.Length)
                    $stream.Flush()
                    [System.IO.File]::AppendAllText($srvLog, "200 POST /__test_done__`n")
                } else {
                    $cleanPath = ($rawPath -split '\?')[0].TrimStart('/') -replace '/', '\'
                    $fullPath = [System.IO.Path]::GetFullPath((Join-Path $rootDir $cleanPath))
                    if ($fullPath.StartsWith($rootDir) -and (Test-Path $fullPath -PathType Leaf)) {
                        $ext = [System.IO.Path]::GetExtension($fullPath).ToLower()
                        $ctype = if ($mimeMap.ContainsKey($ext)) { $mimeMap[$ext] } else { 'application/octet-stream' }
                        $body = [System.IO.File]::ReadAllBytes($fullPath)
                        $header = "HTTP/1.1 200 OK`r`nContent-Type: $ctype`r`nContent-Length: $($body.Length)`r`nConnection: close`r`n`r`n"
                        $hBytes = [System.Text.Encoding]::ASCII.GetBytes($header)
                        $stream.Write($hBytes, 0, $hBytes.Length)
                        $stream.Write($body, 0, $body.Length)
                        $stream.Flush()
                        [System.IO.File]::AppendAllText($srvLog, "200 $rawPath`n")
                    } else {
                        $notFound = [System.Text.Encoding]::UTF8.GetBytes("Not Found")
                        $header = "HTTP/1.1 404 Not Found`r`nContent-Length: $($notFound.Length)`r`nConnection: close`r`n`r`n"
                        $hBytes = [System.Text.Encoding]::ASCII.GetBytes($header)
                        $stream.Write($hBytes, 0, $hBytes.Length)
                        $stream.Write($notFound, 0, $notFound.Length)
                        $stream.Flush()
                        [System.IO.File]::AppendAllText($srvLog, "404 $rawPath`n")
                    }
                }
            }
        } catch {
            [System.IO.File]::AppendAllText($srvLog, "ERR $_`n")
        } finally {
            $client.Close()
        }
    }
}

$null = $ps.AddScript($serverScript).AddArgument($listener).AddArgument($root).AddArgument($logFile).AddArgument($resultFile)
$asyncHandle = $ps.BeginInvoke()

$tmpProfile = Join-Path $env:TEMP ("ig_checker_test_" + [System.Guid]::NewGuid().ToString("N"))
$outFile = Join-Path $env:TEMP ("ig_checker_dom_" + [System.Guid]::NewGuid().ToString("N") + ".html")
$errFile = Join-Path $env:TEMP ("ig_checker_err_" + [System.Guid]::NewGuid().ToString("N") + ".txt")

try {
    $url = "http://127.0.0.1:$port/tests/runner.html"
    $proc = Start-Process -FilePath $chromePath -ArgumentList @(
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--user-data-dir=$tmpProfile",
        $url
    ) -NoNewWindow -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile

    $deadline = (Get-Date).AddSeconds(20)
    while (-not (Test-Path $resultFile) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 100
    }

    if (-not (Test-Path $resultFile)) {
        $errText = Get-Content $errFile -Raw -ErrorAction SilentlyContinue
        $srvTxt = Get-Content $logFile -Raw -ErrorAction SilentlyContinue
        throw "Os testes não concluíram em 20s.`nServerLog:`n$srvTxt`nStdErr: $errText"
    }

    $decoded = Get-Content $resultFile -Raw -Encoding UTF8
    $report = $decoded | ConvertFrom-Json
    foreach ($r in $report.results) {
        if ($r.ok) {
            Write-Host "  [PASS] $($r.name)" -ForegroundColor Green
        } else {
            Write-Host "  [FAIL] $($r.name)" -ForegroundColor Red
            Write-Host "         $($r.error)" -ForegroundColor Red
        }
    }

    Write-Host "Resumo: $($report.passed)/$($report.total) passaram, $($report.failed) falharam."
    if ($report.failed -gt 0 -or $report.passed -le 0) {
        exit 1
    }
} finally {
    try { if ($proc -and -not $proc.HasExited) { $proc.Kill() } } catch {}
    try { $listener.Stop() } catch {}
    try { $ps.Stop(); $ps.Dispose(); $rs.Close(); $rs.Dispose() } catch {}
    Remove-Item $outFile, $errFile, $logFile, $resultFile -ErrorAction SilentlyContinue
    Remove-Item $tmpProfile -Recurse -Force -ErrorAction SilentlyContinue
}

exit 0
