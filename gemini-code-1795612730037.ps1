# 1. 設定來源（存放 zip 的資料夾）與目標（集中存放 xlsx 的資料夾）
$ZipSourceDir = "C:\Users\USER\Documents\AI_project\EMR_signature\EMR_signature_24hr_download"
$OutputDir    = "C:\Users\USER\Documents\AI_project\EMR_signature\EMR_signature_xlsx"

# 若目標資料夾不存在則自動建立
if (-not (Test-Path -Path $OutputDir)) {
    New-Item -ItemType Directory -Path $OutputDir | Out-Null
}

# 2. 取得所有 .zip 檔案並逐一處理
Get-ChildItem -Path $ZipSourceDir -Filter "*.zip" | ForEach-Object {
    # 在 Windows Temp 建立獨立暫存資料夾
    $TempExtractDir = Join-Path $env:TEMP ([System.Guid]::NewGuid().ToString())
    
    try {
        # 解壓縮至暫存資料夾
        Expand-Archive -Path $_.FullName -DestinationPath $TempExtractDir -Force
        
        # 遞迴搜尋暫存區內所有的 .xlsx 檔，並直接移動至單一目標資料夾（忽略原本的子資料夾結構）
        Get-ChildItem -Path $TempExtractDir -Filter "*.xlsx" -Recurse | ForEach-Object {
            $DestFile = Join-Path $OutputDir $_.Name
            Move-Item -Path $_.FullName -Destination $DestFile -Force
            Write-Host "已提取: $($_.Name)" -ForegroundColor Green
        }
    }
    catch {
        Write-Warning "處理 $($_.Name) 時發生錯誤: $_"
    }
    finally {
        # 清除暫存資料夾
        if (Test-Path -Path $TempExtractDir) {
            Remove-Item -Path $TempExtractDir -Recurse -Force
        }
    }
}

Write-Host "done !" -ForegroundColor Cyan
