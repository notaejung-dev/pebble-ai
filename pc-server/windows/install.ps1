# Pebble AI 서버 설치 ("설치.bat"을 더블클릭하면 실행됨). 여러 번 실행해도 안전함.
#  1) Node.js 확인   2) 예전 Python 중계 서버 끄기(폴더는 그대로 둠)   3) config.json 만들기·키 가져오기
#  4) 자체 점검      5) claude·agy·Tailscale 확인   6) 자동 시작 등록 + 켜기   7) 폰 접속 주소   8) 시계 앱 파일
# 진행 내용은 install_log.txt에 남는다 (Claude가 이 파일을 읽어 결과를 확인할 수 있음)
. (Join-Path $PSScriptRoot 'common.ps1')
Set-Location $Server
Start-Transcript -Path (Join-Path $Server 'install_log.txt') -Force | Out-Null
$ok = $true
$Relay = Join-Path (Split-Path $Server) 'pebble-relay'
function Ask($q) { (Read-Host "$q (Y/N)") -match '^[Yy]' }
function Say($t, $c = 'Gray') { Write-Host $t -ForegroundColor $c }
$hasWinget = [bool](Get-Command winget -ErrorAction SilentlyContinue)

Say "=== 1. Node.js ===" White
$node = Find-Node
if (-not $node -and $hasWinget -and (Ask 'Node.js가 없습니다. winget으로 설치할까요?')) {
    winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
    Update-PathEnv; $node = Find-Node
}
if (-not $node) { Say "[실패] Node.js가 없어 설치를 멈춥니다." Red; Stop-Transcript | Out-Null; exit 1 }
$ver = (& $node -v)
if ([int]($ver.TrimStart('v').Split('.')[0]) -lt 20) { Say "[주의] Node.js $ver — 20 이상을 권장합니다" Yellow }
Say "[OK] Node.js $ver ($node)" Green

Say "`n=== 2. 예전 Python 중계 서버 끄기 ===" White
$old = Get-ScheduledTask -TaskName 'Pebble 중계 서버' -ErrorAction SilentlyContinue
if ($old) {
    Stop-ScheduledTask -TaskName 'Pebble 중계 서버' -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName 'Pebble 중계 서버' -Confirm:$false
    Say "[OK] 자동 시작 'Pebble 중계 서버' 해제" Green
} else { Say "[OK] 등록된 Python 서버 없음" }
$lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'Pebble 중계 서버.lnk'
if (Test-Path $lnk) { Remove-Item $lnk -Force; Say "[OK] 시작프로그램 바로가기 삭제" Green }
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { ([string]$_.CommandLine).Contains('relay_server.py') } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Say "[OK] 실행 중이던 Python 서버 종료 (PID $($_.ProcessId))" Green }
Stop-PebbleServer   # 이 서버를 다시 설치하는 경우 기존 것 끄기
# 그래도 8787번 포트를 잡고 있는 프로그램이 있으면 알려 주고, 파이썬이면 끔
Start-Sleep -Seconds 1
Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -match '^pythonw?$') {
        Stop-Process -Id $p.Id -Force; Say "[OK] 8787번 포트를 쓰던 $($p.ProcessName) 종료 (PID $($p.Id))" Green
    } elseif ($p) {
        Say "[주의] 8787번 포트를 $($p.ProcessName)(PID $($p.Id))이 쓰고 있습니다 — 서버가 못 켜질 수 있습니다" Yellow
    }
}
if (Test-Path $Relay) { Say "  ($Relay 폴더는 지우지 않았습니다)" }

Say "`n=== 3. 설정 파일 (config.json) ===" White
& $node server.js setup $Relay | Out-Host
if ($LASTEXITCODE -ne 0) { Say "[실패] 설정 파일 만들기" Red; $ok = $false }

Say "`n=== 4. 자체 점검 (가짜 서비스로 서버 기능 확인) ===" White
& $node test\run-tests.js | Out-Host
if ($LASTEXITCODE -ne 0) { Say "[실패] 자체 점검 — 위 내용을 Claude에게 알려 주세요" Red; $ok = $false } else { Say "[OK] 자체 점검 통과" Green }

Say "`n=== 5. 클로드·Hydrogen·Tailscale 프로그램 ===" White
# 클로드 (Claude Code, Pro 구독 로그인)
$claude = Find-Exe 'claude' @("$env:USERPROFILE\.local\bin\claude.exe")
if (-not $claude -and (Ask '클로드 답에 필요한 Claude Code가 없습니다. 설치할까요?')) {
    powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://claude.ai/install.ps1 | iex"
    Update-PathEnv; $claude = Find-Exe 'claude' @("$env:USERPROFILE\.local\bin\claude.exe")
}
if ($claude) {
    & $claude auth status *> $null
    if ($LASTEXITCODE -eq 0) { Say "[OK] Claude Code 로그인됨 ($claude)" Green }
    else {
        Say "[필요] Claude Code 로그인이 안 되어 있습니다" Yellow
        if (Ask '지금 로그인 창을 열까요? (브라우저에서 Pro 계정으로 로그인)') {
            Start-Process -FilePath $claude -ArgumentList 'auth', 'login' -Wait
            & $claude auth status *> $null
            if ($LASTEXITCODE -eq 0) { Say "[OK] Claude Code 로그인됨" Green } else { Say "[필요] 로그인이 아직 안 됐습니다 — 나중에 설치.bat을 다시 실행해 주세요" Yellow }
        }
    }
} else { Say "[없음] Claude Code — 클로드 답이 안 됩니다" Yellow }

# 제미나이 4 Hydrogen (Antigravity CLI, AI Plus 구독 로그인)
$agyPaths = @("$env:LOCALAPPDATA\agy\bin\agy.exe", "$env:LOCALAPPDATA\Programs\Antigravity\bin\agy.exe")
$agy = Find-Exe 'agy' $agyPaths
if (-not $agy -and (Ask 'Hydrogen 답에 필요한 Antigravity CLI(agy)가 없습니다. 설치할까요?')) {
    powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://antigravity.google/cli/install.ps1 | iex"
    Update-PathEnv; $agy = Find-Exe 'agy' $agyPaths
    if ($agy) {
        Say "agy 첫 실행 창을 엽니다. 구글(AI Plus) 계정으로 로그인한 뒤 창을 닫아 주세요." Yellow
        Start-Process -FilePath $agy -Wait
    }
}
if ($agy) { Say "[OK] agy ($agy) — 로그인 여부는 Hydrogen에 처음 물어볼 때 확인됩니다" Green }
else { Say "[없음] agy — 제미나이 4 Hydrogen만 안 되고 나머지는 됩니다" Yellow }

# Tailscale (폰 → PC 연결)
$tsPaths = @("$env:ProgramFiles\Tailscale\tailscale.exe")
$ts = Find-Exe 'tailscale' $tsPaths
if (-not $ts -and $hasWinget -and (Ask '폰 연결에 필요한 Tailscale이 없습니다. 설치할까요?')) {
    winget install -e --id Tailscale.Tailscale --accept-package-agreements --accept-source-agreements
    Update-PathEnv; $ts = Find-Exe 'tailscale' $tsPaths
}

Say "`n=== 6. 자동 시작 등록 + 켜기 ===" White
# 창 없이 서버를 돌리고, 꺼지면 5초 뒤 다시 켜는 실행 파일 (기록이 5MB 넘으면 server.old.log로 넘김)
$serverJs = Join-Path $Server 'server.js'
$logFile = Join-Path $Server 'data\server.log'
$oldLog = Join-Path $Server 'data\server.old.log'
$vbs = @"
' Pebble AI 서버를 창 없이 실행 (설치.bat이 만든 파일)
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
sh.CurrentDirectory = "$Server"
Do
  If fso.FileExists("$logFile") Then
    If fso.GetFile("$logFile").Size > 5000000 Then fso.CopyFile "$logFile", "$oldLog", True : fso.DeleteFile "$logFile"
  End If
  sh.Run "cmd /c """"$node"" ""$serverJs"" >> ""$logFile"" 2>&1""", 0, True
  WScript.Sleep 5000
Loop
"@
New-Item -ItemType Directory -Force -Path (Join-Path $Server 'data') | Out-Null
Set-Content -Path $Launcher -Value $vbs -Encoding Unicode
try {
    $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$Launcher`"" -WorkingDirectory $Server
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force -ErrorAction Stop | Out-Null
    Say "[OK] 윈도우 로그인 때 자동 시작: '$TaskName'" Green
} catch {
    # 작업 스케줄러가 막히면 시작프로그램 폴더 바로가기로 대신
    $s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('Startup')) 'Pebble AI 서버.lnk'))
    $s.TargetPath = 'wscript.exe'; $s.Arguments = "`"$Launcher`""; $s.WorkingDirectory = $Server; $s.Save()
    Say "[OK] 작업 스케줄러 대신 시작프로그램에 등록 ($_)" Yellow
}
Start-PebbleServer
$h = Wait-PebbleHealth
if ($h) { Say "[OK] 서버 응답함 (구글 캘린더 연결: $(if ($h.calendar) {'됨'} else {'안 됨'}))" Green }
else { Say "[실패] 서버가 응답하지 않음 — data\server.log 끝부분을 Claude에게 알려 주세요" Red; $ok = $false }

Say "`n=== 7. 폰 접속 주소 (Tailscale HTTPS) ===" White
if ($ts) {
    $st = $null
    try { $st = & $ts status --json | ConvertFrom-Json } catch {}
    if (-not $st -or $st.BackendState -ne 'Running') {
        Say "Tailscale 로그인이 필요합니다. 브라우저가 열리면 로그인해 주세요 (폰에도 같은 계정으로 Tailscale 설치)." Yellow
        & $ts up | Out-Host
        try { $st = & $ts status --json | ConvertFrom-Json } catch {}
    }
    if ($st -and $st.BackendState -eq 'Running') {
        & $ts serve --bg 8787 | Out-Host
        $dns = ([string]$st.Self.DNSName).TrimEnd('.')
        if ($dns) { & $node server.js set-url "https://$dns" | Out-Host; Say "[OK] 폰 접속 주소: https://$dns" Green }
        & $ts serve status | Out-Host
    } else { Say "[필요] Tailscale 로그인이 안 됐습니다 — 로그인 뒤 설치.bat을 다시 실행해 주세요" Yellow; $ok = $false }
} else { Say "[없음] Tailscale — 폰에서 PC로 연결할 수 없습니다" Yellow; $ok = $false }

Say "`n=== 8. 시계 앱 파일 (.pbw) ===" White
& $node server.js make-pbw | Out-Host
if ($LASTEXITCODE -ne 0) { Say "[보류] 시계 앱 파일은 폰 접속 주소가 생긴 뒤 '앱만들기.bat'으로 만들 수 있습니다" Yellow }

Say "`n=== 결과 ===" White
if ($ok) { Say "설치 완료" Green } else { Say "일부 남은 일이 있습니다 — 위의 [실패]/[필요] 줄을 확인해 주세요" Yellow }
Say "키를 넣거나 바꾼 뒤에는 '다시시작.bat'을 실행하세요. 설정 파일: $(Join-Path $Server 'config.json')"
Stop-Transcript | Out-Null
