# Builds fixtures/speech/<name>.mp4 from a text script using the built-in Windows speech synthesizer (System.Speech)
# and an FFmpeg test pattern. Output is generated locally from original text, so it is free of third-party rights.
# The text file is the exact reference transcript used to measure word error rate.
# Usage: powershell -File scripts/make-speech-fixture.ps1 -Name three-habits
param([string]$Name = "three-habits", [int]$Rate = 0)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$text = Get-Content -Raw -Encoding UTF8 (Join-Path $root "fixtures/speech/$Name.txt")
$outDir = Join-Path $root ".data/fixtures"
New-Item -ItemType Directory -Force $outDir | Out-Null
$wav = Join-Path $outDir "$Name.wav"
$mp4 = Join-Path $outDir "$Name.mp4"

Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.Rate = $Rate
$s.SetOutputToWaveFile($wav)
$s.Speak($text)
$s.Dispose()
$voice = (New-Object System.Speech.Synthesis.SpeechSynthesizer).Voice.Name

$ffmpeg = $env:FFMPEG_PATH
if (-not $ffmpeg) {
  $line = Get-Content (Join-Path $root ".env") | Where-Object { $_ -like "FFMPEG_PATH=*" } | Select-Object -First 1
  $ffmpeg = if ($line) { $line.Substring(12) } else { "ffmpeg" }
}
& $ffmpeg -v error -y -f lavfi -i "testsrc2=size=1280x720:rate=30" -i $wav -shortest -c:v libx264 -preset veryfast -pix_fmt yuv420p -c:a aac -b:a 128k -movflags +faststart $mp4
if ($LASTEXITCODE -ne 0) { throw "ffmpeg failed" }
$hash = (Get-FileHash -Algorithm SHA256 $mp4).Hash.ToLower()
Write-Output "fixture=$mp4 voice=$voice sha256=$hash"
