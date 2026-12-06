# 시계 앱 파일 만들기 ("앱만들기.bat"): 내 PC 주소·비밀번호를 넣은 pebble-ai.pbw, pebble-todo.pbw
. (Join-Path $PSScriptRoot 'common.ps1')
Set-Location $Server
$node = Find-Node
if (-not $node) { Write-Host "Node.js가 없습니다. 설치.bat을 먼저 실행해 주세요." -ForegroundColor Red; exit 1 }
& $node server.js make-pbw
if ($LASTEXITCODE -eq 0) {
    Write-Host "`n폰에서 구글 드라이브의 'Pebble 앱 설치파일' 폴더(또는 이 PC의 앱파일 폴더)에 있는 .pbw를 열어 Pebble 앱으로 설치하세요." -ForegroundColor Green
    Write-Host "이 파일에는 PC 비밀번호가 들어 있으니 다른 사람에게 보내지 마세요." -ForegroundColor Yellow
    Start-Process explorer.exe (Join-Path $Server '앱파일')
}
