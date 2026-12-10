param(
    [int]$Port = 8765,
    [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"
$htmlPath = Join-Path $PSScriptRoot "index.html"
if (-not (Test-Path -LiteralPath $htmlPath)) {
    throw "Missing index.html at $htmlPath"
}

$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
$listener.Start()

$url = "http://localhost:$Port/"
Write-Host "Moonlander MIDI Jukebox running at $url (Press Ctrl+C to stop)" -ForegroundColor Green

if (-not $NoBrowser) {
    Start-Process $url | Out-Null
}

try {
    while ($true) {
        if (-not $listener.Pending()) {
            Start-Sleep -Milliseconds 80
            continue
        }
        $client = $listener.AcceptTcpClient()
        try {
            $stream = $client.GetStream()
            $stream.ReadTimeout = 2000
            $reader = [System.IO.StreamReader]::new($stream, [System.Text.Encoding]::ASCII, $false, 1024, $true)
            $requestLine = $reader.ReadLine()
            while ($true) {
                $line = $reader.ReadLine()
                if ($null -eq $line -or $line -eq "") { break }
            }

            $reqPath = "/"
            if ($requestLine -match "^GET\s+([^\s?]+)") {
                $reqPath = $Matches[1]
            }
            if ($reqPath -eq "/" -or $reqPath -eq "") {
                $reqPath = "/index.html"
            }
            $relPath = $reqPath.TrimStart("/") -replace "/", "\"
            $targetPath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot $relPath))
            $rootPrefix = [IO.Path]::GetFullPath($PSScriptRoot)

            if ($reqPath -eq "/favicon.ico" -and -not (Test-Path -LiteralPath $targetPath)) {
                $header = [System.Text.Encoding]::ASCII.GetBytes("HTTP/1.1 204 No Content`r`nConnection: close`r`n`r`n")
                $stream.Write($header, 0, $header.Length)
            } elseif ($targetPath.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $targetPath -PathType Leaf)) {
                $ext = [IO.Path]::GetExtension($targetPath).ToLowerInvariant()
                $mime = switch ($ext) {
                    ".html"        { "text/html; charset=utf-8" }
                    ".js"          { "application/javascript; charset=utf-8" }
                    ".webmanifest" { "application/manifest+json; charset=utf-8" }
                    ".json"        { "application/json; charset=utf-8" }
                    ".png"         { "image/png" }
                    ".svg"         { "image/svg+xml" }
                    default        { "application/octet-stream" }
                }
                $body = [System.IO.File]::ReadAllBytes($targetPath)
                $headerText = "HTTP/1.1 200 OK`r`nContent-Type: $mime`r`nContent-Length: $($body.Length)`r`nCache-Control: no-cache`r`nConnection: close`r`n`r`n"
                $header = [System.Text.Encoding]::ASCII.GetBytes($headerText)
                $stream.Write($header, 0, $header.Length)
                $stream.Write($body, 0, $body.Length)
            } else {
                $header = [System.Text.Encoding]::ASCII.GetBytes("HTTP/1.1 404 Not Found`r`nContent-Length: 0`r`nConnection: close`r`n`r`n")
                $stream.Write($header, 0, $header.Length)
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
