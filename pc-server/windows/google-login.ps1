# 구글 캘린더 연결 ("구글로그인.bat", 처음 한 번)
# 준비: 구글 클라우드 콘솔에서 만든 "데스크톱 앱" OAuth 파일을 이 폴더에 google_client.json 이름으로 저장
. (Join-Path $PSScriptRoot 'common.ps1')
Set-Location $Server
$node = Find-Node
if (-not $node) { Write-Host "Node.js가 없습니다. 설치.bat을 먼저 실행해 주세요." -ForegroundColor Red; exit 1 }
& $node server.js google-login
if ($LASTEXITCODE -eq 0) {
    Write-Host "`n서버를 다시 시작합니다..."
    Stop-PebbleServer; Start-PebbleServer
    $h = Wait-PebbleHealth
    if ($h -and $h.calendar) { Write-Host "구글 캘린더 연결 완료" -ForegroundColor Green }
    else { Write-Host "서버가 캘린더 연결을 아직 확인하지 못했습니다." -ForegroundColor Yellow }
}
