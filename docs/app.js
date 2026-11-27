(function () {
  "use strict";

  const ALERT_THRESHOLD = 99;

  const COLORS = {
    biomed: "#0d9488",
    biomedSoft: "rgba(13, 148, 136, 0.16)",
    hsinchu: "#2563eb",
    hsinchuSoft: "rgba(37, 99, 235, 0.16)",
    ok: "#16a34a",
    good: "#0284c7",
    warn: "#d97706",
    danger: "#dc2626",
    refLine: "rgba(220, 38, 38, 0.72)",
    muted: "#94a3b8",
  };

  let DATA = null;
  const charts = {};

  const state = {
    activeTab: "monthly-dept",
    mdSort: { key: "date", dir: "desc" },
    mpSort: { key: "rate", dir: "asc" },
    mpOrderAsc: true,
    mpSelectedPersonKey: null,
    ddSort: { key: "date", dir: "desc" },
    dpMode: "single", // "single" | "range"
    dpSort: { key: "rate", dir: "asc" },
    dpOrderAsc: true,
    dpSelectedPersonKey: null,
  };

  // ==================== Helpers ====================
  const $ = (id) => document.getElementById(id);

  function fmtInt(n) {
    return Number(n || 0).toLocaleString("zh-TW");
  }

  function fmtRate(r) {
    if (r === null || r === undefined || Number.isNaN(Number(r))) return "--";
    return Number(r).toFixed(2) + "%";
  }

  function calcWeightedRate(rows) {
    let total = 0;
    let completed = 0;
    for (const r of rows) {
      total += r.total || 0;
      completed += r.completed || 0;
    }
    return {
      total,
      completed,
      uncompleted: Math.max(total - completed, 0),
      rate: total > 0 ? Math.round((completed / total) * 10000) / 100 : null,
    };
  }

  function rateClass(rate) {
    if (rate >= 99.995) return "rate-ok";
    if (rate >= ALERT_THRESHOLD) return "rate-good";
    if (rate >= 95) return "rate-warn";
    return "rate-danger";
  }

  function rateColor(rate) {
    if (rate >= 99.995) return COLORS.ok;
    if (rate >= ALERT_THRESHOLD) return COLORS.good;
    if (rate >= 95) return COLORS.warn;
    return COLORS.danger;
  }

  function campusBadge(campus) {
    const cls = campus === "生醫" ? "badge-biomed" : "badge-hsinchu";
    return `<span class="badge ${cls}">${escapeHtml(campus)}</span>`;
  }

  function rateCellHtml(rate) {
    const cls = rateClass(rate);
    const col = rateColor(rate);
    const width = Math.max(0, Math.min(100, Number(rate || 0)));
    return `
      <div class="rate-bar-cell">
        <div class="mini-bar"><div class="mini-bar-fill" style="width:${width}%;background:${col}"></div></div>
        <span class="rate-pill ${cls}">${fmtRate(rate)}</span>
      </div>`;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function matchThreshold(rate, threshold) {
    if (threshold === "LT100") return rate < 100;
    if (threshold === "LT99") return rate < ALERT_THRESHOLD;
    if (threshold === "LT98") return rate < 98;
    if (threshold === "LT95") return rate < 95;
    if (threshold === "LT90") return rate < 90;
    return true;
  }

  function sortRows(rows, sortState) {
    const { key, dir } = sortState;
    const mult = dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const va = a[key];
      const vb = b[key];
      if (typeof va === "number" && typeof vb === "number") {
        return (va - vb) * mult;
      }
      return String(va ?? "").localeCompare(String(vb ?? ""), "zh-Hant") * mult;
    });
  }

  function updateSortHeaders(tableId, sortState) {
    const table = $(tableId);
    if (!table) return;
    table.querySelectorAll("thead th[data-sort]").forEach((th) => {
      const k = th.dataset.sort;
      const arrow = th.querySelector(".sort-arrow");
      if (k === sortState.key) {
        th.classList.add("sorted");
        if (arrow) arrow.textContent = sortState.dir === "asc" ? "▲" : "▼";
      } else {
        th.classList.remove("sorted");
        if (arrow) arrow.textContent = "↕";
      }
    });
  }

  function bindTableSort(tableId, sortState, rerenderFn) {
    const table = $(tableId);
    if (!table) return;
    table.querySelectorAll("thead th[data-sort]").forEach((th) => {
      th.addEventListener("click", () => {
        const key = th.dataset.sort;
        if (sortState.key === key) {
          sortState.dir = sortState.dir === "asc" ? "desc" : "asc";
        } else {
          sortState.key = key;
          sortState.dir = key === "rate" ? "asc" : key === "date" ? "desc" : "asc";
        }
        rerenderFn();
      });
    });
  }

  function downloadCsv(filename, headers, rows) {
    const esc = (v) => {
      const s = String(v ?? "");
      if (s.includes(",") || s.includes('"') || s.includes("\n")) {
        return `"${s.replace(/"/g, '""')}"`;
      }
      return s;
    };
    const lines = [headers.map((h) => esc(h.label)).join(",")];
    for (const r of rows) {
      lines.push(headers.map((h) => esc(h.get ? h.get(r) : r[h.key])).join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function renderChart(canvasId, config) {
    if (typeof window.Chart === "undefined") {
      const canvas = $(canvasId);
      if (canvas && canvas.parentElement) {
        canvas.parentElement.innerHTML =
          '<div class="empty-state">圖表元件（Chart.js）未載入（目前可能為離線狀態），下方明細表仍可正常篩選檢視。</div>';
      }
      return;
    }
    if (charts[canvasId]) {
      charts[canvasId].destroy();
    }
    const ctx = $(canvasId).getContext("2d");
    charts[canvasId] = new Chart(ctx, config);
  }

  function getLatestMonth() {
    const months = DATA.metadata.months || [];
    return months.length ? months[months.length - 1] : "";
  }

  function getMonthDateRange(month) {
    const dates = DATA.metadata.dates;
    if (!month) {
      return { start: DATA.metadata.date_min, end: DATA.metadata.date_max };
    }
    const inMonth = dates.filter((d) => d.startsWith(month));
    if (!inMonth.length) {
      return { start: DATA.metadata.date_min, end: DATA.metadata.date_max };
    }
    return { start: inMonth[0], end: inMonth[inMonth.length - 1] };
  }

  function populateMonthSelect(selectEl) {
    const monthsDesc = [...(DATA.metadata.months || [])].reverse();
    selectEl.innerHTML = "";
    for (const m of monthsDesc) {
      const opt = document.createElement("option");
      opt.value = m;
      opt.textContent = m;
      selectEl.appendChild(opt);
    }
  }

  function populateDateSelect(selectEl, markMonthEnd, filterMonth = null) {
    const monthLastSet = new Set(Object.values(DATA.metadata.month_last_dates || {}));
    const sourceDates = filterMonth
      ? DATA.metadata.dates.filter((d) => d.startsWith(filterMonth))
      : DATA.metadata.dates;
    const datesDesc = [...sourceDates].reverse();
    selectEl.innerHTML = "";
    for (const d of datesDesc) {
      const opt = document.createElement("option");
      opt.value = d;
      opt.textContent = markMonthEnd && monthLastSet.has(d) ? `${d} ⭐ 月底` : d;
      selectEl.appendChild(opt);
    }
  }

  function stepDateSelect(selectEl, deltaChronological, onChange) {
    // selectEl is ordered newest-first, so older (-1) is index + 1, newer (+1) is index - 1
    const idx = selectEl.selectedIndex;
    const nextIdx = idx - deltaChronological;
    if (nextIdx >= 0 && nextIdx < selectEl.options.length) {
      selectEl.selectedIndex = nextIdx;
      onChange();
    }
  }

  function renderKpis(containerId, items) {
    const el = $(containerId);
    el.innerHTML = items
      .map(
        (item) => `
      <div class="kpi-card ${item.tone || ""}">
        <div class="kpi-label">${escapeHtml(item.label)}</div>
        <div class="kpi-value">${escapeHtml(item.value)}</div>
        <div class="kpi-sub">${escapeHtml(item.sub || "")}</div>
      </div>`
      )
      .join("");
  }

  // ==================== TAB 1: 科部月累計簽章率 ====================
  function getMdFilteredRows() {
    const campus = $("md-campus").value;
    const start = $("md-start").value;
    const end = $("md-end").value;
    const monthEndOnly = $("md-month-end-only").checked;
    const monthLastSet = new Set(Object.values(DATA.metadata.month_last_dates || {}));

    return DATA.monthly_dept.filter((r) => {
      if (campus !== "ALL" && r.campus !== campus) return false;
      if (monthEndOnly) return monthLastSet.has(r.date);
      if (start && r.date < start) return false;
      if (end && r.date > end) return false;
      return true;
    });
  }

  function renderMonthlyDept() {
    const filtered = getMdFilteredRows();
    const sorted = sortRows(filtered, state.mdSort);
    const campus = $("md-campus").value;

    // Latest snapshot in filtered range
    const datesInView = [...new Set(filtered.map((r) => r.date))].sort();
    const latestDate = datesInView.length ? datesInView[datesInView.length - 1] : null;
    const latestRows = latestDate ? filtered.filter((r) => r.date === latestDate) : [];

    const latestBiomed = latestRows.find((r) => r.campus === "生醫");
    const latestHsinchu = latestRows.find((r) => r.campus === "新竹");
    const latestCombined = calcWeightedRate(latestRows);

    const kpis = [];
    if (campus === "ALL" || campus === "生醫") {
      kpis.push({
        label: `生醫兒科 月累計（${latestDate || "--"}）`,
        value: latestBiomed ? fmtRate(latestBiomed.rate) : "--",
        sub: latestBiomed
          ? `已完成 ${fmtInt(latestBiomed.completed)} / 總計 ${fmtInt(latestBiomed.total)}（未完成 ${fmtInt(latestBiomed.uncompleted)}）`
          : "查無資料",
        tone: "biomed",
      });
    }
    if (campus === "ALL" || campus === "新竹") {
      kpis.push({
        label: `新竹兒科 月累計（${latestDate || "--"}）`,
        value: latestHsinchu ? fmtRate(latestHsinchu.rate) : "--",
        sub: latestHsinchu
          ? `已完成 ${fmtInt(latestHsinchu.completed)} / 總計 ${fmtInt(latestHsinchu.total)}（未完成 ${fmtInt(latestHsinchu.uncompleted)}）`
          : "查無資料",
        tone: "hsinchu",
      });
    }
    kpis.push({
      label: `篩選範圍合計（${latestDate || "--"}）`,
      value: latestCombined.rate !== null ? fmtRate(latestCombined.rate) : "--",
      sub: `已完成 ${fmtInt(latestCombined.completed)} / 總計 ${fmtInt(latestCombined.total)}（未完成 ${fmtInt(latestCombined.uncompleted)}）`,
      tone: latestCombined.rate !== null && latestCombined.rate < ALERT_THRESHOLD ? "warn" : "ok",
    });
    kpis.push({
      label: "涵蓋參考日數",
      value: `${datesInView.length} 天`,
      sub: datesInView.length ? `${datesInView[0]} ~ ${latestDate}` : "無符合資料",
      tone: "",
    });
    renderKpis("md-kpis", kpis);

    // Chart 1: Trend line by date
    const biomedMap = new Map();
    const hsinchuMap = new Map();
    for (const r of filtered) {
      if (r.campus === "生醫") biomedMap.set(r.date, r);
      if (r.campus === "新竹") hsinchuMap.set(r.date, r);
    }

    const datasets = [];
    if (campus === "ALL" || campus === "生醫") {
      datasets.push({
        label: "生醫兒科",
        data: datesInView.map((d) => (biomedMap.has(d) ? biomedMap.get(d).rate : null)),
        borderColor: COLORS.biomed,
        backgroundColor: COLORS.biomedSoft,
        tension: 0.25,
        pointRadius: datesInView.length > 45 ? 1.8 : 3.5,
        borderWidth: 2.2,
        spanGaps: true,
      });
    }
    if (campus === "ALL" || campus === "新竹") {
      datasets.push({
        label: "新竹兒科",
        data: datesInView.map((d) => (hsinchuMap.has(d) ? hsinchuMap.get(d).rate : null)),
        borderColor: COLORS.hsinchu,
        backgroundColor: COLORS.hsinchuSoft,
        tension: 0.25,
        pointRadius: datesInView.length > 45 ? 1.8 : 3.5,
        borderWidth: 2.2,
        spanGaps: true,
      });
    }
    datasets.push({
      label: `${ALERT_THRESHOLD}% 警戒線`,
      data: datesInView.map(() => ALERT_THRESHOLD),
      borderColor: COLORS.refLine,
      borderDash: [6, 4],
      borderWidth: 1.6,
      pointRadius: 0,
      fill: false,
    });

    const ratesAll = filtered.map((r) => r.rate);
    const minRate = ratesAll.length ? Math.max(0, Math.floor((Math.min(...ratesAll, 96) - 2) / 5) * 5) : 85;

    renderChart("chart-md-trend", {
      type: "line",
      data: { labels: datesInView, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { position: "top" },
          tooltip: {
            callbacks: {
              label(ctx) {
                if (ctx.dataset.label.includes("警戒線")) return `${ctx.dataset.label}: ${ALERT_THRESHOLD}.00%`;
                const d = datesInView[ctx.dataIndex];
                const rec = ctx.dataset.label.startsWith("生醫") ? biomedMap.get(d) : hsinchuMap.get(d);
                if (!rec) return `${ctx.dataset.label}: 無資料`;
                return `${ctx.dataset.label}: ${fmtRate(rec.rate)} (${fmtInt(rec.completed)}/${fmtInt(rec.total)}，未完成 ${fmtInt(rec.uncompleted)})`;
              },
            },
          },
        },
        scales: {
          x: { ticks: { maxTicksLimit: 12, maxRotation: 30 } },
          y: {
            min: minRate,
            max: 100,
            ticks: { callback: (v) => v + "%" },
          },
        },
      },
    });

    // Chart 2: Month-end snapshot comparison bar chart
    const months = DATA.metadata.months;
    const monthEndDates = DATA.metadata.month_last_dates || {};
    const barDatasets = [];
    if (campus === "ALL" || campus === "生醫") {
      barDatasets.push({
        label: "生醫兒科",
        data: months.map((m) => {
          const d = monthEndDates[m];
          const rec = DATA.monthly_dept.find((r) => r.date === d && r.campus === "生醫");
          return rec ? rec.rate : null;
        }),
        backgroundColor: COLORS.biomed,
        borderRadius: 6,
      });
    }
    if (campus === "ALL" || campus === "新竹") {
      barDatasets.push({
        label: "新竹兒科",
        data: months.map((m) => {
          const d = monthEndDates[m];
          const rec = DATA.monthly_dept.find((r) => r.date === d && r.campus === "新竹");
          return rec ? rec.rate : null;
        }),
        backgroundColor: COLORS.hsinchu,
        borderRadius: 6,
      });
    }
    barDatasets.push({
      type: "line",
      label: `${ALERT_THRESHOLD}% 警戒線`,
      data: months.map(() => ALERT_THRESHOLD),
      borderColor: COLORS.refLine,
      borderDash: [6, 4],
      borderWidth: 1.6,
      pointRadius: 0,
      fill: false,
      order: 0,
    });

    const monthEndRates = [];
    for (const m of months) {
      const d = monthEndDates[m];
      for (const r of DATA.monthly_dept) {
        if (r.date === d && (campus === "ALL" || r.campus === campus)) {
          monthEndRates.push(r.rate);
        }
      }
    }
    const barMinRate = monthEndRates.length
      ? Math.max(0, Math.floor((Math.min(...monthEndRates, 96) - 2) / 5) * 5)
      : 85;

    renderChart("chart-md-monthly-bar", {
      type: "bar",
      data: {
        labels: months.map((m) => `${m} (${(monthEndDates[m] || "").slice(5)})`),
        datasets: barDatasets,
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: "top" },
          tooltip: {
            callbacks: {
              label: (ctx) => `${ctx.dataset.label}: ${fmtRate(ctx.raw)}`,
            },
          },
        },
        scales: {
          y: {
            min: barMinRate,
            max: 100,
            ticks: { callback: (v) => v + "%" },
          },
        },
      },
    });

    // Table
    updateSortHeaders("table-md", state.mdSort);
    $("md-table-count").textContent = `共 ${fmtInt(sorted.length)} 筆`;
    const tbody = $("table-md").querySelector("tbody");
    if (!sorted.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-state">目前篩選條件下無資料</td></tr>';
      return;
    }
    tbody.innerHTML = sorted
      .map(
        (r) => `
      <tr>
        <td>${escapeHtml(r.date)}</td>
        <td>${escapeHtml(r.month)}</td>
        <td>${campusBadge(r.campus)}</td>
        <td class="num">${fmtInt(r.total)}</td>
        <td class="num">${fmtInt(r.completed)}</td>
        <td class="num">${fmtInt(r.uncompleted)}</td>
        <td class="num">${rateCellHtml(r.rate)}</td>
      </tr>`
      )
      .join("");
  }

  // ==================== TAB 2: 個人月累計簽章率 ====================
  function getMpFilteredRows() {
    const refDate = $("mp-date").value;
    const campus = $("mp-campus").value;
    const threshold = $("mp-threshold").value;
    const q = $("mp-search").value.trim().toLowerCase();

    return DATA.monthly_personal.filter((r) => {
      if (r.date !== refDate) return false;
      if (campus !== "ALL" && r.campus !== campus) return false;
      if (!matchThreshold(r.rate, threshold)) return false;
      if (q && !r.name.toLowerCase().includes(q) && !r.emp_id.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function personKey(r) {
    return `${r.campus}::${r.emp_id}::${r.name}`;
  }

  function renderMonthlyPersonal() {
    const filtered = getMpFilteredRows();
    const sorted = sortRows(filtered, state.mpSort);
    const refDate = $("mp-date").value;

    const agg = calcWeightedRate(filtered);
    const count100 = filtered.filter((r) => r.rate >= 99.995).length;
    const countLtAlert = filtered.filter((r) => r.rate < ALERT_THRESHOLD).length;

    renderKpis("mp-kpis", [
      {
        label: `檢視人數（${refDate}）`,
        value: `${filtered.length} 人`,
        sub: `生醫 ${filtered.filter((r) => r.campus === "生醫").length} 人・新竹 ${filtered.filter((r) => r.campus === "新竹").length} 人`,
        tone: "",
      },
      {
        label: "100% 達標人數",
        value: `${count100} 人`,
        sub: filtered.length ? `佔比 ${((count100 / filtered.length) * 100).toFixed(1)}%` : "--",
        tone: "ok",
      },
      {
        label: `低於 ${ALERT_THRESHOLD}% 警戒人數`,
        value: `${countLtAlert} 人`,
        sub: countLtAlert > 0 ? "建議優先檢視下方排行與個人走勢" : `全數皆達 ${ALERT_THRESHOLD}% 以上`,
        tone: countLtAlert > 0 ? "danger" : "ok",
      },
      {
        label: "選取名單加權簽章率",
        value: agg.rate !== null ? fmtRate(agg.rate) : "--",
        sub: `已完成 ${fmtInt(agg.completed)} / 總計 ${fmtInt(agg.total)}（未完成 ${fmtInt(agg.uncompleted)}）`,
        tone: agg.rate !== null && agg.rate < ALERT_THRESHOLD ? "warn" : "hsinchu",
      },
    ]);

    // Populate person selector based on current filtered rows (or all on that date)
    const barRows = [...filtered].sort((a, b) =>
      state.mpOrderAsc
        ? a.rate - b.rate || b.uncompleted - a.uncompleted
        : b.rate - a.rate || a.uncompleted - b.uncompleted
    );

    const personSelect = $("mp-person-select");
    const prevKey = state.mpSelectedPersonKey;
    personSelect.innerHTML = "";
    const uniqueKeys = [];
    for (const r of barRows) {
      const k = personKey(r);
      uniqueKeys.push(k);
      const opt = document.createElement("option");
      opt.value = k;
      opt.textContent = `[${r.campus}] ${r.name} (${r.emp_id})`;
      personSelect.appendChild(opt);
    }

    if (uniqueKeys.length) {
      if (prevKey && uniqueKeys.includes(prevKey)) {
        state.mpSelectedPersonKey = prevKey;
      } else {
        state.mpSelectedPersonKey = uniqueKeys[0];
      }
      personSelect.value = state.mpSelectedPersonKey;
    } else {
      state.mpSelectedPersonKey = null;
    }

    // Chart 1: Horizontal bar ranking (limit display cleanly to top 25 if many)
    const displayRows = barRows.slice(0, 30);
    $("mp-bar-subtitle").textContent =
      barRows.length > 30
        ? `顯示前 30 位（共 ${barRows.length} 位），點擊任一長條或表格列可檢視個人歷史趨勢`
        : `共 ${barRows.length} 位，點擊任一長條或表格列可檢視個人歷史趨勢`;

    renderChart("chart-mp-bar", {
      type: "bar",
      data: {
        labels: displayRows.map((r) => `${r.name} (${r.campus})`),
        datasets: [
          {
            label: "月累計簽章率 (%)",
            data: displayRows.map((r) => r.rate),
            backgroundColor: displayRows.map((r) => rateColor(r.rate)),
            borderRadius: 4,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        onClick(_evt, elements) {
          if (elements && elements.length) {
            const picked = displayRows[elements[0].index];
            if (picked) {
              state.mpSelectedPersonKey = personKey(picked);
              $("mp-person-select").value = state.mpSelectedPersonKey;
              renderMpPersonTrend();
              highlightSelectedRow("table-mp", state.mpSelectedPersonKey);
            }
          }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label(ctx) {
                const r = displayRows[ctx.dataIndex];
                return `${fmtRate(r.rate)}（已完成 ${fmtInt(r.completed)} / ${fmtInt(r.total)}，未完成 ${fmtInt(r.uncompleted)}）`;
              },
            },
          },
        },
        scales: {
          x: { min: 0, max: 100, ticks: { callback: (v) => v + "%" } },
          y: { ticks: { font: { size: 11 } } },
        },
      },
    });

    // Chart 2: Selected person's monthly cumulative history
    renderMpPersonTrend();

    // Table
    updateSortHeaders("table-mp", state.mpSort);
    $("mp-table-count").textContent = `共 ${fmtInt(sorted.length)} 筆（點擊任一列可檢視該醫師歷史趨勢）`;
    const tbody = $("table-mp").querySelector("tbody");
    if (!sorted.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty-state">目前篩選條件下無資料</td></tr>';
      return;
    }
    tbody.innerHTML = sorted
      .map((r) => {
        const k = personKey(r);
        const sel = k === state.mpSelectedPersonKey ? "selected-row" : "";
        return `
        <tr class="clickable ${sel}" data-pkey="${escapeHtml(k)}">
          <td>${escapeHtml(r.date)}</td>
          <td>${escapeHtml(r.month)}</td>
          <td>${campusBadge(r.campus)}</td>
          <td>${escapeHtml(r.emp_id)}</td>
          <td><strong>${escapeHtml(r.name)}</strong></td>
          <td class="num">${fmtInt(r.total)}</td>
          <td class="num">${fmtInt(r.completed)}</td>
          <td class="num">${fmtInt(r.uncompleted)}</td>
          <td class="num">${rateCellHtml(r.rate)}</td>
        </tr>`;
      })
      .join("");

    tbody.querySelectorAll("tr.clickable").forEach((tr) => {
      tr.addEventListener("click", () => {
        state.mpSelectedPersonKey = tr.dataset.pkey;
        $("mp-person-select").value = state.mpSelectedPersonKey;
        renderMpPersonTrend();
        highlightSelectedRow("table-mp", state.mpSelectedPersonKey);
      });
    });
  }

  function highlightSelectedRow(tableId, pkey) {
    $(tableId)
      .querySelectorAll("tbody tr")
      .forEach((tr) => {
        tr.classList.toggle("selected-row", tr.dataset.pkey === pkey);
      });
  }

  function renderMpPersonTrend() {
    const key = state.mpSelectedPersonKey;
    if (!key) {
      $("mp-person-title").textContent = "單一醫師月累計歷史趨勢";
      $("mp-person-subtitle").textContent = "無可顯示之醫師";
      renderChart("chart-mp-trend", { type: "line", data: { labels: [], datasets: [] } });
      return;
    }
    const [campus, empId, name] = key.split("::");
    const selectedMonth = $("mp-month").value;
    const history = DATA.monthly_personal
      .filter((r) => r.campus === campus && r.emp_id === empId && (!selectedMonth || r.month === selectedMonth))
      .sort((a, b) => a.date.localeCompare(b.date));

    $("mp-person-title").textContent = `${name}（${campus} / ${empId}）${selectedMonth} 月累計走勢`;
    $("mp-person-subtitle").textContent = `共 ${history.length} 個參考日紀錄（虛線為 ${ALERT_THRESHOLD}% 警戒線）`;

    const color = campus === "生醫" ? COLORS.biomed : COLORS.hsinchu;
    const minRate = history.length ? Math.max(0, Math.floor((Math.min(...history.map((h) => h.rate), 95) - 5) / 10) * 10) : 0;

    renderChart("chart-mp-trend", {
      type: "line",
      data: {
        labels: history.map((h) => h.date),
        datasets: [
          {
            label: `${name} 月累計簽章率`,
            data: history.map((h) => h.rate),
            borderColor: color,
            backgroundColor: campus === "生醫" ? COLORS.biomedSoft : COLORS.hsinchuSoft,
            fill: true,
            tension: 0.2,
            pointRadius: history.length > 45 ? 2 : 3.5,
            borderWidth: 2.2,
          },
          {
            label: `${ALERT_THRESHOLD}% 警戒線`,
            data: history.map(() => ALERT_THRESHOLD),
            borderColor: COLORS.refLine,
            borderDash: [6, 4],
            borderWidth: 1.6,
            pointRadius: 0,
            fill: false,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { position: "top" },
          tooltip: {
            callbacks: {
              label(ctx) {
                if (ctx.dataset.label.includes("警戒線")) return `${ALERT_THRESHOLD}% 警戒線`;
                const h = history[ctx.dataIndex];
                return `${fmtRate(h.rate)}（${fmtInt(h.completed)}/${fmtInt(h.total)}，未完成 ${fmtInt(h.uncompleted)}）`;
              },
            },
          },
        },
        scales: {
          x: { ticks: { maxTicksLimit: 10, maxRotation: 30 } },
          y: { min: minRate, max: 100, ticks: { callback: (v) => v + "%" } },
        },
      },
    });
  }

  // ==================== TAB 3: 科部日簽章率 ====================
  function getDdFilteredRows() {
    const campus = $("dd-campus").value;
    const start = $("dd-start").value;
    const end = $("dd-end").value;

    return DATA.daily_dept.filter((r) => {
      if (campus !== "ALL" && r.campus !== campus) return false;
      if (start && r.date < start) return false;
      if (end && r.date > end) return false;
      return true;
    });
  }

  function renderDailyDept() {
    const filtered = getDdFilteredRows();
    const sorted = sortRows(filtered, state.ddSort);
    const campus = $("dd-campus").value;

    const biomedRows = filtered.filter((r) => r.campus === "生醫");
    const hsinchuRows = filtered.filter((r) => r.campus === "新竹");
    const biomedAgg = calcWeightedRate(biomedRows);
    const hsinchuAgg = calcWeightedRate(hsinchuRows);
    const allAgg = calcWeightedRate(filtered);

    const lowestRow = filtered.length
      ? filtered.reduce((min, r) => (r.rate < min.rate ? r : min), filtered[0])
      : null;

    const kpis = [];
    if (campus === "ALL" || campus === "生醫") {
      kpis.push({
        label: "生醫兒科 區間加權日簽章率",
        value: biomedAgg.rate !== null ? fmtRate(biomedAgg.rate) : "--",
        sub: `總筆數 ${fmtInt(biomedAgg.total)}・未完成 ${fmtInt(biomedAgg.uncompleted)}（${biomedRows.length} 天）`,
        tone: "biomed",
      });
    }
    if (campus === "ALL" || campus === "新竹") {
      kpis.push({
        label: "新竹兒科 區間加權日簽章率",
        value: hsinchuAgg.rate !== null ? fmtRate(hsinchuAgg.rate) : "--",
        sub: `總筆數 ${fmtInt(hsinchuAgg.total)}・未完成 ${fmtInt(hsinchuAgg.uncompleted)}（${hsinchuRows.length} 天）`,
        tone: "hsinchu",
      });
    }
    kpis.push({
      label: "篩選區間合計簽章率",
      value: allAgg.rate !== null ? fmtRate(allAgg.rate) : "--",
      sub: `已完成 ${fmtInt(allAgg.completed)} / 總計 ${fmtInt(allAgg.total)}（未完成 ${fmtInt(allAgg.uncompleted)}）`,
      tone: allAgg.rate !== null && allAgg.rate >= ALERT_THRESHOLD ? "ok" : "warn",
    });
    kpis.push({
      label: "區間最低單日簽章率",
      value: lowestRow ? fmtRate(lowestRow.rate) : "--",
      sub: lowestRow
        ? `${lowestRow.date}・${lowestRow.campus}（未完成 ${fmtInt(lowestRow.uncompleted)}/${fmtInt(lowestRow.total)}）`
        : "無資料",
      tone: lowestRow && lowestRow.rate < ALERT_THRESHOLD ? "danger" : "ok",
    });
    renderKpis("dd-kpis", kpis);

    const datesInView = [...new Set(filtered.map((r) => r.date))].sort();
    const biomedMap = new Map(biomedRows.map((r) => [r.date, r]));
    const hsinchuMap = new Map(hsinchuRows.map((r) => [r.date, r]));

    // Chart 1: Daily rate line chart
    const trendDatasets = [];
    if (campus === "ALL" || campus === "生醫") {
      trendDatasets.push({
        label: "生醫兒科",
        data: datesInView.map((d) => (biomedMap.has(d) ? biomedMap.get(d).rate : null)),
        borderColor: COLORS.biomed,
        backgroundColor: COLORS.biomedSoft,
        tension: 0.2,
        pointRadius: datesInView.length > 45 ? 1.8 : 3.2,
        borderWidth: 2,
        spanGaps: true,
      });
    }
    if (campus === "ALL" || campus === "新竹") {
      trendDatasets.push({
        label: "新竹兒科",
        data: datesInView.map((d) => (hsinchuMap.has(d) ? hsinchuMap.get(d).rate : null)),
        borderColor: COLORS.hsinchu,
        backgroundColor: COLORS.hsinchuSoft,
        tension: 0.2,
        pointRadius: datesInView.length > 45 ? 1.8 : 3.2,
        borderWidth: 2,
        spanGaps: true,
      });
    }
    trendDatasets.push({
      label: `${ALERT_THRESHOLD}% 警戒線`,
      data: datesInView.map(() => ALERT_THRESHOLD),
      borderColor: COLORS.refLine,
      borderDash: [6, 4],
      borderWidth: 1.6,
      pointRadius: 0,
      fill: false,
    });

    const minRate = filtered.length
      ? Math.max(0, Math.floor((Math.min(...filtered.map((r) => r.rate), 95) - 5) / 5) * 5)
      : 70;

    renderChart("chart-dd-trend", {
      type: "line",
      data: { labels: datesInView, datasets: trendDatasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { position: "top" },
          tooltip: {
            callbacks: {
              label(ctx) {
                if (ctx.dataset.label.includes("警戒線")) return `${ALERT_THRESHOLD}% 警戒線`;
                const d = datesInView[ctx.dataIndex];
                const rec = ctx.dataset.label.startsWith("生醫") ? biomedMap.get(d) : hsinchuMap.get(d);
                if (!rec) return `${ctx.dataset.label}: 無資料`;
                return `${ctx.dataset.label}: ${fmtRate(rec.rate)} (${fmtInt(rec.completed)}/${fmtInt(rec.total)}，未完成 ${fmtInt(rec.uncompleted)})`;
              },
            },
          },
        },
        scales: {
          x: { ticks: { maxTicksLimit: 12, maxRotation: 30 } },
          y: { min: minRate, max: 100, ticks: { callback: (v) => v + "%" } },
        },
      },
    });

    // Chart 2: Daily uncompleted count stacked bar chart
    const uncompDatasets = [];
    if (campus === "ALL" || campus === "生醫") {
      uncompDatasets.push({
        label: "生醫未完成筆數",
        data: datesInView.map((d) => (biomedMap.has(d) ? biomedMap.get(d).uncompleted : 0)),
        backgroundColor: "rgba(13, 148, 136, 0.78)",
        borderRadius: 3,
      });
    }
    if (campus === "ALL" || campus === "新竹") {
      uncompDatasets.push({
        label: "新竹未完成筆數",
        data: datesInView.map((d) => (hsinchuMap.has(d) ? hsinchuMap.get(d).uncompleted : 0)),
        backgroundColor: "rgba(37, 99, 235, 0.78)",
        borderRadius: 3,
      });
    }

    renderChart("chart-dd-uncompleted", {
      type: "bar",
      data: { labels: datesInView, datasets: uncompDatasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: { legend: { position: "top" } },
        scales: {
          x: { stacked: true, ticks: { maxTicksLimit: 12, maxRotation: 30 } },
          y: { stacked: true, beginAtZero: true, title: { display: true, text: "未完成筆數" } },
        },
      },
    });

    // Table
    updateSortHeaders("table-dd", state.ddSort);
    $("dd-table-count").textContent = `共 ${fmtInt(sorted.length)} 筆`;
    const tbody = $("table-dd").querySelector("tbody");
    if (!sorted.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty-state">目前篩選條件下無資料</td></tr>';
      return;
    }
    tbody.innerHTML = sorted
      .map(
        (r) => `
      <tr>
        <td>${escapeHtml(r.date)}</td>
        <td>${campusBadge(r.campus)}</td>
        <td class="num">${fmtInt(r.total)}</td>
        <td class="num">${fmtInt(r.completed)}</td>
        <td class="num">${fmtInt(r.uncompleted)}</td>
        <td class="num">${rateCellHtml(r.rate)}</td>
      </tr>`
      )
      .join("");
  }

  // ==================== TAB 4: 個人日簽章率 ====================
  function getDpDisplayRows() {
    const campus = $("dp-campus").value;
    const threshold = $("dp-threshold").value;
    const q = $("dp-search").value.trim().toLowerCase();

    if (state.dpMode === "single") {
      const refDate = $("dp-date").value;
      return DATA.daily_personal
        .filter((r) => {
          if (r.date !== refDate) return false;
          if (campus !== "ALL" && r.campus !== campus) return false;
          if (!matchThreshold(r.rate, threshold)) return false;
          if (q && !r.name.toLowerCase().includes(q) && !r.emp_id.toLowerCase().includes(q)) return false;
          return true;
        })
        .map((r) => ({ ...r, date_col: r.date }));
    }

    // Range aggregation mode
    const start = $("dp-start").value;
    const end = $("dp-end").value;
    const grouped = new Map();

    for (const r of DATA.daily_personal) {
      if (campus !== "ALL" && r.campus !== campus) continue;
      if (start && r.date < start) continue;
      if (end && r.date > end) continue;
      if (q && !r.name.toLowerCase().includes(q) && !r.emp_id.toLowerCase().includes(q)) continue;

      const k = `${r.campus}::${r.emp_id}`;
      let acc = grouped.get(k);
      if (!acc) {
        acc = {
          campus: r.campus,
          emp_id: r.emp_id,
          name: r.name,
          days: 0,
          total: 0,
          completed: 0,
          uncompleted: 0,
        };
        grouped.set(k, acc);
      }
      acc.days += 1;
      acc.total += r.total;
      acc.completed += r.completed;
      acc.uncompleted += r.uncompleted;
    }

    const result = [];
    for (const acc of grouped.values()) {
      const rate = acc.total > 0 ? Math.round((acc.completed / acc.total) * 10000) / 100 : 0;
      if (!matchThreshold(rate, threshold)) continue;
      result.push({
        ...acc,
        rate,
        date_col: `${acc.days} 天`,
      });
    }
    return result;
  }

  function renderDailyPersonal() {
    const isSingle = state.dpMode === "single";
    $("dp-single-date-group").classList.toggle("hidden", !isSingle);
    $("dp-month-group").classList.toggle("hidden", isSingle);
    $("dp-start-group").classList.toggle("hidden", isSingle);
    $("dp-end-group").classList.toggle("hidden", isSingle);
    $("dp-th-date").innerHTML = (isSingle ? "參考日期" : "出勤天數") + ' <span class="sort-arrow">↕</span>';

    const rows = getDpDisplayRows();
    const sorted = sortRows(rows, state.dpSort);
    const agg = calcWeightedRate(rows);
    const count100 = rows.filter((r) => r.rate >= 99.995).length;
    const countLtAlert = rows.filter((r) => r.rate < ALERT_THRESHOLD).length;

    const scopeText = isSingle
      ? $("dp-date").value
      : `${$("dp-start").value || DATA.metadata.date_min} ~ ${$("dp-end").value || DATA.metadata.date_max}`;

    renderKpis("dp-kpis", [
      {
        label: `檢視人數（${scopeText}）`,
        value: `${rows.length} 人`,
        sub: `生醫 ${rows.filter((r) => r.campus === "生醫").length} 人・新竹 ${rows.filter((r) => r.campus === "新竹").length} 人`,
        tone: "",
      },
      {
        label: "100% 達標人數",
        value: `${count100} 人`,
        sub: rows.length ? `佔比 ${((count100 / rows.length) * 100).toFixed(1)}%` : "--",
        tone: "ok",
      },
      {
        label: `低於 ${ALERT_THRESHOLD}% 警戒人數`,
        value: `${countLtAlert} 人`,
        sub: countLtAlert > 0 ? "可點擊個人檢視逐日紀錄" : `全數皆達 ${ALERT_THRESHOLD}% 以上`,
        tone: countLtAlert > 0 ? "danger" : "ok",
      },
      {
        label: isSingle ? "當日加權簽章率" : "區間加權簽章率",
        value: agg.rate !== null ? fmtRate(agg.rate) : "--",
        sub: `已完成 ${fmtInt(agg.completed)} / 總計 ${fmtInt(agg.total)}（未完成 ${fmtInt(agg.uncompleted)}）`,
        tone: agg.rate !== null && agg.rate < ALERT_THRESHOLD ? "warn" : "hsinchu",
      },
    ]);

    const barRows = [...rows].sort((a, b) =>
      state.dpOrderAsc
        ? a.rate - b.rate || b.uncompleted - a.uncompleted
        : b.rate - a.rate || a.uncompleted - b.uncompleted
    );

    const personSelect = $("dp-person-select");
    const prevKey = state.dpSelectedPersonKey;
    personSelect.innerHTML = "";
    const uniqueKeys = [];
    for (const r of barRows) {
      const k = personKey(r);
      uniqueKeys.push(k);
      const opt = document.createElement("option");
      opt.value = k;
      opt.textContent = `[${r.campus}] ${r.name} (${r.emp_id})`;
      personSelect.appendChild(opt);
    }

    if (uniqueKeys.length) {
      if (prevKey && uniqueKeys.includes(prevKey)) {
        state.dpSelectedPersonKey = prevKey;
      } else {
        state.dpSelectedPersonKey = uniqueKeys[0];
      }
      personSelect.value = state.dpSelectedPersonKey;
    } else {
      state.dpSelectedPersonKey = null;
    }

    $("dp-bar-title").textContent = isSingle ? "個人單日簽章率排行" : "個人區間加權簽章率排行";
    const displayRows = barRows.slice(0, 30);
    $("dp-bar-subtitle").textContent =
      barRows.length > 30
        ? `顯示前 30 位（共 ${barRows.length} 位），點擊長條或表格列可檢視個人逐日走勢`
        : `共 ${barRows.length} 位，點擊長條或表格列可檢視個人逐日走勢`;

    renderChart("chart-dp-bar", {
      type: "bar",
      data: {
        labels: displayRows.map((r) => `${r.name} (${r.campus})`),
        datasets: [
          {
            label: "簽章率 (%)",
            data: displayRows.map((r) => r.rate),
            backgroundColor: displayRows.map((r) => rateColor(r.rate)),
            borderRadius: 4,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        onClick(_evt, elements) {
          if (elements && elements.length) {
            const picked = displayRows[elements[0].index];
            if (picked) {
              state.dpSelectedPersonKey = personKey(picked);
              $("dp-person-select").value = state.dpSelectedPersonKey;
              renderDpPersonTrend();
              highlightSelectedRow("table-dp", state.dpSelectedPersonKey);
            }
          }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label(ctx) {
                const r = displayRows[ctx.dataIndex];
                return `${fmtRate(r.rate)}（已完成 ${fmtInt(r.completed)} / ${fmtInt(r.total)}，未完成 ${fmtInt(r.uncompleted)}）`;
              },
            },
          },
        },
        scales: {
          x: { min: 0, max: 100, ticks: { callback: (v) => v + "%" } },
          y: { ticks: { font: { size: 11 } } },
        },
      },
    });

    renderDpPersonTrend();

    // Table
    updateSortHeaders("table-dp", state.dpSort);
    $("dp-table-title").textContent = isSingle ? `個人日簽章率明細表（${scopeText}）` : `個人區間彙總表（${scopeText}）`;
    $("dp-table-count").textContent = `共 ${fmtInt(sorted.length)} 筆（點擊任一列可追蹤該醫師逐日表現）`;
    const tbody = $("table-dp").querySelector("tbody");
    if (!sorted.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty-state">目前篩選條件下無資料</td></tr>';
      return;
    }
    tbody.innerHTML = sorted
      .map((r) => {
        const k = personKey(r);
        const sel = k === state.dpSelectedPersonKey ? "selected-row" : "";
        return `
        <tr class="clickable ${sel}" data-pkey="${escapeHtml(k)}">
          <td>${escapeHtml(r.date_col)}</td>
          <td>${campusBadge(r.campus)}</td>
          <td>${escapeHtml(r.emp_id)}</td>
          <td><strong>${escapeHtml(r.name)}</strong></td>
          <td class="num">${fmtInt(r.total)}</td>
          <td class="num">${fmtInt(r.completed)}</td>
          <td class="num">${fmtInt(r.uncompleted)}</td>
          <td class="num">${rateCellHtml(r.rate)}</td>
        </tr>`;
      })
      .join("");

    tbody.querySelectorAll("tr.clickable").forEach((tr) => {
      tr.addEventListener("click", () => {
        state.dpSelectedPersonKey = tr.dataset.pkey;
        $("dp-person-select").value = state.dpSelectedPersonKey;
        renderDpPersonTrend();
        highlightSelectedRow("table-dp", state.dpSelectedPersonKey);
      });
    });
  }

  function renderDpPersonTrend() {
    const key = state.dpSelectedPersonKey;
    if (!key) {
      $("dp-person-title").textContent = "單一醫師逐日簽章率走勢";
      $("dp-person-subtitle").textContent = "無可顯示之醫師";
      renderChart("chart-dp-trend", { type: "line", data: { labels: [], datasets: [] } });
      return;
    }
    const [campus, empId, name] = key.split("::");
    let history = DATA.daily_personal.filter((r) => r.campus === campus && r.emp_id === empId);

    if (state.dpMode === "range") {
      const start = $("dp-start").value;
      const end = $("dp-end").value;
      history = history.filter((r) => (!start || r.date >= start) && (!end || r.date <= end));
    }
    history.sort((a, b) => a.date.localeCompare(b.date));

    const notFullCount = history.filter((h) => h.rate < ALERT_THRESHOLD).length;
    $("dp-person-title").textContent = `${name}（${campus} / ${empId}）逐日簽章率`;
    $("dp-person-subtitle").textContent = `共 ${history.length} 天有病歷紀錄（其中 ${notFullCount} 天低於 ${ALERT_THRESHOLD}% 警戒線）`;

    const color = campus === "生醫" ? COLORS.biomed : COLORS.hsinchu;

    renderChart("chart-dp-trend", {
      type: "line",
      data: {
        labels: history.map((h) => h.date),
        datasets: [
          {
            label: `${name} 日簽章率`,
            data: history.map((h) => h.rate),
            borderColor: color,
            backgroundColor: campus === "生醫" ? COLORS.biomedSoft : COLORS.hsinchuSoft,
            tension: 0.15,
            pointRadius: history.map((h) => (h.rate < ALERT_THRESHOLD ? 4.5 : 2.2)),
            pointBackgroundColor: history.map((h) =>
              h.rate < 95 ? COLORS.danger : h.rate < ALERT_THRESHOLD ? COLORS.warn : color
            ),
            borderWidth: 2,
          },
          {
            label: `${ALERT_THRESHOLD}% 警戒線`,
            data: history.map(() => ALERT_THRESHOLD),
            borderColor: COLORS.refLine,
            borderDash: [6, 4],
            borderWidth: 1.6,
            pointRadius: 0,
            fill: false,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { position: "top" },
          tooltip: {
            callbacks: {
              label(ctx) {
                if (ctx.dataset.label.includes("警戒線")) return `${ALERT_THRESHOLD}% 警戒線`;
                const h = history[ctx.dataIndex];
                return `${fmtRate(h.rate)}（${fmtInt(h.completed)}/${fmtInt(h.total)}，未完成 ${fmtInt(h.uncompleted)}）`;
              },
            },
          },
        },
        scales: {
          x: { ticks: { maxTicksLimit: 10, maxRotation: 30 } },
          y: { min: 0, max: 100, ticks: { callback: (v) => v + "%" } },
        },
      },
    });
  }

  // ==================== Initialization ====================
  function renderActiveTab() {
    if (state.activeTab === "monthly-dept") renderMonthlyDept();
    else if (state.activeTab === "monthly-personal") renderMonthlyPersonal();
    else if (state.activeTab === "daily-dept") renderDailyDept();
    else if (state.activeTab === "daily-personal") renderDailyPersonal();
  }

  function initUI() {
    const meta = DATA.metadata;
    $("meta-date-range").textContent = `日期區間：${meta.date_min || "--"} ~ ${meta.date_max || "--"}`;
    $("meta-valid-days").textContent = `有效報表：${meta.valid_days} 天`;
    $("meta-updated").textContent = `更新時間：${meta.generated_at}`;
    $("footer-stats").textContent = `共掃描 ${meta.total_files_scanned} 份報表｜有效 ${meta.valid_days} 天｜略過 ${meta.skipped_files.length} 份`;

    if (meta.skipped_files && meta.skipped_files.length) {
      const pill = $("meta-skipped-pill");
      pill.textContent = `⚠ 略過 ${meta.skipped_files.length} 份損毀檔`;
      pill.classList.remove("hidden");

      const banner = $("skipped-banner");
      banner.innerHTML =
        `<strong>提醒：</strong>以下 ${meta.skipped_files.length} 份原始報表因檔案加密標頭異常或無法解析，已自動略過：` +
        meta.skipped_files.map((s) => `<code>${escapeHtml(s.file)}</code>（${escapeHtml(s.error_type)}）`).join("、");

      pill.addEventListener("click", () => {
        banner.classList.toggle("visible");
      });
    }

    // Tabs
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeTab = btn.dataset.tab;
        document.querySelectorAll(".tab-btn").forEach((b) => {
          const active = b === btn;
          b.classList.toggle("active", active);
          b.setAttribute("aria-selected", String(active));
        });
        document.querySelectorAll(".tab-panel").forEach((p) => {
          p.classList.toggle("active", p.id === `panel-${state.activeTab}`);
        });
        renderActiveTab();
      });
    });

    // Init Tab 1 controls (預設最近月份，無「全部月份」)
    const latestMonth = getLatestMonth();
    const latestMonthRange = getMonthDateRange(latestMonth);

    populateMonthSelect($("md-month"));
    $("md-month").value = latestMonth;
    $("md-start").value = latestMonthRange.start || "";
    $("md-end").value = latestMonthRange.end || "";
    $("md-campus").addEventListener("change", renderMonthlyDept);
    $("md-month").addEventListener("change", () => {
      const rng = getMonthDateRange($("md-month").value);
      $("md-start").value = rng.start || "";
      $("md-end").value = rng.end || "";
      renderMonthlyDept();
    });
    $("md-start").addEventListener("change", renderMonthlyDept);
    $("md-end").addEventListener("change", renderMonthlyDept);
    $("md-month-end-only").addEventListener("change", renderMonthlyDept);
    $("md-reset").addEventListener("click", () => {
      $("md-campus").value = "ALL";
      $("md-month").value = latestMonth;
      $("md-start").value = latestMonthRange.start || "";
      $("md-end").value = latestMonthRange.end || "";
      $("md-month-end-only").checked = false;
      renderMonthlyDept();
    });
    $("md-export").addEventListener("click", () => {
      downloadCsv(
        "小兒部_科部月累計簽章率.csv",
        [
          { label: "參考日期", key: "date" },
          { label: "月份", key: "month" },
          { label: "院區", key: "campus" },
          { label: "總筆數", key: "total" },
          { label: "24hr已完成筆數", key: "completed" },
          { label: "未完成筆數", key: "uncompleted" },
          { label: "月累計簽章率(%)", key: "rate" },
        ],
        sortRows(getMdFilteredRows(), state.mdSort)
      );
    });
    bindTableSort("table-md", state.mdSort, renderMonthlyDept);

    // Init Tab 2 controls (月份快選預設最近月份，參考日期連動該月最新一日)
    populateMonthSelect($("mp-month"));
    $("mp-month").value = latestMonth;
    populateDateSelect($("mp-date"), true, latestMonth);
    $("mp-month").addEventListener("change", () => {
      populateDateSelect($("mp-date"), true, $("mp-month").value);
      renderMonthlyPersonal();
    });
    $("mp-date").addEventListener("change", renderMonthlyPersonal);
    $("mp-prev-date").addEventListener("click", () => stepDateSelect($("mp-date"), -1, renderMonthlyPersonal));
    $("mp-next-date").addEventListener("click", () => stepDateSelect($("mp-date"), 1, renderMonthlyPersonal));
    $("mp-campus").addEventListener("change", renderMonthlyPersonal);
    $("mp-threshold").addEventListener("change", renderMonthlyPersonal);
    $("mp-search").addEventListener("input", renderMonthlyPersonal);
    $("mp-toggle-order").addEventListener("click", () => {
      state.mpOrderAsc = !state.mpOrderAsc;
      $("mp-toggle-order").textContent = state.mpOrderAsc ? "切換排序：低→高" : "切換排序：高→低";
      renderMonthlyPersonal();
    });
    $("mp-person-select").addEventListener("change", () => {
      state.mpSelectedPersonKey = $("mp-person-select").value;
      renderMpPersonTrend();
      highlightSelectedRow("table-mp", state.mpSelectedPersonKey);
    });
    $("mp-reset").addEventListener("click", () => {
      $("mp-month").value = latestMonth;
      populateDateSelect($("mp-date"), true, latestMonth);
      $("mp-campus").value = "ALL";
      $("mp-threshold").value = "ALL";
      $("mp-search").value = "";
      renderMonthlyPersonal();
    });
    $("mp-export").addEventListener("click", () => {
      downloadCsv(
        `小兒部_個人月累計簽章率_${$("mp-date").value}.csv`,
        [
          { label: "參考日期", key: "date" },
          { label: "月份", key: "month" },
          { label: "院區", key: "campus" },
          { label: "員工編號", key: "emp_id" },
          { label: "姓名", key: "name" },
          { label: "總筆數", key: "total" },
          { label: "24hr已完成筆數", key: "completed" },
          { label: "未完成筆數", key: "uncompleted" },
          { label: "月累計簽章率(%)", key: "rate" },
        ],
        sortRows(getMpFilteredRows(), state.mpSort)
      );
    });
    bindTableSort("table-mp", state.mpSort, renderMonthlyPersonal);

    // Init Tab 3 controls (月份快選無「全部月份」，預設最近月份)
    populateMonthSelect($("dd-month"));
    $("dd-month").value = latestMonth;
    $("dd-start").value = latestMonthRange.start || "";
    $("dd-end").value = latestMonthRange.end || "";
    $("dd-campus").addEventListener("change", renderDailyDept);
    $("dd-month").addEventListener("change", () => {
      const rng = getMonthDateRange($("dd-month").value);
      $("dd-start").value = rng.start || "";
      $("dd-end").value = rng.end || "";
      renderDailyDept();
    });
    $("dd-start").addEventListener("change", renderDailyDept);
    $("dd-end").addEventListener("change", renderDailyDept);
    $("dd-reset").addEventListener("click", () => {
      $("dd-campus").value = "ALL";
      $("dd-month").value = latestMonth;
      $("dd-start").value = latestMonthRange.start || "";
      $("dd-end").value = latestMonthRange.end || "";
      renderDailyDept();
    });
    $("dd-export").addEventListener("click", () => {
      downloadCsv(
        "小兒部_科部日簽章率.csv",
        [
          { label: "參考日期", key: "date" },
          { label: "院區", key: "campus" },
          { label: "總筆數", key: "total" },
          { label: "24hr已完成筆數", key: "completed" },
          { label: "未完成筆數", key: "uncompleted" },
          { label: "日簽章率(%)", key: "rate" },
        ],
        sortRows(getDdFilteredRows(), state.ddSort)
      );
    });
    bindTableSort("table-dd", state.ddSort, renderDailyDept);

    // Init Tab 4 controls (預設單日檢視、最近一天；區間模式預設最近月份)
    populateDateSelect($("dp-date"), false);
    populateMonthSelect($("dp-month"));
    $("dp-month").value = latestMonth;
    $("dp-start").value = latestMonthRange.start || "";
    $("dp-end").value = latestMonthRange.end || "";

    $("dp-mode-group").querySelectorAll("button").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.dpMode = btn.dataset.mode;
        $("dp-mode-group")
          .querySelectorAll("button")
          .forEach((b) => b.classList.toggle("active", b === btn));
        renderDailyPersonal();
      });
    });

    $("dp-date").addEventListener("change", renderDailyPersonal);
    $("dp-prev-date").addEventListener("click", () => stepDateSelect($("dp-date"), -1, renderDailyPersonal));
    $("dp-next-date").addEventListener("click", () => stepDateSelect($("dp-date"), 1, renderDailyPersonal));
    $("dp-month").addEventListener("change", () => {
      const rng = getMonthDateRange($("dp-month").value);
      $("dp-start").value = rng.start || "";
      $("dp-end").value = rng.end || "";
      renderDailyPersonal();
    });
    $("dp-start").addEventListener("change", renderDailyPersonal);
    $("dp-end").addEventListener("change", renderDailyPersonal);
    $("dp-campus").addEventListener("change", renderDailyPersonal);
    $("dp-threshold").addEventListener("change", renderDailyPersonal);
    $("dp-search").addEventListener("input", renderDailyPersonal);
    $("dp-toggle-order").addEventListener("click", () => {
      state.dpOrderAsc = !state.dpOrderAsc;
      $("dp-toggle-order").textContent = state.dpOrderAsc ? "切換排序：低→高" : "切換排序：高→低";
      renderDailyPersonal();
    });
    $("dp-person-select").addEventListener("change", () => {
      state.dpSelectedPersonKey = $("dp-person-select").value;
      renderDpPersonTrend();
      highlightSelectedRow("table-dp", state.dpSelectedPersonKey);
    });
    $("dp-reset").addEventListener("click", () => {
      $("dp-date").selectedIndex = 0;
      $("dp-month").value = latestMonth;
      $("dp-start").value = latestMonthRange.start || "";
      $("dp-end").value = latestMonthRange.end || "";
      $("dp-campus").value = "ALL";
      $("dp-threshold").value = "ALL";
      $("dp-search").value = "";
      renderDailyPersonal();
    });
    $("dp-export").addEventListener("click", () => {
      const isSingle = state.dpMode === "single";
      downloadCsv(
        isSingle ? `小兒部_個人日簽章率_${$("dp-date").value}.csv` : "小兒部_個人日簽章率_區間彙總.csv",
        [
          { label: isSingle ? "參考日期" : "出勤天數", key: "date_col" },
          { label: "院區", key: "campus" },
          { label: "員工編號", key: "emp_id" },
          { label: "姓名", key: "name" },
          { label: "總筆數", key: "total" },
          { label: "24hr已完成筆數", key: "completed" },
          { label: "未完成筆數", key: "uncompleted" },
          { label: "簽章率(%)", key: "rate" },
        ],
        sortRows(getDpDisplayRows(), state.dpSort)
      );
    });
    bindTableSort("table-dp", state.dpSort, renderDailyPersonal);

    renderActiveTab();
  }

  async function bootstrap() {
    if (window.EMR_BI_DATA) {
      DATA = window.EMR_BI_DATA;
      initUI();
      return;
    }
    try {
      const resp = await fetch("data/emr_data.json");
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      DATA = await resp.json();
      initUI();
    } catch (err) {
      document.querySelector(".main-container").innerHTML =
        `<div class="card empty-state">找不到 BI 資料檔（<code>docs/data/emr_data.js</code>）。請先執行 <code>python build_bi.py</code> 產生資料後重新整理。<br/><small>${escapeHtml(err.message)}</small></div>`;
    }
  }

  document.addEventListener("DOMContentLoaded", bootstrap);
})();
