# 按功能模块打包（Windows）。
#
#   .\scripts\pack.ps1                        # 全量，release，出 dist\platform-full\ + zip
#   .\scripts\pack.ps1 light                  # 只打飞书灯控
#   .\scripts\pack.ps1 light,blessing         # 打两个模块
#   .\scripts\pack.ps1 light -Single          # 单个 exe：前端编进二进制，不需要 frontend 目录
#   .\scripts\pack.ps1 light -Debug           # 调试构建，不打 zip
#
# 产物：dist\platform-<模块或 full>\platform.exe (+ frontend\)
#       dist\platform-<模块>-windows-<arch>.zip
#
# 可用模块名（也等于 Cargo feature 名）：
#   light      飞书灯控
#   liman      理文提单（LM 账号登录 + 自带 MCP 服务）
#   liman_alarm 理文告警灯
#   lmbus      理文 LMBUS 系统
#   pdf        PDF 批注（仿 WPS 划词高亮 + 引线批注）
#   blessing   祝福卡片
#   audit_app  应用审计
#   file_view  文件查看
#   ai_usage   AI 用量
#   logs       日志检索
#   stubs      占位卡片（数据报表/权限管理/消息通知/接口调试）

# 注意：这里刻意不用 [Parameter(...)] 之类参数特性。
# 一旦用了，PowerShell 会把脚本当成"高级脚本"，自动继承通用参数 -Debug / -Verbose 等，
# 再声明 [switch]$Debug 就会报 “A parameter with the name 'Debug' was defined multiple times”。
# 简单脚本模式按声明顺序绑定位置参数，`pack.ps1 light -Single` 照样可用。
param(
    [string]$Modules = "all",
    [switch]$Debug,
    [switch]$Single,
    [switch]$NoZip
)

$ErrorActionPreference = "Stop"

# 切到项目根目录（脚本在 scripts\ 下）
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$AllModules = @("light", "liman", "liman_alarm", "lmbus", "pdf", "blessing", "audit_app", "file_view", "ai_usage", "logs", "stubs")
$Zh = @{
    "light"       = "飞书灯控"
    "liman"       = "理文提单"
    "liman_alarm" = "理文告警灯"
    "lmbus"       = "理文 LMBUS 系统"
    "pdf"         = "PDF 批注"
    "blessing"  = "祝福卡片"
    "audit_app" = "应用审计"
    "file_view" = "文件查看"
    "ai_usage"  = "AI 用量"
    "logs"      = "日志检索"
    "stubs"     = "占位卡片"
}

# ---- 解析模块清单 ----
if ([string]::IsNullOrWhiteSpace($Modules) -or $Modules -eq "all" -or $Modules -eq "full") {
    $Mods = $AllModules
    $Suffix = "full"
    $Features = "all-modules"
}
else {
    $Mods = @($Modules -split "," | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne "" })
    foreach ($m in $Mods) {
        if ($AllModules -notcontains $m) {
            Write-Host "未知模块：$m"
            Write-Host "   可选：$($AllModules -join ', ')"
            exit 1
        }
    }
    $Suffix = $Mods -join "-"
    $Features = $Mods -join ","
}

if ($Single) { $Features = "$Features,embed-frontend" }

$ModeName = if ($Debug) { "debug" } else { "release" }
Write-Host "==> 模块：$(($Mods | ForEach-Object { "$_($($Zh[$_]))" }) -join ' ')"
Write-Host "==> 构建：$ModeName，features = $Features"

# ---- 构建 ----
$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if (Test-Path $cargoBin) { $env:PATH = "$cargoBin;$env:PATH" }

# 自动定位 MSVC 链接器：VS Build Tools 不会把自己加进全局 PATH，rustc 有时也找不到，
# 这里显式把 link.exe 所在目录塞进 PATH 并告诉 cargo，免得报 link.exe not found。
function Resolve-MsvcBin {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
    if (-not (Test-Path $vswhere)) { return $null }
    $vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
    if (-not $vs) { return $null }
    $tools = Get-ChildItem (Join-Path $vs "VC\Tools\MSVC") -Directory -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending | Select-Object -First 1
    if (-not $tools) { return $null }
    $bin = Join-Path $tools.FullName "bin\Hostx64\x64"
    if (Test-Path (Join-Path $bin "link.exe")) { return $bin }
    return $null
}

$msvcBin = Resolve-MsvcBin
if ($msvcBin) {
    if (-not ($env:PATH -split ";" -contains $msvcBin)) { $env:PATH = "$msvcBin;$env:PATH" }
    $env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = Join-Path $msvcBin "link.exe"
    Write-Host "==> MSVC 链接器：$msvcBin"
}
else {
    Write-Host "==> 未找到 MSVC C++ 工具；若下面报 link.exe not found，请安装 VS Build Tools 并勾选「使用 C++ 的桌面开发」"
}

$cargoArgs = @("build")
if (-not $Debug) { $cargoArgs += "--release" }
$cargoArgs += @("--no-default-features", "--features", $Features)

& cargo @cargoArgs
if ($LASTEXITCODE -ne 0) {
    Write-Host "构建失败，退出码 $LASTEXITCODE"
    exit $LASTEXITCODE
}

$Bin = if ($Debug) { "target\debug\platform.exe" } else { "target\release\platform.exe" }
if (-not (Test-Path $Bin)) {
    Write-Host "没找到产物：$Bin"
    exit 1
}

# ---- 组装目录 ----
$Arch = switch ($env:PROCESSOR_ARCHITECTURE) {
    "AMD64" { "x64" }
    "ARM64" { "arm64" }
    default { $env:PROCESSOR_ARCHITECTURE.ToLower() }
}
$Plat = "windows-$Arch"
$OutName = "platform-$Suffix"
$Out = Join-Path $Root "dist\$OutName"

Write-Host "==> 组装 $Out"
if (Test-Path $Out) { Remove-Item $Out -Recurse -Force }
New-Item -ItemType Directory -Path $Out -Force | Out-Null
Copy-Item $Bin (Join-Path $Out "platform.exe") -Force

if (-not $Single) {
    # 前端整目录带上：js 之间互相引用，缺文件会 404；模块是否可见由后端 /api/modules 决定
    Copy-Item (Join-Path $Root "frontend") (Join-Path $Out "frontend") -Recurse -Force
}

$lines = @()
$lines += "飞鹰服务管理端 —— 模块打包（Windows）"
$lines += "======================================================================"
if ($Single) {
    $lines += "用法：解压，双击 platform.exe，浏览器自动打开界面。就一个文件，没有别的要管。"
} else {
    $lines += "用法：先把整个压缩包【完整解压】到一个普通文件夹，再双击 platform.exe。"
    $lines += "      不要在压缩软件里直接双击 exe —— 那样界面文件夹不会跟过去，"
    $lines += "      浏览器只会看到「找不到此 127.0.0.1 页 / HTTP ERROR 404」。"
}
$lines += "======================================================================"
$lines += ""
$lines += "包含模块："
foreach ($m in $Mods) { $lines += "  - $m  $($Zh[$m])" }
$lines += ""
$lines += "启动："
$lines += "  platform.exe                # 默认 8899 端口，自动打开浏览器"
$lines += "  set PLATFORM_PORT=9000 && platform.exe"
$lines += ""
if ($Single) {
    $lines += "前端已编进 exe，可单独拷走 platform.exe 使用。"
    $lines += "数据写在 exe 同目录的 .platform_data\\，请放在有写权限的目录（不要放 C:\\Program Files）。"
}
else {
    $lines += "platform.exe 必须和 frontend\\ 目录放在一起。"
    $lines += "数据写在 exe 同目录的 .platform_data\\，请放在有写权限的目录（不要放 C:\\Program Files）。"
}
$lines += ""
$lines += "端口被占用时（比如之前启动的还没退出）：程序不会自己动手，会列出占用进程让你选"
$lines += "  [1] 结束它并接管 8899   [2] 改用下一个空闲端口   [3] 退出（30 秒不选自动退出）"
$lines += ""
$lines += "未包含的模块在界面上不会出现，对应接口返回 404。"
$readme = Join-Path $Out "README.txt"
[System.IO.File]::WriteAllText($readme, ($lines -join "`r`n"), (New-Object System.Text.UTF8Encoding($true)))

# ---- 打 zip ----
if (-not $Debug -and -not $NoZip) {
    $Zip = Join-Path $Root "dist\$OutName-$Plat.zip"
    if (Test-Path $Zip) { Remove-Item $Zip -Force }
    Write-Host "==> 打 zip：$Zip"
    # 压目录内容而不是目录本身：解压出来直接就是 platform.exe，不再多一层文件夹
    Compress-Archive -Path (Join-Path $Out "*") -DestinationPath $Zip -Force
}

Write-Host ""
Write-Host "完成：$Out"
Write-Host "   启动：$Out\platform.exe"
if (-not $Debug -and -not $NoZip) { Write-Host "   压缩包：dist\$OutName-$Plat.zip" }
