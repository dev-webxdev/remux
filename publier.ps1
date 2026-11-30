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

# 0. Vérifications : sur main, à jour avec GitHub
Push-Location $root
try {
    $branch = (git rev-parse --abbrev-ref HEAD).Trim()
    if ($branch -ne "main") { throw "Publie depuis la branche main (branche actuelle : $branch)." }
    git -c credential.helper= -c "credential.helper=!'$($gh -replace '\\','/')' auth git-credential" fetch -q origin main
    if ((git rev-list --count HEAD..origin/main).Trim() -ne "0") { throw "GitHub a des changements que tu n'as pas : récupère-les d'abord (git pull)." }
} finally { Pop-Location }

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
    if (git tag -l "v$new") { throw "L'étiquette v$new existe déjà." }
    git add -A
    git commit -q -m "Version $new" -m $Notes
    if ($LASTEXITCODE -ne 0) { throw "Enregistrement (commit) échoué" }
    git tag -a "v$new" -m $Notes
    if ($LASTEXITCODE -ne 0) { throw "Étiquette v$new impossible" }
    git -c credential.helper= -c "credential.helper=!'$($gh -replace '\\','/')' auth git-credential" push -q origin HEAD --follow-tags
    if ($LASTEXITCODE -ne 0) { throw "Envoi sur GitHub échoué" }
} finally { Pop-Location }

Write-Host "Envoyé. GitHub compile et publie la version $new (environ 10 min)." -ForegroundColor Green
Write-Host "Suivre : & '$gh' run watch --repo dev-webxdev/remux" -ForegroundColor DarkGray
