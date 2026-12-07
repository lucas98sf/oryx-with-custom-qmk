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

            if ($requestLine -match "^GET\s+/favicon\.ico") {
                $header = [System.Text.Encoding]::ASCII.GetBytes("HTTP/1.1 204 No Content`r`nConnection: close`r`n`r`n")
                $stream.Write($header, 0, $header.Length)
            } else {
                $body = [System.IO.File]::ReadAllBytes($htmlPath)
                $headerText = "HTTP/1.1 200 OK`r`nContent-Type: text/html; charset=utf-8`r`nContent-Length: $($body.Length)`r`nCache-Control: no-cache`r`nConnection: close`r`n`r`n"
                $header = [System.Text.Encoding]::ASCII.GetBytes($headerText)
                $stream.Write($header, 0, $header.Length)
                $stream.Write($body, 0, $body.Length)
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
