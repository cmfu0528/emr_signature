# 小兒部 24 小時內電子病歷簽章率 BI

自動解密並彙整 `EMR_signature_xlsx/` 內每日派送的加密 Excel 報表，擷取**小兒部**（生醫院區／新竹院區）之月累計與日簽章率資料，並產出可直接於本機或 GitHub Pages 檢視的**純靜態互動式 BI 網頁**。

## 專案結構

```text
EMR_signature/
├── build_bi.py            # Python 主程式（解密、擷取小兒部資料、產出 JSON / CSV / BI 資料）
├── requirements.txt       # Python 相依套件
├── .env.example           # 密碼設定範例檔
├── .gitignore             # 已排除 *.env、原始加密 Excel、暫存與快取檔
├── docs/                  # 靜態互動式 BI 網頁（可直接對應 GitHub Pages 的 /docs 目錄）
│   ├── index.html         # BI 儀表板主頁（本機雙擊即可開啟）
│   ├── styles.css         # 樣式表
│   ├── app.js             # 互動篩選、圖表與 CSV 匯出邏輯
│   └── data/
│       ├── emr_data.js    # BI 網頁資料（支援 file:// 直接開啟）
│       └── emr_data.json  # 同結構純 JSON 資料
└── output/                # Python 整理輸出的報表檔案
    ├── emr_peds_by_date.json  # 依參考日期階層整理的完整 JSON
    ├── monthly_dept.csv       # 科部月累計簽章率
    ├── monthly_personal.csv   # 個人月累計簽章率
    ├── daily_dept.csv         # 科部日簽章率
    └── daily_personal.csv     # 個人日簽章率
```

## 快速開始

### 1. 安裝相依套件
```bash
pip install -r requirements.txt
```

### 2. 設定 Excel 解密密碼
複製 `.env.example` 為 `.env` 或 `EMR_signature.env`，並填入報表開啟密碼（此檔已加入 `.gitignore`，不會被提交至 GitHub）：
```env
EXCEL_PASSWORD=您的報表密碼
```

### 3. 執行資料整理與更新 BI
將每日下載解壓縮後的 `.xlsx` 檔案放入 `EMR_signature_xlsx/`，執行：
```bash
python build_bi.py
```
- 程式內建多核心平行解析與本地快取（`cache/parsed_cache.json`），首次全量解析後，後續新增報表可秒速增量更新。
- 若需強制全部重新解析，可執行：`python build_bi.py --no-cache`

### 4. 開啟 BI 網頁
- **本機檢視**：直接雙擊開啟 `docs/index.html`（不需啟動後端伺服器）。
- **推送至 GitHub Pages**：
  1. 將專案推送至 GitHub Repository（**提醒：因資料包含主治醫師姓名，建議使用 Private Repo 或評估去識別化需求**）。
  2. 至 GitHub Repository 的 **Settings → Pages → Build and deployment**，選擇 `Deploy from a branch`，Branch 選 `main`、資料夾選 `/docs` 並儲存即可。

## BI 儀表板功能

1. **科部月累計簽章率**：支援生醫／新竹院區、月份快選、日期區間與「僅看各月最新快照」篩選，提供趨勢折線圖、各月最終累計對比圖與明細表。
2. **個人月累計簽章率**：支援參考日期選擇（標記各月底可用日）、院區、簽章率門檻（未達 100%／98%／95%／90%）與姓名／員編搜尋；點擊任一醫師即可連動查看該醫師跨日歷史月累計趨勢。
3. **科部日簽章率**：累積全部報表之單日簽章率，支援院區與日期區間篩選，含每日簽章率走勢圖與每日未完成筆數堆疊柱狀圖。
4. **個人日簽章率**：支援「**單日檢視**」與「**日期區間彙總**」雙模式，並可點擊任一醫師追蹤其逐日簽章表現。
5. 四個分頁皆支援表頭點擊排序與「匯出篩選後 CSV」。
