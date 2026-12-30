# 一键启动 Metro 开发服务（自动识别 iPhone/Android 手机热点或局域网 IP）
# 用法：在 PowerShell 中运行 `.\mobile\scripts\dev-lan.ps1`
$ErrorActionPreference = "Stop"

$candidates = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object {
    $_.IPAddress -notlike "127.*" -and
    $_.IPAddress -notlike "169.254.*" -and
    $_.InterfaceAlias -notmatch "vEthernet|WSL|Docker|Loopback|Tailscale" -and
    $_.PrefixOrigin -ne "WellKnown"
  }

# 优先匹配 iPhone 热点 (172.20.10.x) 与常见 Android 热点 (192.168.x.x)
$picked = ($candidates | Where-Object { $_.IPAddress -like "172.20.10.*" } | Select-Object -First 1)
if (-not $picked) {
  $picked = ($candidates | Where-Object { $_.InterfaceAlias -match "Wi-Fi|WLAN|无线" } | Select-Object -First 1)
}
if (-not $picked) {
  $picked = ($candidates | Select-Object -First 1)
}

if (-not $picked) {
  Write-Error "未检测到可用的局域网或手机热点 IPv4 地址，请确认电脑已连上手机热点或 Wi-Fi。"
}

$ip = $picked.IPAddress
Write-Host "已选中网卡: $($picked.InterfaceAlias) ($ip)" -ForegroundColor Cyan
Write-Host "手机端 Dev Client 输入地址或扫码: http://${ip}:8081" -ForegroundColor Green
Write-Host "（若手机连不上，请在 Windows 防火墙允许 Node.js 访问专用/公用网络 8081 端口）" -ForegroundColor Yellow

$env:REACT_NATIVE_PACKAGER_HOSTNAME = $ip
Set-Location (Join-Path $PSScriptRoot "..")
npm run build:assets
npx expo start --dev-client --lan --scheme eidolon-sc
