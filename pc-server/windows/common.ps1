# 설치·다시시작·구글로그인·앱만들기 스크립트가 함께 쓰는 도우미 함수
$Server = Split-Path -Parent $PSScriptRoot          # pebble-server 폴더 (server.js 있는 곳)
$TaskName = 'Pebble AI 서버'                          # 윈도우 작업 스케줄러에 등록하는 이름
$Launcher = Join-Path $Server 'data\run-hidden.vbs'  # 창 없이 서버를 돌리는 실행 파일
[Console]::OutputEncoding = [Text.Encoding]::UTF8

# PATH를 새로 읽음 (방금 설치한 프로그램이 이 창에서도 보이게)
function Update-PathEnv {
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

# 프로그램 찾기: PATH → 흔한 설치 위치
function Find-Exe($name, $extra) {
    $c = Get-Command $name -ErrorAction SilentlyContinue | Where-Object { $_.CommandType -eq 'Application' } | Select-Object -First 1
    if ($c) { return $c.Source }
    foreach ($p in $extra) { if ($p -and (Test-Path $p)) { return $p } }
    return $null
}

function Find-Node {
    Find-Exe 'node' @("$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")
}

# 돌고 있는 Node 서버(와 창 없는 실행기) 끄기
function Stop-PebbleServer {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $cl = [string]$_.CommandLine
                       ($_.Name -eq 'wscript.exe' -and $cl.Contains('run-hidden.vbs')) -or
                       ($_.Name -eq 'node.exe' -and $cl.TrimEnd().EndsWith((Join-Path $Server 'server.js') + '"')) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 1
}

# 서버 켜기: 작업 스케줄러에 있으면 그걸로, 없으면 실행기를 바로 실행
function Start-PebbleServer {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Start-ScheduledTask -TaskName $TaskName }
    elseif (Test-Path $Launcher) { Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$Launcher`"" -WorkingDirectory $Server }
}

# 서버가 응답할 때까지 최대 15초 기다림
function Wait-PebbleHealth {
    for ($i = 0; $i -lt 15; $i++) {
        try { return Invoke-RestMethod 'http://127.0.0.1:8787/health' -TimeoutSec 2 } catch { Start-Sleep -Seconds 1 }
    }
    return $null
}
