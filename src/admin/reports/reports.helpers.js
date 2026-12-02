// reports.helpers.js: Bộ parser/validator tham số báo cáo theo múi giờ Việt Nam và khung phản hồi chuẩn cho 5 Tab + Xuất Excel 4 sheet.
const { httpError } = require("../../utils/common/http");
const {
  resolveAdminDateRange,
  addDaysToDateStr,
  getMondayOfDateStr,
  formatDayMonthLabel,
  VN_TIMEZONE,
} = require("../../utils/common/dateRange");
const { isMissingRelationError } = require("./reportRollup");

const UUID_REGEX =
  /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

const VALID_GROUP_BY = ["day", "week", "month", "quarter", "year"];
const VALID_FEE_GROUPS = [
  "ALL",
  "MERCHANT",
  "USER_WITHDRAW",
  "POSTPAID",
];
const VALID_CASHFLOW_TYPES = [
  "ALL",
  "TOPUP",
  "WITHDRAW",
  "PAYMENT",
  "TRANSFER",
  "PAYMENT_REVERSAL",
];
const VALID_MERCHANT_TX_TYPES = ["ALL", "PAYMENT", "TRANSFER"];
const VALID_MERCHANT_SORT_BY = ["revenue", "gross", "transactions"];
const VALID_ROLES = ["ALL", "USER", "MERCHANT"];

function assertOptionalStringParams(input, keys) {
  for (const key of keys) {
    if (input[key] !== undefined && typeof input[key] !== "string") {
      throw httpError(400, `${key} không hợp lệ`);
    }
  }
}

function parseGroupBy(rawGroupBy, defaultGroup = "day") {
  const groupBy = (rawGroupBy || defaultGroup).trim().toLowerCase();
  if (!VALID_GROUP_BY.includes(groupBy)) {
    throw httpError(400, "group_by không hợp lệ");
  }
  return groupBy;
}

function parseOptionalUuid(rawValue, fieldName) {
  const trimmed = (rawValue || "").trim();
  if (!trimmed) return null;
  if (!UUID_REGEX.test(trimmed)) {
    throw httpError(400, `${fieldName} không hợp lệ`);
  }
  return trimmed;
}

function parsePagination(input = {}) {
  const page = Number(input.page ?? 1);
  const limit = Number(input.limit ?? 20);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 1000000 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  ) {
    throw httpError(400, "Phân trang không hợp lệ");
  }
  return { page, limit, offset: (page - 1) * limit };
}

function parseBaseRange(input = {}, options = {}) {
  assertOptionalStringParams(input, ["start_date", "end_date"]);
  return resolveAdminDateRange(input.start_date, input.end_date, options);
}

function computePreviousRange(range) {
  const prevEndDate = addDaysToDateStr(range.startDate, -1);
  const prevStartDate = addDaysToDateStr(range.startDate, -range.totalDays);
  const prevStartInstant = new Date(`${prevStartDate}T00:00:00.000+07:00`);
  const prevNextDayInstant = new Date(`${range.startDate}T00:00:00.000+07:00`);
  return {
    startDate: prevStartDate,
    endDate: prevEndDate,
    startInstant: prevStartInstant,
    nextDayInstant: prevNextDayInstant,
    startIso: prevStartInstant.toISOString(),
    nextDayIso: prevNextDayInstant.toISOString(),
    totalDays: range.totalDays,
    period: {
      start_date: prevStartDate,
      end_date: prevEndDate,
      timezone: VN_TIMEZONE,
    },
  };
}

function parseFeeRevenueQuery(input = {}, options = {}) {
  assertOptionalStringParams(input, [
    "start_date",
    "end_date",
    "group_by",
    "fee_group",
  ]);
  const range = parseBaseRange(input, options);
  const groupBy = parseGroupBy(input.group_by, "day");
  const feeGroup = (input.fee_group || "ALL").trim().toUpperCase();
  if (!VALID_FEE_GROUPS.includes(feeGroup)) {
    throw httpError(400, "fee_group không hợp lệ");
  }
  return {
    ...range,
    groupBy,
    feeGroup,
    period: { ...range.period, group_by: groupBy },
    filters: { fee_group: feeGroup },
  };
}

function parseCashflowQuery(input = {}, options = {}) {
  assertOptionalStringParams(input, [
    "start_date",
    "end_date",
    "group_by",
    "transaction_type",
  ]);
  const range = parseBaseRange(input, options);
  const groupBy = parseGroupBy(input.group_by, "day");
  const transactionType = (input.transaction_type || "ALL")
    .trim()
    .toUpperCase();
  if (!VALID_CASHFLOW_TYPES.includes(transactionType)) {
    throw httpError(400, "transaction_type không hợp lệ");
  }
  return {
    ...range,
    groupBy,
    transactionType,
    period: { ...range.period, group_by: groupBy },
    filters: { transaction_type: transactionType },
  };
}

function parseMerchantsQuery(input = {}, options = {}) {
  assertOptionalStringParams(input, [
    "start_date",
    "end_date",
    "transaction_type",
    "merchant_id",
    "search",
    "sort_by",
  ]);
  const range = parseBaseRange(input, options);
  const transactionType = (input.transaction_type || "ALL")
    .trim()
    .toUpperCase();
  if (!VALID_MERCHANT_TX_TYPES.includes(transactionType)) {
    throw httpError(400, "transaction_type không hợp lệ");
  }
  const merchantId = parseOptionalUuid(input.merchant_id, "merchant_id");
  const search = (input.search || "").trim().slice(0, 120) || null;
  const sortBy = (input.sort_by || "revenue").trim().toLowerCase();
  if (!VALID_MERCHANT_SORT_BY.includes(sortBy)) {
    throw httpError(400, "sort_by không hợp lệ");
  }
  const { page, limit, offset } = parsePagination(input);
  return {
    ...range,
    transactionType,
    merchantId,
    search,
    sortBy,
    page,
    limit,
    offset,
    period: {
      start_date: range.startDate,
      end_date: range.endDate,
      timezone: VN_TIMEZONE,
    },
    filters: {
      transaction_type: transactionType,
      merchant_id: merchantId,
      search,
      sort_by: sortBy,
    },
  };
}

function parseGatewayQuery(input = {}, options = {}) {
  assertOptionalStringParams(input, [
    "start_date",
    "end_date",
    "group_by",
    "merchant_id",
  ]);
  const range = parseBaseRange(input, options);
  const groupBy = parseGroupBy(input.group_by, "day");
  const merchantId = parseOptionalUuid(input.merchant_id, "merchant_id");
  return {
    ...range,
    groupBy,
    merchantId,
    period: { ...range.period, group_by: groupBy },
    filters: { merchant_id: merchantId },
  };
}

function parseGrowthActivityQuery(input = {}, options = {}) {
  assertOptionalStringParams(input, [
    "start_date",
    "end_date",
    "group_by",
    "role",
  ]);
  const range = parseBaseRange(input, options);
  const groupBy = parseGroupBy(input.group_by, "day");
  const role = (input.role || "ALL").trim().toUpperCase();
  if (!VALID_ROLES.includes(role)) {
    throw httpError(400, "role không hợp lệ");
  }
  const previous = computePreviousRange(range);
  return {
    ...range,
    groupBy,
    role,
    previous,
    period: { ...range.period, group_by: groupBy },
    filters: { role },
  };
}

function parseExportQuery(input = {}, options = {}) {
  const range = parseBaseRange(input, options);
  return {
    ...range,
    period: {
      start_date: range.startDate,
      end_date: range.endDate,
      timezone: VN_TIMEZONE,
    },
  };
}

/**
 * Sinh danh sách đầy đủ các mốc thời gian (day | week | month | quarter | year) theo giờ Việt Nam để zero-fill.
 */
function generateReportTimeBuckets(startDate, endDate, groupBy) {
  const buckets = [];

  if (groupBy === "day") {
    let curr = startDate;
    while (curr <= endDate) {
      buckets.push({
        key: curr,
        label: formatDayMonthLabel(curr),
        start_date: curr,
        end_date: curr,
      });
      curr = addDaysToDateStr(curr, 1);
    }
    return buckets;
  }

  if (groupBy === "week") {
    let weekMonday = getMondayOfDateStr(startDate);
    while (weekMonday <= endDate) {
      const weekSunday = addDaysToDateStr(weekMonday, 6);
      const effectiveStart = weekMonday < startDate ? startDate : weekMonday;
      const effectiveEnd = weekSunday > endDate ? endDate : weekSunday;
      buckets.push({
        key: weekMonday,
        label: `${formatDayMonthLabel(effectiveStart)}-${formatDayMonthLabel(effectiveEnd)}`,
        start_date: effectiveStart,
        end_date: effectiveEnd,
      });
      weekMonday = addDaysToDateStr(weekMonday, 7);
    }
    return buckets;
  }

  if (groupBy === "month") {
    let [y, m] = startDate.slice(0, 7).split("-").map(Number);
    const [ey, em] = endDate.slice(0, 7).split("-").map(Number);
    while (y < ey || (y === ey && m <= em)) {
      const mm = String(m).padStart(2, "0");
      const firstDay = `${y}-${mm}-01`;
      const lastDayNum = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const lastDay = `${y}-${mm}-${String(lastDayNum).padStart(2, "0")}`;
      buckets.push({
        key: firstDay,
        label: `T${m}/${y}`,
        start_date: firstDay < startDate ? startDate : firstDay,
        end_date: lastDay > endDate ? endDate : lastDay,
      });
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    return buckets;
  }

  if (groupBy === "quarter") {
    const [sy, sm] = startDate.slice(0, 7).split("-").map(Number);
    const [ey, em] = endDate.slice(0, 7).split("-").map(Number);
    let y = sy;
    let q = Math.floor((sm - 1) / 3) + 1;
    const eq = Math.floor((em - 1) / 3) + 1;
    while (y < ey || (y === ey && q <= eq)) {
      const startMonth = (q - 1) * 3 + 1;
      const endMonth = startMonth + 2;
      const firstDay = `${y}-${String(startMonth).padStart(2, "0")}-01`;
      const lastDayNum = new Date(Date.UTC(y, endMonth, 0)).getUTCDate();
      const lastDay = `${y}-${String(endMonth).padStart(2, "0")}-${String(lastDayNum).padStart(2, "0")}`;
      buckets.push({
        key: firstDay,
        label: `Q${q}/${y}`,
        start_date: firstDay < startDate ? startDate : firstDay,
        end_date: lastDay > endDate ? endDate : lastDay,
      });
      q += 1;
      if (q > 4) {
        q = 1;
        y += 1;
      }
    }
    return buckets;
  }

  // groupBy === "year"
  let y = Number(startDate.slice(0, 4));
  const ey = Number(endDate.slice(0, 4));
  while (y <= ey) {
    const firstDay = `${y}-01-01`;
    const lastDay = `${y}-12-31`;
    buckets.push({
      key: firstDay,
      label: `${y}`,
      start_date: firstDay < startDate ? startDate : firstDay,
      end_date: lastDay > endDate ? endDate : lastDay,
    });
    y += 1;
  }
  return buckets;
}

function calcGrowthPercent(current, previous) {
  const curr = Number(current || 0);
  const prev = Number(previous || 0);
  if (!Number.isFinite(prev) || prev === 0) return null;
  return Number((((curr - prev) / prev) * 100).toFixed(2));
}

function buildReportEnvelope({
  period,
  filters,
  meta = {},
  summary = {},
  chart = { buckets: [], series: [] },
  rows = [],
  pagination,
  liquidity_snapshot,
}) {
  return {
    period,
    filters,
    meta,
    summary: {
      totals: summary.totals || {},
      averages: summary.averages || {},
      shares: summary.shares || {},
      ...(summary.previous_totals !== undefined
        ? { previous_totals: summary.previous_totals }
        : {}),
      ...(summary.growth_percent !== undefined
        ? { growth_percent: summary.growth_percent }
        : {}),
    },
    chart,
    rows,
    ...(pagination !== undefined ? { pagination } : {}),
    ...(liquidity_snapshot !== undefined ? { liquidity_snapshot } : {}),
  };
}

async function with42P01Fallback(rollupUntil, rollupRunner, fallbackRunner) {
  if (!rollupUntil) {
    return fallbackRunner();
  }
  try {
    return await rollupRunner(rollupUntil);
  } catch (err) {
    if (isMissingRelationError(err)) {
      return fallbackRunner();
    }
    throw err;
  }
}

module.exports = {
  VALID_GROUP_BY,
  VALID_FEE_GROUPS,
  VALID_CASHFLOW_TYPES,
  VALID_MERCHANT_TX_TYPES,
  VALID_MERCHANT_SORT_BY,
  VALID_ROLES,
  parseBaseRange,
  parseGroupBy,
  parseOptionalUuid,
  parsePagination,
  computePreviousRange,
  parseFeeRevenueQuery,
  parseCashflowQuery,
  parseMerchantsQuery,
  parseGatewayQuery,
  parseGrowthActivityQuery,
  parseExportQuery,
  generateReportTimeBuckets,
  calcGrowthPercent,
  buildReportEnvelope,
  with42P01Fallback,
};
