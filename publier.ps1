# Publie une nouvelle version de Remux.
# Change le numéro de version, envoie le code sur GitHub avec une étiquette vX.Y.Z :
# GitHub compile et publie l'installateur tout seul (voir .github/workflows/release.yml).
#
#   .\publier.ps1 -Notes "Ce qui change"          -> version x.y.(z+1)
#   .\publier.ps1 -Notes "..." -Bump minor        -> version x.(y+1).0
#   .\publier.ps1 -Notes "..." -Bump major        -> version (x+1).0.0
param(
    [string]$Notes = "Améliorations et corrections",
    [ValidateSet("patch", "minor", "major")][string]$Bump = "patch"
)
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$utf8 = New-Object System.Text.UTF8Encoding $false
$env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
$gh = "C:\Program Files\GitHub CLI\gh.exe"

# 1. Nouveau numéro de version (tauri.conf.json et package.json)
$confPath = Join-Path $root "src-tauri\tauri.conf.json"
$txt = [IO.File]::ReadAllText($confPath)
$v = [version](([regex]'"version": "([^"]+)"').Match($txt).Groups[1].Value)
$new = if ($Bump -eq "major") { "$($v.Major + 1).0.0" } elseif ($Bump -eq "minor") { "$($v.Major).$($v.Minor + 1).0" } else { "$($v.Major).$($v.Minor).$($v.Build + 1)" }
foreach ($f in @("src-tauri\tauri.conf.json", "package.json")) {
    $p = Join-Path $root $f
    $t = [IO.File]::ReadAllText($p)
    $t = ([regex]'"version": "[^"]+"').Replace($t, "`"version`": `"$new`"", 1)
    [IO.File]::WriteAllText($p, $t, $utf8)
}
Write-Host "Version $new" -ForegroundColor Cyan

# 2. Envoi sur GitHub : le code + l'étiquette qui déclenche la compilation
Push-Location $root
try {
    git add -A
    git commit -q -m "Version $new" -m $Notes
    git tag -a "v$new" -m $Notes
    git -c credential.helper= -c "credential.helper=!'$($gh -replace '\\','/')' auth git-credential" push -q origin HEAD --follow-tags
    if ($LASTEXITCODE -ne 0) { throw "Envoi sur GitHub échoué" }
} finally { Pop-Location }

Write-Host "Envoyé. GitHub compile et publie la version $new (environ 10 min)." -ForegroundColor Green
Write-Host "Suivre : & '$gh' run watch --repo dev-webxdev/remux" -ForegroundColor DarkGray
