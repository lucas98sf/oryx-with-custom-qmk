param(
    [int]$Port = 8765,
    [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"
$distDir = Join-Path $PSScriptRoot "dist"
$serveRoot = if (Test-Path -LiteralPath (Join-Path $distDir "index.html")) { $distDir } else { $PSScriptRoot }
$htmlPath = Join-Path $serveRoot "index.html"
if (-not (Test-Path -LiteralPath $htmlPath)) {
    throw "Missing index.html at $htmlPath (run 'npm run build' inside jukebox/)"
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$wirelessRoot = Join-Path $repoRoot "wireless-adapter"

function Send-HttpResponse {
    param(
        [System.Net.Sockets.NetworkStream]$Stream,
        [int]$StatusCode,
        [string]$StatusText,
        [string]$ContentType,
        [byte[]]$Body
    )
    $len = if ($Body) { $Body.Length } else { 0 }
    $headerText = "HTTP/1.1 $StatusCode $StatusText`r`nContent-Type: $ContentType`r`nContent-Length: $len`r`nCache-Control: no-cache`r`nConnection: close`r`n`r`n"
    $header = [System.Text.Encoding]::ASCII.GetBytes($headerText)
    $Stream.Write($header, 0, $header.Length)
    if ($len -gt 0) {
        $Stream.Write($Body, 0, $len)
    }
}

function Send-Json {
    param([System.Net.Sockets.NetworkStream]$Stream, $Obj, [int]$Status = 200)
    $json = ($Obj | ConvertTo-Json -Depth 6 -Compress)
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $statusText = if ($Status -eq 200) { "OK" } else { "Error" }
    Send-HttpResponse -Stream $Stream -StatusCode $Status -StatusText $statusText -ContentType "application/json; charset=utf-8" -Body $bytes
}

function Get-WirelessPorts {
    $hostPort = $null
    $donglePort = $null
    $all = @()
    $ports = Get-CimInstance Win32_PnPEntity -Filter "Name LIKE '%(COM%'" -ErrorAction SilentlyContinue
    foreach ($p in $ports) {
        $m = [regex]::Match($p.Name, 'COM\d+')
        if (-not $m.Success) { continue }
        $com = $m.Value
        $all += @{ port = $com; name = $p.Name }
        if ($p.Name -match 'CH340|USB-SERIAL') { $hostPort = $com }
        if ($p.DeviceID -like '*303A*') { $donglePort = $com }
    }
    return @{
        hostPort = $hostPort
        donglePort = $donglePort
        ports = $all
        idfAvailable = (Test-Path "C:\Espressif\Initialize-Idf.ps1")
    }
}

function Invoke-IdfFlash {
    param([string]$Target, [string]$Port)
    $projDir = if ($Target -eq "host") { Join-Path $wirelessRoot "host" } else { Join-Path $wirelessRoot "dongle" }
    if (-not (Test-Path $projDir)) {
        return @{ ok = $false; output = "Project directory not found: $projDir" }
    }
    if (-not $Port) {
        $st = Get-WirelessPorts
        $Port = if ($Target -eq "host") { $st.hostPort } else { $st.donglePort }
    }
    if (-not $Port) {
        return @{ ok = $false; output = "No COM port detected for $Target. Plug in the board (hold BOOT for Dongle) and try again." }
    }

    $idfId = "esp-idf-d6c7767b7224fdfe4848b66a13db58d5"
    if (Test-Path "C:\Espressif\esp_idf.json") {
        try {
            $cfg = Get-Content "C:\Espressif\esp_idf.json" -Raw | ConvertFrom-Json
            if ($cfg.idfSelectedId) { $idfId = $cfg.idfSelectedId }
        } catch {}
    }

    $cmd = "& 'C:\Espressif\Initialize-Idf.ps1' -IdfId '$idfId'; Set-Location '$projDir'; idf.py -p $Port flash"
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "powershell.exe"
    $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -Command `"$cmd`""
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true

    $proc = [System.Diagnostics.Process]::Start($psi)
    $stdout = $proc.StandardOutput.ReadToEnd()
    $stderr = $proc.StandardError.ReadToEnd()
    $proc.WaitForExit()

    $combined = ($stdout + "`n" + $stderr).Trim()
    if ($combined.Length -gt 8000) {
        $combined = $combined.Substring($combined.Length - 8000)
    }
    return @{
        ok = ($proc.ExitCode -eq 0)
        port = $Port
        exitCode = $proc.ExitCode
        output = $combined
    }
}

$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
$listener.Start()

$url = "http://localhost:$Port/"
Write-Host "Moonlander EVA-02 Jukebox & Wireless Studio running at $url (Press Ctrl+C to stop)" -ForegroundColor Red

if (-not $NoBrowser) {
    Start-Process $url | Out-Null
}

try {
    while ($true) {
        if (-not $listener.Pending()) {
            Start-Sleep -Milliseconds 60
            continue
        }
        $client = $listener.AcceptTcpClient()
        try {
            $stream = $client.GetStream()
            $stream.ReadTimeout = 5000

            # Read HTTP headers byte-by-byte up to \r\n\r\n so binary/UTF8 POST bodies stay intact
            $headerBuf = New-Object System.Collections.Generic.List[byte]
            while ($true) {
                $b = $stream.ReadByte()
                if ($b -lt 0) { break }
                $headerBuf.Add([byte]$b)
                $cnt = $headerBuf.Count
                if ($cnt -ge 4 -and $headerBuf[$cnt-4] -eq 13 -and $headerBuf[$cnt-3] -eq 10 -and $headerBuf[$cnt-2] -eq 13 -and $headerBuf[$cnt-1] -eq 10) {
                    break
                }
                if ($cnt -gt 65536) { break }
            }
            $headerStr = [System.Text.Encoding]::ASCII.GetString($headerBuf.ToArray())
            $lines = $headerStr -split "`r`n"
            $requestLine = if ($lines.Count -gt 0) { $lines[0] } else { "" }

            $contentLength = 0
            foreach ($ln in $lines) {
                if ($ln -match "^Content-Length:\s*(\d+)") {
                    $contentLength = [int]$Matches[1]
                }
            }

            $bodyBytes = $null
            if ($contentLength -gt 0 -and $contentLength -le 20MB) {
                $bodyBytes = New-Object byte[] $contentLength
                $readTotal = 0
                while ($readTotal -lt $contentLength) {
                    $n = $stream.Read($bodyBytes, $readTotal, $contentLength - $readTotal)
                    if ($n -le 0) { break }
                    $readTotal += $n
                }
            }

            $method = "GET"
            $reqPath = "/"
            if ($requestLine -match "^(GET|POST|OPTIONS)\s+([^\s?]+)") {
                $method = $Matches[1]
                $reqPath = $Matches[2]
            }

            if ($method -eq "GET" -and $reqPath -eq "/api/wireless/status") {
                Send-Json -Stream $stream -Obj (Get-WirelessPorts)
            } elseif ($method -eq "POST" -and $reqPath -eq "/api/wireless/save-header") {
                $payload = [System.Text.Encoding]::UTF8.GetString($bodyBytes) | ConvertFrom-Json
                $target = $payload.target
                $dest = if ($target -eq "host") {
                    Join-Path $wirelessRoot "host\main\asuka_host_anim.h"
                } elseif ($target -eq "dongle") {
                    Join-Path $wirelessRoot "dongle\main\asuka_dongle_anim.h"
                } elseif ($method -eq "POST" -and $reqPath -eq "/api/oryx/download-latest") {
                try {
                    $runId = (& gh run list -R lucas98sf/oryx-with-custom-qmk -w fetch-and-build-layout.yml -s success -L 1 --json databaseId --jq '.[0].databaseId' 2>&1).Trim()
                    if (-not $runId -or $runId -notmatch '^\d+$') {
                        Send-Json -Stream $stream -Obj @{ ok = $false; output = "No successful workflow run found yet." } -Status 404
                    } else {
                        $outDir = Join-Path $repoRoot "build\latest-firmware"
                        if (Test-Path $outDir) { Remove-Item -Recurse -Force $outDir }
                        New-Item -ItemType Directory -Force -Path $outDir | Out-Null
                        $dlOut = (& gh run download $runId -R lucas98sf/oryx-with-custom-qmk -D $outDir 2>&1 | Out-String).Trim()
                        $bin = Get-ChildItem -Path $outDir -Recurse -Filter "*.bin" | Select-Object -First 1
                        $km = Join-Path $env:LOCALAPPDATA "Keymapp\keymapp.exe"
                        if (Test-Path $km) { Start-Process $km | Out-Null }
                        if ($bin) {
                            Start-Process explorer.exe -ArgumentList "/select,`"$($bin.FullName)`"" | Out-Null
                            Send-Json -Stream $stream -Obj @{ ok = $true; runId = $runId; binPath = $bin.FullName; output = "Downloaded $($bin.Name) (run #$runId) and launched Keymapp." }
                        } else {
                            Send-Json -Stream $stream -Obj @{ ok = $false; output = "Artifact downloaded ($outDir), but no .bin found.`n$dlOut" } -Status 500
                        }
                    }
                } catch {
                    Send-Json -Stream $stream -Obj @{ ok = $false; output = $_.Exception.Message } -Status 500
                }
            } else { $null }

                if (-not $dest) {
                    Send-Json -Stream $stream -Obj @{ ok = $false; error = "Invalid target" } -Status 400
                } elseif ($method -eq "POST" -and $reqPath -eq "/api/oryx/download-latest") {
                try {
                    $runId = (& gh run list -R lucas98sf/oryx-with-custom-qmk -w fetch-and-build-layout.yml -s success -L 1 --json databaseId --jq '.[0].databaseId' 2>&1).Trim()
                    if (-not $runId -or $runId -notmatch '^\d+$') {
                        Send-Json -Stream $stream -Obj @{ ok = $false; output = "No successful workflow run found yet." } -Status 404
                    } else {
                        $outDir = Join-Path $repoRoot "build\latest-firmware"
                        if (Test-Path $outDir) { Remove-Item -Recurse -Force $outDir }
                        New-Item -ItemType Directory -Force -Path $outDir | Out-Null
                        $dlOut = (& gh run download $runId -R lucas98sf/oryx-with-custom-qmk -D $outDir 2>&1 | Out-String).Trim()
                        $bin = Get-ChildItem -Path $outDir -Recurse -Filter "*.bin" | Select-Object -First 1
                        $km = Join-Path $env:LOCALAPPDATA "Keymapp\keymapp.exe"
                        if (Test-Path $km) { Start-Process $km | Out-Null }
                        if ($bin) {
                            Start-Process explorer.exe -ArgumentList "/select,`"$($bin.FullName)`"" | Out-Null
                            Send-Json -Stream $stream -Obj @{ ok = $true; runId = $runId; binPath = $bin.FullName; output = "Downloaded $($bin.Name) (run #$runId) and launched Keymapp." }
                        } else {
                            Send-Json -Stream $stream -Obj @{ ok = $false; output = "Artifact downloaded ($outDir), but no .bin found.`n$dlOut" } -Status 500
                        }
                    }
                } catch {
                    Send-Json -Stream $stream -Obj @{ ok = $false; output = $_.Exception.Message } -Status 500
                }
            } else {
                    [System.IO.File]::WriteAllText($dest, [string]$payload.content, [System.Text.Encoding]::UTF8)
                    Send-Json -Stream $stream -Obj @{ ok = $true; path = $dest; bytes = ([string]$payload.content).Length }
                }
            } elseif ($method -eq "POST" -and $reqPath -eq "/api/wireless/flash") {
                $payload = [System.Text.Encoding]::UTF8.GetString($bodyBytes) | ConvertFrom-Json
                $res = Invoke-IdfFlash -Target $payload.target -Port $payload.port
                Send-Json -Stream $stream -Obj $res -Status ($(if ($res.ok) { 200 } else { 500 }))
            } elseif ($method -eq "POST" -and $reqPath -eq "/api/oryx/build") {
                $psi = New-Object System.Diagnostics.ProcessStartInfo
                $psi.FileName = "gh"
                $psi.Arguments = "workflow run fetch-and-build-layout.yml -R lucas98sf/oryx-with-custom-qmk --ref main"
                $psi.RedirectStandardOutput = $true
                $psi.RedirectStandardError = $true
                $psi.UseShellExecute = $false
                $psi.CreateNoWindow = $true
                try {
                    $proc = [System.Diagnostics.Process]::Start($psi)
                    $out = ($proc.StandardOutput.ReadToEnd() + "`n" + $proc.StandardError.ReadToEnd()).Trim()
                    $proc.WaitForExit()
                    Send-Json -Stream $stream -Obj @{ ok = ($proc.ExitCode -eq 0); output = $out; url = "https://github.com/lucas98sf/oryx-with-custom-qmk/actions/workflows/fetch-and-build-layout.yml" } -Status ($(if ($proc.ExitCode -eq 0) { 200 } else { 500 }))
                } catch {
                    Send-Json -Stream $stream -Obj @{ ok = $false; output = $_.Exception.Message } -Status 500
                }
            } elseif ($method -eq "POST" -and $reqPath -eq "/api/oryx/download-latest") {
                try {
                    $runId = (& gh run list -R lucas98sf/oryx-with-custom-qmk -w fetch-and-build-layout.yml -s success -L 1 --json databaseId --jq '.[0].databaseId' 2>&1).Trim()
                    if (-not $runId -or $runId -notmatch '^\d+$') {
                        Send-Json -Stream $stream -Obj @{ ok = $false; output = "No successful workflow run found yet." } -Status 404
                    } else {
                        $outDir = Join-Path $repoRoot "build\latest-firmware"
                        if (Test-Path $outDir) { Remove-Item -Recurse -Force $outDir }
                        New-Item -ItemType Directory -Force -Path $outDir | Out-Null
                        $dlOut = (& gh run download $runId -R lucas98sf/oryx-with-custom-qmk -D $outDir 2>&1 | Out-String).Trim()
                        $bin = Get-ChildItem -Path $outDir -Recurse -Filter "*.bin" | Select-Object -First 1
                        $km = Join-Path $env:LOCALAPPDATA "Keymapp\keymapp.exe"
                        if (Test-Path $km) { Start-Process $km | Out-Null }
                        if ($bin) {
                            Start-Process explorer.exe -ArgumentList "/select,`"$($bin.FullName)`"" | Out-Null
                            Send-Json -Stream $stream -Obj @{ ok = $true; runId = $runId; binPath = $bin.FullName; output = "Downloaded $($bin.Name) (run #$runId) and launched Keymapp." }
                        } else {
                            Send-Json -Stream $stream -Obj @{ ok = $false; output = "Artifact downloaded ($outDir), but no .bin found.`n$dlOut" } -Status 500
                        }
                    }
                } catch {
                    Send-Json -Stream $stream -Obj @{ ok = $false; output = $_.Exception.Message } -Status 500
                }
            } else {
                if ($reqPath -eq "/" -or $reqPath -eq "") {
                    $reqPath = "/index.html"
                }
                $relPath = $reqPath.TrimStart("/") -replace "/", "\"
                $targetPath = [IO.Path]::GetFullPath((Join-Path $serveRoot $relPath))
                $rootPrefix = [IO.Path]::GetFullPath($serveRoot)

                if ($reqPath -eq "/favicon.ico" -and -not (Test-Path -LiteralPath $targetPath)) {
                    Send-HttpResponse -Stream $stream -StatusCode 204 -StatusText "No Content" -ContentType "text/plain" -Body $null
                } elseif ($targetPath.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $targetPath -PathType Leaf)) {
                    $ext = [IO.Path]::GetExtension($targetPath).ToLowerInvariant()
                    $mime = switch ($ext) {
                        ".html"        { "text/html; charset=utf-8" }
                        ".css"         { "text/css; charset=utf-8" }
                        ".js"          { "application/javascript; charset=utf-8" }
                        ".webmanifest" { "application/manifest+json; charset=utf-8" }
                        ".json"        { "application/json; charset=utf-8" }
                        ".png"         { "image/png" }
                        ".svg"         { "image/svg+xml" }
                        default        { "application/octet-stream" }
                    }
                    $body = [System.IO.File]::ReadAllBytes($targetPath)
                    Send-HttpResponse -Stream $stream -StatusCode 200 -StatusText "OK" -ContentType $mime -Body $body
                } elseif ($method -eq "POST" -and $reqPath -eq "/api/oryx/download-latest") {
                try {
                    $runId = (& gh run list -R lucas98sf/oryx-with-custom-qmk -w fetch-and-build-layout.yml -s success -L 1 --json databaseId --jq '.[0].databaseId' 2>&1).Trim()
                    if (-not $runId -or $runId -notmatch '^\d+$') {
                        Send-Json -Stream $stream -Obj @{ ok = $false; output = "No successful workflow run found yet." } -Status 404
                    } else {
                        $outDir = Join-Path $repoRoot "build\latest-firmware"
                        if (Test-Path $outDir) { Remove-Item -Recurse -Force $outDir }
                        New-Item -ItemType Directory -Force -Path $outDir | Out-Null
                        $dlOut = (& gh run download $runId -R lucas98sf/oryx-with-custom-qmk -D $outDir 2>&1 | Out-String).Trim()
                        $bin = Get-ChildItem -Path $outDir -Recurse -Filter "*.bin" | Select-Object -First 1
                        $km = Join-Path $env:LOCALAPPDATA "Keymapp\keymapp.exe"
                        if (Test-Path $km) { Start-Process $km | Out-Null }
                        if ($bin) {
                            Start-Process explorer.exe -ArgumentList "/select,`"$($bin.FullName)`"" | Out-Null
                            Send-Json -Stream $stream -Obj @{ ok = $true; runId = $runId; binPath = $bin.FullName; output = "Downloaded $($bin.Name) (run #$runId) and launched Keymapp." }
                        } else {
                            Send-Json -Stream $stream -Obj @{ ok = $false; output = "Artifact downloaded ($outDir), but no .bin found.`n$dlOut" } -Status 500
                        }
                    }
                } catch {
                    Send-Json -Stream $stream -Obj @{ ok = $false; output = $_.Exception.Message } -Status 500
                }
            } else {
                    Send-HttpResponse -Stream $stream -StatusCode 404 -StatusText "Not Found" -ContentType "text/plain" -Body $null
                }
            }
            $stream.Flush()
        } catch {
            # Ignore client disconnect / read timeout on keep-alive probes
        } finally {
            $client.Close()
        }
    }
} finally {
    $listener.Stop()
}
