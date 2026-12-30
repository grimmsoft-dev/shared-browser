# Downloads the browser engine (Electron) that LilBrowse runs on, straight from its
# official release page, checks it is the exact file expected, and unpacks it.
# Run by "Start Shared Browser.bat" when the engine is missing or out of date.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$version = '45.8.3'
$sha256 = 'ecd177071a451c969516cc945187ea1c9dcd5c95804c852081e8d36a994c7600'

$dist = Join-Path $PSScriptRoot 'node_modules\electron\dist'
$have = if (Test-Path "$dist\version") { (Get-Content "$dist\version" -Raw).Trim() } else { '' }
if ($have -eq $version) { exit 0 }

$zip = Join-Path $env:TEMP "electron-v$version-win32-x64.zip"
$url = "https://github.com/electron/electron/releases/download/v$version/electron-v$version-win32-x64.zip"
Write-Host "Downloading the browser engine (about 160 MB), one moment..."
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $sha256) {
  Remove-Item $zip -Force
  Write-Host "The download did not match the expected file, so it was not installed."
  exit 1
}
try {
  if (Test-Path $dist) { Remove-Item $dist -Recurse -Force }
} catch {
  Write-Host "Close LilBrowse (Shared Browser) on this computer first, then run this again."
  exit 1
}
New-Item -ItemType Directory -Force -Path $dist | Out-Null
Expand-Archive -Path $zip -DestinationPath $dist -Force
Remove-Item $zip -Force
Write-Host "Engine $version installed."
