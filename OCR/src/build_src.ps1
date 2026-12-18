param(
    [string]$OutExe = ""
)
$ErrorActionPreference = "Stop"
$SrcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root = Split-Path -Parent $SrcDir
if (-not $OutExe) { $OutExe = Join-Path $Root "OrbitOCR.exe" }

# Find a MinGW-w64 toolchain (g++ + windres). Override with $env:TPV_GXX / g++ on PATH.
$Gxx = if ($env:TPV_GXX -and (Test-Path $env:TPV_GXX)) { $env:TPV_GXX } else { (Get-Command g++.exe -ErrorAction SilentlyContinue).Source }
$Windres = (Get-Command windres.exe -ErrorAction SilentlyContinue).Source
if (-not $Gxx) { throw "g++.exe not found: install MSYS2 MinGW-w64 or set TPV_GXX" }
if (-not $Windres) { throw "windres.exe not found (MinGW-w64 bin)" }

$Tmp = Join-Path $env:TEMP ("orbitocr_build_" + [guid]::NewGuid().ToString("N").Substring(0,8))
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null
try {
    $Rc = Join-Path $Tmp "manifest.rc"
    $Manifest = Join-Path $SrcDir "orbit_ocr.manifest"
    # Win32 resource ID 1, type 24 (RT_MANIFEST) -> Per-Monitor-V2 DPI awareness.
    [IO.File]::WriteAllText($Rc, ('1 RT_MANIFEST "' + ($Manifest -replace '\\','/') + '"' + [Environment]::NewLine), [Text.Encoding]::ASCII)
    $ResObj = Join-Path $Tmp "manifest_res.o"
    & $Windres -i $Rc -O coff -o $ResObj
    if ($LASTEXITCODE -ne 0) { throw "windres failed ($LASTEXITCODE)" }

    $Common = @("-std=c++20","-O2","-mavx2","-mfma","-fno-rtti","-w","-I",$SrcDir)
    $Link = @("-static","-static-libgcc","-static-libstdc++","-pthread","-lwindowscodecs","-lole32","-loleaut32","-luuid","-ldxgi","-ldwmapi","-lgdi32","-luser32","-lshell32","-lshlwapi","-lbcrypt")
    & $Gxx @Common (Join-Path $SrcDir "orbit_ocr.cpp") $ResObj "-o" $OutExe @Link
    if ($LASTEXITCODE -ne 0) { throw "g++ failed ($LASTEXITCODE)" }
    $item = Get-Item $OutExe
    Write-Host ("[built] {0} ({1:N0} bytes) SHA256 {2}" -f $item.FullName, $item.Length, (Get-FileHash $OutExe -Algorithm SHA256).Hash)
} finally {
    Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue
}
