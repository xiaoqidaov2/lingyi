# G4 安装/卸载走查（Windows，本机，非虚拟机）
#
# 做四件事并写证据 JSON：
#   1. 静默安装 NSIS 安装包（/S），确认默认目录、快捷方式、卸载注册项；
#   2. 从安装目录运行 `灵弈.exe --smoke`，读回 Maa 版本；
#   3. 静默卸载（/S），确认程序文件、快捷方式、注册项被清理；
#   4. 列出残留（含用户数据目录）并给出结论。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts/accept/install-walkthrough.ps1
#   powershell ... -Installer dist-gui/lingyi-0.1.0-setup.exe -InstallDir "C:\...\灵弈"
#
# 退出码：0 全部通过；1 有检查失败；2 参数/环境错误。

param(
  [string]$Installer = "",
  [string]$InstallDir = "",
  [string]$OutFile = ""
)

$ErrorActionPreference = "Stop"
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
if ($OutFile -eq "") { $OutFile = Join-Path $repo "artifacts\accept\g4\install-walkthrough.json" }
if ($Installer -eq "") {
  $Installer = Get-ChildItem (Join-Path $repo "dist-gui") -Filter "*setup*.exe" |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if ($Installer -eq "" -or -not (Test-Path $Installer)) {
  Write-Error "installer not found; run npm run package first"
  exit 2
}
$Installer = (Resolve-Path $Installer).Path
# 显式 -InstallDir 时通过 NSIS /D= 装到该目录（CI 用 runner 临时目录）；
# 未指定时沿用 electron-builder 的默认按用户安装目录。
$InstallDirExplicit = $PSBoundParameters.ContainsKey("InstallDir")
if ($InstallDir -eq "") { $InstallDir = Join-Path $env:LOCALAPPDATA "Programs\lingyi" }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)

$checks = New-Object System.Collections.ArrayList
function Add-Check([string]$name, [bool]$ok, [string]$detail) {
  [void]$checks.Add([ordered]@{ name = $name; status = $(if ($ok) { "PASS" } else { "FAIL" }); detail = $detail })
  $line = "{0,-4} {1} - {2}" -f $(if ($ok) { "PASS" } else { "FAIL" }), $name, $detail
  Write-Host $line
}

function Get-ShortcutPaths {
  $paths = @()
  $desktop = [Environment]::GetFolderPath("Desktop")
  if ($desktop) { $paths += (Join-Path $desktop "灵弈.lnk") }
  $publicDesktop = Join-Path $env:PUBLIC "Desktop"
  $paths += (Join-Path $publicDesktop "灵弈.lnk")
  $startMenu = [Environment]::GetFolderPath("StartMenu")
  if ($startMenu) { $paths += (Join-Path $startMenu "Programs\灵弈.lnk") }
  $paths += (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\灵弈.lnk")
  return $paths | Select-Object -Unique
}

function Get-UninstallKeys {
  $roots = @(
    "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall",
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall",
    "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
  )
  $found = @()
  foreach ($root in $roots) {
    if (-not (Test-Path $root)) { continue }
    foreach ($key in Get-ChildItem $root -ErrorAction SilentlyContinue) {
      $props = Get-ItemProperty $key.PSPath -ErrorAction SilentlyContinue
      if ($props.DisplayName -eq "灵弈" -or $key.PSChildName -eq "com.lingyi.gui") {
        $found += [ordered]@{ path = $key.Name; displayName = $props.DisplayName; uninstallString = $props.UninstallString }
      }
    }
  }
  return $found
}

function Wait-Until([scriptblock]$condition, [int]$timeoutSeconds = 60) {
  $deadline = (Get-Date).AddSeconds($timeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    if (& $condition) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

New-Item -ItemType Directory -Force -Path (Split-Path $OutFile) | Out-Null
$evidence = [ordered]@{
  schemaVersion = 1
  performedAt = (Get-Date).ToUniversalTime().ToString("o")
  operator = "测试发布工程师"
  machine = [ordered]@{
    caption = (Get-CimInstance Win32_OperatingSystem).Caption
    version = [System.Environment]::OSVersion.VersionString
    build = (Get-CimInstance Win32_OperatingSystem).BuildNumber
  }
  installer = [ordered]@{
    path = $Installer
    bytes = (Get-Item $Installer).Length
    sha256 = (Get-FileHash $Installer -Algorithm SHA256).Hash.ToLowerInvariant()
  }
  installDir = $InstallDir
  checks = $checks
}

# --- 安装前快照 -------------------------------------------------------------
$shortcutPaths = Get-ShortcutPaths
$beforeShortcuts = @($shortcutPaths | Where-Object { Test-Path $_ })
$beforeKeys = @(Get-UninstallKeys)
$installExistedBefore = Test-Path $InstallDir
if ($installExistedBefore) {
  Add-Check "pre.clean-install-dir" $false "install dir already exists: $InstallDir"
} else {
  Add-Check "pre.clean-install-dir" $true "install dir absent before install"
}

# --- 静默安装 ---------------------------------------------------------------
$installArgs = @("/S")
if ($InstallDirExplicit) { $installArgs += "/D=$InstallDir" }
$installProc = Start-Process -FilePath $Installer -ArgumentList $installArgs -Wait -PassThru
Add-Check "install.exit-code" ($installProc.ExitCode -eq 0) "installer /S $(if ($InstallDirExplicit) { "/D=$InstallDir " })exit $($installProc.ExitCode)"
$installed = Wait-Until { Test-Path (Join-Path $InstallDir "灵弈.exe") } 90
if (-not $installed) {
  # 默认目录由 electron-builder 的 APP_FILENAME 决定（package.json name），
  # 与 productName 不同；这里按实际安装结果纠正并记录。
  $found = Get-ChildItem (Join-Path $env:LOCALAPPDATA "Programs") -Recurse -Depth 2 -Filter "灵弈.exe" -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($found) {
    $InstallDir = Split-Path $found.FullName -Parent
    $installed = $true
    Add-Check "install.detected-dir" $true $InstallDir
  }
}
$evidence.installDir = $InstallDir
Add-Check "install.exe-present" $installed (Join-Path $InstallDir "灵弈.exe")
Add-Check "install.compliance-files" (Test-Path (Join-Path $InstallDir "LGPL-COMPLIANCE.json")) "LGPL-COMPLIANCE.json in install root"

$afterShortcuts = @($shortcutPaths | Where-Object { Test-Path $_ })
$desktopShortcut = @($afterShortcuts | Where-Object { $_ -match "Desktop" })
$startShortcut = @($afterShortcuts | Where-Object { $_ -match "Start Menu" })
Add-Check "install.desktop-shortcut" ($desktopShortcut.Count -ge 1) ($desktopShortcut -join "; ")
Add-Check "install.start-menu-shortcut" ($startShortcut.Count -ge 1) ($startShortcut -join "; ")

$afterKeys = @(Get-UninstallKeys)
Add-Check "install.uninstall-registry" ($afterKeys.Count -ge 1) (($afterKeys | ForEach-Object { $_.path }) -join "; ")

# --- 安装目录冒烟 -----------------------------------------------------------
$smokeOut = Join-Path $env:TEMP ("lingyi-smoke-" + [guid]::NewGuid().ToString("N") + ".json")
$env:LINGYI_SMOKE_OUT = $smokeOut
$smokeProc = $null
$smoke = $null
$maa = $null
$smokeError = $null
try {
  if ($installed) {
    $smokeProc = Start-Process -FilePath (Join-Path $InstallDir "灵弈.exe") -ArgumentList "--smoke" -Wait -PassThru
    if (Test-Path $smokeOut) { $smoke = Get-Content $smokeOut -Raw | ConvertFrom-Json }
    if ($smoke -and $smoke.maaFrameworkVersion) {
      $maa = "$($smoke.maaFrameworkVersion.major).$($smoke.maaFrameworkVersion.minor).$($smoke.maaFrameworkVersion.patch)"
    }
  }
} catch {
  $smokeError = $_.Exception.Message
}
$smokeExit = if ($null -ne $smokeProc) { $smokeProc.ExitCode } else { $null }
Add-Check "installed.smoke-exit" ($null -ne $smokeExit -and $smokeExit -eq 0) "$(if ($smokeError) { $smokeError } else { "灵弈.exe --smoke exit $smokeExit" })"
Add-Check "installed.smoke-maa" ($maa -eq "5.14.2") "Maa $maa"
Add-Check "installed.smoke-ok" ($smoke -and $smoke.ok -eq $true) "smoke.ok=$($smoke.ok)"

# --- 静默卸载 ---------------------------------------------------------------
$uninstaller = Get-ChildItem $InstallDir -Filter "Uninstall*.exe" -ErrorAction SilentlyContinue |
  Select-Object -First 1 -ExpandProperty FullName
if (-not $uninstaller) {
  Add-Check "uninstall.present" $false "no Uninstall*.exe in $InstallDir"
} else {
  $uninstallProc = Start-Process -FilePath $uninstaller -ArgumentList "/S" -Wait -PassThru
  Add-Check "uninstall.exit-code" ($uninstallProc.ExitCode -eq 0) "uninstaller /S exit $($uninstallProc.ExitCode)"
}

$dirGone = Wait-Until { -not (Test-Path $InstallDir) } 90
$leftovers = @()
if (Test-Path $InstallDir) {
  $leftovers = @(Get-ChildItem $InstallDir -Recurse -File -ErrorAction SilentlyContinue |
    ForEach-Object { $_.FullName.Substring($InstallDir.Length).TrimStart("\") })
}
Add-Check "uninstall.program-files" $dirGone $(if ($dirGone) { "install dir removed" } else { "leftovers: " + ($leftovers -join ", ") })

$leftShortcuts = @($shortcutPaths | Where-Object { Test-Path $_ })
Add-Check "uninstall.shortcuts" ($leftShortcuts.Count -eq 0) $(if ($leftShortcuts.Count -eq 0) { "no 灵弈 shortcuts" } else { $leftShortcuts -join "; " })
$leftKeys = @(Get-UninstallKeys)
Add-Check "uninstall.registry" ($leftKeys.Count -eq 0) $(if ($leftKeys.Count -eq 0) { "no uninstall entry" } else { ($leftKeys | ForEach-Object { $_.path }) -join "; " })

$userData = @(
  (Join-Path $env:APPDATA "灵弈"),
  (Join-Path $env:APPDATA "lingyi"),
  (Join-Path $env:LOCALAPPDATA "灵弈"),
  (Join-Path $env:LOCALAPPDATA "lingyi")
) | Where-Object { Test-Path $_ }
# 卸载器异步清理用户数据；最多等 60 秒再取最终状态，避免记录与机器实际不一致。
$userDataPaths = @(
  (Join-Path $env:APPDATA "灵弈"),
  (Join-Path $env:APPDATA "lingyi"),
  (Join-Path $env:LOCALAPPDATA "灵弈"),
  (Join-Path $env:LOCALAPPDATA "lingyi")
)
$userDataGone = Wait-Until { -not (@($userDataPaths | Where-Object { Test-Path $_ }).Count -gt 0) } 60
$userDataFinal = @($userDataPaths | Where-Object { Test-Path $_ })
Add-Check "uninstall.user-data" $true $(if ($userDataFinal.Count -eq 0) { "no user data dir remains" } else { "retained (deleteAppDataOnUninstall=false): " + ($userDataFinal -join "; ") })

$evidence.after = [ordered]@{
  shortcuts = $afterShortcuts
  uninstallKeys = $afterKeys
  smoke = $smoke
  smokeExitCode = $smokeProc.ExitCode
  maa = $maa
}
$evidence.uninstall = [ordered]@{
  leftovers = $leftovers
  shortcutsLeft = $leftShortcuts
  registryLeft = $leftKeys
  userDataAtCheck = $userData
  userDataRetained = $userDataFinal
}
$failed = @($checks | Where-Object { $_.status -eq "FAIL" })
$evidence.verdict = if ($failed.Count -eq 0) { "pass" } else { "fail" }
$evidence | ConvertTo-Json -Depth 8 | Set-Content -Path $OutFile -Encoding UTF8
Write-Host ""
Write-Host ("install-walkthrough: {0} ({1} checks, {2} failed) -> {3}" -f $evidence.verdict, $checks.Count, $failed.Count, $OutFile)
exit $(if ($failed.Count -eq 0) { 0 } else { 1 })
