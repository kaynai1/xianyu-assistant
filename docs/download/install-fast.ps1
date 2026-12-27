$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
$Version = '1.1.19'
$FileName = "xianyu-assistant-setup-$Version.exe"
$Total = 339114224
$ChunkSize = 12582912
$Sha = 'd462b5087ce4b7776ce1ebbcb7c85121d929d035fbbf1578211b7f5712db4b29'
$Count = [int][math]::Ceiling($Total / $ChunkSize)
$Dir = Join-Path $env:USERPROFILE "Downloads\xianyu-setup-$Version"
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$Mirrors = @(
  "https://gcore.jsdelivr.net/gh/kaynai1/xianyu-assistant@dl/installer-$Version",
  "https://jsdelivr.b-cdn.net/gh/kaynai1/xianyu-assistant@dl/installer-$Version",
  "https://gh-proxy.com/https://raw.githubusercontent.com/kaynai1/xianyu-assistant/dl/installer-$Version",
  "https://ghproxy.net/https://raw.githubusercontent.com/kaynai1/xianyu-assistant/dl/installer-$Version"
)
Write-Host ""
Write-Host "咸鱼助手 v$Version 高速下载器" -ForegroundColor Cyan
Write-Host "安装包共 $([math]::Round($Total/1MB,1)) MB，拆成 $Count 段，最多 8 段同时从 jsDelivr 国内节点下载，失败自动切换到备用线路。" -ForegroundColor Gray
Write-Host "下载目录：$Dir" -ForegroundColor Gray
Write-Host ""

$worker = {
  param($i, $Dir, $Mirrors, $Count, $Total, $ChunkSize)
  $name = ('chunk-{0:D2}.bin' -f $i)
  $out = Join-Path $Dir $name
  $expected = if ($i -eq ($Count - 1)) { $Total - ($ChunkSize * ($Count - 1)) } else { $ChunkSize }
  if ((Test-Path -LiteralPath $out) -and ((Get-Item -LiteralPath $out).Length -eq $expected)) { return $true }
  foreach ($round in 1..3) {
    foreach ($m in $Mirrors) {
      try {
        if (Test-Path -LiteralPath $out) { Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue }
        & curl.exe -fsSL --retry 1 --connect-timeout 12 -m 240 -o $out "$m/$name" 2>$null
        if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $out) -and ((Get-Item -LiteralPath $out).Length -eq $expected)) { return $true }
      } catch { }
    }
  }
  return $false
}

$jobs = @()
$next = 0
$done = 0
$failed = @()
while ($next -lt $Count -or $jobs.Count -gt 0) {
  while ($next -lt $Count -and $jobs.Count -lt 8) {
    $i = $next; $next++
    $jobs += Start-Job -ScriptBlock $worker -ArgumentList $i, $Dir, $Mirrors, $Count, $Total, $ChunkSize
  }
  $finished = $jobs | Wait-Job -Any
  foreach ($j in @($finished)) {
    $ok = $false
    try { $ok = [bool](Receive-Job -Job $j -ErrorAction SilentlyContinue) } catch { $ok = $false }
    if (-not $ok) { $failed += $j.Name }
    Remove-Job -Job $j -Force -ErrorAction SilentlyContinue
    $jobs = @($jobs | Where-Object { $_.Id -ne $j.Id })
    $done++
    Write-Host ("  进度：{0}/{1} 段完成" -f $done, $Count) -ForegroundColor DarkGray
  }
}
if ($failed.Count -gt 0) {
  Write-Host "有 $($failed.Count) 段下载失败，请检查网络后重新运行本脚本（已下载的段落会自动跳过）。" -ForegroundColor Red
  exit 1
}

Write-Host "正在合并并校验安装包…" -ForegroundColor Cyan
$target = Join-Path $Dir $FileName
if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Force }
$outStream = [IO.File]::Open($target, 'Create', 'Write')
try {
  for ($i = 0; $i -lt $Count; $i++) {
    $part = Join-Path $Dir ('chunk-{0:D2}.bin' -f $i)
    $in = [IO.File]::OpenRead($part)
    try { $in.CopyTo($outStream) } finally { $in.Close() }
  }
} finally { $outStream.Close() }
$hash = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLower()
if ($hash -ne $Sha) {
  Write-Host "安装包校验失败（SHA-256 不一致），已删除损坏文件，请重新运行。" -ForegroundColor Red
  Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
  exit 1
}
for ($i = 0; $i -lt $Count; $i++) { Remove-Item -LiteralPath (Join-Path $Dir ('chunk-{0:D2}.bin' -f $i)) -Force -ErrorAction SilentlyContinue }
Write-Host "下载完成并通过校验，正在启动安装程序…" -ForegroundColor Green
Start-Process -FilePath $target
Write-Host "安装程序已打开，按提示完成安装即可。" -ForegroundColor Green
