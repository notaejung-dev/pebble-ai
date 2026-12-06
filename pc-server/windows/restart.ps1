# 서버 다시 시작 ("다시시작.bat"). config.json을 고친 뒤나 구글 로그인 뒤에 실행
. (Join-Path $PSScriptRoot 'common.ps1')
Start-Transcript -Path (Join-Path $Server 'restart_log.txt') -Force | Out-Null
Stop-PebbleServer
Start-PebbleServer
$h = Wait-PebbleHealth
if ($h) { Write-Host "서버 실행 중 (구글 캘린더 연결: $(if ($h.calendar) {'됨'} else {'안 됨'}))" -ForegroundColor Green }
else {
    Write-Host "서버가 응답하지 않습니다. 아래 기록 끝부분을 Claude에게 알려 주세요." -ForegroundColor Red
    Get-Content (Join-Path $Server 'data\server.log') -Tail 15 -Encoding UTF8 -ErrorAction SilentlyContinue
}
Stop-Transcript | Out-Null
