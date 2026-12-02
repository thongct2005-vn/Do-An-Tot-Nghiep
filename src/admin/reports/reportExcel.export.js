// reportExcel.export.js: Dựng Workbook Excel quản trị 6 sheet chuẩn biểu mẫu (xếp dọc, công thức liên kết xuyên sheet,
// xuất toàn bộ Merchant trong kỳ, tự động mở rộng cột chống dồn cột và chống hiển thị ###).
const ExcelJS = require("exceljs");
const { formatDay } = require("../../utils/files/exportExcel");

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

const VND_FMT = '#,##0 "₫"';
const SIGNED_VND_FMT = '+#,##0 "₫";-#,##0 "₫";0 "₫"';
const INT_FMT = "#,##0";
const SIGNED_INT_FMT = "+#,##0;-#,##0;0";
const PCT_FMT = "0.00%";
const SIGNED_PCT_FMT = "+0.00%;-0.00%;0.00%";
const GROWTH_FMT = "+0.00%;-0.00%;0.00%";

const SHEET_NAMES = Object.freeze({
  SUMMARY: "01_Tong_hop_Quan_tri",
  FEE_REVENUE: "02_Doanh_thu_phi",
  CASHFLOW: "03_Dong_tien_GD",
  MERCHANTS: "04_Doi_tac_Merchant",
  GATEWAY: "05_Cong_thanh_toan",
  GROWTH: "06_Tang_truong_HD",
});

const GROUP_BY_LABELS = Object.freeze({
  day: "Theo ngày",
  week: "Theo tuần",
  month: "Theo tháng",
  quarter: "Theo quý",
  year: "Theo năm",
});

const COLORS = Object.freeze({
  NAVY: "FF1E3A8A",
  SLATE_DARK: "FF0F172A",
  SLATE_MUTED: "FF475569",
  BLUE_LIGHT: "FFEFF6FF",
  BLUE_SUBHEADER: "FFDBEAFE",
  SHARE_BG: "FFF1F5F9",
  ZEBRA: "FFF8FAFC",
  BORDER: "FFCBD5E1",
  BORDER_ACCENT: "FF93C5FD",
  WHITE: "FFFFFFFF",
  ALERT_BG: "FFFEE2E2",
  ALERT_TEXT: "FFB91C1C",
  OK_BG: "FFDCFCE7",
  OK_TEXT: "FF15803D",
});

const BORDER_THIN = { style: "thin", color: { argb: COLORS.BORDER } };
const BORDER_HEADER_SIDE = { style: "thin", color: { argb: "FF3B82F6" } };
const BORDER_HEADER_EDGE = { style: "thin", color: { argb: COLORS.NAVY } };
const BORDER_TOTAL_TOP = { style: "medium", color: { argb: COLORS.BORDER_ACCENT } };
const BORDER_TOTAL_BOTTOM = { style: "double", color: { argb: COLORS.BORDER_ACCENT } };

const DATA_BORDER = {
  bottom: BORDER_THIN,
  left: BORDER_THIN,
  right: BORDER_THIN,
};
const TOTAL_BORDER = {
  top: BORDER_TOTAL_TOP,
  bottom: BORDER_TOTAL_BOTTOM,
  left: BORDER_THIN,
  right: BORDER_THIN,
};
const HEADER_BORDER = {
  top: BORDER_HEADER_EDGE,
  bottom: BORDER_HEADER_EDGE,
  left: BORDER_HEADER_SIDE,
  right: BORDER_HEADER_SIDE,
};

const FILL_HEADER = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.NAVY } };
const FILL_SUBHEADER = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.BLUE_SUBHEADER } };
const FILL_ZEBRA = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.ZEBRA } };
const FILL_TOTAL = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.BLUE_LIGHT } };
const FILL_SHARE = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.SHARE_BG } };
const FILL_ALERT = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.ALERT_BG } };
const FILL_OK = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.OK_BG } };

function formatVnTimestamp(isoStr) {
  const date = isoStr ? new Date(isoStr) : new Date();
  const vn = new Date(date.getTime() + VN_OFFSET_MS).toISOString();
  return `${vn.slice(11, 19)} - ${formatDay(vn.slice(0, 10))} (UTC+7)`;
}

function safeDivide(num, den) {
  const n = Number(num || 0);
  const d = Number(den || 0);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return 0;
  return n / d;
}

function safeGrowth(curr, prev) {
  const c = Number(curr);
  const p = Number(prev);
  if (!Number.isFinite(c) || !Number.isFinite(p) || p === 0) {
    return "Chưa đủ dữ liệu";
  }
  return (c - p) / p;
}

function formatGroupedInt(n) {
  const rounded = Math.round(Number(n) || 0);
  const absStr = Math.abs(rounded)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return rounded < 0 ? `-${absStr}` : absStr;
}

/**
 * Ước lượng chiều dài chuỗi hiển thị thực tế trong Excel sau khi áp numFmt để đảm bảo không bao giờ dồn cột hay ra ###.
 */
function estimateCellDisplayLength(cell) {
  let raw = cell.value;
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === "object" && raw !== null) {
    if ("result" in raw) {
      raw = raw.result;
    } else if (Array.isArray(raw.richText)) {
      raw = raw.richText.map((p) => p.text || "").join("");
    } else {
      return 0;
    }
  }
  if (raw === null || raw === undefined) return 0;

  if (typeof raw === "number") {
    const fmt = String(cell.numFmt || "");
    if (fmt.includes("%")) {
      const pctStr = `${raw >= 0 && fmt.startsWith("+") ? "+" : ""}${(raw * 100).toFixed(2)}%`;
      return pctStr.length;
    }
    const base = formatGroupedInt(raw);
    const signExtra = raw > 0 && fmt.startsWith("+") ? 1 : 0;
    const currencyExtra = fmt.includes("₫") ? 2 : 0;
    return base.length + signExtra + currencyExtra;
  }

  const text = String(raw);
  const lines = text.split(/\r?\n/);
  let longest = 0;
  for (const line of lines) {
    if (line.length > longest) longest = line.length;
  }
  return longest;
}

/**
 * Tự động đo và đặt bề rộng từng cột đủ thoáng theo giá trị dài nhất đã định dạng và tiêu đề,
 * bỏ qua ô merge ngang (banner), đồng thời nâng chiều cao dòng cho cột văn bản dài có wrapText.
 */
function autoFitColumns(ws, colConfigs, { headerRows = [], skipMergeRows = new Set() } = {}) {
  const colCount = colConfigs.length;
  const maxLengths = colConfigs.map((c) => Number(c.minWidth || 14));
  const headerSet = new Set(headerRows);

  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (skipMergeRows.has(rowNumber)) return;
    const isHeader = headerSet.has(rowNumber);

    for (let c = 1; c <= colCount; c += 1) {
      const cell = row.getCell(c);
      // Bỏ qua ô thuộc vùng merge ngang (banner tiêu đề / khung chữ ký)
      if (cell.isMerged) {
        const master = cell.master;
        if (master && master.address !== cell.address) continue;
        // Kiểm tra xem master có đang merge sang cột kế tiếp hay không
        if (c < colCount && row.getCell(c + 1).isMerged && row.getCell(c + 1).master === master) {
          continue;
        }
      }

      const cfg = colConfigs[c - 1];
      const len = estimateCellDisplayLength(cell);
      if (len <= 0) continue;

      if (isHeader) {
        // Header cho phép xuống dòng gọn (tối đa 2 dòng), đảm bảo không bị ép từng từ quá hẹp
        const words = String(cell.value || "").split(/\s+/);
        const longestWord = words.reduce((m, w) => Math.max(m, w.length), 0);
        const twoLineWidth = Math.ceil(len / 1.8) + 4;
        const needed = Math.max(longestWord + 4, Math.min(len + 4, twoLineWidth));
        if (needed > maxLengths[c - 1]) {
          maxLengths[c - 1] = needed;
        }
      } else {
        const padding = cfg.isMoney ? 6 : 5;
        let needed = len + padding;
        if (cfg.maxWidth && needed > cfg.maxWidth) {
          needed = cfg.maxWidth;
        }
        if (needed > maxLengths[c - 1]) {
          maxLengths[c - 1] = needed;
        }
      }
    }
  });

  for (let c = 1; c <= colCount; c += 1) {
    const cfg = colConfigs[c - 1];
    const finalWidth = cfg.maxWidth
      ? Math.min(cfg.maxWidth, Math.max(cfg.minWidth || 14, maxLengths[c - 1]))
      : Math.max(cfg.minWidth || 14, maxLengths[c - 1]);
    ws.getColumn(c).width = Math.ceil(finalWidth);
  }

  // Tự tăng chiều cao dòng cho các cột văn bản dài có wrapText (ví dụ tên Merchant dài, ghi chú)
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (skipMergeRows.has(rowNumber) || headerSet.has(rowNumber)) return;
    let maxLines = 1;
    for (let c = 1; c <= colCount; c += 1) {
      const cfg = colConfigs[c - 1];
      if (!cfg.wrapText) continue;
      const cell = row.getCell(c);
      if (cell.isMerged) continue;
      const rawVal =
        cell.value && typeof cell.value === "object" && "result" in cell.value
          ? cell.value.result
          : cell.value;
      if (typeof rawVal !== "string" || rawVal.length === 0) continue;
      const effectiveCols = Math.max(12, (ws.getColumn(c).width || 24) - 3);
      const lines = rawVal
        .split(/\r?\n/)
        .reduce((acc, seg) => acc + Math.max(1, Math.ceil(seg.length / effectiveCols)), 0);
      if (lines > maxLines) maxLines = lines;
    }
    if (maxLines > 1) {
      const targetHeight = Math.max(row.height || 22, maxLines * 16 + 8);
      row.height = targetHeight;
    }
  });
}

function applyPrintSetup(ws, { printTitle, periodLabel, reportId, printTitlesRow = "1:4" }) {
  ws.pageSetup = {
    paperSize: 9, // A4
    orientation: "landscape",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    printTitlesRow,
    margins: {
      left: 0.35,
      right: 0.35,
      top: 0.6,
      bottom: 0.6,
      header: 0.25,
      footer: 0.25,
    },
  };
  ws.headerFooter = {
    oddHeader: `&L&B${printTitle}&R&IKỳ: ${periodLabel}`,
    oddFooter: `&L&IMã báo cáo: ${reportId}  •  Đơn vị: VND&R&ITrang &P / &N`,
  };
}

function applySheetBanner(ws, { title, subtitle, lastCol }) {
  ws.mergeCells(1, 1, 1, lastCol);
  const titleCell = ws.getCell(1, 1);
  titleCell.value = title;
  titleCell.font = { bold: true, size: 14, color: { argb: COLORS.SLATE_DARK } };
  titleCell.alignment = { vertical: "middle", horizontal: "left" };
  ws.getRow(1).height = 28;

  ws.mergeCells(2, 1, 2, lastCol);
  const subCell = ws.getCell(2, 1);
  subCell.value = subtitle;
  subCell.font = { italic: true, size: 10, color: { argb: COLORS.SLATE_MUTED } };
  subCell.alignment = { vertical: "middle", horizontal: "left" };
  ws.getRow(2).height = 20;
}

function styleSectionBanner(ws, rowIdx, lastCol, text) {
  ws.mergeCells(rowIdx, 1, rowIdx, lastCol);
  const row = ws.getRow(rowIdx);
  row.height = 24;
  const cell = ws.getCell(rowIdx, 1);
  cell.value = text;
  cell.font = { bold: true, size: 11, color: { argb: COLORS.NAVY } };
  cell.fill = FILL_SUBHEADER;
  cell.alignment = { vertical: "middle", horizontal: "left" };
  cell.border = {
    top: BORDER_THIN,
    bottom: BORDER_THIN,
    left: BORDER_THIN,
    right: BORDER_THIN,
  };
}

function styleTableHeader(row, colCount) {
  row.height = 34;
  for (let c = 1; c <= colCount; c += 1) {
    const cell = row.getCell(c);
    cell.font = { bold: true, size: 10.5, color: { argb: COLORS.WHITE } };
    cell.fill = FILL_HEADER;
    cell.alignment = {
      vertical: "middle",
      horizontal: "center",
      wrapText: true,
    };
    cell.border = HEADER_BORDER;
  }
}

function styleDataRow(row, idx, colCount) {
  row.height = 22;
  const zebra = idx % 2 === 1;
  for (let c = 1; c <= colCount; c += 1) {
    const cell = row.getCell(c);
    if (zebra) cell.fill = FILL_ZEBRA;
    cell.border = DATA_BORDER;
    cell.font = { size: 10, color: { argb: COLORS.SLATE_DARK } };
    cell.alignment = { vertical: "middle" };
  }
}

function styleTotalRow(row, colCount) {
  row.height = 25;
  for (let c = 1; c <= colCount; c += 1) {
    const cell = row.getCell(c);
    cell.font = { bold: true, size: 10.5, color: { argb: COLORS.SLATE_DARK } };
    cell.fill = FILL_TOTAL;
    cell.border = TOTAL_BORDER;
    cell.alignment = { vertical: "middle" };
  }
}

function styleShareRow(row, colCount) {
  row.height = 22;
  for (let c = 1; c <= colCount; c += 1) {
    const cell = row.getCell(c);
    cell.font = { bold: true, size: 10, color: { argb: COLORS.NAVY } };
    cell.fill = FILL_SHARE;
    cell.border = DATA_BORDER;
    cell.alignment = { vertical: "middle" };
  }
}

function setNumCell(cell, value, fmt, { bold = false, horizontal = "right" } = {}) {
  cell.value = value;
  cell.numFmt = fmt;
  cell.alignment = { vertical: "middle", horizontal };
  if (bold) {
    cell.font = { ...(cell.font || {}), bold: true };
  }
}

// --- SHEET 02: DOANH THU PHÍ (9 cột) ---
function buildFeeRevenueSheet(wb, payload, periodLabel, groupLabel) {
  const { feeRevenue, meta } = payload;
  const ws = wb.addWorksheet(SHEET_NAMES.FEE_REVENUE, {
    views: [{ state: "frozen", ySplit: 4 }],
  });

  const colSpecs = [
    { header: "Thời gian", minWidth: 16 },
    { header: "Phí QR Thanh toán", minWidth: 22, isMoney: true },
    { header: "Phí QR Chuyển tiền", minWidth: 22, isMoney: true },
    { header: "Phí Người dùng", minWidth: 20, isMoney: true },
    { header: "Phí Rút tiền", minWidth: 20, isMoney: true },
    { header: "Phí DV Ví trả sau", minWidth: 20, isMoney: true },
    { header: "Phí Trễ hạn VTS", minWidth: 20, isMoney: true },
    { header: "Tổng phí thực thu", minWidth: 24, isMoney: true },
    { header: "Số lượt thu phí", minWidth: 16 },
  ];

  applySheetBanner(ws, {
    title: "2. BẢNG KÊ CHI TIẾT DOANH THU PHÍ THỰC THU (6 NGUỒN PHÍ)",
    subtitle: `Kỳ báo cáo: ${periodLabel}  •  Nhóm thời gian: ${groupLabel}  •  Đơn vị tiền: VND`,
    lastCol: colSpecs.length,
  });

  const headerRow = ws.getRow(4);
  headerRow.values = colSpecs.map((c) => c.header);
  styleTableHeader(headerRow, colSpecs.length);

  const firstRow = 5;
  const rows = feeRevenue.rows || [];
  rows.forEach((item, idx) => {
    const r = firstRow + idx;
    const row = ws.getRow(r);
    styleDataRow(row, idx, colSpecs.length);

    row.getCell(1).value = item.label;
    row.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
    setNumCell(row.getCell(2), item.qr_fee_payment, VND_FMT);
    setNumCell(row.getCell(3), item.qr_fee_transfer, VND_FMT);
    setNumCell(row.getCell(4), item.user_fee, VND_FMT);
    setNumCell(row.getCell(5), item.withdraw_fee, VND_FMT);
    setNumCell(row.getCell(6), item.postpaid_service_fee, VND_FMT);
    setNumCell(row.getCell(7), item.postpaid_late_fee, VND_FMT);
    setNumCell(
      row.getCell(8),
      { formula: `SUM(B${r}:G${r})`, result: item.total_fee },
      VND_FMT,
      { bold: true },
    );
    setNumCell(row.getCell(9), item.entry_count, INT_FMT);
  });

  const lastDataRow = rows.length > 0 ? firstRow + rows.length - 1 : firstRow;
  const totalRow = rows.length > 0 ? lastDataRow + 1 : firstRow;
  const shareRow = totalRow + 1;
  const t = feeRevenue.totals;

  const totRow = ws.getRow(totalRow);
  styleTotalRow(totRow, colSpecs.length);
  totRow.getCell(1).value = "Tổng cộng";
  totRow.getCell(1).alignment = { vertical: "middle", horizontal: "left" };

  const sumCols = [
    [2, "B", t.qr_fee_payment, VND_FMT],
    [3, "C", t.qr_fee_transfer, VND_FMT],
    [4, "D", t.user_fee, VND_FMT],
    [5, "E", t.withdraw_fee, VND_FMT],
    [6, "F", t.postpaid_service_fee, VND_FMT],
    [7, "G", t.postpaid_late_fee, VND_FMT],
    [8, "H", t.total_fee, VND_FMT],
    [9, "I", t.entry_count, INT_FMT],
  ];
  for (const [colIdx, colLetter, val, fmt] of sumCols) {
    const formula =
      rows.length > 0 ? `SUM(${colLetter}${firstRow}:${colLetter}${lastDataRow})` : undefined;
    setNumCell(
      totRow.getCell(colIdx),
      formula ? { formula, result: val } : val,
      fmt,
      { bold: true },
    );
  }

  const shRow = ws.getRow(shareRow);
  styleShareRow(shRow, colSpecs.length);
  shRow.getCell(1).value = "Tỷ lệ (%)";
  shRow.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
  for (const [colIdx, colLetter, val] of sumCols.slice(0, 6)) {
    setNumCell(
      shRow.getCell(colIdx),
      {
        formula: `IF($H$${totalRow}=0,0,${colLetter}${totalRow}/$H$${totalRow})`,
        result: safeDivide(val, t.total_fee),
      },
      PCT_FMT,
    );
  }
  setNumCell(
    shRow.getCell(8),
    { formula: `IF($H$${totalRow}=0,0,1)`, result: t.total_fee > 0 ? 1 : 0 },
    PCT_FMT,
  );
  shRow.getCell(9).value = "—";
  shRow.getCell(9).alignment = { vertical: "middle", horizontal: "center" };

  if (rows.length > 0) {
    ws.autoFilter = {
      from: { row: 4, column: 1 },
      to: { row: lastDataRow, column: colSpecs.length },
    };
  }

  autoFitColumns(ws, colSpecs, { headerRows: [4], skipMergeRows: new Set([1, 2]) });
  applyPrintSetup(ws, {
    printTitle: "2. Doanh thu phí thực thu — LumaPay",
    periodLabel,
    reportId: meta.report_id,
    printTitlesRow: "1:4",
  });

  return { totalRow, shareRow };
}

// --- SHEET 03: DÒNG TIỀN & GIAO DỊCH (10 cột) ---
function buildCashflowSheet(wb, payload, periodLabel, groupLabel) {
  const { cashflow, liquidity = {}, meta } = payload;
  const ws = wb.addWorksheet(SHEET_NAMES.CASHFLOW, {
    views: [{ state: "frozen", ySplit: 4 }],
  });

  const colSpecs = [
    { header: "Thời gian", minWidth: 16, maxWidth: 42, wrapText: true },
    { header: "Nạp tiền", minWidth: 24, isMoney: true },
    { header: "Rút tiền", minWidth: 24, isMoney: true },
    { header: "Dòng tiền ròng", minWidth: 25, isMoney: true },
    { header: "Thanh toán QR", minWidth: 24, maxWidth: 42, isMoney: true, wrapText: true },
    { header: "Chuyển tiền", minWidth: 24, isMoney: true },
    { header: "Hoàn tiền Merchant", minWidth: 22, isMoney: true },
    { header: "GD thành công", minWidth: 16 },
    { header: "GD thất bại", minWidth: 15 },
    { header: "Tỷ lệ thành công (%)", minWidth: 18 },
  ];

  applySheetBanner(ws, {
    title: "3. BẢNG KÊ CHI TIẾT DÒNG TIỀN & GIAO DỊCH",
    subtitle: `Kỳ báo cáo: ${periodLabel}  •  Nhóm thời gian: ${groupLabel}  •  Tách riêng Hoàn tiền thanh toán Merchant`,
    lastCol: colSpecs.length,
  });

  const headerRow = ws.getRow(4);
  headerRow.values = colSpecs.map((c) => c.header);
  styleTableHeader(headerRow, colSpecs.length);

  const firstRow = 5;
  const rows = cashflow.rows || [];
  rows.forEach((item, idx) => {
    const r = firstRow + idx;
    const row = ws.getRow(r);
    styleDataRow(row, idx, colSpecs.length);

    row.getCell(1).value = item.label;
    row.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
    setNumCell(row.getCell(2), item.topup, VND_FMT);
    setNumCell(row.getCell(3), item.withdraw, VND_FMT);
    setNumCell(
      row.getCell(4),
      { formula: `B${r}-C${r}`, result: item.net_flow },
      SIGNED_VND_FMT,
      { bold: true },
    );
    setNumCell(row.getCell(5), item.payment, VND_FMT);
    setNumCell(row.getCell(6), item.transfer, VND_FMT);
    setNumCell(row.getCell(7), item.payment_reversal, VND_FMT);
    setNumCell(row.getCell(8), item.success_count, INT_FMT);
    setNumCell(row.getCell(9), item.failed_count, INT_FMT);

    const pending = Number(item.pending_count || 0);
    const denomExpr = pending > 0 ? `H${r}+I${r}+${pending}` : `H${r}+I${r}`;
    setNumCell(
      row.getCell(10),
      {
        formula: `IF((${denomExpr})=0,0,H${r}/(${denomExpr}))`,
        result: safeDivide(item.success_count, item.total_count),
      },
      PCT_FMT,
    );
  });

  const lastDataRow = rows.length > 0 ? firstRow + rows.length - 1 : firstRow;
  const totalRow = rows.length > 0 ? lastDataRow + 1 : firstRow;
  const shareRow = totalRow + 1;
  const t = cashflow.totals;

  const totRow = ws.getRow(totalRow);
  styleTotalRow(totRow, colSpecs.length);
  totRow.getCell(1).value = "Tổng cộng";
  totRow.getCell(1).alignment = { vertical: "middle", horizontal: "left" };

  const sumDefs = [
    [2, "B", t.topup, VND_FMT],
    [3, "C", t.withdraw, VND_FMT],
    [5, "E", t.payment, VND_FMT],
    [6, "F", t.transfer, VND_FMT],
    [7, "G", t.payment_reversal, VND_FMT],
    [8, "H", t.success_count, INT_FMT],
    [9, "I", t.failed_count, INT_FMT],
  ];
  for (const [colIdx, colLetter, val, fmt] of sumDefs) {
    const formula =
      rows.length > 0 ? `SUM(${colLetter}${firstRow}:${colLetter}${lastDataRow})` : undefined;
    setNumCell(
      totRow.getCell(colIdx),
      formula ? { formula, result: val } : val,
      fmt,
      { bold: true },
    );
  }
  setNumCell(
    totRow.getCell(4),
    { formula: `B${totalRow}-C${totalRow}`, result: t.net_flow },
    SIGNED_VND_FMT,
    { bold: true },
  );
  const totPending = Number(t.pending_count || 0);
  const totDenomExpr =
    totPending > 0 ? `H${totalRow}+I${totalRow}+${totPending}` : `H${totalRow}+I${totalRow}`;
  const totalSr = safeDivide(t.success_count, t.total_count);
  setNumCell(
    totRow.getCell(10),
    {
      formula: `IF((${totDenomExpr})=0,0,H${totalRow}/(${totDenomExpr}))`,
      result: totalSr,
    },
    PCT_FMT,
    { bold: true },
  );

  const shRow = ws.getRow(shareRow);
  styleShareRow(shRow, colSpecs.length);
  shRow.getCell(1).value = "Tỷ lệ (%)";
  shRow.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
  const totalVol = t.topup + t.withdraw + t.payment + t.transfer + t.payment_reversal;
  const volSumExpr = `(B${totalRow}+C${totalRow}+E${totalRow}+F${totalRow}+G${totalRow})`;
  for (const [colIdx, colLetter, val] of [
    [2, "B", t.topup],
    [3, "C", t.withdraw],
    [5, "E", t.payment],
    [6, "F", t.transfer],
    [7, "G", t.payment_reversal],
  ]) {
    setNumCell(
      shRow.getCell(colIdx),
      {
        formula: `IF(${volSumExpr}=0,0,${colLetter}${totalRow}/${volSumExpr})`,
        result: safeDivide(val, totalVol),
      },
      PCT_FMT,
    );
  }
  for (const cIdx of [4, 8, 9]) {
    shRow.getCell(cIdx).value = "—";
    shRow.getCell(cIdx).alignment = { vertical: "middle", horizontal: "center" };
  }
  setNumCell(shRow.getCell(10), { formula: `J${totalRow}`, result: totalSr }, PCT_FMT);

  if (rows.length > 0) {
    ws.autoFilter = {
      from: { row: 4, column: 1 },
      to: { row: lastDataRow, column: colSpecs.length },
    };
  }

  // --- MỤC 3.2: TỔNG QUAN SỐ DƯ & THANH KHOẢN HIỆN TẠI (XẾP DỌC DƯỚI BẢNG DÒNG TIỀN) ---
  const skipMergeRows = new Set([1, 2]);
  const headerRows = [4];
  const liqSnapshotText = formatVnTimestamp(liquidity.snapshot_at || meta.snapshot_at);

  const liqBannerRow = shareRow + 3;
  styleSectionBanner(
    ws,
    liqBannerRow,
    colSpecs.length,
    `3.2 TỔNG QUAN SỐ DƯ & THANH KHOẢN HIỆN TẠI (CHỐT LÚC ${liqSnapshotText} — KHÔNG PHỤ THUỘC KỲ LỌC)`,
  );
  skipMergeRows.add(liqBannerRow);

  const liqColCount = 5;
  const liqHeaderRowIdx = liqBannerRow + 1;
  headerRows.push(liqHeaderRowIdx);
  const liqHeadRow = ws.getRow(liqHeaderRowIdx);
  liqHeadRow.values = [
    "Hạng mục ví",
    "Số lượng ví",
    "Số dư hiện tại (VND)",
    "Tỷ trọng (%)",
    "Bản chất / Ghi chú",
  ];
  styleTableHeader(liqHeadRow, liqColCount);

  const userWalletCount = Number(liquidity.user_wallet_count || 0);
  const userBalance = Number(liquidity.user_balance || 0);
  const merchantWalletCount = Number(liquidity.merchant_wallet_count || 0);
  const merchantBalance = Number(liquidity.merchant_balance || 0);
  const customerWalletCount =
    liquidity.customer_wallet_count !== undefined
      ? Number(liquidity.customer_wallet_count)
      : userWalletCount + merchantWalletCount;
  const customerFloatBalance =
    liquidity.customer_float_balance !== undefined
      ? Number(liquidity.customer_float_balance)
      : userBalance + merchantBalance;

  const feeWalletCount = Number(liquidity.system_fee_wallet_count || 0);
  const feeBalance = Number(liquidity.system_fee_balance || 0);
  const postpaidWalletCount = Number(liquidity.system_postpaid_wallet_count || 0);
  const postpaidBalance = Number(liquidity.system_postpaid_balance || 0);
  const extraOtherWalletCount = Number(liquidity.system_other_wallet_count || 0);
  const extraOtherBalance =
    Number(liquidity.system_other_balance || 0) + Number(liquidity.other_balance || 0);
  const includeOtherRow = extraOtherWalletCount > 0 || extraOtherBalance !== 0;

  const totalWalletCount =
    customerWalletCount + feeWalletCount + postpaidWalletCount + (includeOtherRow ? extraOtherWalletCount : 0);
  const totalSystemBalance =
    customerFloatBalance + feeBalance + postpaidBalance + (includeOtherRow ? extraOtherBalance : 0);

  const userRow = liqHeaderRowIdx + 1;
  const merchantRow = userRow + 1;
  const floatRow = merchantRow + 1;
  const feeRow = floatRow + 1;
  const postpaidRow = feeRow + 1;
  const otherRow = includeOtherRow ? postpaidRow + 1 : null;
  const liqTotalRow = includeOtherRow ? otherRow + 1 : postpaidRow + 1;

  const writeLiqRow = (rowIdx, { label, countVal, balVal, note, zebraIdx, isSubtotal = false, isTotal = false }) => {
    const row = ws.getRow(rowIdx);
    if (isTotal) {
      styleTotalRow(row, liqColCount);
    } else if (isSubtotal) {
      styleShareRow(row, liqColCount);
    } else {
      styleDataRow(row, zebraIdx, liqColCount);
    }
    row.getCell(1).value = label;
    row.getCell(1).alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    if (isSubtotal || isTotal) {
      row.getCell(1).font = {
        bold: true,
        size: isTotal ? 10.5 : 10,
        color: { argb: isSubtotal ? COLORS.NAVY : COLORS.SLATE_DARK },
      };
    }

    setNumCell(row.getCell(2), countVal, INT_FMT, { bold: isSubtotal || isTotal });
    setNumCell(row.getCell(3), balVal, VND_FMT, { bold: isSubtotal || isTotal });

    const balNum =
      balVal && typeof balVal === "object" && "result" in balVal
        ? Number(balVal.result || 0)
        : Number(balVal || 0);
    setNumCell(
      row.getCell(4),
      isTotal
        ? { formula: `IF(C${liqTotalRow}=0,0,1)`, result: totalSystemBalance > 0 ? 1 : 0 }
        : {
            formula: `IF($C$${liqTotalRow}=0,0,C${rowIdx}/$C$${liqTotalRow})`,
            result: safeDivide(balNum, totalSystemBalance),
          },
      PCT_FMT,
      { bold: isSubtotal || isTotal },
    );

    row.getCell(5).value = note;
    row.getCell(5).alignment = { vertical: "middle", horizontal: "left", wrapText: true };
  };

  writeLiqRow(userRow, {
    label: "Ví Người dùng",
    countVal: userWalletCount,
    balVal: userBalance,
    note: "Tiền lưu ký của khách hàng cá nhân",
    zebraIdx: 0,
  });
  writeLiqRow(merchantRow, {
    label: "Ví Merchant",
    countVal: merchantWalletCount,
    balVal: merchantBalance,
    note: "Tiền lưu ký của đối tác Merchant",
    zebraIdx: 1,
  });
  writeLiqRow(floatRow, {
    label: "Tổng tiền lưu ký (Khách hàng & Merchant)",
    countVal: { formula: `SUM(B${userRow}:B${merchantRow})`, result: customerWalletCount },
    balVal: { formula: `SUM(C${userRow}:C${merchantRow})`, result: customerFloatBalance },
    note: "Nghĩa vụ thanh toán với khách hàng & đối tác",
    isSubtotal: true,
  });
  writeLiqRow(feeRow, {
    label: "Ví phí hệ thống",
    countVal: feeWalletCount,
    balVal: feeBalance,
    note: "Doanh thu phí tích lũy thuộc về hệ thống",
    zebraIdx: 0,
  });
  writeLiqRow(postpaidRow, {
    label: "Quỹ nguồn Ví trả sau",
    countVal: postpaidWalletCount,
    balVal: postpaidBalance,
    note: "Vốn nguồn ứng trước cho Ví trả sau",
    zebraIdx: 1,
  });
  if (includeOtherRow) {
    writeLiqRow(otherRow, {
      label: "Ví hệ thống khác",
      countVal: extraOtherWalletCount,
      balVal: extraOtherBalance,
      note: "Số dư các ví hệ thống bổ sung",
      zebraIdx: 0,
    });
  }

  const countSumFormula = includeOtherRow
    ? `B${floatRow}+B${feeRow}+B${postpaidRow}+B${otherRow}`
    : `B${floatRow}+B${feeRow}+B${postpaidRow}`;
  const balSumFormula = includeOtherRow
    ? `C${floatRow}+C${feeRow}+C${postpaidRow}+C${otherRow}`
    : `C${floatRow}+C${feeRow}+C${postpaidRow}`;

  writeLiqRow(liqTotalRow, {
    label: "Tổng số dư toàn hệ thống",
    countVal: { formula: countSumFormula, result: totalWalletCount },
    balVal: { formula: balSumFormula, result: totalSystemBalance },
    note: "Tổng số dư thực tế toàn bộ hệ thống ví",
    isTotal: true,
  });

  autoFitColumns(ws, colSpecs, { headerRows, skipMergeRows });
  applyPrintSetup(ws, {
    printTitle: "3. Dòng tiền & Giao dịch — LumaPay",
    periodLabel,
    reportId: meta.report_id,
    printTitlesRow: "1:4",
  });

  return {
    totalRow,
    shareRow,
    totalSr,
    liquidity: {
      userRow,
      merchantRow,
      floatRow,
      feeRow,
      postpaidRow,
      otherRow,
      totalRow: liqTotalRow,
    },
  };
}

// --- SHEET 04: ĐỐI TÁC MERCHANT (TOÀN BỘ MERCHANT TRONG KỲ — 10 cột) ---
function buildMerchantsSheet(wb, payload, periodLabel) {
  const { merchants, meta } = payload;
  const ws = wb.addWorksheet(SHEET_NAMES.MERCHANTS, {
    views: [{ state: "frozen", ySplit: 4 }],
  });

  const colSpecs = [
    { header: "STT", minWidth: 8 },
    { header: "Đối tác Merchant", minWidth: 30, maxWidth: 46, wrapText: true },
    { header: "Mã Merchant", minWidth: 16 },
    { header: "Phí Thanh toán QR", minWidth: 22, isMoney: true },
    { header: "Phí Chuyển tiền", minWidth: 20, isMoney: true },
    { header: "Tổng phí thực thu", minWidth: 23, isMoney: true },
    { header: "Doanh số GD (GMV)", minWidth: 24, isMoney: true },
    { header: "Số giao dịch", minWidth: 15 },
    { header: "Tỷ suất phí hiệu dụng (%)", minWidth: 19 },
    { header: "Tỷ trọng phí (%)", minWidth: 17 },
  ];

  const rows = merchants.rows || [];
  const t = merchants.totals;

  applySheetBanner(ws, {
    title: "4. BẢNG KÊ TOÀN BỘ ĐỐI TÁC MERCHANT PHÁT SINH TRONG KỲ",
    subtitle: `Kỳ báo cáo: ${periodLabel}  •  Tổng số đối tác phát sinh: ${rows.length.toLocaleString("vi-VN")} Merchant (xuất đầy đủ, sắp xếp theo tổng phí giảm dần)`,
    lastCol: colSpecs.length,
  });

  const headerRow = ws.getRow(4);
  headerRow.values = colSpecs.map((c) => c.header);
  styleTableHeader(headerRow, colSpecs.length);

  const firstRow = 5;
  const hasRows = rows.length > 0;
  const lastDataRow = hasRows ? firstRow + rows.length - 1 : firstRow;
  const totalRow = hasRows ? lastDataRow + 1 : firstRow + 1;
  const shareRow = totalRow + 1;

  if (hasRows) {
    rows.forEach((item, idx) => {
      const r = firstRow + idx;
      const row = ws.getRow(r);
      styleDataRow(row, idx, colSpecs.length);

      setNumCell(row.getCell(1), item.stt, INT_FMT, { horizontal: "center" });
      row.getCell(2).value = item.merchant_name;
      row.getCell(2).alignment = { vertical: "middle", horizontal: "left", wrapText: true };
      row.getCell(3).value = item.merchant_code;
      row.getCell(3).alignment = { vertical: "middle", horizontal: "center" };

      setNumCell(row.getCell(4), item.payment_fee, VND_FMT);
      setNumCell(row.getCell(5), item.transfer_fee, VND_FMT);
      setNumCell(
        row.getCell(6),
        { formula: `D${r}+E${r}`, result: item.total_fee },
        VND_FMT,
        { bold: true },
      );
      setNumCell(row.getCell(7), item.gross, VND_FMT);
      setNumCell(row.getCell(8), item.tx_count, INT_FMT);
      setNumCell(
        row.getCell(9),
        { formula: `IF(G${r}=0,0,F${r}/G${r})`, result: safeDivide(item.total_fee, item.gross) },
        PCT_FMT,
      );
      setNumCell(
        row.getCell(10),
        {
          formula: `IF($F$${totalRow}=0,0,F${r}/$F$${totalRow})`,
          result: safeDivide(item.total_fee, t.total_fee),
        },
        PCT_FMT,
      );
    });
  } else {
    const emptyRow = ws.getRow(firstRow);
    styleDataRow(emptyRow, 0, colSpecs.length);
    emptyRow.getCell(2).value = "Không có đối tác Merchant phát sinh giao dịch trong kỳ báo cáo";
    emptyRow.getCell(2).font = { italic: true, size: 10, color: { argb: COLORS.SLATE_MUTED } };
  }

  const totRow = ws.getRow(totalRow);
  styleTotalRow(totRow, colSpecs.length);
  totRow.getCell(1).value = "";
  totRow.getCell(2).value = `Tổng cộng (${rows.length.toLocaleString("vi-VN")} Merchant)`;
  totRow.getCell(2).alignment = { vertical: "middle", horizontal: "left" };
  totRow.getCell(3).value = "—";
  totRow.getCell(3).alignment = { vertical: "middle", horizontal: "center" };

  for (const [colIdx, colLetter, val, fmt] of [
    [4, "D", t.payment_fee, VND_FMT],
    [5, "E", t.transfer_fee, VND_FMT],
    [6, "F", t.total_fee, VND_FMT],
    [7, "G", t.gross, VND_FMT],
    [8, "H", t.tx_count, INT_FMT],
  ]) {
    setNumCell(
      totRow.getCell(colIdx),
      hasRows
        ? { formula: `SUM(${colLetter}${firstRow}:${colLetter}${lastDataRow})`, result: val }
        : val,
      fmt,
      { bold: true },
    );
  }
  const effRate = safeDivide(t.total_fee, t.gross);
  setNumCell(
    totRow.getCell(9),
    { formula: `IF(G${totalRow}=0,0,F${totalRow}/G${totalRow})`, result: effRate },
    PCT_FMT,
    { bold: true },
  );
  setNumCell(
    totRow.getCell(10),
    { formula: `IF(F${totalRow}=0,0,1)`, result: t.total_fee > 0 ? 1 : 0 },
    PCT_FMT,
    { bold: true },
  );

  const shRow = ws.getRow(shareRow);
  styleShareRow(shRow, colSpecs.length);
  shRow.getCell(1).value = "";
  shRow.getCell(2).value = "Tỷ lệ (%)";
  shRow.getCell(2).alignment = { vertical: "middle", horizontal: "left" };
  shRow.getCell(3).value = "—";
  shRow.getCell(3).alignment = { vertical: "middle", horizontal: "center" };
  setNumCell(
    shRow.getCell(4),
    { formula: `IF($F$${totalRow}=0,0,D${totalRow}/$F$${totalRow})`, result: safeDivide(t.payment_fee, t.total_fee) },
    PCT_FMT,
  );
  setNumCell(
    shRow.getCell(5),
    { formula: `IF($F$${totalRow}=0,0,E${totalRow}/$F$${totalRow})`, result: safeDivide(t.transfer_fee, t.total_fee) },
    PCT_FMT,
  );
  setNumCell(
    shRow.getCell(6),
    { formula: `IF($F$${totalRow}=0,0,1)`, result: t.total_fee > 0 ? 1 : 0 },
    PCT_FMT,
  );
  for (const cIdx of [7, 8]) {
    shRow.getCell(cIdx).value = "—";
    shRow.getCell(cIdx).alignment = { vertical: "middle", horizontal: "center" };
  }
  setNumCell(shRow.getCell(9), { formula: `I${totalRow}`, result: effRate }, PCT_FMT);
  setNumCell(shRow.getCell(10), { formula: `J${totalRow}`, result: t.total_fee > 0 ? 1 : 0 }, PCT_FMT);

  if (hasRows) {
    ws.autoFilter = {
      from: { row: 4, column: 1 },
      to: { row: lastDataRow, column: colSpecs.length },
    };
  }

  autoFitColumns(ws, colSpecs, { headerRows: [4], skipMergeRows: new Set([1, 2]) });
  applyPrintSetup(ws, {
    printTitle: "4. Danh sách đối tác Merchant — LumaPay",
    periodLabel,
    reportId: meta.report_id,
    printTitlesRow: "1:4",
  });

  return { totalRow, shareRow };
}

// --- SHEET 05: CỔNG THANH TOÁN (9 cột) ---
function buildGatewaySheet(wb, payload, periodLabel, groupLabel) {
  const { gateway, meta } = payload;
  const ws = wb.addWorksheet(SHEET_NAMES.GATEWAY, {
    views: [{ state: "frozen", ySplit: 4 }],
  });

  const colSpecs = [
    { header: "Thời gian", minWidth: 16 },
    { header: "Tổng yêu cầu", minWidth: 16 },
    { header: "Thành công", minWidth: 15 },
    { header: "Đang chờ", minWidth: 14 },
    { header: "Hết hạn", minWidth: 14 },
    { header: "Thất bại", minWidth: 14 },
    { header: "Đã hủy", minWidth: 14 },
    { header: "Đã kết thúc", minWidth: 16 },
    { header: "Tỷ lệ thành công (%)", minWidth: 19 },
  ];

  applySheetBanner(ws, {
    title: "5. BẢNG KÊ HIỆU QUẢ CỔNG THANH TOÁN",
    subtitle: `Kỳ báo cáo: ${periodLabel}  •  Nhóm thời gian: ${groupLabel}  •  Chỉ tính yêu cầu có mã đơn hàng; loại Đang chờ khỏi mẫu số SR%`,
    lastCol: colSpecs.length,
  });

  const headerRow = ws.getRow(4);
  headerRow.values = colSpecs.map((c) => c.header);
  styleTableHeader(headerRow, colSpecs.length);

  const firstRow = 5;
  const rows = gateway.rows || [];
  rows.forEach((item, idx) => {
    const r = firstRow + idx;
    const row = ws.getRow(r);
    styleDataRow(row, idx, colSpecs.length);

    row.getCell(1).value = item.label;
    row.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
    setNumCell(row.getCell(2), { formula: `SUM(C${r}:G${r})`, result: item.total }, INT_FMT, { bold: true });
    setNumCell(row.getCell(3), item.success, INT_FMT);
    setNumCell(row.getCell(4), item.pending, INT_FMT);
    setNumCell(row.getCell(5), item.expired, INT_FMT);
    setNumCell(row.getCell(6), item.failed, INT_FMT);
    setNumCell(row.getCell(7), item.cancelled, INT_FMT);
    setNumCell(row.getCell(8), { formula: `C${r}+E${r}+F${r}+G${r}`, result: item.resolved }, INT_FMT, { bold: true });
    setNumCell(
      row.getCell(9),
      { formula: `IF(H${r}=0,0,C${r}/H${r})`, result: safeDivide(item.success, item.resolved) },
      PCT_FMT,
    );
  });

  const lastDataRow = rows.length > 0 ? firstRow + rows.length - 1 : firstRow;
  const totalRow = rows.length > 0 ? lastDataRow + 1 : firstRow;
  const shareRow = totalRow + 1;
  const t = gateway.totals;

  const totRow = ws.getRow(totalRow);
  styleTotalRow(totRow, colSpecs.length);
  totRow.getCell(1).value = "Tổng cộng";
  totRow.getCell(1).alignment = { vertical: "middle", horizontal: "left" };

  for (const [colIdx, colLetter, val] of [
    [2, "B", t.total],
    [3, "C", t.success],
    [4, "D", t.pending],
    [5, "E", t.expired],
    [6, "F", t.failed],
    [7, "G", t.cancelled],
    [8, "H", t.resolved],
  ]) {
    setNumCell(
      totRow.getCell(colIdx),
      rows.length > 0
        ? { formula: `SUM(${colLetter}${firstRow}:${colLetter}${lastDataRow})`, result: val }
        : val,
      INT_FMT,
      { bold: true },
    );
  }
  const gwSr = safeDivide(t.success, t.resolved);
  setNumCell(
    totRow.getCell(9),
    { formula: `IF(H${totalRow}=0,0,C${totalRow}/H${totalRow})`, result: gwSr },
    PCT_FMT,
    { bold: true },
  );

  const shRow = ws.getRow(shareRow);
  styleShareRow(shRow, colSpecs.length);
  shRow.getCell(1).value = "Tỷ lệ (%)";
  shRow.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
  setNumCell(shRow.getCell(2), { formula: `IF($B$${totalRow}=0,0,1)`, result: t.total > 0 ? 1 : 0 }, PCT_FMT);
  for (const [colIdx, colLetter, val] of [
    [3, "C", t.success],
    [4, "D", t.pending],
    [5, "E", t.expired],
    [6, "F", t.failed],
    [7, "G", t.cancelled],
    [8, "H", t.resolved],
  ]) {
    setNumCell(
      shRow.getCell(colIdx),
      { formula: `IF($B$${totalRow}=0,0,${colLetter}${totalRow}/$B$${totalRow})`, result: safeDivide(val, t.total) },
      PCT_FMT,
    );
  }
  setNumCell(shRow.getCell(9), { formula: `I${totalRow}`, result: gwSr }, PCT_FMT);

  if (rows.length > 0) {
    ws.autoFilter = {
      from: { row: 4, column: 1 },
      to: { row: lastDataRow, column: colSpecs.length },
    };
  }

  autoFitColumns(ws, colSpecs, { headerRows: [4], skipMergeRows: new Set([1, 2]) });
  applyPrintSetup(ws, {
    printTitle: "5. Hiệu quả Cổng thanh toán — LumaPay",
    periodLabel,
    reportId: meta.report_id,
    printTitlesRow: "1:4",
  });

  return { totalRow, shareRow, gwSr };
}

// --- SHEET 06: TĂNG TRƯỞNG & HOẠT ĐỘNG (8 cột) ---
function buildGrowthSheet(wb, payload, periodLabel, groupLabel) {
  const { growth, meta } = payload;
  const ws = wb.addWorksheet(SHEET_NAMES.GROWTH, {
    views: [{ state: "frozen", ySplit: 4 }],
  });

  const colSpecs = [
    { header: "Thời gian", minWidth: 16 },
    { header: "Người dùng mới", minWidth: 16 },
    { header: "Merchant mới", minWidth: 16 },
    { header: "Tổng TK mới", minWidth: 16 },
    { header: "Lượt đăng nhập App", minWidth: 19 },
    { header: "Người dùng duy nhất (DAU)", minWidth: 22 },
    { header: "GD thành công", minWidth: 16 },
    { header: "Giá trị GD thành công", minWidth: 25, isMoney: true },
  ];

  applySheetBanner(ws, {
    title: "6. BẢNG KÊ TĂNG TRƯỞNG TÀI KHOẢN & HOẠT ĐỘNG HỆ THỐNG",
    subtitle: `Kỳ báo cáo: ${periodLabel}  •  Nhóm thời gian: ${groupLabel}  •  Dòng Tổng cột DAU là số người dùng duy nhất toàn kỳ (không cộng dồn)`,
    lastCol: colSpecs.length,
  });

  const headerRow = ws.getRow(4);
  headerRow.values = colSpecs.map((c) => c.header);
  styleTableHeader(headerRow, colSpecs.length);

  const firstRow = 5;
  const rows = growth.rows || [];
  const loginsOk = Boolean(meta.logins_available);

  rows.forEach((item, idx) => {
    const r = firstRow + idx;
    const row = ws.getRow(r);
    styleDataRow(row, idx, colSpecs.length);

    row.getCell(1).value = item.label;
    row.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
    setNumCell(row.getCell(2), item.new_users, INT_FMT);
    setNumCell(row.getCell(3), item.new_merchants, INT_FMT);
    setNumCell(row.getCell(4), { formula: `B${r}+C${r}`, result: item.total_new_accounts }, INT_FMT, { bold: true });

    if (loginsOk && typeof item.total_logins === "number") {
      setNumCell(row.getCell(5), item.total_logins, INT_FMT);
      setNumCell(row.getCell(6), item.unique_users, INT_FMT);
    } else {
      row.getCell(5).value = "Không khả dụng";
      row.getCell(5).alignment = { vertical: "middle", horizontal: "center" };
      row.getCell(5).font = { italic: true, size: 10, color: { argb: COLORS.SLATE_MUTED } };
      row.getCell(6).value = "Không khả dụng";
      row.getCell(6).alignment = { vertical: "middle", horizontal: "center" };
      row.getCell(6).font = { italic: true, size: 10, color: { argb: COLORS.SLATE_MUTED } };
    }

    setNumCell(row.getCell(7), item.tx_success_count, INT_FMT);
    setNumCell(row.getCell(8), item.tx_success_gross, VND_FMT);
  });

  const lastDataRow = rows.length > 0 ? firstRow + rows.length - 1 : firstRow;
  const totalRow = rows.length > 0 ? lastDataRow + 1 : firstRow;
  const shareRow = totalRow + 1;
  const t = growth.totals;

  const totRow = ws.getRow(totalRow);
  styleTotalRow(totRow, colSpecs.length);
  totRow.getCell(1).value = "Tổng cộng";
  totRow.getCell(1).alignment = { vertical: "middle", horizontal: "left" };

  setNumCell(
    totRow.getCell(2),
    rows.length > 0 ? { formula: `SUM(B${firstRow}:B${lastDataRow})`, result: t.new_users } : t.new_users,
    INT_FMT,
    { bold: true },
  );
  setNumCell(
    totRow.getCell(3),
    rows.length > 0 ? { formula: `SUM(C${firstRow}:C${lastDataRow})`, result: t.new_merchants } : t.new_merchants,
    INT_FMT,
    { bold: true },
  );
  setNumCell(
    totRow.getCell(4),
    { formula: `B${totalRow}+C${totalRow}`, result: t.total_new_accounts },
    INT_FMT,
    { bold: true },
  );

  if (loginsOk && typeof t.total_logins === "number") {
    setNumCell(
      totRow.getCell(5),
      rows.length > 0 ? { formula: `SUM(E${firstRow}:E${lastDataRow})`, result: t.total_logins } : t.total_logins,
      INT_FMT,
      { bold: true },
    );
    // Bắt buộc ghi giá trị unique toàn kỳ (không cộng dồn SUM theo ngày)
    setNumCell(totRow.getCell(6), t.unique_users, INT_FMT, { bold: true });
  } else {
    totRow.getCell(5).value = "Không khả dụng";
    totRow.getCell(5).alignment = { vertical: "middle", horizontal: "center" };
    totRow.getCell(6).value = "Không khả dụng";
    totRow.getCell(6).alignment = { vertical: "middle", horizontal: "center" };
  }

  setNumCell(
    totRow.getCell(7),
    rows.length > 0 ? { formula: `SUM(G${firstRow}:G${lastDataRow})`, result: t.tx_success_count } : t.tx_success_count,
    INT_FMT,
    { bold: true },
  );
  setNumCell(
    totRow.getCell(8),
    rows.length > 0 ? { formula: `SUM(H${firstRow}:H${lastDataRow})`, result: t.tx_success_gross } : t.tx_success_gross,
    VND_FMT,
    { bold: true },
  );

  const shRow = ws.getRow(shareRow);
  styleShareRow(shRow, colSpecs.length);
  shRow.getCell(1).value = "Tỷ lệ (%)";
  shRow.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
  setNumCell(
    shRow.getCell(2),
    { formula: `IF($D$${totalRow}=0,0,B${totalRow}/$D$${totalRow})`, result: safeDivide(t.new_users, t.total_new_accounts) },
    PCT_FMT,
  );
  setNumCell(
    shRow.getCell(3),
    { formula: `IF($D$${totalRow}=0,0,C${totalRow}/$D$${totalRow})`, result: safeDivide(t.new_merchants, t.total_new_accounts) },
    PCT_FMT,
  );
  setNumCell(
    shRow.getCell(4),
    { formula: `IF($D$${totalRow}=0,0,1)`, result: t.total_new_accounts > 0 ? 1 : 0 },
    PCT_FMT,
  );
  for (const cIdx of [5, 6, 7, 8]) {
    shRow.getCell(cIdx).value = "—";
    shRow.getCell(cIdx).alignment = { vertical: "middle", horizontal: "center" };
  }

  if (rows.length > 0) {
    ws.autoFilter = {
      from: { row: 4, column: 1 },
      to: { row: lastDataRow, column: colSpecs.length },
    };
  }

  autoFitColumns(ws, colSpecs, { headerRows: [4], skipMergeRows: new Set([1, 2]) });
  applyPrintSetup(ws, {
    printTitle: "6. Tăng trưởng & Hoạt động — LumaPay",
    periodLabel,
    reportId: meta.report_id,
    printTitlesRow: "1:4",
  });

  return { totalRow, shareRow };
}

// --- SHEET 01: TỔNG HỢP QUẢN TRỊ (XẾP DỌC 100%, LIÊN KẾT CÔNG THỨC XUYÊN SHEET, ĐỐI SOÁT CHÉO & CHỮ KÝ) ---
function populateSummarySheet(ws, payload, refs, periodLabel, prevPeriodLabel, groupLabel) {
  const { meta, feeRevenue, cashflow, liquidity = {}, merchants, gateway, growth, previous } = payload;

  const colSpecs = [
    { header: "Chỉ tiêu quản trị", minWidth: 38, maxWidth: 46, wrapText: true },
    { header: "Kỳ báo cáo", minWidth: 24, isMoney: true },
    { header: "Kỳ liền trước", minWidth: 24, isMoney: true },
    { header: "Chênh lệch", minWidth: 24, isMoney: true },
    { header: "Tăng trưởng (%)", minWidth: 19 },
    { header: "Đánh giá / Ghi chú", minWidth: 38, maxWidth: 50, wrapText: true },
  ];
  const lastCol = colSpecs.length;
  const skipMergeRows = new Set([1, 2]);
  const headerRows = [];

  applySheetBanner(ws, {
    title: "BÁO CÁO QUẢN TRỊ TÀI CHÍNH & VẬN HÀNH VÍ ĐIỆN TỬ LUMAPAY",
    subtitle: `Kỳ báo cáo: ${periodLabel}  •  Kỳ so sánh: ${prevPeriodLabel}  •  Nhóm chuỗi thời gian: ${groupLabel}  •  Múi giờ: Asia/Ho_Chi_Minh`,
    lastCol,
  });

  // --- PHẦN I: THÔNG TIN CHỐT SỔ BÁO CÁO ---
  let r = 4;
  styleSectionBanner(ws, r, lastCol, "PHẦN I. THÔNG TIN CHỐT SỔ BÁO CÁO");
  skipMergeRows.add(r);
  r += 1;

  const metaRows = [
    ["Mã báo cáo (Report ID)", meta.report_id],
    ["Người lập báo cáo", meta.admin_name],
    ["Kỳ báo cáo áp dụng", `${periodLabel} (${groupLabel})`],
    ["Kỳ so sánh liền trước", prevPeriodLabel],
    ["Thời điểm chốt dữ liệu (Snapshot)", formatVnTimestamp(meta.snapshot_at)],
    ["Thời điểm xuất tệp", formatVnTimestamp(meta.generated_at)],
    [
      "Trạng thái nguồn đăng nhập App",
      meta.logins_available
        ? "Khả dụng — số liệu DAU & lượt đăng nhập đồng bộ đầy đủ"
        : "Không khả dụng — các ô đăng nhập ghi nhận 'Không khả dụng', không ảnh hưởng số liệu tài chính",
    ],
  ];

  metaRows.forEach(([label, val], idx) => {
    const row = ws.getRow(r);
    styleDataRow(row, idx, lastCol);
    ws.mergeCells(r, 2, r, lastCol);
    skipMergeRows.add(r);
    row.getCell(1).value = label;
    row.getCell(1).font = { bold: true, size: 10, color: { argb: COLORS.SLATE_DARK } };
    row.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
    row.getCell(2).value = val;
    row.getCell(2).alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    r += 1;
  });

  r += 1; // khoảng trống thoáng giữa các phần

  // --- PHẦN II: TỔNG HỢP CHỈ SỐ QUẢN TRỊ & SO SÁNH KỲ LIỀN TRƯỚC ---
  styleSectionBanner(ws, r, lastCol, "PHẦN II. TỔNG HỢP CHỈ SỐ QUẢN TRỊ 5 LĨNH VỰC & SO SÁNH KỲ LIỀN TRƯỚC");
  skipMergeRows.add(r);
  r += 1;

  const kpiHeaderRowIdx = r;
  headerRows.push(kpiHeaderRowIdx);
  const kpiHead = ws.getRow(kpiHeaderRowIdx);
  kpiHead.values = colSpecs.map((c) => c.header);
  styleTableHeader(kpiHead, lastCol);
  r += 1;

  const feeTot = refs.fee.totalRow;
  const cfTot = refs.cashflow.totalRow;
  const gwTot = refs.gateway.totalRow;
  const grTot = refs.growth.totalRow;

  const currTxSr = safeDivide(cashflow.totals.success_count, cashflow.totals.total_count);
  const prevTxSr = safeDivide(previous.tx_success_count, previous.tx_total_count);
  const currGwSr = safeDivide(gateway.totals.success, gateway.totals.resolved);
  const prevGwSr = safeDivide(previous.gateway_success, previous.gateway_resolved);
  const isSrBelowTarget = cashflow.totals.total_count > 0 && currTxSr < 0.985;

  const kpiSpecs = [
    {
      label: "Tổng doanh thu phí thực thu (6 nguồn phí)",
      formula: `'${SHEET_NAMES.FEE_REVENUE}'!H${feeTot}`,
      curr: feeRevenue.totals.total_fee,
      prev: previous.total_fee,
      fmt: VND_FMT,
      diffFmt: SIGNED_VND_FMT,
      bold: true,
      note: "Liên kết trực tiếp Sheet 02 — Doanh thu phí",
    },
    {
      label: "Tổng tiền nạp vào ví (Nạp tiền)",
      formula: `'${SHEET_NAMES.CASHFLOW}'!B${cfTot}`,
      curr: cashflow.totals.topup,
      prev: previous.topup,
      fmt: VND_FMT,
      diffFmt: SIGNED_VND_FMT,
      note: "Liên kết Sheet 03 — Dòng tiền vào ví",
    },
    {
      label: "Tổng tiền rút về ngân hàng (Rút tiền)",
      formula: `'${SHEET_NAMES.CASHFLOW}'!C${cfTot}`,
      curr: cashflow.totals.withdraw,
      prev: previous.withdraw,
      fmt: VND_FMT,
      diffFmt: SIGNED_VND_FMT,
      note: "Liên kết Sheet 03 — Dòng tiền ra khỏi ví",
    },
    {
      label: "Dòng tiền ròng (Nạp − Rút)",
      formula: `'${SHEET_NAMES.CASHFLOW}'!D${cfTot}`,
      curr: cashflow.totals.net_flow,
      prev: previous.net_flow,
      fmt: SIGNED_VND_FMT,
      diffFmt: SIGNED_VND_FMT,
      bold: true,
      note: "Liên kết Sheet 03 — Chênh lệch Nạp tiền và Rút tiền",
    },
    {
      label: "Doanh số Thanh toán QR Merchant (GMV)",
      formula: `'${SHEET_NAMES.CASHFLOW}'!E${cfTot}`,
      curr: cashflow.totals.payment,
      prev: previous.payment,
      fmt: VND_FMT,
      diffFmt: SIGNED_VND_FMT,
      note: "Liên kết Sheet 03 — Giá trị giao dịch Thanh toán QR hoàn tất",
    },
    {
      label: "Hoàn tiền thanh toán Merchant",
      formula: `'${SHEET_NAMES.CASHFLOW}'!G${cfTot}`,
      curr: cashflow.totals.payment_reversal,
      prev: previous.payment_reversal,
      fmt: VND_FMT,
      diffFmt: SIGNED_VND_FMT,
      note: "Tách riêng khỏi Chuyển tiền và không tính vào doanh thu phí",
    },
    {
      label: "Tổng số giao dịch thành công",
      formula: `'${SHEET_NAMES.CASHFLOW}'!H${cfTot}`,
      curr: cashflow.totals.success_count,
      prev: previous.tx_success_count,
      fmt: INT_FMT,
      diffFmt: SIGNED_INT_FMT,
      note: "Liên kết Sheet 03 — Giao dịch hoàn tất toàn hệ thống",
    },
    {
      label: "Tỷ lệ giao dịch thành công (SR%)",
      formula: `'${SHEET_NAMES.CASHFLOW}'!J${cfTot}`,
      curr: currTxSr,
      prev: prevTxSr,
      fmt: PCT_FMT,
      diffFmt: SIGNED_PCT_FMT,
      bold: true,
      srCheck: true,
      noteFormula: (rowNum) => ({
        formula: `IF('${SHEET_NAMES.CASHFLOW}'!H${cfTot}+'${SHEET_NAMES.CASHFLOW}'!I${cfTot}=0,"Chưa phát sinh giao dịch",IF(B${rowNum}<0.985,"Cần kiểm tra — SR dưới mục tiêu 98,5%","Đạt mục tiêu (>= 98,5%)"))`,
        result:
          cashflow.totals.total_count === 0
            ? "Chưa phát sinh giao dịch"
            : isSrBelowTarget
              ? "Cần kiểm tra — SR dưới mục tiêu 98,5%"
              : "Đạt mục tiêu (>= 98,5%)",
      }),
    },
    {
      label: "Tỷ lệ thành công Cổng thanh toán (Gateway SR%)",
      formula: `'${SHEET_NAMES.GATEWAY}'!I${gwTot}`,
      curr: currGwSr,
      prev: prevGwSr,
      fmt: PCT_FMT,
      diffFmt: SIGNED_PCT_FMT,
      note: "Liên kết Sheet 05 — Mẫu số loại trừ yêu cầu Đang chờ",
    },
    {
      label: "Tổng tài khoản đăng ký mới (Người dùng + Merchant)",
      formula: `'${SHEET_NAMES.GROWTH}'!D${grTot}`,
      curr: growth.totals.total_new_accounts,
      prev: previous.total_new_accounts,
      fmt: INT_FMT,
      diffFmt: SIGNED_INT_FMT,
      note: "Liên kết Sheet 06 — Tài khoản mới trong kỳ",
    },
    {
      label: "Người dùng đăng nhập App duy nhất (Unique)",
      formula: meta.logins_available ? `'${SHEET_NAMES.GROWTH}'!F${grTot}` : null,
      curr: meta.logins_available ? growth.totals.unique_users : "Không khả dụng",
      prev: meta.prev_logins_available && previous.unique_users !== null ? previous.unique_users : "Không khả dụng",
      fmt: INT_FMT,
      diffFmt: SIGNED_INT_FMT,
      isUnavailable: !meta.logins_available || !meta.prev_logins_available || previous.unique_users === null,
      note: meta.logins_available
        ? "Liên kết Sheet 06 — Số người dùng duy nhất toàn kỳ (không cộng dồn)"
        : "Nguồn đăng nhập Mobile App tạm thời không khả dụng",
    },
  ];

  kpiSpecs.forEach((spec, idx) => {
    const row = ws.getRow(r);
    styleDataRow(row, idx, lastCol);

    row.getCell(1).value = spec.label;
    row.getCell(1).alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    if (spec.bold) row.getCell(1).font = { bold: true, size: 10, color: { argb: COLORS.SLATE_DARK } };

    const cCurr = row.getCell(2);
    const cPrev = row.getCell(3);
    const cDiff = row.getCell(4);
    const cGrowth = row.getCell(5);
    const cNote = row.getCell(6);

    if (spec.formula && typeof spec.curr === "number") {
      setNumCell(cCurr, { formula: spec.formula, result: spec.curr }, spec.fmt, { bold: spec.bold });
    } else if (typeof spec.curr === "number") {
      setNumCell(cCurr, spec.curr, spec.fmt, { bold: spec.bold });
    } else {
      cCurr.value = spec.curr;
      cCurr.alignment = { vertical: "middle", horizontal: "center" };
      cCurr.font = { italic: true, size: 10, color: { argb: COLORS.SLATE_MUTED } };
    }

    if (typeof spec.prev === "number") {
      setNumCell(cPrev, spec.prev, spec.fmt);
    } else {
      cPrev.value = spec.prev;
      cPrev.alignment = { vertical: "middle", horizontal: "center" };
      cPrev.font = { italic: true, size: 10, color: { argb: COLORS.SLATE_MUTED } };
    }

    if (spec.isUnavailable) {
      cDiff.value = "Không khả dụng";
      cDiff.alignment = { vertical: "middle", horizontal: "center" };
      cDiff.font = { italic: true, size: 10, color: { argb: COLORS.SLATE_MUTED } };
      cGrowth.value = "Không khả dụng";
      cGrowth.alignment = { vertical: "middle", horizontal: "center" };
      cGrowth.font = { italic: true, size: 10, color: { argb: COLORS.SLATE_MUTED } };
    } else {
      setNumCell(
        cDiff,
        { formula: `B${r}-C${r}`, result: Number(spec.curr || 0) - Number(spec.prev || 0) },
        spec.diffFmt,
      );
      setNumCell(
        cGrowth,
        {
          formula: `IF(C${r}=0,"Chưa đủ dữ liệu",(B${r}-C${r})/C${r})`,
          result: safeGrowth(spec.curr, spec.prev),
        },
        GROWTH_FMT,
      );
    }

    if (spec.noteFormula) {
      cNote.value = spec.noteFormula(r);
    } else {
      cNote.value = spec.note;
    }
    cNote.alignment = { vertical: "middle", horizontal: "left", wrapText: true };

    if (spec.srCheck) {
      if (isSrBelowTarget) {
        [cCurr, cNote].forEach((cell) => {
          cell.fill = FILL_ALERT;
          cell.font = { bold: true, size: 10, color: { argb: COLORS.ALERT_TEXT } };
        });
      } else if (cashflow.totals.total_count > 0) {
        cNote.fill = FILL_OK;
        cNote.font = { bold: true, size: 10, color: { argb: COLORS.OK_TEXT } };
      }
    }

    r += 1;
  });

  r += 1;

  // --- PHẦN III: TỔNG QUAN SỐ DƯ & THANH KHOẢN HIỆN TẠI (LIÊN KẾT CÔNG THỨC TỪ SHEET 03) ---
  styleSectionBanner(
    ws,
    r,
    lastCol,
    "PHẦN III. TỔNG QUAN SỐ DƯ & THANH KHOẢN HIỆN TẠI (TẠI THỜI ĐIỂM SNAPSHOT)",
  );
  skipMergeRows.add(r);
  r += 1;

  const liqHeadRowIdx = r;
  headerRows.push(liqHeadRowIdx);
  const liqHead = ws.getRow(liqHeadRowIdx);
  liqHead.values = [
    "Hạng mục số dư",
    "Số dư hiện tại (VND)",
    "Số lượng ví",
    "Tỷ trọng (%)",
    "Thời điểm chốt",
    "Bản chất / Liên kết bảng kê",
  ];
  styleTableHeader(liqHead, lastCol);
  r += 1;

  const liqRefs = refs.cashflow.liquidity;
  const liqSnapshotText = formatVnTimestamp(liquidity.snapshot_at || meta.snapshot_at);
  const liqUserBal = Number(liquidity.user_balance || 0);
  const liqMerchantBal = Number(liquidity.merchant_balance || 0);
  const liqFloatBal =
    liquidity.customer_float_balance !== undefined
      ? Number(liquidity.customer_float_balance)
      : liqUserBal + liqMerchantBal;
  const liqFeeBal = Number(liquidity.system_fee_balance || 0);
  const liqPostpaidBal = Number(liquidity.system_postpaid_balance || 0);
  const liqUserCnt = Number(liquidity.user_wallet_count || 0);
  const liqMerchantCnt = Number(liquidity.merchant_wallet_count || 0);
  const liqFloatCnt =
    liquidity.customer_wallet_count !== undefined
      ? Number(liquidity.customer_wallet_count)
      : liqUserCnt + liqMerchantCnt;
  const liqFeeCnt = Number(liquidity.system_fee_wallet_count || 0);
  const liqPostpaidCnt = Number(liquidity.system_postpaid_wallet_count || 0);
  const liqOtherCnt = Number(liquidity.system_other_wallet_count || 0);
  const liqOtherBal =
    Number(liquidity.system_other_balance || 0) + Number(liquidity.other_balance || 0);
  const liqTotalBal =
    liqFloatBal + liqFeeBal + liqPostpaidBal + (liqRefs.otherRow ? liqOtherBal : 0);
  const liqTotalCnt =
    liqFloatCnt + liqFeeCnt + liqPostpaidCnt + (liqRefs.otherRow ? liqOtherCnt : 0);

  const summaryLiquidityItems = [
    {
      label: "Ví Người dùng",
      refRow: liqRefs.userRow,
      bal: liqUserBal,
      cnt: liqUserCnt,
      note: "Liên kết Sheet 03 — Tiền lưu ký của khách hàng cá nhân",
    },
    {
      label: "Ví Merchant",
      refRow: liqRefs.merchantRow,
      bal: liqMerchantBal,
      cnt: liqMerchantCnt,
      note: "Liên kết Sheet 03 — Tiền lưu ký của đối tác Merchant",
    },
    {
      label: "Tổng tiền lưu ký (Khách hàng & Merchant)",
      refRow: liqRefs.floatRow,
      bal: liqFloatBal,
      cnt: liqFloatCnt,
      isSubtotal: true,
      note: "Liên kết Sheet 03 — Nghĩa vụ thanh toán với khách hàng & đối tác",
    },
    {
      label: "Ví phí hệ thống",
      refRow: liqRefs.feeRow,
      bal: liqFeeBal,
      cnt: liqFeeCnt,
      note: "Liên kết Sheet 03 — Doanh thu phí tích lũy thuộc về hệ thống",
    },
    {
      label: "Quỹ nguồn Ví trả sau",
      refRow: liqRefs.postpaidRow,
      bal: liqPostpaidBal,
      cnt: liqPostpaidCnt,
      note: "Liên kết Sheet 03 — Vốn nguồn ứng trước cho Ví trả sau",
    },
    ...(liqRefs.otherRow
      ? [
          {
            label: "Ví hệ thống khác",
            refRow: liqRefs.otherRow,
            bal: liqOtherBal,
            cnt: liqOtherCnt,
            note: "Liên kết Sheet 03 — Số dư các ví hệ thống bổ sung",
          },
        ]
      : []),
    {
      label: "Tổng số dư toàn hệ thống",
      refRow: liqRefs.totalRow,
      bal: liqTotalBal,
      cnt: liqTotalCnt,
      isTotal: true,
      note: "Liên kết Sheet 03 — Tổng số dư thực tế toàn bộ hệ thống ví",
    },
  ];

  summaryLiquidityItems.forEach((item, idx) => {
    const row = ws.getRow(r);
    if (item.isTotal) {
      styleTotalRow(row, lastCol);
    } else if (item.isSubtotal) {
      styleShareRow(row, lastCol);
    } else {
      styleDataRow(row, idx, lastCol);
    }

    row.getCell(1).value = item.label;
    row.getCell(1).alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    if (item.isSubtotal || item.isTotal) {
      row.getCell(1).font = {
        bold: true,
        size: item.isTotal ? 10.5 : 10,
        color: { argb: item.isSubtotal ? COLORS.NAVY : COLORS.SLATE_DARK },
      };
    }

    setNumCell(
      row.getCell(2),
      { formula: `'${SHEET_NAMES.CASHFLOW}'!C${item.refRow}`, result: item.bal },
      VND_FMT,
      { bold: Boolean(item.isSubtotal || item.isTotal) },
    );
    setNumCell(
      row.getCell(3),
      { formula: `'${SHEET_NAMES.CASHFLOW}'!B${item.refRow}`, result: item.cnt },
      INT_FMT,
      { bold: Boolean(item.isSubtotal || item.isTotal) },
    );
    setNumCell(
      row.getCell(4),
      {
        formula: `'${SHEET_NAMES.CASHFLOW}'!D${item.refRow}`,
        result: item.isTotal
          ? liqTotalBal > 0
            ? 1
            : 0
          : safeDivide(item.bal, liqTotalBal),
      },
      PCT_FMT,
      { bold: Boolean(item.isSubtotal || item.isTotal) },
    );
    row.getCell(5).value = liqSnapshotText;
    row.getCell(5).alignment = { vertical: "middle", horizontal: "center" };
    row.getCell(6).value = item.note;
    row.getCell(6).alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    r += 1;
  });

  r += 1;

  // --- PHẦN IV: ĐỐI SOÁT CHÉO TỰ ĐỘNG GIỮA CÁC BẢNG KÊ ---
  styleSectionBanner(ws, r, lastCol, "PHẦN IV. ĐỐI SOÁT CHÉO TỰ ĐỘNG GIỮA CÁC BẢNG KÊ");
  skipMergeRows.add(r);
  r += 1;

  const reconHeadRowIdx = r;
  headerRows.push(reconHeadRowIdx);
  const reconHead = ws.getRow(reconHeadRowIdx);
  reconHead.values = [
    "Hạng mục đối soát",
    "Số liệu bảng kê 1",
    "Số liệu bảng kê 2",
    "Chênh lệch",
    "Trạng thái",
    "Ghi chú đối soát",
  ];
  styleTableHeader(reconHead, lastCol);
  r += 1;

  const qrFeeSheet02 = feeRevenue.totals.qr_fee_payment + feeRevenue.totals.qr_fee_transfer;
  const qrFeeSheet04 = merchants.totals.total_fee;
  const qrDiff = qrFeeSheet02 - qrFeeSheet04;

  const txSheet03 = cashflow.totals.success_count;
  const txSheet06 = growth.totals.tx_success_count;
  const txDiff = txSheet03 - txSheet06;

  const reconItems = [
    {
      label: "Tổng phí QR Merchant (Sheet 02 vs Sheet 04)",
      f1: `'${SHEET_NAMES.FEE_REVENUE}'!B${feeTot}+'${SHEET_NAMES.FEE_REVENUE}'!C${feeTot}`,
      v1: qrFeeSheet02,
      f2: `'${SHEET_NAMES.MERCHANTS}'!F${refs.merchants.totalRow}`,
      v2: qrFeeSheet04,
      diff: qrDiff,
      fmt: VND_FMT,
      diffFmt: SIGNED_VND_FMT,
      note: "Đối chiếu tổng phí QR thanh toán + chuyển tiền giữa Sheet 02 và toàn bộ Merchant trên Sheet 04",
    },
    {
      label: "Tổng giao dịch thành công (Sheet 03 vs Sheet 06)",
      f1: `'${SHEET_NAMES.CASHFLOW}'!H${cfTot}`,
      v1: txSheet03,
      f2: `'${SHEET_NAMES.GROWTH}'!G${grTot}`,
      v2: txSheet06,
      diff: txDiff,
      fmt: INT_FMT,
      diffFmt: SIGNED_INT_FMT,
      note: "Đối chiếu số giao dịch hoàn tất giữa bảng dòng tiền (Sheet 03) và tăng trưởng hoạt động (Sheet 06)",
    },
  ];

  reconItems.forEach((item, idx) => {
    const row = ws.getRow(r);
    styleDataRow(row, idx, lastCol);

    row.getCell(1).value = item.label;
    row.getCell(1).font = { bold: true, size: 10, color: { argb: COLORS.SLATE_DARK } };
    row.getCell(1).alignment = { vertical: "middle", horizontal: "left", wrapText: true };

    setNumCell(row.getCell(2), { formula: item.f1, result: item.v1 }, item.fmt);
    setNumCell(row.getCell(3), { formula: item.f2, result: item.v2 }, item.fmt);
    setNumCell(row.getCell(4), { formula: `B${r}-C${r}`, result: item.diff }, item.diffFmt, { bold: true });

    const cStatus = row.getCell(5);
    cStatus.value = {
      formula: `IF(D${r}=0,"KHỚP","CẦN KIỂM TRA")`,
      result: item.diff === 0 ? "KHỚP" : "CẦN KIỂM TRA",
    };
    cStatus.alignment = { vertical: "middle", horizontal: "center" };
    cStatus.fill = item.diff === 0 ? FILL_OK : FILL_ALERT;
    cStatus.font = {
      bold: true,
      size: 10,
      color: { argb: item.diff === 0 ? COLORS.OK_TEXT : COLORS.ALERT_TEXT },
    };

    row.getCell(6).value = item.note;
    row.getCell(6).alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    r += 1;
  });

  r += 1;

  // --- PHẦN V: GHI CHÚ PHƯƠNG PHÁP TỔNG HỢP ---
  styleSectionBanner(ws, r, lastCol, "PHẦN V. GHI CHÚ PHƯƠNG PHÁP TỔNG HỢP");
  skipMergeRows.add(r);
  r += 1;

  const notes = [
    "1. Toàn bộ số liệu tài chính trong 6 sheet được chốt đồng nhất tại cùng một thời điểm theo múi giờ Việt Nam (UTC+7), bao trọn ngày kết thúc kỳ báo cáo.",
    "2. Doanh thu phí thực thu chỉ ghi nhận các khoản phí của giao dịch hoàn tất; loại trừ hoàn toàn giao dịch thất bại và giao dịch hoàn tiền thanh toán Merchant.",
    "3. Tỷ lệ thành công Cổng thanh toán tính trên các yêu cầu đã có kết quả cuối (Thành công, Hết hạn, Thất bại, Đã hủy), không đưa yêu cầu Đang chờ vào mẫu số.",
    "4. Số người dùng đăng nhập App duy nhất tại dòng Tổng là số tài khoản duy nhất trên toàn kỳ báo cáo, không cộng dồn theo từng mốc ngày/tuần/tháng.",
    "5. Khối Tổng quan số dư & Thanh khoản hiện tại phản ánh số dư thực tế toàn hệ thống ví tại thời điểm chốt dữ liệu (Snapshot), độc lập với bộ lọc khoảng ngày kỳ báo cáo.",
  ];
  notes.forEach((line, idx) => {
    const row = ws.getRow(r);
    styleDataRow(row, idx, lastCol);
    ws.mergeCells(r, 1, r, lastCol);
    skipMergeRows.add(r);
    row.getCell(1).value = line;
    row.getCell(1).alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    row.height = 22;
    r += 1;
  });

  r += 2;

  // --- KHUNG CHỮ KÝ PHÊ DUYỆT CUỐI TRANG ---
  const sigTitleRow = ws.getRow(r);
  sigTitleRow.height = 22;
  ws.mergeCells(r, 1, r, 2);
  ws.mergeCells(r, 3, r, 4);
  ws.mergeCells(r, 5, r, 6);
  skipMergeRows.add(r);
  [
    [1, "NGƯỜI LẬP BIỂU"],
    [3, "KẾ TOÁN / KIỂM SOÁT"],
    [5, "PHÊ DUYỆT"],
  ].forEach(([col, text]) => {
    const c = sigTitleRow.getCell(col);
    c.value = text;
    c.font = { bold: true, size: 10.5, color: { argb: COLORS.SLATE_DARK } };
    c.alignment = { vertical: "middle", horizontal: "center" };
  });
  r += 1;

  const sigSubRow = ws.getRow(r);
  sigSubRow.height = 18;
  ws.mergeCells(r, 1, r, 2);
  ws.mergeCells(r, 3, r, 4);
  ws.mergeCells(r, 5, r, 6);
  skipMergeRows.add(r);
  [
    [1, "(Ký, ghi rõ họ tên)"],
    [3, "(Ký, ghi rõ họ tên)"],
    [5, "(Ký, đóng dấu)"],
  ].forEach(([col, text]) => {
    const c = sigSubRow.getCell(col);
    c.value = text;
    c.font = { italic: true, size: 9.5, color: { argb: COLORS.SLATE_MUTED } };
    c.alignment = { vertical: "middle", horizontal: "center" };
  });
  r += 4;

  const sigNameRow = ws.getRow(r);
  sigNameRow.height = 20;
  ws.mergeCells(r, 1, r, 2);
  skipMergeRows.add(r);
  sigNameRow.getCell(1).value = meta.admin_name;
  sigNameRow.getCell(1).font = { bold: true, size: 10, color: { argb: COLORS.SLATE_DARK } };
  sigNameRow.getCell(1).alignment = { vertical: "middle", horizontal: "center" };

  ws.views = [{ state: "frozen", ySplit: 3 }];
  autoFitColumns(ws, colSpecs, { headerRows, skipMergeRows });
  applyPrintSetup(ws, {
    printTitle: "1. Tổng hợp Quản trị — LumaPay",
    periodLabel,
    reportId: meta.report_id,
    printTitlesRow: "1:2",
  });
}

/**
 * Dựng Workbook Excel quản trị 6 sheet chuẩn biểu mẫu, trả về Buffer XLSX.
 */
async function buildExecutiveReportXlsx(payload) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "LumaPay Admin Portal";
  wb.created = new Date(payload.meta.generated_at || Date.now());
  wb.calcProperties.fullCalcOnLoad = true;

  const periodLabel = `${formatDay(payload.meta.period.start_date)} – ${formatDay(payload.meta.period.end_date)}`;
  const prevPeriodLabel = `${formatDay(payload.meta.previous_period.start_date)} – ${formatDay(payload.meta.previous_period.end_date)}`;
  const groupLabel = GROUP_BY_LABELS[payload.meta.period.group_by] || "Theo ngày";

  // Tạo Sheet 01 đầu tiên để giữ đúng thứ tự tab 01..06, điền sau khi biết chính xác tọa độ dòng Tổng của Sheet 02..06
  const summaryWs = wb.addWorksheet(SHEET_NAMES.SUMMARY);

  const refs = {
    fee: buildFeeRevenueSheet(wb, payload, periodLabel, groupLabel),
    cashflow: buildCashflowSheet(wb, payload, periodLabel, groupLabel),
    merchants: buildMerchantsSheet(wb, payload, periodLabel),
    gateway: buildGatewaySheet(wb, payload, periodLabel, groupLabel),
    growth: buildGrowthSheet(wb, payload, periodLabel, groupLabel),
  };

  populateSummarySheet(
    summaryWs,
    payload,
    refs,
    periodLabel,
    prevPeriodLabel,
    groupLabel,
  );

  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = {
  SHEET_NAMES,
  VND_FMT,
  SIGNED_VND_FMT,
  INT_FMT,
  PCT_FMT,
  GROWTH_FMT,
  estimateCellDisplayLength,
  buildExecutiveReportXlsx,
};
