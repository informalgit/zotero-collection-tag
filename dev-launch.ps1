<#
.SYNOPSIS
Launch an isolated Zotero test window loading Collection Tag directly from source (no .xpi install needed).
Does not touch your main Zotero profile or library.

.PARAMETER Reset
Delete and recreate the isolated .dev-profile directory before launching.

.PARAMETER ZoteroExe
Optional explicit path to zotero.exe (also supports $env:ZOTERO_EXE).
#>
param(
    [switch]$Reset,
    [switch]$Wait,
    [string]$ZoteroExe = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = $PSScriptRoot
$DevRoot = Join-Path $RepoRoot ".dev-profile"
$ProfileDir = Join-Path $DevRoot "profile"
$DataDir = Join-Path $DevRoot "data"
$ExtensionsDir = Join-Path $ProfileDir "extensions"

function Resolve-ZoteroExe {
    param([string]$Override)
    if ($Override -and (Test-Path $Override)) { return (Resolve-Path $Override).Path }
    if ($env:ZOTERO_EXE -and (Test-Path $env:ZOTERO_EXE)) { return (Resolve-Path $env:ZOTERO_EXE).Path }
    $cmd = Get-Command zotero -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    $candidates = @(
        (Join-Path $env:ProgramFiles "Zotero\zotero.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "Zotero\zotero.exe"),
        (Join-Path $env:LOCALAPPDATA "Zotero\zotero.exe")
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) { return $c }
    }
    throw "未找到 zotero.exe，请通过 -ZoteroExe 参数或 ZOTERO_EXE 环境变量指定路径。"
}

$exe = Resolve-ZoteroExe -Override $ZoteroExe
$manifest = Get-Content (Join-Path $RepoRoot "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$addonId = $manifest.applications.zotero.id
if (-not $addonId) { throw "manifest.json 缺少 applications.zotero.id" }

if ($Reset -and (Test-Path $DevRoot)) {
    Remove-Item -LiteralPath $DevRoot -Recurse -Force
}

New-Item -ItemType Directory -Path $ExtensionsDir -Force | Out-Null
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

# Write UTF-8 without BOM proxy pointer so Zotero loads the plugin straight from this repo directory.
$proxyPath = Join-Path $ExtensionsDir $addonId
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($proxyPath, ($RepoRoot.TrimEnd('\') + '\'), $utf8NoBom)

# Isolate data directory & disable XUL/script cache so edits take effect immediately.
$dataDirJs = $DataDir.Replace('\', '\\')
$userJs = @"
user_pref("extensions.autoDisableScopes", 0);
user_pref("extensions.enabledScopes", 15);
user_pref("extensions.zotero.useDataDir", true);
user_pref("extensions.zotero.dataDir", "$dataDirJs");
user_pref("extensions.zotero.firstRun2", false);
user_pref("extensions.zotero.sync.autoSync", false);
user_pref("extensions.zotero.debug.log", true);
user_pref("nglayout.debug.disable_xul_cache", true);
user_pref("nglayout.debug.disable_xul_fastload", true);
"@
[System.IO.File]::WriteAllText((Join-Path $ProfileDir "user.js"), $userJs, $utf8NoBom)

Write-Host "Starting isolated Zotero test window..."
Write-Host "  Zotero  : $exe"
Write-Host "  Profile : $ProfileDir"
Write-Host "  DataDir : $DataDir"
Write-Host "  Plugin  : $RepoRoot -> $addonId"

$proc = Start-Process -FilePath $exe -ArgumentList @(
    "-no-remote",
    "-profile", $ProfileDir,
    "-purgecaches"
) -PassThru
if ($Wait -and $proc) {
    $proc.WaitForExit()
}
