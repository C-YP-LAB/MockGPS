$ErrorActionPreference = 'Stop'
# 生成示例轨迹 CSV（WGS-84）。时间戳由累计距离 / 目标速度推导，保证数据自洽。

$out = Join-Path $PSScriptRoot '..\examples'
New-Item -ItemType Directory -Force $out | Out-Null

function New-EllipseTrack {
  param($Name, $CenterLat, $CenterLng, $RadiusLat, $RadiusLng, $Points, $SpeedMps, $StartTime)

  $lat = @(); $lng = @()
  for ($i = 0; $i -lt $Points; $i++) {
    $a = 2 * [math]::PI * $i / $Points
    $lat += $CenterLat + $RadiusLat * [math]::Sin($a)
    $lng += $CenterLng + $RadiusLng * [math]::Cos($a)
  }

  $rows = @('lat,lng,time,speed')
  $cum = 0.0
  $mPerDegLat = 111132.0
  $t = $StartTime
  for ($i = 0; $i -lt $Points; $i++) {
    if ($i -gt 0) {
      $dLat = ($lat[$i] - $lat[$i - 1]) * $mPerDegLat
      $dLng = ($lng[$i] - $lng[$i - 1]) * $mPerDegLat * [math]::Cos($CenterLat * [math]::PI / 180)
      $cum += [math]::Sqrt($dLat * $dLat + $dLng * $dLng)
      $t = $StartTime.AddSeconds($cum / $SpeedMps)
    }
    $rows += ('{0:F6},{1:F6},{2},{3}' -f $lat[$i], $lng[$i], $t.ToString('yyyy-MM-dd HH:mm:ss.fff'), $SpeedMps)
  }

  $file = Join-Path $out $Name
  $rows -join "`r`n" | Set-Content -Path $file -Encoding UTF8
  [pscustomobject]@{
    File      = $Name
    Points    = $Points
    DistanceM = [math]::Round($cum, 1)
    DurationS = [math]::Round($cum / $SpeedMps, 1)
  }
}

# 北京：环形 240 点，11.5 m/s（约 41 km/h）
$r1 = New-EllipseTrack -Name 'demo-loop.csv' -CenterLat 39.9087 -CenterLng 116.3975 `
  -RadiusLat 0.030 -RadiusLng 0.039 -Points 240 -SpeedMps 11.5 -StartTime ([datetime]'2026-01-01 08:00:00')
"已生成 $($r1.File)：$($r1.Points) 点，$($r1.DistanceM) m，$($r1.DurationS) s"

# 上海：小环 120 点，5.0 m/s（步行）
$r2 = New-EllipseTrack -Name 'demo-walk.csv' -CenterLat 31.2304 -CenterLng 121.4737 `
  -RadiusLat 0.0025 -RadiusLng 0.0032 -Points 120 -SpeedMps 5.0 -StartTime ([datetime]'2026-02-01 10:00:00')
"已生成 $($r2.File)：$($r2.Points) 点，$($r2.DistanceM) m，$($r2.DurationS) s"

# 上海：纯经纬度、无表头（验证自动探测与回退）
$rows2 = @()
$prevLat = 0.0
$prevLng = 0.0
for ($i = 0; $i -lt 60; $i++) {
  $latv = 31.2304 + 0.004 * [math]::Sin($i / 8.0)
  $lngv = 121.4737 + 0.006 * [math]::Cos($i / 8.0)
  $rows2 += ('{0:F6},{1:F6}' -f $latv, $lngv)
}
$file2 = Join-Path $out 'demo-shanghai-noheader.csv'
$rows2 -join "`r`n" | Set-Content -Path $file2 -Encoding UTF8
"已生成 demo-shanghai-noheader.csv：$($rows2.Count) 点（无表头）"
