[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 定義來源與目標路徑
$sourceDir = "C:\myGoogleDrive\EMR_signature_24hr_download"
$targetDir = "C:\Users\USER\Documents\AI_project\EMR_signature\EMR_signature_xlsx"


# 執行 Robocopy
# /MIR: 鏡像來源到目的, 若改用/E, # 複製所有子資料夾（含空資料夾），且不會刪除本地端既有檔案
# /XO : 排除較舊檔案
# /R:1 /W:1 : 遇檔案鎖定重試 1 次，等待 1 秒
# /NP /NDL : 不顯示進度百分比與目錄清單，讓輸出更乾淨
$robocopyArgs = @(
    $sourceDir,
    $targetDir,
    "/E",
    "/XO",
    "/R:1",
    "/W:1",
    "/NP",
    "/NDL"
)

robocopy @robocopyArgs

# Robocopy 的 Exit Code 小於 8 代表成功或正常無變更 (0=無檔案複製, 1=複製成功, 2=有額外檔案被清理, 3=複製成功且有清理)
if ($LASTEXITCODE -lt 8) {
    Write-Host "同步完成 (Exit Code: $LASTEXITCODE)" -ForegroundColor Green
} else {
    Write-Error "同步發生錯誤，Robocopy Exit Code: $LASTEXITCODE"
}
