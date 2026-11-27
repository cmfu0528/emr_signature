#!/usr/bin/env python3
"""
小兒部 24 小時內電子病歷簽章完成率 ETL 與靜態 BI 資料建置腳本

功能：
1. 讀取 EMR_signature_xlsx/ 下所有加密 Excel 報表（自動跳過 ~$ 暫存檔，並容錯紀錄損毀檔）
2. 透過環境變數 EXCEL_PASSWORD 或 .env / EMR_signature.env 在記憶體中即時解密（不寫出明文暫存檔）
3. 自動擷取每份報表的「參考日期」，篩選小兒部資料，排除兩張「當月累計明細」工作表
4. 整理輸出：
   - 結構化階層 JSON（依參考日期組織，對應需求格式）：output/emr_peds_by_date.json
   - 四張彙整 CSV（UTF-8-SIG，可直接用 Excel 開啟）：output/*.csv
   - 靜態 BI 網頁專用資料檔：docs/data/emr_data.json 與 docs/data/emr_data.js
5. 支援多核心平行解析與本地快取（.cache/parsed_cache.json），後續新增報表時可秒速增量更新。
"""

from __future__ import annotations

import argparse
import csv
import getpass
import glob
import io
import json
import os
import sys
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path
from typing import Any

import msoffcrypto
import openpyxl

PROJECT_ROOT = Path(__file__).resolve().parent
DEFAULT_SOURCE_DIR = PROJECT_ROOT / "EMR_signature_xlsx"
DEFAULT_OUTPUT_DIR = PROJECT_ROOT / "output"
DEFAULT_DOCS_DATA_DIR = PROJECT_ROOT / "docs" / "data"
DEFAULT_CACHE_FILE = PROJECT_ROOT / "cache" / "parsed_cache.json"

TARGET_DEPARTMENT = "小兒部"

SHEET_CONFIG = {
    "monthly_dept_hsinchu": ("【新竹】月累計簽章率(科部)", "新竹"),
    "monthly_dept_biomed": ("【生醫】月累計簽章率(科部)", "生醫"),
    "monthly_personal_hsinchu": ("【新竹】月累計簽章率(個人)", "新竹"),
    "monthly_personal_biomed": ("【生醫】月累計簽章率(個人)", "生醫"),
    "daily_dept_hsinchu": ("【新竹】日簽章率(科部)", "新竹"),
    "daily_dept_biomed": ("【生醫】日簽章率(科部)", "生醫"),
    "daily_personal_hsinchu": ("【新竹】日簽章率(個人)", "新竹"),
    "daily_personal_biomed": ("【生醫】日簽章率(個人)", "生醫"),
}


def load_password(env_files: list[Path] | None = None) -> str:
    """從環境變數、.env / EMR_signature.env 或互動輸入讀取 Excel 密碼（絕不印出密碼）。"""
    env_pwd = os.environ.get("EXCEL_PASSWORD", "").strip()
    if env_pwd:
        return env_pwd

    candidates = env_files or [
        PROJECT_ROOT / ".env",
        PROJECT_ROOT / "EMR_signature.env",
    ]
    for path in candidates:
        if path.is_file():
            with path.open("r", encoding="utf-8-sig") as fp:
                for raw_line in fp:
                    line = raw_line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    key, val = line.split("=", 1)
                    if key.strip() == "EXCEL_PASSWORD":
                        val = val.strip()
                        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
                            val = val[1:-1]
                        if val:
                            return val

    if sys.stdin.isatty():
        pwd = getpass.getpass("請輸入 Excel 報表開啟密碼 (EXCEL_PASSWORD): ").strip()
        if pwd:
            return pwd

    raise RuntimeError(
        "找不到 Excel 解密密碼。請設定環境變數 EXCEL_PASSWORD，"
        "或在專案根目錄建立 .env / EMR_signature.env（內容為 EXCEL_PASSWORD=...）。"
    )


def parse_rate(value: Any, total: int, completed: int) -> float:
    """統一將簽章率轉為百分比數值（0.00 ~ 100.00）。"""
    if isinstance(value, str):
        s = value.strip().replace("%", "").replace(",", "")
        if s:
            try:
                return round(float(s), 2)
            except ValueError:
                pass
    elif isinstance(value, (int, float)):
        num = float(value)
        if 0.0 <= num <= 1.0 and total > 0:
            # 判斷是否為小數格式（例如 0.9931）
            calc = (completed / total) * 100.0
            if abs(num * 100.0 - calc) < abs(num - calc):
                return round(num * 100.0, 2)
        return round(num, 2)

    if total > 0:
        return round((completed / total) * 100.0, 2)
    return 0.0


def parse_int(value: Any) -> int:
    if value is None:
        return 0
    if isinstance(value, (int, float)):
        return int(round(value))
    s = str(value).strip().replace(",", "")
    return int(float(s)) if s else 0


def normalize_date(value: Any) -> str | None:
    """將 2026/08/03 或 datetime 轉為 YYYY-MM-DD。"""
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%d")
    s = str(value).strip()
    if not s:
        return None
    for fmt in ("%Y/%m/%d", "%Y-%m-%d", "%Y.%m.%d", "%Y%m%d"):
        try:
            return datetime.strptime(s, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return None


def roc_month_to_ym(roc_month: str | None, fallback_date: str | None) -> str:
    """將民國年月（如 11508）轉為西元年月（2026-08）。"""
    if roc_month:
        s = str(roc_month).strip()
        if s.isdigit() and len(s) == 5:
            year = int(s[:3]) + 1911
            month = int(s[3:])
            if 1 <= month <= 12:
                return f"{year:04d}-{month:02d}"
    if fallback_date and len(fallback_date) >= 7:
        return fallback_date[:7]
    return ""


def parse_single_workbook(file_path_str: str, password: str) -> dict[str, Any]:
    """解密並解析單一 Excel 報表的小兒部 8 張工作表。"""
    file_path = Path(file_path_str)
    fname = file_path.name
    stat = file_path.stat()
    fingerprint = {"size": stat.st_size, "mtime_ns": stat.st_mtime_ns}

    try:
        buf = io.BytesIO()
        with file_path.open("rb") as fp:
            office_file = msoffcrypto.OfficeFile(fp)
            if office_file.is_encrypted():
                office_file.load_key(password=password)
                office_file.decrypt(buf)
                buf.seek(0)
            else:
                fp.seek(0)
                buf.write(fp.read())
                buf.seek(0)

        wb = openpyxl.load_workbook(buf, read_only=True, data_only=True)
    except Exception as exc:
        return {
            "ok": False,
            "file": fname,
            "fingerprint": fingerprint,
            "error_type": type(exc).__name__,
            "error": str(exc),
        }

    try:
        daily_dates: set[str] = set()
        roc_months: set[str] = set()

        def read_dept_sheet(sheet_name: str, is_daily: bool) -> dict[str, Any] | None:
            if sheet_name not in wb.sheetnames:
                return None
            ws = wb[sheet_name]
            result = None
            for idx, row in enumerate(ws.iter_rows(values_only=True)):
                if idx == 0 or not row or not any(row):
                    continue
                first_col = row[0]
                if is_daily:
                    d = normalize_date(first_col)
                    if d:
                        daily_dates.add(d)
                elif first_col is not None:
                    roc_months.add(str(first_col).strip())

                dept = str(row[1]).strip() if len(row) > 1 and row[1] is not None else ""
                if dept == TARGET_DEPARTMENT:
                    total = parse_int(row[2] if len(row) > 2 else 0)
                    completed = parse_int(row[3] if len(row) > 3 else 0)
                    rate = parse_rate(row[4] if len(row) > 4 else None, total, completed)
                    result = {
                        "department": dept,
                        "total": total,
                        "completed": completed,
                        "uncompleted": max(total - completed, 0),
                        "rate": rate,
                    }
            return result

        def read_personal_sheet(sheet_name: str, is_daily: bool) -> list[dict[str, Any]]:
            if sheet_name not in wb.sheetnames:
                return []
            ws = wb[sheet_name]
            records: list[dict[str, Any]] = []
            for idx, row in enumerate(ws.iter_rows(values_only=True)):
                if idx == 0 or not row or not any(row):
                    continue
                first_col = row[0]
                if is_daily:
                    d = normalize_date(first_col)
                    if d:
                        daily_dates.add(d)
                elif first_col is not None:
                    roc_months.add(str(first_col).strip())

                dept = str(row[1]).strip() if len(row) > 1 and row[1] is not None else ""
                if dept != TARGET_DEPARTMENT:
                    continue

                emp_id = str(row[2]).strip() if len(row) > 2 and row[2] is not None else ""
                name = str(row[3]).strip() if len(row) > 3 and row[3] is not None else ""
                total = parse_int(row[4] if len(row) > 4 else 0)
                completed = parse_int(row[5] if len(row) > 5 else 0)
                rate = parse_rate(row[6] if len(row) > 6 else None, total, completed)
                records.append(
                    {
                        "emp_id": emp_id,
                        "name": name,
                        "department": dept,
                        "total": total,
                        "completed": completed,
                        "uncompleted": max(total - completed, 0),
                        "rate": rate,
                    }
                )
            records.sort(key=lambda item: (item["rate"], -item["uncompleted"], item["emp_id"]))
            return records

        monthly_dept_biomed = read_dept_sheet("【生醫】月累計簽章率(科部)", is_daily=False)
        monthly_dept_hsinchu = read_dept_sheet("【新竹】月累計簽章率(科部)", is_daily=False)
        monthly_personal_biomed = read_personal_sheet("【生醫】月累計簽章率(個人)", is_daily=False)
        monthly_personal_hsinchu = read_personal_sheet("【新竹】月累計簽章率(個人)", is_daily=False)

        daily_dept_biomed = read_dept_sheet("【生醫】日簽章率(科部)", is_daily=True)
        daily_dept_hsinchu = read_dept_sheet("【新竹】日簽章率(科部)", is_daily=True)
        daily_personal_biomed = read_personal_sheet("【生醫】日簽章率(個人)", is_daily=True)
        daily_personal_hsinchu = read_personal_sheet("【新竹】日簽章率(個人)", is_daily=True)
    finally:
        wb.close()

    if not daily_dates:
        return {
            "ok": False,
            "file": fname,
            "fingerprint": fingerprint,
            "error_type": "MissingReferenceDate",
            "error": "日簽章率工作表中找不到有效的參考日期",
        }

    ref_date = sorted(daily_dates)[-1]
    roc_month = sorted(roc_months)[-1] if roc_months else ""
    ym = roc_month_to_ym(roc_month, ref_date)

    return {
        "ok": True,
        "file": fname,
        "fingerprint": fingerprint,
        "reference_date": ref_date,
        "month": ym,
        "month_roc": roc_month,
        "monthly": {
            "生醫兒科": monthly_dept_biomed,
            "生醫兒科個人": monthly_personal_biomed,
            "新竹兒科": monthly_dept_hsinchu,
            "新竹兒科個人": monthly_personal_hsinchu,
        },
        "daily": {
            "生醫兒科": daily_dept_biomed,
            "生醫個人": daily_personal_biomed,
            "新竹兒科": daily_dept_hsinchu,
            "新竹個人": daily_personal_hsinchu,
        },
    }


def load_cache(cache_path: Path) -> dict[str, Any]:
    if not cache_path.is_file():
        return {}
    try:
        with cache_path.open("r", encoding="utf-8") as fp:
            data = json.load(fp)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_cache(cache_path: Path, cache: dict[str, Any]) -> None:
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        with cache_path.open("w", encoding="utf-8") as fp:
            json.dump(cache, fp, ensure_ascii=False)
    except OSError as exc:
        print(f"[警告] 無法寫入快取檔 {cache_path}: {exc}", file=sys.stderr)


def write_csv(path: Path, fieldnames: list[str], rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8-sig", newline="") as fp:
        writer = csv.DictWriter(fp, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)


def build_datasets(
    parsed_items: list[dict[str, Any]],
    skipped_files: list[dict[str, Any]],
    source_dir: Path,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """將各檔案結果整理為：(1) 依參考日期階層結構，(2) BI 儀表板平坦結構。"""
    by_date_map: dict[str, dict[str, Any]] = {}
    duplicate_warnings: list[str] = []

    for item in sorted(parsed_items, key=lambda x: (x["reference_date"], x["file"])):
        ref_date = item["reference_date"]
        if ref_date in by_date_map:
            prev_file = by_date_map[ref_date]["file"]
            duplicate_warnings.append(
                f"參考日期 {ref_date} 重複（{prev_file} 與 {item['file']}），已保留較新檔案 {item['file']}"
            )
        by_date_map[ref_date] = item

    sorted_dates = sorted(by_date_map.keys())
    hierarchical_records: list[dict[str, Any]] = []

    monthly_dept: list[dict[str, Any]] = []
    monthly_personal: list[dict[str, Any]] = []
    daily_dept: list[dict[str, Any]] = []
    daily_personal: list[dict[str, Any]] = []

    month_last_date: dict[str, str] = {}

    for ref_date in sorted_dates:
        rec = by_date_map[ref_date]
        ym = rec["month"]
        month_roc = rec["month_roc"]
        month_last_date[ym] = ref_date

        hierarchical_records.append(
            {
                "參考日期": ref_date,
                "月份": ym,
                "民國月份": month_roc,
                "來源檔案": rec["file"],
                "月累計簽章率": rec["monthly"],
                "日簽章率": rec["daily"],
            }
        )

        # 科部月累計
        for campus, key in (("生醫", "生醫兒科"), ("新竹", "新竹兒科")):
            d_obj = rec["monthly"].get(key)
            if d_obj:
                monthly_dept.append(
                    {
                        "date": ref_date,
                        "month": ym,
                        "month_roc": month_roc,
                        "campus": campus,
                        "department": d_obj["department"],
                        "total": d_obj["total"],
                        "completed": d_obj["completed"],
                        "uncompleted": d_obj["uncompleted"],
                        "rate": d_obj["rate"],
                    }
                )

        # 個人月累計
        for campus, key in (("生醫", "生醫兒科個人"), ("新竹", "新竹兒科個人")):
            for p in rec["monthly"].get(key, []):
                monthly_personal.append(
                    {
                        "date": ref_date,
                        "month": ym,
                        "month_roc": month_roc,
                        "campus": campus,
                        "department": p["department"],
                        "emp_id": p["emp_id"],
                        "name": p["name"],
                        "total": p["total"],
                        "completed": p["completed"],
                        "uncompleted": p["uncompleted"],
                        "rate": p["rate"],
                    }
                )

        # 科部日簽章率
        for campus, key in (("生醫", "生醫兒科"), ("新竹", "新竹兒科")):
            d_obj = rec["daily"].get(key)
            if d_obj:
                daily_dept.append(
                    {
                        "date": ref_date,
                        "month": ym,
                        "campus": campus,
                        "department": d_obj["department"],
                        "total": d_obj["total"],
                        "completed": d_obj["completed"],
                        "uncompleted": d_obj["uncompleted"],
                        "rate": d_obj["rate"],
                    }
                )

        # 個人日簽章率
        for campus, key in (("生醫", "生醫個人"), ("新竹", "新竹個人")):
            for p in rec["daily"].get(key, []):
                daily_personal.append(
                    {
                        "date": ref_date,
                        "month": ym,
                        "campus": campus,
                        "department": p["department"],
                        "emp_id": p["emp_id"],
                        "name": p["name"],
                        "total": p["total"],
                        "completed": p["completed"],
                        "uncompleted": p["uncompleted"],
                        "rate": p["rate"],
                    }
                )

    months = sorted(month_last_date.keys())
    bi_payload = {
        "metadata": {
            "title": "小兒部 24 小時內電子病歷簽章率 BI",
            "department": TARGET_DEPARTMENT,
            "campuses": ["生醫", "新竹"],
            "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "source_dir": source_dir.name,
            "total_files_scanned": len(parsed_items) + len(skipped_files),
            "valid_days": len(sorted_dates),
            "date_min": sorted_dates[0] if sorted_dates else None,
            "date_max": sorted_dates[-1] if sorted_dates else None,
            "dates": sorted_dates,
            "months": months,
            "month_last_dates": month_last_date,
            "skipped_files": skipped_files,
            "warnings": duplicate_warnings,
        },
        "monthly_dept": monthly_dept,
        "monthly_personal": monthly_personal,
        "daily_dept": daily_dept,
        "daily_personal": daily_personal,
    }

    return hierarchical_records, bi_payload


def main() -> int:
    parser = argparse.ArgumentParser(
        description="整理小兒部 24hr 電子病歷簽章率報表並建置靜態 BI 網頁資料"
    )
    parser.add_argument(
        "--source-dir",
        type=Path,
        default=DEFAULT_SOURCE_DIR,
        help=f"Excel 報表來源資料夾（預設：{DEFAULT_SOURCE_DIR}）",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=DEFAULT_OUTPUT_DIR,
        help=f"CSV 與階層 JSON 輸出資料夾（預設：{DEFAULT_OUTPUT_DIR}）",
    )
    parser.add_argument(
        "--docs-data-dir",
        type=Path,
        default=DEFAULT_DOCS_DATA_DIR,
        help=f"靜態 BI 網頁資料輸出資料夾（預設：{DEFAULT_DOCS_DATA_DIR}）",
    )
    parser.add_argument(
        "--no-cache",
        action="store_true",
        help="忽略本地快取，重新解析全部 Excel 檔案",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=min(8, max(1, (os.cpu_count() or 4))),
        help="平行解析工作程序數量",
    )
    args = parser.parse_args()

    source_dir: Path = args.source_dir
    if not source_dir.is_dir():
        print(f"[錯誤] 找不到來源資料夾：{source_dir}", file=sys.stderr)
        return 1

    all_xlsx = sorted(
        Path(p)
        for p in glob.glob(str(source_dir / "*.xlsx"))
        if not Path(p).name.startswith("~")
    )
    if not all_xlsx:
        print(f"[錯誤] 資料夾內找不到任何 .xlsx 檔案：{source_dir}", file=sys.stderr)
        return 1

    password = load_password()
    cache = {} if args.no_cache else load_cache(DEFAULT_CACHE_FILE)

    to_parse: list[Path] = []
    cached_results: list[dict[str, Any]] = []

    for path in all_xlsx:
        stat = path.stat()
        cached = cache.get(path.name)
        if (
            cached
            and cached.get("fingerprint", {}).get("size") == stat.st_size
            and cached.get("fingerprint", {}).get("mtime_ns") == stat.st_mtime_ns
        ):
            cached_results.append(cached)
        else:
            to_parse.append(path)

    print(
        f"掃描資料夾：{source_dir}（共 {len(all_xlsx)} 份報表；快取命中 {len(cached_results)} 份，需解析 {len(to_parse)} 份）"
    )

    t0 = time.time()
    fresh_results: list[dict[str, Any]] = []

    if to_parse:
        max_workers = min(args.workers, len(to_parse))
        if max_workers <= 1:
            for p in to_parse:
                fresh_results.append(parse_single_workbook(str(p), password))
        else:
            with ProcessPoolExecutor(max_workers=max_workers) as executor:
                futures = {
                    executor.submit(parse_single_workbook, str(p), password): p
                    for p in to_parse
                }
                done_count = 0
                for fut in as_completed(futures):
                    res = fut.result()
                    fresh_results.append(res)
                    done_count += 1
                    if done_count % 20 == 0 or done_count == len(to_parse):
                        print(f"  解析進度：{done_count}/{len(to_parse)}")

    all_results = cached_results + fresh_results
    new_cache = {r["file"]: r for r in all_results}
    save_cache(DEFAULT_CACHE_FILE, new_cache)

    parsed_ok = [r for r in all_results if r.get("ok")]
    skipped_files = [
        {
            "file": r["file"],
            "error_type": r.get("error_type", "Error"),
            "error": r.get("error", ""),
        }
        for r in sorted(all_results, key=lambda x: x["file"])
        if not r.get("ok")
    ]

    hierarchical_records, bi_payload = build_datasets(parsed_ok, skipped_files, source_dir)

    # 1. 輸出階層式 JSON（依參考日期組織）
    args.output_dir.mkdir(parents=True, exist_ok=True)
    hier_path = args.output_dir / "emr_peds_by_date.json"
    with hier_path.open("w", encoding="utf-8") as fp:
        json.dump(hierarchical_records, fp, ensure_ascii=False, indent=2)

    # 2. 輸出 4 張 CSV 報表
    write_csv(
        args.output_dir / "monthly_dept.csv",
        ["date", "month", "month_roc", "campus", "department", "total", "completed", "uncompleted", "rate"],
        bi_payload["monthly_dept"],
    )
    write_csv(
        args.output_dir / "monthly_personal.csv",
        ["date", "month", "month_roc", "campus", "department", "emp_id", "name", "total", "completed", "uncompleted", "rate"],
        bi_payload["monthly_personal"],
    )
    write_csv(
        args.output_dir / "daily_dept.csv",
        ["date", "month", "campus", "department", "total", "completed", "uncompleted", "rate"],
        bi_payload["daily_dept"],
    )
    write_csv(
        args.output_dir / "daily_personal.csv",
        ["date", "month", "campus", "department", "emp_id", "name", "total", "completed", "uncompleted", "rate"],
        bi_payload["daily_personal"],
    )

    # 3. 輸出靜態 BI 網頁專用資料（JSON + 支援 file:// 直接開啟的 JS 檔）
    args.docs_data_dir.mkdir(parents=True, exist_ok=True)
    bi_json_path = args.docs_data_dir / "emr_data.json"
    bi_js_path = args.docs_data_dir / "emr_data.js"

    compact_json = json.dumps(bi_payload, ensure_ascii=False, separators=(",", ":"))
    with bi_json_path.open("w", encoding="utf-8") as fp:
        fp.write(compact_json)

    with bi_js_path.open("w", encoding="utf-8") as fp:
        fp.write("window.EMR_BI_DATA = ")
        fp.write(compact_json)
        fp.write(";\n")

    elapsed = time.time() - t0
    meta = bi_payload["metadata"]
    print(f"\n[完成] 耗時 {elapsed:.2f} 秒")
    print(f"  有效參考日期數：{meta['valid_days']} 天（{meta['date_min']} ~ {meta['date_max']}）")
    print(f"  科部月累計筆數：{len(bi_payload['monthly_dept'])}")
    print(f"  個人月累計筆數：{len(bi_payload['monthly_personal'])}")
    print(f"  科部日簽章筆數：{len(bi_payload['daily_dept'])}")
    print(f"  個人日簽章筆數：{len(bi_payload['daily_personal'])}")
    print(f"  BI 資料已更新：{bi_js_path}")
    print(f"  CSV / JSON 輸出：{args.output_dir}")

    if skipped_files:
        print(f"\n[注意] 以下 {len(skipped_files)} 份檔案無法解密或解析，已略過：")
        for sf in skipped_files:
            print(f"  - {sf['file']} ({sf['error_type']}: {sf['error']})")

    for w in meta["warnings"]:
        print(f"[警告] {w}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
