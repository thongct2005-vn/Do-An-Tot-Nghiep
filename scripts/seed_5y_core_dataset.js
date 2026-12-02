/**
 * seed_5y_core_dataset.js
 *
 * Công cụ nạp dữ liệu lịch sử 5 năm liên tục (2022-01-01 -> 2026-12-01) trọn gói 1 lệnh (Phương án A):
 * - Không sửa/xóa dữ liệu hiện hữu (trừ cộng dồn users.balance của SYSTEM_FEE_WALLET khớp tổng phí sổ cái mới).
 * - PostgreSQL core (10 bảng gốc):
 *     1. users (+16,000: 14,400 USER + 1,600 MERCHANT, rải mượt 2022..2026-07)
 *     2. user_kyc (+16,000 APPROVED)
 *     3. linked_bank_accounts (+16,000 gắn 3 ngân hàng có sẵn)
 *     4. transactions (~6.0M dòng đủ 5 loại TOPUP/WITHDRAW/TRANSFER/PAYMENT/REFUND + FAILED/PENDING)
 *     5. payment_requests (~980k: khớp 1-1 PAYMENT + ~14% EXPIRED/CANCELLED/FAILED/PENDING)
 *     6. payment_request_items (~1.2M dòng chi tiết sản phẩm)
 *     7. fee_ledger_entries (~1.05M dòng đủ 6 nguồn phí)
 *     8. merchant_monthly_usage (doanh số QR & rút tiền theo YYYY-MM)
 *     9. postpaid_wallets (+150 ví mới từ tập seed, không đụng 5 ví cũ)
 *    10. postpaid_entries (~18,000 dòng chu kỳ 2022-01..2026-11, bảo toàn SUM(delta_used) == used_amount)
 * - Tự động tắt/bật 12 trigger rollup PG (try/finally + SIGINT/SIGTERM), backfill 8 bảng rollup PG + ANALYZE.
 * - MongoDB: nối tiếp user_login_events cho 2022-01-01..2023-12-31 & 2026-11-18..2026-12-01 + backfill login_stats_daily_users.
 * - Hỗ trợ:
 *     --dry-run   : Chỉ kiểm tra kết nối, xung đột & in dự toán định mức 60 tháng, không ghi DB.
 *     --rollback  : Gỡ sạch riêng phần dữ liệu mang dấu nhận diện seed5y, hoàn nguyên SYSTEM_FEE_WALLET & backfill lại.
 */

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const crypto = require("crypto");
const mongoose = require("mongoose");
const { uuidv7 } = require("uuidv7");
const pool = require("../src/config/database");
const { runDashboardBackfill } = require("./backfill_dashboard_tx_hourly");
const { runReportBackfill } = require("./backfill_report_hybrid_rollup");
const { seedUserLoginEvents } = require("./seed_user_login_events");
const { UserLoginEvent } = require("../src/models/mongo/userLoginEvent.model");
const {
  LoginStatsDailyUser,
  backfillLoginStatsDailyUsers,
} = require("../src/models/mongo/loginStatsDailyUser.model");

const SEED_TAG = "seed5y";
const SEED_EMAIL_DOMAIN = "@seed5y.ewallet.local";
const SEED_EMAIL_LIKE = `%${SEED_EMAIL_DOMAIN}`;
const SEED_IDEMPOTENCY_LIKE = `${SEED_TAG}-%`;
const SEED_KYC_LIKE = "SEED5Y-KYC-%";
const SEED_REF_LIKE = "REF5Y%";
const SYSTEM_FEE_WALLET_ID = "00000000-0000-7000-8000-000000000001";
const SYSTEM_POSTPAID_WALLET_ID = "00000000-0000-7000-8000-000000000002";
const POSTPAID_POOL_INITIAL_CAPITAL = 100_000_000_000n;

/**
 * Đối soát số dư Quỹ nguồn Ví trả sau theo đúng bất biến vốn gốc 100 tỷ:
 *   SYSTEM_POSTPAID_WALLET.balance = 100.000.000.000 - SUM(nợ gốc đang cho vay trong postpaid_wallets)
 */
async function reconcileSystemPostpaidWalletBalanceTx(client) {
  const res = await client.query(`
    SELECT COALESCE(SUM(used_amount - service_fee_amount - late_fee_amount), 0)::bigint AS principal_outstanding
      FROM public.postpaid_wallets
  `);
  const principalOutstanding = BigInt(res.rows[0]?.principal_outstanding || 0);
  const reconciledBalance = POSTPAID_POOL_INITIAL_CAPITAL - principalOutstanding;
  if (reconciledBalance < 0n || reconciledBalance > POSTPAID_POOL_INITIAL_CAPITAL) {
    throw new Error(
      `SYSTEM_POSTPAID_WALLET reconciled balance out of bounds: ${reconciledBalance.toString()} (principalOutstanding=${principalOutstanding.toString()})`,
    );
  }
  await client.query(
    `UPDATE public.users SET balance = $1::bigint, updated_at = NOW() WHERE id = $2::uuid`,
    [reconciledBalance.toString(), SYSTEM_POSTPAID_WALLET_ID],
  );
  return { principalOutstanding, reconciledBalance };
}

const TRIGGER_TABLES = [
  "public.transactions",
  "public.fee_ledger_entries",
  "public.payment_requests",
];

const SUB_BATCH_MAX_TX = 80000;

const FIRST_NAMES = [
  "Nguyễn", "Trần", "Lê", "Phạm", "Hoàng", "Huỳnh", "Phan", "Vũ", "Võ", "Đặng",
  "Bùi", "Đỗ", "Hồ", "Ngô", "Dương", "Lý",
];
const MIDDLE_NAMES = [
  "Văn", "Thị", "Minh", "Hoàng", "Quốc", "Thanh", "Ngọc", "Anh", "Gia", "Đức",
  "Khánh", "Thu", "Hải", "Phương",
];
const LAST_NAMES = [
  "An", "Bình", "Châu", "Dũng", "Giang", "Hà", "Hải", "Hòa", "Hùng", "Huy",
  "Khanh", "Khoa", "Lan", "Linh", "Long", "Mai", "Nam", "Nga", "Ngọc", "Nhi",
  "Phong", "Phúc", "Quân", "Quỳnh", "Sơn", "Tâm", "Thảo", "Thành", "Trang", "Tuấn",
  "Tùng", "Vy", "Yến",
];
const MERCHANT_PREFIXES = [
  "Cà phê", "Trà sữa", "Siêu thị mini", "Cửa hàng tiện lợi", "Nhà sách",
  "Tiệm bánh", "Quán ăn", "Nhà thuốc", "Shop thời trang", "Điện máy",
  "Phụ kiện công nghệ", "Bếp Việt", "Góc Phố", "Fresh Mart", "Luma Store",
];
const CITIES = [
  "TP. Hồ Chí Minh", "Hà Nội", "Đà Nẵng", "Cần Thơ", "Hải Phòng", "Biên Hòa", "Nha Trang", "Huế",
];

function createPrng(seed = 20220501) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parseArgs(argv = []) {
  return {
    dryRun: argv.includes("--dry-run"),
    rollback: argv.includes("--rollback"),
    verifyOnly: argv.includes("--verify-only"),
    skipMongo: argv.includes("--skip-mongo"),
    verbose: argv.includes("--verbose"),
  };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function pad6(n) {
  return String(n).padStart(6, "0");
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function buildMonthKey(year, month) {
  return `${year}-${pad2(month)}`;
}

/**
 * Bảng định mức tài khoản mới theo từng tháng (tổng đúng 16,000 = 14,400 USER + 1,600 MERCHANT)
 * rải mượt từ 2022-01 đến 2026-07 (nối vào 10,021 tài khoản hiện hữu ở 2026-07-24..2026-11-23).
 */
function buildAccountPlan() {
  const yearTargets = {
    2022: { total: 1500, months: 12 },
    2023: { total: 2800, months: 12 },
    2024: { total: 4500, months: 12 },
    2025: { total: 6800, months: 12 },
    2026: { total: 400, months: 7 }, // 2026-01 .. 2026-07 (tối đa tới 2026-07-23)
  };

  const monthlyAccounts = [];
  let sumUsers = 0;
  let sumMerchants = 0;

  for (const [yearStr, cfg] of Object.entries(yearTargets)) {
    const year = Number(yearStr);
    const weights = [];
    for (let m = 1; m <= cfg.months; m += 1) {
      // Tăng nhẹ trong năm (0.85 -> 1.15)
      weights.push(0.85 + (0.3 * (m - 1)) / Math.max(1, cfg.months - 1));
    }
    const wSum = weights.reduce((a, b) => a + b, 0);
    let allocYear = 0;
    for (let m = 1; m <= cfg.months; m += 1) {
      const total =
        m === cfg.months
          ? cfg.total - allocYear
          : Math.round((cfg.total * weights[m - 1]) / wSum);
      allocYear += total;
      const merchants = Math.round(total * 0.1);
      const users = total - merchants;
      sumUsers += users;
      sumMerchants += merchants;
      const maxDay = year === 2026 && m === 7 ? 23 : daysInMonth(year, m);
      monthlyAccounts.push({
        year,
        month: m,
        ym: buildMonthKey(year, m),
        users,
        merchants,
        total,
        startDate: `${year}-${pad2(m)}-01`,
        endDate: `${year}-${pad2(m)}-${pad2(maxDay)}`,
      });
    }
  }

  return {
    monthlyAccounts,
    totalUsers: sumUsers,
    totalMerchants: sumMerchants,
    totalAccounts: sumUsers + sumMerchants,
  };
}

/**
 * Bảng định mức giao dịch Phương án A (~6.0M giao dịch mới) cho đủ 60 tháng (2022-01..2026-12-01).
 * - mode = 'full'            : 2022-01..2025-08 (44 tháng trống) & 2026-11-29..2026-12-01 (3 ngày cuối)
 * - mode = 'non_payment_gap' : 2025-09..2025-10 (đã có PAYMENT, bù TOPUP/WITHDRAW/TRANSFER/REFUND + gateway lỗi)
 * - mode = 'edge_enrich'     : 2025-11..2026-11-28 (đã có ~640k SUCCESS/tháng, rải bổ sung biên lỗi/REFUND/phí ngoài QR/gateway lỗi)
 */
function buildTransactionPlan() {
  const seasonalFactor = (month) => {
    if (month === 1 || month === 2) return 1.12; // Cao điểm Tết
    if (month === 11 || month === 12) return 1.18; // Cao điểm cuối năm
    if (month === 6 || month === 7) return 1.04; // Mùa hè
    return 0.96;
  };

  const slices = [];

  // 2022: 12 tháng, ~480,000 GD (30k -> 50k/tháng)
  for (let m = 1; m <= 12; m += 1) {
    const base = 30000 + ((50000 - 30000) * (m - 1)) / 11;
    const txCount = Math.round((base * seasonalFactor(m)) / 100) * 100;
    const dEnd = daysInMonth(2022, m);
    slices.push({
      key: `2022-${pad2(m)}`,
      year: 2022,
      month: m,
      mode: "full",
      startTs: `2022-${pad2(m)}-01T00:00:00+07:00`,
      endTs:
        m === 12
          ? `2023-01-01T00:00:00+07:00`
          : `2022-${pad2(m + 1)}-01T00:00:00+07:00`,
      startWall: `2022-${pad2(m)}-01 00:00:00`,
      days: dEnd,
      txCount,
      failedGatewayCount: Math.round(txCount * 0.14 * 0.16),
      pendingRatio: 0,
    });
  }

  // 2023: 12 tháng, ~960,000 GD (60k -> 100k/tháng)
  for (let m = 1; m <= 12; m += 1) {
    const base = 60000 + ((100000 - 60000) * (m - 1)) / 11;
    const txCount = Math.round((base * seasonalFactor(m)) / 100) * 100;
    const dEnd = daysInMonth(2023, m);
    slices.push({
      key: `2023-${pad2(m)}`,
      year: 2023,
      month: m,
      mode: "full",
      startTs: `2023-${pad2(m)}-01T00:00:00+07:00`,
      endTs:
        m === 12
          ? `2024-01-01T00:00:00+07:00`
          : `2023-${pad2(m + 1)}-01T00:00:00+07:00`,
      startWall: `2023-${pad2(m)}-01 00:00:00`,
      days: dEnd,
      txCount,
      failedGatewayCount: Math.round(txCount * 0.14 * 0.16),
      pendingRatio: 0,
    });
  }

  // 2024: 12 tháng, ~1,860,000 GD (120k -> 190k/tháng)
  for (let m = 1; m <= 12; m += 1) {
    const base = 120000 + ((190000 - 120000) * (m - 1)) / 11;
    const txCount = Math.round((base * seasonalFactor(m)) / 100) * 100;
    const dEnd = daysInMonth(2024, m);
    slices.push({
      key: `2024-${pad2(m)}`,
      year: 2024,
      month: m,
      mode: "full",
      startTs: `2024-${pad2(m)}-01T00:00:00+07:00`,
      endTs:
        m === 12
          ? `2025-01-01T00:00:00+07:00`
          : `2024-${pad2(m + 1)}-01T00:00:00+07:00`,
      startWall: `2024-${pad2(m)}-01 00:00:00`,
      days: dEnd,
      txCount,
      failedGatewayCount: Math.round(txCount * 0.14 * 0.16),
      pendingRatio: 0,
    });
  }

  // 2025-01 .. 2025-08: 8 tháng trống, ~2,200,000 GD (220k -> 340k/tháng)
  for (let m = 1; m <= 8; m += 1) {
    const base = 220000 + ((330000 - 220000) * (m - 1)) / 7;
    const txCount = Math.round((base * seasonalFactor(m)) / 100) * 100;
    const dEnd = daysInMonth(2025, m);
    slices.push({
      key: `2025-${pad2(m)}`,
      year: 2025,
      month: m,
      mode: "full",
      startTs: `2025-${pad2(m)}-01T00:00:00+07:00`,
      endTs: `2025-${pad2(m + 1)}-01T00:00:00+07:00`,
      startWall: `2025-${pad2(m)}-01 00:00:00`,
      days: dEnd,
      txCount,
      failedGatewayCount: Math.round(txCount * 0.14 * 0.16),
      pendingRatio: 0,
    });
  }

  // 2025-09 .. 2025-10: đã có ~68k-71k PAYMENT/tháng, bù TOPUP/WITHDRAW/TRANSFER/REFUND (~200k/tháng) + gateway lỗi
  for (const m of [9, 10]) {
    const dEnd = daysInMonth(2025, m);
    slices.push({
      key: `2025-${pad2(m)}`,
      year: 2025,
      month: m,
      mode: "non_payment_gap",
      startTs: `2025-${pad2(m)}-01T00:00:00+07:00`,
      endTs: `2025-${pad2(m + 1)}-01T00:00:00+07:00`,
      startWall: `2025-${pad2(m)}-01 00:00:00`,
      days: dEnd,
      txCount: 200000,
      failedGatewayCount: 10500,
      pendingRatio: 0,
    });
  }

  // 2025-11 .. 2026-10: rải bổ sung biên nhẹ (REFUND, FAILED, TRANSFER->MERCHANT QR_FEE, WITHDRAW_FEE, USER_FEE, gateway EXPIRED/CANCELLED/FAILED)
  const enrichMonths = [
    [2025, 11],
    [2025, 12],
    [2026, 1],
    [2026, 2],
    [2026, 3],
    [2026, 4],
    [2026, 5],
    [2026, 6],
    [2026, 7],
    [2026, 8],
    [2026, 9],
    [2026, 10],
  ];
  for (const [y, m] of enrichMonths) {
    const dEnd = daysInMonth(y, m);
    const nextY = m === 12 ? y + 1 : y;
    const nextM = m === 12 ? 1 : m + 1;
    slices.push({
      key: `${y}-${pad2(m)}-enrich`,
      year: y,
      month: m,
      mode: "edge_enrich",
      startTs: `${y}-${pad2(m)}-01T00:00:00+07:00`,
      endTs: `${nextY}-${pad2(nextM)}-01T00:00:00+07:00`,
      startWall: `${y}-${pad2(m)}-01 00:00:00`,
      days: dEnd,
      txCount: 4000,
      failedGatewayCount: 10500,
      pendingRatio: 0,
    });
  }

  // 2026-11-01..2026-11-28: edge_enrich nhẹ
  slices.push({
    key: "2026-11-enrich",
    year: 2026,
    month: 11,
    mode: "edge_enrich",
    startTs: "2026-11-01T00:00:00+07:00",
    endTs: "2026-11-29T00:00:00+07:00",
    startWall: "2026-11-01 00:00:00",
    days: 28,
    txCount: 4000,
    failedGatewayCount: 5000,
    pendingRatio: 0,
  });

  // 2026-11-29..2026-11-30: nối 2 ngày cuối tháng 11 (~36,000 GD)
  slices.push({
    key: "2026-11-tail",
    year: 2026,
    month: 11,
    mode: "full",
    startTs: "2026-11-29T00:00:00+07:00",
    endTs: "2026-12-01T00:00:00+07:00",
    startWall: "2026-11-29 00:00:00",
    days: 2,
    txCount: 36000,
    failedGatewayCount: 850,
    pendingRatio: 0.004,
  });

  // 2026-12-01 (hôm nay, từ 00:00 đến tối đa 20:59 GMT+7 để không vượt quá NOW())
  slices.push({
    key: "2026-12-01",
    year: 2026,
    month: 12,
    mode: "full",
    startTs: "2026-12-01T00:00:00+07:00",
    endTs: "2026-12-01T21:00:00+07:00",
    startWall: "2026-12-01 00:00:00",
    days: 1,
    txCount: 16000,
    failedGatewayCount: 420,
    pendingRatio: 0.015,
  });

  return slices;
}

function summarizePlan(accountPlan, txPlan) {
  const byYear = {};
  for (const y of [2022, 2023, 2024, 2025, 2026]) {
    byYear[y] = {
      year: y,
      newUsers: 0,
      newMerchants: 0,
      newTx: 0,
      estPaymentReq: 0,
      estFailedGateway: 0,
    };
  }
  for (const m of accountPlan.monthlyAccounts) {
    byYear[m.year].newUsers += m.users;
    byYear[m.year].newMerchants += m.merchants;
  }
  for (const s of txPlan) {
    byYear[s.year].newTx += s.txCount;
    const payShare = s.mode === "full" ? 0.14 : 0;
    byYear[s.year].estPaymentReq += Math.round(s.txCount * payShare) + s.failedGatewayCount;
    byYear[s.year].estFailedGateway += s.failedGatewayCount;
  }
  const totals = Object.values(byYear).reduce(
    (acc, r) => ({
      newUsers: acc.newUsers + r.newUsers,
      newMerchants: acc.newMerchants + r.newMerchants,
      newTx: acc.newTx + r.newTx,
      estPaymentReq: acc.estPaymentReq + r.estPaymentReq,
      estFailedGateway: acc.estFailedGateway + r.estFailedGateway,
    }),
    { newUsers: 0, newMerchants: 0, newTx: 0, estPaymentReq: 0, estFailedGateway: 0 },
  );
  return { byYear: Object.values(byYear), totals };
}

async function setRollupTriggersEnabled(client, enabled) {
  const action = enabled ? "ENABLE TRIGGER USER" : "DISABLE TRIGGER USER";
  for (const tbl of TRIGGER_TABLES) {
    await client.query(`ALTER TABLE ${tbl} ${action}`);
  }
}

async function verifyAllTriggersEnabled(db) {
  const res = await db.query(`
    SELECT c.relname AS tbl, t.tgname, t.tgenabled
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND NOT t.tgisinternal
      AND c.relname IN ('transactions', 'fee_ledger_entries', 'payment_requests')
    ORDER BY 1, 2
  `);
  const disabled = res.rows.filter((r) => r.tgenabled !== "O");
  if (disabled.length > 0) {
    throw new Error(`Phát hiện trigger chưa bật lại: ${JSON.stringify(disabled)}`);
  }
  return res.rows.length;
}

async function checkExistingSeedState(db) {
  const [uRes, txRes, prRes, feeRes, phoneRes, feeBalRes] = await Promise.all([
    db.query(`SELECT COUNT(*)::bigint AS cnt FROM public.users WHERE email LIKE $1`, [SEED_EMAIL_LIKE]),
    db.query(`SELECT COUNT(*)::bigint AS cnt FROM public.transactions WHERE idempotency_key LIKE $1`, [SEED_IDEMPOTENCY_LIKE]),
    db.query(`SELECT COUNT(*)::bigint AS cnt FROM public.payment_requests WHERE reference_code LIKE $1`, [SEED_REF_LIKE]),
    db.query(`SELECT COUNT(*)::bigint AS cnt FROM public.fee_ledger_entries WHERE idempotency_key LIKE $1`, [SEED_IDEMPOTENCY_LIKE]),
    db.query(`SELECT COUNT(*)::bigint AS cnt FROM public.users WHERE (phone LIKE '0351%' OR phone LIKE '0352%') AND COALESCE(email, '') NOT LIKE $1`, [SEED_EMAIL_LIKE]),
    db.query(`SELECT balance::bigint AS bal FROM public.users WHERE id = $1::uuid`, [SYSTEM_FEE_WALLET_ID]),
  ]);

  let mongoSeedDocs = 0;
  let mongoTotalDocs = 0;
  if (mongoose.connection.readyState === 1) {
    mongoSeedDocs = await UserLoginEvent.collection.countDocuments({ seed_batch: SEED_TAG });
    mongoTotalDocs = await UserLoginEvent.collection.countDocuments({});
  }

  return {
    pgSeedUsers: Number(uRes.rows[0].cnt),
    pgSeedTx: Number(txRes.rows[0].cnt),
    pgSeedPaymentRequests: Number(prRes.rows[0].cnt),
    pgSeedFees: Number(feeRes.rows[0].cnt),
    phoneCollisionCount: Number(phoneRes.rows[0].cnt),
    systemFeeWalletBalance: BigInt(feeBalRes.rows[0]?.bal || 0),
    mongoSeedDocs,
    mongoTotalDocs,
  };
}

/**
 * Pha 1: Chèn 16,000 tài khoản mới (14,400 USER + 1,600 MERCHANT), user_kyc & linked_bank_accounts.
 * Lưu ý: 120 USER + 30 MERCHANT đầu tiên đặt tại 2022-01-01 00:00:05 để đảm bảo ngày đầu tiên đã có tài khoản hợp lệ.
 */
async function seedAccountsPhase(client, accountPlan) {
  const startMs = Date.now();
  const banksRes = await client.query(`SELECT id, code FROM public.banks ORDER BY code ASC`);
  const bankIds = banksRes.rows.map((r) => r.id);
  if (bankIds.length === 0) {
    throw new Error("Bảng banks đang trống, không thể tạo linked_bank_accounts.");
  }

  const rand = createPrng(20220111);
  // Mật khẩu hash giả cố định hợp lệ định dạng bcrypt để tránh tốn CPU băm 16,000 lần
  const dummyPasswordHash = "$2b$10$seed5yStaticHashPlaceholderOnlyForHistoricalTestData000000";

  const usersRows = [];
  const kycRows = [];
  const bankRows = [];

  let userSeq = 0;
  let merchantSeq = 0;

  for (const m of accountPlan.monthlyAccounts) {
    const startWallMs = Date.parse(`${m.startDate}T00:00:00.000Z`);
    const endWallMs = Date.parse(`${m.endDate}T23:55:00.000Z`);
    const spanMs = Math.max(60000, endWallMs - startWallMs);

    const makeCreatedWall = (isStarter) => {
      if (isStarter) {
        return "2022-01-01 00:00:05";
      }
      const ts = new Date(startWallMs + Math.floor(rand() * spanMs));
      return ts.toISOString().slice(0, 19).replace("T", " ");
    };

    for (let i = 0; i < m.users; i += 1) {
      userSeq += 1;
      const isStarter = m.ym === "2022-01" && i < 120;
      const createdWall = makeCreatedWall(isStarter);
      const id = uuidv7();
      const phone = `0351${pad6(userSeq)}`;
      const fullName = `${FIRST_NAMES[userSeq % FIRST_NAMES.length]} ${MIDDLE_NAMES[(userSeq * 3) % MIDDLE_NAMES.length]} ${LAST_NAMES[(userSeq * 7) % LAST_NAMES.length]}`.slice(0, 50);
      const email = `u${pad6(userSeq)}${SEED_EMAIL_DOMAIN}`;
      const qrToken = `SEED5Y-QR-U-${pad6(userSeq)}`;
      const phoneHash = crypto.createHash("sha256").update(phone).digest("hex");
      const balance = 20000000 + Math.floor(rand() * 35000000);
      const gender = userSeq % 2 === 0 ? "Nữ" : "Nam";
      const dobYear = 1982 + (userSeq % 22);
      const dob = `${dobYear}-${pad2(1 + (userSeq % 12))}-${pad2(1 + (userSeq % 28))}`;
      const city = CITIES[userSeq % CITIES.length];
      const bankId = bankIds[userSeq % bankIds.length];

      usersRows.push({
        id,
        role: "USER",
        fullName,
        email,
        phone,
        passwordHash: dummyPasswordHash,
        createdWall,
        phoneHash,
        qrToken,
        balance,
      });
      kycRows.push({
        id: `SEED5Y-KYC-U${pad6(userSeq)}`,
        userId: id,
        dob,
        gender,
        address: city,
        createdTs: `${createdWall}+07`,
      });
      bankRows.push({
        id: uuidv7(),
        userId: id,
        bankId,
        accountNumber: `9704${pad6(userSeq)}88`,
        holderName: fullName.toUpperCase(),
        balance: 50000000,
        createdTs: `${createdWall}+07`,
      });
    }

    for (let i = 0; i < m.merchants; i += 1) {
      merchantSeq += 1;
      const isStarter = m.ym === "2022-01" && i < 30;
      const createdWall = makeCreatedWall(isStarter);
      const id = uuidv7();
      const phone = `0352${pad6(merchantSeq)}`;
      const prefix = MERCHANT_PREFIXES[merchantSeq % MERCHANT_PREFIXES.length];
      const city = CITIES[merchantSeq % CITIES.length];
      const fullName = `${prefix} ${city.split(" ").pop()} #${merchantSeq}`.slice(0, 50);
      const email = `m${pad6(merchantSeq)}${SEED_EMAIL_DOMAIN}`;
      const qrToken = `SEED5Y-QR-M-${pad6(merchantSeq)}`;
      const phoneHash = crypto.createHash("sha256").update(phone).digest("hex");
      const balance = 80000000 + Math.floor(rand() * 250000000);
      const bankId = bankIds[merchantSeq % bankIds.length];

      usersRows.push({
        id,
        role: "MERCHANT",
        fullName,
        email,
        phone,
        passwordHash: dummyPasswordHash,
        createdWall,
        phoneHash,
        qrToken,
        balance,
      });
      kycRows.push({
        id: `SEED5Y-KYC-M${pad6(merchantSeq)}`,
        userId: id,
        dob: "1990-05-15",
        gender: "Nam",
        address: city,
        createdTs: `${createdWall}+07`,
      });
      bankRows.push({
        id: uuidv7(),
        userId: id,
        bankId,
        accountNumber: `9708${pad6(merchantSeq)}99`,
        holderName: fullName.toUpperCase(),
        balance: 200000000,
        createdTs: `${createdWall}+07`,
      });
    }
  }

  const CHUNK = 2000;
  await client.query("BEGIN");
  for (let i = 0; i < usersRows.length; i += CHUNK) {
    const uChunk = usersRows.slice(i, i + CHUNK);
    await client.query(
      `
      INSERT INTO public.users (
        id, role, full_name, email, phone, password_hash, status,
        created_at, updated_at, phone_hash, static_qr_token, balance
      )
      SELECT
        t.id, t.role, t.full_name, t.email, t.phone, t.password_hash, 'ACTIVE',
        t.created_wall::timestamp, t.created_wall::timestamp, t.phone_hash, t.qr_token, t.balance
      FROM unnest(
        $1::uuid[], $2::varchar[], $3::varchar[], $4::varchar[], $5::varchar[],
        $6::text[], $7::text[], $8::text[], $9::varchar[], $10::bigint[]
      ) AS t(id, role, full_name, email, phone, password_hash, created_wall, phone_hash, qr_token, balance)
      `,
      [
        uChunk.map((r) => r.id),
        uChunk.map((r) => r.role),
        uChunk.map((r) => r.fullName),
        uChunk.map((r) => r.email),
        uChunk.map((r) => r.phone),
        uChunk.map((r) => r.passwordHash),
        uChunk.map((r) => r.createdWall),
        uChunk.map((r) => r.phoneHash),
        uChunk.map((r) => r.qrToken),
        uChunk.map((r) => r.balance),
      ],
    );

    const kChunk = kycRows.slice(i, i + CHUNK);
    await client.query(
      `
      INSERT INTO public.user_kyc (
        id, user_id, dob, gender, address, status, face_match_score, created_at, updated_at
      )
      SELECT
        t.id, t.user_id, t.dob, t.gender, t.address, 'APPROVED', 99.2,
        t.created_ts::timestamptz, t.created_ts::timestamptz
      FROM unnest(
        $1::varchar[], $2::uuid[], $3::varchar[], $4::varchar[], $5::text[], $6::text[]
      ) AS t(id, user_id, dob, gender, address, created_ts)
      `,
      [
        kChunk.map((r) => r.id),
        kChunk.map((r) => r.userId),
        kChunk.map((r) => r.dob),
        kChunk.map((r) => r.gender),
        kChunk.map((r) => r.address),
        kChunk.map((r) => r.createdTs),
      ],
    );

    const bChunk = bankRows.slice(i, i + CHUNK);
    await client.query(
      `
      INSERT INTO public.linked_bank_accounts (
        id, user_id, bank_id, account_number, account_holder_name,
        balance, is_default, status, created_at, updated_at
      )
      SELECT
        t.id, t.user_id, t.bank_id, t.account_number, t.holder_name,
        t.balance, true, 'ACTIVE', t.created_ts::timestamptz, t.created_ts::timestamptz
      FROM unnest(
        $1::uuid[], $2::uuid[], $3::uuid[], $4::varchar[], $5::varchar[], $6::bigint[], $7::text[]
      ) AS t(id, user_id, bank_id, account_number, holder_name, balance, created_ts)
      `,
      [
        bChunk.map((r) => r.id),
        bChunk.map((r) => r.userId),
        bChunk.map((r) => r.bankId),
        bChunk.map((r) => r.accountNumber),
        bChunk.map((r) => r.holderName),
        bChunk.map((r) => r.balance),
        bChunk.map((r) => r.createdTs),
      ],
    );
  }
  await client.query("COMMIT");

  const elapsed = ((Date.now() - startMs) / 1000).toFixed(2);
  console.log(
    `[Phase 1] Đã nạp ${userSeq} USER + ${merchantSeq} MERCHANT (+ user_kyc & linked_bank_accounts) trong ${elapsed}s.`,
  );
  return { userCount: userSeq, merchantCount: merchantSeq };
}

/**
 * Tạo 2 bảng tạm chỉ mục theo rn (sắp xếp theo created_at ASC) để CTE chọn tài khoản O(1)
 * thỏa mãn nghiêm ngặt user.created_at <= tx.created_at.
 */
async function prepareCohortTempTables(client) {
  await client.query(`DROP TABLE IF EXISTS tmp_seed_users`);
  await client.query(`DROP TABLE IF EXISTS tmp_seed_merchants`);

  await client.query(`
    CREATE TEMP TABLE tmp_seed_users (
      rn INT PRIMARY KEY,
      id UUID NOT NULL,
      created_at TIMESTAMP NOT NULL,
      bank_account_id UUID NOT NULL
    )
  `);
  await client.query(`
    INSERT INTO tmp_seed_users (rn, id, created_at, bank_account_id)
    SELECT
      ROW_NUMBER() OVER (ORDER BY u.created_at ASC, u.id ASC)::int AS rn,
      u.id,
      u.created_at,
      lba.id AS bank_account_id
    FROM public.users u
    JOIN LATERAL (
      SELECT id FROM public.linked_bank_accounts WHERE user_id = u.id LIMIT 1
    ) lba ON true
    WHERE u.role = 'USER' AND u.email LIKE $1
  `, [SEED_EMAIL_LIKE]);
  await client.query(`ANALYZE tmp_seed_users`);

  await client.query(`
    CREATE TEMP TABLE tmp_seed_merchants (
      rn INT PRIMARY KEY,
      id UUID NOT NULL,
      created_at TIMESTAMP NOT NULL,
      bank_account_id UUID NOT NULL
    )
  `);
  await client.query(`
    INSERT INTO tmp_seed_merchants (rn, id, created_at, bank_account_id)
    SELECT
      ROW_NUMBER() OVER (ORDER BY u.created_at ASC, u.id ASC)::int AS rn,
      u.id,
      u.created_at,
      lba.id AS bank_account_id
    FROM public.users u
    JOIN LATERAL (
      SELECT id FROM public.linked_bank_accounts WHERE user_id = u.id LIMIT 1
    ) lba ON true
    WHERE u.role = 'MERCHANT' AND u.email LIKE $1
  `, [SEED_EMAIL_LIKE]);
  await client.query(`ANALYZE tmp_seed_merchants`);
}

/**
 * Thực thi 1 sub-batch sinh giao dịch + payment_requests + payment_request_items + fee_ledger_entries
 * 100% phía PostgreSQL bằng CTE.
 */
async function runTransactionSubBatch(
  client,
  {
    sliceKey,
    subIdx,
    mode,
    startTs,
    endTs,
    batchCount,
    eligibleUsers,
    eligibleMerchants,
    pendingRatio,
    feeWalletBalanceBefore,
  },
) {
  const salt = `${sliceKey}-${subIdx}`;
  const keyTag = `${SEED_TAG}-${sliceKey}-b${subIdx}`;
  const refTag = `REF5Y${sliceKey.replace(/[^0-9A-Za-z]/g, "").slice(0, 12)}B${subIdx}`;
  const ordTag = `ORD5Y_${sliceKey.replace(/[^0-9A-Za-z]/g, "")}_B${subIdx}`;

  // Biểu thức phân loại tx_type theo mode:
  // - full: TOPUP 34%, WITHDRAW 33%, TRANSFER 18% (trong đó 20% vào MERCHANT), PAYMENT 14%, REFUND 1%
  // - non_payment_gap: TOPUP 40%, WITHDRAW 39%, TRANSFER 19.5% (20% vào MERCHANT), REFUND 1.5%
  // - edge_enrich: tập trung bù biên cho 2025-11..2026-11 (REFUND 25%, FAILED các loại 25%, TRANSFER->MERCHANT QR_FEE 20%, WITHDRAW_FEE 15%, USER_FEE 15%)
  let typeCaseSql;
  let statusCaseSql;
  if (mode === "full") {
    typeCaseSql = `
      CASE
        WHEN r_type < 340 THEN 'TOPUP'
        WHEN r_type < 670 THEN 'WITHDRAW'
        WHEN r_type < 850 THEN 'TRANSFER'
        WHEN r_type < 990 THEN 'PAYMENT'
        ELSE 'REFUND'
      END
    `;
    const pendingCut = Math.round(pendingRatio * 1000);
    statusCaseSql = `
      CASE
        WHEN r_stat < ${pendingCut} THEN 'PENDING'
        WHEN r_stat < ${pendingCut + 32} THEN 'FAILED'
        ELSE 'SUCCESS'
      END
    `;
  } else if (mode === "non_payment_gap") {
    typeCaseSql = `
      CASE
        WHEN r_type < 400 THEN 'TOPUP'
        WHEN r_type < 790 THEN 'WITHDRAW'
        WHEN r_type < 985 THEN 'TRANSFER'
        ELSE 'REFUND'
      END
    `;
    statusCaseSql = `
      CASE
        WHEN r_stat < 32 THEN 'FAILED'
        ELSE 'SUCCESS'
      END
    `;
  } else {
    // edge_enrich
    typeCaseSql = `
      CASE
        WHEN r_type < 250 THEN 'REFUND'
        WHEN r_type < 450 THEN 'TRANSFER'
        WHEN r_type < 600 THEN 'WITHDRAW'
        WHEN r_type < 750 THEN 'TRANSFER'
        WHEN r_type < 880 THEN 'TOPUP'
        ELSE 'PAYMENT'
      END
    `;
    statusCaseSql = `
      CASE
        WHEN r_type >= 750 THEN 'FAILED'
        ELSE 'SUCCESS'
      END
    `;
  }

  const isTransferToMerchantExpr =
    mode === "edge_enrich"
      ? `(r_type >= 250 AND r_type < 450)`
      : `(tx_type = 'TRANSFER' AND (r_sub % 100) < 20)`;

  const isMerchantWithdrawExpr =
    mode === "edge_enrich"
      ? `(tx_type = 'WITHDRAW')`
      : `(tx_type = 'WITHDRAW' AND (r_sub % 100) < 16)`;

  const isUserFeeTransferExpr =
    mode === "edge_enrich"
      ? `(r_type >= 600 AND r_type < 750)`
      : `(tx_type = 'TRANSFER' AND NOT (${isTransferToMerchantExpr}) AND (r_sub % 100) >= 95)`;

  const sql = `
    WITH base_gen AS (
      SELECT
        gs AS seq_no,
        abs(hashtext($1 || ':t:' || gs::text)) % 1000 AS r_type,
        abs(hashtext($1 || ':s:' || gs::text)) % 1000 AS r_stat,
        abs(hashtext($1 || ':b:' || gs::text)) % 1000 AS r_sub,
        abs(hashtext($1 || ':a:' || gs::text)) % 10000 AS r_amt,
        abs(hashtext($1 || ':d:' || gs::text)) % 1000000 AS r_day,
        abs(hashtext($1 || ':h:' || gs::text)) % 1000 AS r_hour,
        1 + (abs(hashtext($1 || ':u1:' || gs::text)) % $2) AS u1_rn,
        1 + (abs(hashtext($1 || ':u2:' || gs::text)) % $2) AS u2_rn_raw,
        1 + (abs(hashtext($1 || ':m1:' || gs::text)) % $3) AS m1_rn
      FROM generate_series(1, $4) AS gs
    ),
    typed AS (
      SELECT
        g.*,
        CASE WHEN g.u2_rn_raw = g.u1_rn THEN (g.u1_rn % $2) + 1 ELSE g.u2_rn_raw END AS u2_rn,
        (${typeCaseSql})::text AS tx_type,
        (${statusCaseSql})::text AS tx_status,
        -- Sinh timestamp trong [startTs, endTs) với phân bổ khung giờ VN 07h-22h chiếm ~88%
        CASE
          WHEN EXTRACT(EPOCH FROM ($6::timestamptz - $5::timestamptz)) <= 86400 THEN
            $5::timestamptz + FLOOR((g.r_day::numeric / 1000000.0) * GREATEST(60, EXTRACT(EPOCH FROM ($6::timestamptz - $5::timestamptz)) - 1)) * INTERVAL '1 second'
          ELSE
            LEAST(
              $6::timestamptz - INTERVAL '1 second',
              $5::timestamptz
                + (
                    (FLOOR((g.r_day::numeric / 1000000.0) * FLOOR(EXTRACT(EPOCH FROM ($6::timestamptz - $5::timestamptz)) / 86400.0))::bigint * 86400)
                    + (
                        CASE
                          WHEN g.r_hour < 120 THEN (g.r_hour % 7) * 3600
                          WHEN g.r_hour < 940 THEN (7 + ((g.r_hour - 120) % 15)) * 3600
                          ELSE (22 + ((g.r_hour - 940) % 2)) * 3600
                        END
                      )
                    + (g.r_amt % 3600)
                  ) * INTERVAL '1 second'
            )
        END AS created_at
      FROM base_gen g
    ),
    enriched AS (
      SELECT
        t.*,
        u1.id AS u1_id,
        u1.bank_account_id AS u1_bank_id,
        u2.id AS u2_id,
        m1.id AS m1_id,
        m1.bank_account_id AS m1_bank_id,
        (${isTransferToMerchantExpr}) AS is_tf_merchant,
        (${isMerchantWithdrawExpr}) AS is_m_withdraw,
        (${isUserFeeTransferExpr}) AS is_user_fee_tf,
        -- Số tiền thực tế làm tròn nghìn VND
        CASE
          WHEN t.tx_type = 'TOPUP' THEN (50 + (t.r_amt % 2000)) * 1000::bigint
          WHEN t.tx_type = 'WITHDRAW' AND (${isMerchantWithdrawExpr}) THEN (2000 + (t.r_amt % 12000)) * 1000::bigint
          WHEN t.tx_type = 'WITHDRAW' THEN (50 + (t.r_amt % 1200)) * 1000::bigint
          WHEN t.tx_type = 'PAYMENT' THEN (25 + (t.r_amt % 1500)) * 1000::bigint
          WHEN t.tx_type = 'REFUND' THEN (30 + (t.r_amt % 800)) * 1000::bigint
          WHEN (${isUserFeeTransferExpr}) THEN (1000 + (t.r_amt % 8000)) * 1000::bigint
          ELSE (20 + (t.r_amt % 1800)) * 1000::bigint
        END AS amount
      FROM typed t
      JOIN tmp_seed_users u1 ON u1.rn = t.u1_rn
      JOIN tmp_seed_users u2 ON u2.rn = t.u2_rn
      JOIN tmp_seed_merchants m1 ON m1.rn = t.m1_rn
    ),
    priced AS (
      SELECT
        e.*,
        nextval('public.transaction_ref_seq')::varchar AS tx_id,
        -- Tỷ lệ phí bậc lũy tiến theo nhóm merchant (100/80/60/40 bps)
        CASE
          WHEN e.tx_status = 'SUCCESS' AND (e.tx_type = 'PAYMENT' OR e.is_tf_merchant) THEN
            GREATEST(
              200::bigint,
              ROUND(
                e.amount * (
                  CASE
                    WHEN (e.m1_rn % 20) = 0 THEN 0.004
                    WHEN (e.m1_rn % 10) < 2 THEN 0.006
                    WHEN (e.m1_rn % 10) < 5 THEN 0.008
                    ELSE 0.010
                  END
                )
              )::bigint
            )
          ELSE 0::bigint
        END AS merchant_fee,
        CASE
          WHEN e.tx_status = 'SUCCESS' AND e.is_m_withdraw AND (e.r_sub % 3) = 0 THEN
            GREATEST(2000::bigint, ROUND(e.amount * 0.005)::bigint)
          WHEN e.tx_status = 'SUCCESS' AND e.is_user_fee_tf THEN
            GREATEST(1000::bigint, ROUND(e.amount * 0.002)::bigint)
          ELSE 0::bigint
        END AS user_fee,
        CASE
          WHEN (e.m1_rn % 20) = 0 THEN 0.4
          WHEN (e.m1_rn % 10) < 2 THEN 0.6
          WHEN (e.m1_rn % 10) < 5 THEN 0.8
          ELSE 1.0
        END AS m_rate_pct,
        (25000000 + (e.r_amt * 1000))::bigint AS src_base_bal,
        (60000000 + (e.r_amt * 2000))::bigint AS dst_base_bal
      FROM enriched e
    ),
    ins_tx AS (
      INSERT INTO public.transactions (
        id, transaction_type, source_user_id, source_balance_before, source_balance_after,
        destination_user_id, dest_balance_before, dest_balance_after,
        amount, user_fee, merchant_fee, status, description, idempotency_key,
        created_at, completed_at, linked_bank_account_id, fee_rate_snapshot
      )
      SELECT
        p.tx_id,
        p.tx_type::public.transaction_type_enum,
        CASE
          WHEN p.tx_type = 'TOPUP' THEN NULL
          WHEN p.tx_type = 'REFUND' THEN p.m1_id
          WHEN p.tx_type = 'WITHDRAW' AND p.is_m_withdraw THEN p.m1_id
          ELSE p.u1_id
        END AS source_user_id,
        CASE
          WHEN p.tx_type = 'TOPUP' THEN NULL
          ELSE p.src_base_bal
        END AS source_balance_before,
        CASE
          WHEN p.tx_type = 'TOPUP' THEN NULL
          WHEN p.tx_status = 'SUCCESS' THEN p.src_base_bal - p.amount - p.user_fee
          ELSE p.src_base_bal
        END AS source_balance_after,
        CASE
          WHEN p.tx_type = 'WITHDRAW' THEN NULL
          WHEN p.tx_type = 'TOPUP' THEN p.u1_id
          WHEN p.tx_type = 'REFUND' THEN p.u1_id
          WHEN p.tx_type = 'PAYMENT' OR p.is_tf_merchant THEN p.m1_id
          ELSE p.u2_id
        END AS destination_user_id,
        CASE
          WHEN p.tx_type = 'WITHDRAW' THEN NULL
          ELSE p.dst_base_bal
        END AS dest_balance_before,
        CASE
          WHEN p.tx_type = 'WITHDRAW' THEN NULL
          WHEN p.tx_status = 'SUCCESS' THEN p.dst_base_bal + p.amount - p.merchant_fee
          ELSE p.dst_base_bal
        END AS dest_balance_after,
        p.amount,
        p.user_fee,
        p.merchant_fee,
        p.tx_status,
        CASE
          WHEN p.tx_type = 'TOPUP' THEN 'Nạp tiền từ ngân hàng liên kết'
          WHEN p.tx_type = 'WITHDRAW' AND p.is_m_withdraw THEN 'Merchant rút doanh thu về ngân hàng'
          WHEN p.tx_type = 'WITHDRAW' THEN 'Rút tiền về tài khoản ngân hàng'
          WHEN p.tx_type = 'PAYMENT' THEN 'Thanh toán đơn hàng QR Merchant'
          WHEN p.tx_type = 'REFUND' THEN 'Hoàn tiền thanh toán đơn hàng Merchant'
          WHEN p.is_tf_merchant THEN 'Chuyển tiền thanh toán tới Merchant'
          ELSE 'Chuyển tiền P2P nội bộ ví'
        END AS description,
        ($7 || '-' || p.seq_no::text) AS idempotency_key,
        p.created_at,
        CASE WHEN p.tx_status = 'PENDING' THEN NULL ELSE p.created_at END AS completed_at,
        CASE
          WHEN p.tx_type = 'TOPUP' THEN p.u1_bank_id
          WHEN p.tx_type = 'WITHDRAW' AND p.is_m_withdraw THEN p.m1_bank_id
          WHEN p.tx_type = 'WITHDRAW' THEN p.u1_bank_id
          ELSE NULL
        END AS linked_bank_account_id,
        CASE
          WHEN p.tx_type = 'REFUND' THEN
            jsonb_build_object('operation_type', 'REVERSAL', 'exempt_reason', 'ADMIN_REVERSAL')
          WHEN p.merchant_fee > 0 THEN
            jsonb_build_object('fee_type', 'QR_FEE', 'rate_percent', p.m_rate_pct, 'min_fee', 200)
          WHEN p.user_fee > 0 AND p.is_m_withdraw THEN
            jsonb_build_object('fee_type', 'WITHDRAW_FEE', 'rate_percent', 0.5, 'free_quota_month', 50000000)
          WHEN p.user_fee > 0 THEN
            jsonb_build_object('fee_type', 'USER_FEE', 'rate_percent', 0.2, 'min_fee', 1000)
          ELSE NULL
        END AS fee_rate_snapshot
      FROM priced p
      RETURNING id, transaction_type, source_user_id, destination_user_id, amount, user_fee, merchant_fee, status, created_at, idempotency_key
    ),
    -- Chèn payment_requests khớp 1-1 cho mọi PAYMENT mới (SUCCESS/FAILED/PENDING)
    ins_pr AS (
      INSERT INTO public.payment_requests (
        id, reference_code, destination_user_id, transaction_id, amount,
        description, status, expires_at, paid_at, created_at, updated_at, order_id, credentials_revision
      )
      SELECT
        gen_random_uuid(),
        ($8 || 'P' || ROW_NUMBER() OVER (ORDER BY t.id)::text),
        t.destination_user_id,
        t.id,
        t.amount,
        'Thanh toán đơn hàng QR Merchant',
        t.status,
        t.created_at + INTERVAL '15 minutes',
        CASE WHEN t.status = 'SUCCESS' THEN t.created_at ELSE NULL END,
        t.created_at,
        t.created_at,
        ($9 || '_P_' || ROW_NUMBER() OVER (ORDER BY t.id)::text),
        0
      FROM ins_tx t
      WHERE t.transaction_type = 'PAYMENT'
      RETURNING id, amount, created_at
    ),
    ins_pri AS (
      INSERT INTO public.payment_request_items (
        id, payment_request_id, product_id, name, quantity, unit_price, description
      )
      SELECT
        gen_random_uuid(),
        pr.id,
        'SP' || LPAD(((abs(hashtext(pr.id::text)) % 40) + 1)::text, 3, '0'),
        (ARRAY[
          'Combo Cà phê & Bánh ngọt',
          'Đơn hàng Siêu thị tiêu dùng',
          'Hóa đơn Ẩm thực Việt',
          'Đơn hàng Thời trang & Phụ kiện',
          'Hóa đơn Điện máy & Gia dụng',
          'Gói dịch vụ Tiện ích số',
          'Đơn hàng Nhà thuốc chăm sóc sức khỏe',
          'Combo Sách & Văn phòng phẩm'
        ])[1 + (abs(hashtext(pr.id::text)) % 8)],
        1,
        pr.amount,
        'Chi tiết sản phẩm đơn hàng QR'
      FROM ins_pr pr
      RETURNING id
    ),
    fee_candidates AS (
      SELECT
        t.id AS transaction_id,
        CASE
          WHEN t.merchant_fee > 0 THEN t.destination_user_id
          WHEN t.transaction_type = 'WITHDRAW' AND t.user_fee > 0 THEN t.source_user_id
          ELSE NULL
        END AS merchant_user_id,
        t.source_user_id AS payer_user_id,
        CASE
          WHEN t.merchant_fee > 0 THEN 'QR_FEE'
          WHEN t.transaction_type = 'WITHDRAW' THEN 'WITHDRAW_FEE'
          ELSE 'USER_FEE'
        END AS fee_type,
        CASE WHEN t.merchant_fee > 0 THEN t.merchant_fee ELSE t.user_fee END AS fee_amt,
        t.idempotency_key,
        t.created_at
      FROM ins_tx t
      WHERE t.status = 'SUCCESS'
        AND (t.merchant_fee > 0 OR t.user_fee > 0)
    ),
    fee_chained AS (
      SELECT
        fc.*,
        $10::bigint + SUM(fc.fee_amt) OVER (ORDER BY fc.created_at ASC, fc.transaction_id ASC) - fc.fee_amt AS bal_before,
        $10::bigint + SUM(fc.fee_amt) OVER (ORDER BY fc.created_at ASC, fc.transaction_id ASC) AS bal_after
      FROM fee_candidates fc
    ),
    ins_fee AS (
      INSERT INTO public.fee_ledger_entries (
        id, transaction_id, merchant_user_id, payer_user_id, fee_type, amount,
        fee_wallet_user_id, fee_wallet_balance_before, fee_wallet_balance_after,
        idempotency_key, created_at
      )
      SELECT
        gen_random_uuid(),
        f.transaction_id,
        f.merchant_user_id,
        f.payer_user_id,
        f.fee_type,
        f.fee_amt,
        $11::uuid,
        f.bal_before,
        f.bal_after,
        f.idempotency_key,
        f.created_at
      FROM fee_chained f
      RETURNING amount
    )
    SELECT
      (SELECT COUNT(*)::bigint FROM ins_tx) AS tx_cnt,
      (SELECT COUNT(*)::bigint FROM ins_pr) AS pr_cnt,
      (SELECT COUNT(*)::bigint FROM ins_pri) AS pri_cnt,
      (SELECT COUNT(*)::bigint FROM ins_fee) AS fee_cnt,
      (SELECT COALESCE(SUM(amount), 0)::bigint FROM ins_fee) AS fee_sum
  `;

  const res = await client.query(sql, [
    salt,
    eligibleUsers,
    eligibleMerchants,
    batchCount,
    startTs,
    endTs,
    keyTag,
    refTag,
    ordTag,
    feeWalletBalanceBefore.toString(),
    SYSTEM_FEE_WALLET_ID,
  ]);
  return res.rows[0];
}

/**
 * Chèn bổ sung payment_requests không thành công (EXPIRED/CANCELLED/FAILED/PENDING, transaction_id = NULL)
 * để phễu Cổng thanh toán (Tab 4) phản ánh tỷ lệ chuyển đổi ~86% thực tế xuyên suốt 5 năm.
 */
async function runFailedGatewayBatch(
  client,
  { sliceKey, startTs, endTs, count, eligibleMerchants, includePending },
) {
  if (count <= 0) return { prCnt: 0, priCnt: 0 };
  const salt = `${sliceKey}-gwfail`;
  const refTag = `REF5YF${sliceKey.replace(/[^0-9A-Za-z]/g, "").slice(0, 12)}`;
  const ordTag = `ORD5Y_F_${sliceKey.replace(/[^0-9A-Za-z]/g, "")}`;
  const pendingCut = includePending ? 80 : 0;

  const res = await client.query(
    `
    WITH gen AS (
      SELECT
        gs AS seq_no,
        abs(hashtext($1 || ':s:' || gs::text)) % 1000 AS r_stat,
        abs(hashtext($1 || ':a:' || gs::text)) % 10000 AS r_amt,
        abs(hashtext($1 || ':d:' || gs::text)) % 1000000 AS r_day,
        abs(hashtext($1 || ':h:' || gs::text)) % 1000 AS r_hour,
        1 + (abs(hashtext($1 || ':m:' || gs::text)) % $2) AS m_rn
      FROM generate_series(1, $3) AS gs
    ),
    prepared AS (
      SELECT
        g.seq_no,
        m.id AS merchant_id,
        (25 + (g.r_amt % 1200)) * 1000::bigint AS amount,
        CASE
          WHEN g.r_stat < ${pendingCut} THEN 'PENDING'
          WHEN g.r_stat < ${pendingCut + 570} THEN 'EXPIRED'
          WHEN g.r_stat < ${pendingCut + 860} THEN 'CANCELLED'
          ELSE 'FAILED'
        END AS status,
        LEAST(
          $5::timestamptz - INTERVAL '1 second',
          $4::timestamptz
            + (
                (FLOOR((g.r_day::numeric / 1000000.0) * GREATEST(1, EXTRACT(EPOCH FROM ($5::timestamptz - $4::timestamptz)) / 86400.0))::bigint * 86400)
                + (7 + (g.r_hour % 15)) * 3600
                + (g.r_amt % 3600)
              ) * INTERVAL '1 second'
        ) AS created_at
      FROM gen g
      JOIN tmp_seed_merchants m ON m.rn = g.m_rn
    ),
    ins_pr AS (
      INSERT INTO public.payment_requests (
        id, reference_code, destination_user_id, transaction_id, amount,
        description, status, expires_at, paid_at, created_at, updated_at, order_id, credentials_revision
      )
      SELECT
        gen_random_uuid(),
        $6 || '-' || p.seq_no::text,
        p.merchant_id,
        NULL,
        p.amount,
        'Yêu cầu thanh toán Cổng QR Merchant',
        p.status,
        p.created_at + INTERVAL '15 minutes',
        NULL,
        p.created_at,
        p.created_at + INTERVAL '15 minutes',
        $7 || '_' || p.seq_no::text,
        0
      FROM prepared p
      RETURNING id, amount
    ),
    ins_pri AS (
      INSERT INTO public.payment_request_items (
        id, payment_request_id, product_id, name, quantity, unit_price, description
      )
      SELECT
        gen_random_uuid(),
        pr.id,
        'SPG' || LPAD(((abs(hashtext(pr.id::text)) % 20) + 1)::text, 3, '0'),
        'Đơn hàng Cổng thanh toán trực tuyến',
        1,
        pr.amount,
        'Sản phẩm đơn hàng cổng thanh toán'
      FROM ins_pr pr
      RETURNING id
    )
    SELECT
      (SELECT COUNT(*)::bigint FROM ins_pr) AS pr_cnt,
      (SELECT COUNT(*)::bigint FROM ins_pri) AS pri_cnt
    `,
    [salt, eligibleMerchants, count, startTs, endTs, refTag, ordTag],
  );
  return {
    prCnt: Number(res.rows[0].pr_cnt),
    priCnt: Number(res.rows[0].pri_cnt),
  };
}

/**
 * Cập nhật merchant_monthly_usage cho toàn bộ merchant thuộc tập seed sau khi nạp Pha 2.
 */
async function syncMerchantMonthlyUsage(client) {
  const res = await client.query(
    `
    WITH qr_agg AS (
      SELECT
        t.destination_user_id AS user_id,
        TO_CHAR(t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') AS month_key,
        COALESCE(SUM(t.amount), 0)::bigint AS qr_gross_amount
      FROM public.transactions t
      JOIN tmp_seed_merchants m ON m.id = t.destination_user_id
      WHERE t.idempotency_key LIKE $1
        AND t.status = 'SUCCESS'
        AND t.transaction_type IN ('PAYMENT', 'TRANSFER')
      GROUP BY 1, 2
    ),
    wd_agg AS (
      SELECT
        t.source_user_id AS user_id,
        TO_CHAR(t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') AS month_key,
        COALESCE(SUM(t.amount), 0)::bigint AS withdrawn_amount
      FROM public.transactions t
      JOIN tmp_seed_merchants m ON m.id = t.source_user_id
      WHERE t.idempotency_key LIKE $1
        AND t.status = 'SUCCESS'
        AND t.transaction_type = 'WITHDRAW'
      GROUP BY 1, 2
    ),
    merged AS (
      SELECT
        COALESCE(q.user_id, w.user_id) AS user_id,
        COALESCE(q.month_key, w.month_key) AS month_key,
        COALESCE(w.withdrawn_amount, 0)::bigint AS withdrawn_amount,
        COALESCE(q.qr_gross_amount, 0)::bigint AS qr_gross_amount
      FROM qr_agg q
      FULL OUTER JOIN wd_agg w ON q.user_id = w.user_id AND q.month_key = w.month_key
    )
    INSERT INTO public.merchant_monthly_usage (
      user_id, month_key, withdrawn_amount, qr_gross_amount, updated_at
    )
    SELECT user_id, month_key, withdrawn_amount, qr_gross_amount, NOW()
    FROM merged
    ON CONFLICT (user_id, month_key) DO UPDATE SET
      withdrawn_amount = EXCLUDED.withdrawn_amount,
      qr_gross_amount = EXCLUDED.qr_gross_amount,
      updated_at = NOW()
    `,
    [SEED_IDEMPOTENCY_LIKE],
  );
  return res.rowCount || 0;
}

/**
 * Pha 2: Chạy vòng lặp từng lát thời gian 2022-01..2026-12-01.
 */
async function seedTransactionsPhase(client, txPlan, startingFeeWalletBalance) {
  const startMs = Date.now();
  let runningFeeBalance = BigInt(startingFeeWalletBalance);
  let totalTx = 0;
  let totalPr = 0;
  let totalPri = 0;
  let totalFees = 0;
  let totalFeeAmt = 0n;

  for (let i = 0; i < txPlan.length; i += 1) {
    const slice = txPlan[i];
    const eligRes = await client.query(
      `
      SELECT
        (SELECT COUNT(*)::int FROM tmp_seed_users WHERE created_at <= $1::timestamp) AS u_cnt,
        (SELECT COUNT(*)::int FROM tmp_seed_merchants WHERE created_at <= $1::timestamp) AS m_cnt
      `,
      [slice.startWall],
    );
    const eligibleUsers = Math.max(1, eligRes.rows[0].u_cnt);
    const eligibleMerchants = Math.max(1, eligRes.rows[0].m_cnt);

    const subCount = Math.max(1, Math.ceil(slice.txCount / SUB_BATCH_MAX_TX));
    let remaining = slice.txCount;

    for (let sb = 0; sb < subCount; sb += 1) {
      const countThisBatch =
        sb === subCount - 1 ? remaining : Math.min(SUB_BATCH_MAX_TX, remaining);
      remaining -= countThisBatch;

      await client.query("BEGIN");
      await client.query("SET LOCAL work_mem = '128MB'");
      await client.query("SET LOCAL synchronous_commit = off");

      const r = await runTransactionSubBatch(client, {
        sliceKey: slice.key,
        subIdx: sb + 1,
        mode: slice.mode,
        startTs: slice.startTs,
        endTs: slice.endTs,
        batchCount: countThisBatch,
        eligibleUsers,
        eligibleMerchants,
        pendingRatio: slice.pendingRatio,
        feeWalletBalanceBefore: runningFeeBalance,
      });

      const batchFeeSum = BigInt(r.fee_sum || 0);
      runningFeeBalance += batchFeeSum;
      totalTx += Number(r.tx_cnt);
      totalPr += Number(r.pr_cnt);
      totalPri += Number(r.pri_cnt);
      totalFees += Number(r.fee_cnt);
      totalFeeAmt += batchFeeSum;

      if (sb === subCount - 1 && slice.failedGatewayCount > 0) {
        const fg = await runFailedGatewayBatch(client, {
          sliceKey: slice.key,
          startTs: slice.startTs,
          endTs: slice.endTs,
          count: slice.failedGatewayCount,
          eligibleMerchants,
          includePending: slice.key === "2026-12-01",
        });
        totalPr += fg.prCnt;
        totalPri += fg.priCnt;
      }

      await client.query("COMMIT");
    }

    if ((i + 1) % 6 === 0 || i === txPlan.length - 1) {
      const sec = ((Date.now() - startMs) / 1000).toFixed(1);
      console.log(
        `[Phase 2] ${i + 1}/${txPlan.length} (${slice.key}): lũy kế tx=${totalTx.toLocaleString()}, pr=${totalPr.toLocaleString()}, fees=${totalFees.toLocaleString()} (${sec}s)`,
      );
    }
  }

  await client.query("BEGIN");
  const usageRows = await syncMerchantMonthlyUsage(client);
  await client.query("COMMIT");
  console.log(`[Phase 2] Đã đồng bộ ${usageRows} dòng merchant_monthly_usage.`);

  return {
    totalTx,
    totalPr,
    totalPri,
    totalFees,
    totalFeeAmt,
    endingFeeWalletBalance: runningFeeBalance,
    usageRows,
  };
}

/**
 * Sinh mô phỏng thuần trong bộ nhớ (thuần hàm để dễ kiểm chứng unit bất biến trước khi ghi DB)
 * cho ~150 ví trả sau mới trong giai đoạn 2022-01..2026-11.
 */
function simulatePostpaidCohort(selectedUsers, merchants) {
  const rand = createPrng(20220999);
  const limits = [2000000, 3000000, 5000000];
  const wallets = [];
  const entries = [];
  const txList = [];
  const feeList = [];

  const allMonths = [];
  for (let y = 2022; y <= 2026; y += 1) {
    const maxM = y === 2026 ? 11 : 12;
    for (let m = 1; m <= maxM; m += 1) {
      allMonths.push({ year: y, month: m, ym: buildMonthKey(y, m) });
    }
  }

  let seqKey = 0;
  const nextIdemp = (prefix) => {
    seqKey += 1;
    return `${SEED_TAG}-pp-${prefix}-${seqKey}`;
  };

  for (let wIdx = 0; wIdx < selectedUsers.length; wIdx += 1) {
    const u = selectedUsers[wIdx];
    const startYm = u.createdYm;
    let creditLimit = limits[wIdx % limits.length];
    let used = 0;
    let billed = 0;
    let serviceFee = 0;
    let lateFee = 0;
    let overdueCount = 0;
    let lastOverdueCycle = null;
    let overdueCycleMonth = null;
    let overdueCycleDueDate = null;
    let overdueCyclePrincipal = 0;
    let currentCycleMonth = null;
    let dueDate = null;
    let status = "ACTIVE";
    let lockReason = null;
    let lastLimitAdjCycle = null;

    // Nhóm trạng thái cuối kỳ 2026-11:
    // 0..84 (85): ACTIVE sạch nợ
    // 85..124 (40): ACTIVE còn dư nợ kỳ 2026-11
    // 125..139 (15): PAST_DUE quá hạn kỳ 2026-10
    // 140..149 (10): FROZEN tạm khóa
    const finalCohort =
      wIdx < 85
        ? "ACTIVE_CLEAR"
        : wIdx < 125
          ? "ACTIVE_BILLED"
          : wIdx < 140
            ? "PAST_DUE"
            : "FROZEN";

    const eligibleMonths = allMonths.filter((m) => m.ym > startYm);
    const activatedAt = `${u.createdWall}+07`;
    let lastEventAt = activatedAt;

    const pushEntry = ({
      action,
      amount,
      deltaUsed,
      cycleMonth,
      note,
      createdAt,
      lateFeeTier = null,
      txKey = null,
      refTxKey = null,
    }) => {
      const usedBefore = used;
      const usedAfter = usedBefore + deltaUsed;
      if (usedAfter < 0) {
        throw new Error(`Postpaid used_after âm cho user ${u.id}: ${usedBefore} + ${deltaUsed}`);
      }
      used = usedAfter;
      lastEventAt = createdAt;
      entries.push({
        userId: u.id,
        txKey,
        refTxKey,
        action,
        amount,
        deltaUsed,
        usedBefore,
        usedAfter,
        cycleMonth,
        note,
        createdAt,
        lateFeeTier,
      });
    };

    for (const cm of eligibleMonths) {
      const isFinal2026_11 = cm.ym === "2026-11";
      const isPastDueOpen = cm.ym === "2026-10" && (finalCohort === "PAST_DUE" || finalCohort === "FROZEN");

      // Bỏ qua 2026-11 cho ví đã mở quá hạn từ 2026-10 để giữ nguyên dư nợ quá hạn kỳ 2026-10
      if (isFinal2026_11 && (finalCohort === "PAST_DUE" || finalCohort === "FROZEN")) {
        continue;
      }

      // ~72% các tháng có phát sinh giao dịch (luôn bật ở kỳ mở cuối cùng)
      const forceActive =
        isPastDueOpen || (isFinal2026_11 && finalCohort === "ACTIVE_BILLED");
      if (!forceActive && rand() > 0.72) {
        continue;
      }

      const numPurchases = forceActive ? 2 : 1 + Math.floor(rand() * 3);
      let cyclePrincipal = 0;
      const purchaseKeys = [];

      for (let p = 0; p < numPurchases; p += 1) {
        const day = 3 + p * 6 + Math.floor(rand() * 4);
        const ts = `${cm.year}-${pad2(cm.month)}-${pad2(Math.min(24, day))}T${pad2(9 + ((p * 3 + wIdx) % 11))}:15:00+07:00`;
        const amount = (60 + Math.floor(rand() * 240)) * 1000;
        if (used + amount > creditLimit) break;

        const m = merchants[(wIdx + cm.month + p) % merchants.length];
        const mFee = Math.max(200, Math.round(amount * 0.01));
        const txKey = nextIdemp("buy");
        purchaseKeys.push({ txKey, amount, merchantId: m.id, ts });

        txList.push({
          key: txKey,
          type: "PAYMENT",
          sourceUserId: u.id,
          sourceBalBefore: 25000000,
          sourceBalAfter: 25000000,
          destUserId: m.id,
          destBalBefore: 65000000,
          destBalAfter: 65000000 + amount - mFee,
          amount,
          userFee: 0,
          merchantFee: mFee,
          description: `Thanh toán QR Ví trả sau kỳ ${cm.ym}`,
          createdAt: ts,
          snapshot: { funding_source: "POSTPAID", fee_type: "QR_FEE", rate_percent: 1 },
        });
        feeList.push({
          txKey,
          merchantUserId: m.id,
          payerUserId: u.id,
          feeType: "QR_FEE",
          amount: mFee,
          createdAt: ts,
        });

        pushEntry({
          action: "PURCHASE",
          amount,
          deltaUsed: amount,
          cycleMonth: cm.ym,
          note: `Chi tiêu QR Ví trả sau kỳ ${cm.ym}`,
          createdAt: ts,
          txKey,
        });
        cyclePrincipal += amount;
      }

      if (cyclePrincipal <= 0) continue;

      // ~4% giao dịch có hoàn tiền 1 phần trước chốt sao kê
      if (!forceActive && purchaseKeys.length >= 2 && rand() < 0.05) {
        const orig = purchaseKeys[purchaseKeys.length - 1];
        const refTs = `${cm.year}-${pad2(cm.month)}-25T11:00:00+07:00`;
        const refKey = nextIdemp("ref");
        txList.push({
          key: refKey,
          type: "REFUND",
          sourceUserId: orig.merchantId,
          sourceBalBefore: 70000000,
          sourceBalAfter: 70000000 - orig.amount,
          destUserId: u.id,
          destBalBefore: 25000000,
          destBalAfter: 25000000,
          amount: orig.amount,
          userFee: 0,
          merchantFee: 0,
          description: `Hoàn tiền giao dịch Ví trả sau kỳ ${cm.ym}`,
          createdAt: refTs,
          snapshot: { operation_type: "REVERSAL", original_funding_source: "POSTPAID" },
        });
        pushEntry({
          action: "REFUND",
          amount: orig.amount,
          deltaUsed: -orig.amount,
          cycleMonth: cm.ym,
          note: `Hoàn tiền giao dịch ${orig.txKey}`,
          createdAt: refTs,
          txKey: refKey,
          refTxKey: orig.txKey,
        });
        cyclePrincipal -= orig.amount;
      }

      if (cyclePrincipal <= 0) continue;

      // Chốt sao kê ngày 26 hàng tháng
      const closeTs = `${cm.year}-${pad2(cm.month)}-26T00:05:00+07:00`;
      const nextY = cm.month === 12 ? cm.year + 1 : cm.year;
      const nextM = cm.month === 12 ? 1 : cm.month + 1;
      const nextDueDate = `${nextY}-${pad2(nextM)}-05`;

      currentCycleMonth = cm.ym;
      dueDate = nextDueDate;
      billed += cyclePrincipal;

      pushEntry({
        action: "STATEMENT_CLOSE",
        amount: cyclePrincipal,
        deltaUsed: 0,
        cycleMonth: cm.ym,
        note: `Chốt sao kê kỳ ${cm.ym}`,
        createdAt: closeTs,
      });

      // Phí dịch vụ tháng 20,000đ khi có >= 2 giao dịch trong kỳ
      let cycleServiceFee = 0;
      if (purchaseKeys.length >= 2) {
        cycleServiceFee = 20000;
        serviceFee += cycleServiceFee;
        pushEntry({
          action: "SERVICE_FEE",
          amount: cycleServiceFee,
          deltaUsed: cycleServiceFee,
          cycleMonth: cm.ym,
          note: `Phí quản lý dịch vụ Ví trả sau kỳ ${cm.ym}`,
          createdAt: `${cm.year}-${pad2(cm.month)}-26T00:06:00+07:00`,
        });
      }

      // Nếu là kỳ mở 2026-11 của nhóm ACTIVE_BILLED -> dừng tại đây (chưa thanh toán, hạn 2026-12-05)
      if (isFinal2026_11 && finalCohort === "ACTIVE_BILLED") {
        status = "ACTIVE";
        break;
      }

      // Phí trễ hạn (~18% kỳ quá khứ trước 2026-11, hoặc bắt buộc cho kỳ mở PAST_DUE / FROZEN 2026-10)
      const isLate = isPastDueOpen || (!isFinal2026_11 && rand() < 0.18);
      let cycleLateFee = 0;
      if (isLate) {
        overdueCount += 1;
        lastOverdueCycle = cm.ym;
        const tier1Amt = Math.round(cyclePrincipal * 0.05);
        cycleLateFee += tier1Amt;
        lateFee += tier1Amt;
        const lateTs1 = `${nextY}-${pad2(nextM)}-06T00:10:00+07:00`;
        pushEntry({
          action: "LATE_FEE",
          amount: tier1Amt,
          deltaUsed: tier1Amt,
          cycleMonth: cm.ym,
          note: `Phí trễ hạn bậc 1 (5%) kỳ ${cm.ym}`,
          createdAt: lateTs1,
          lateFeeTier: 1,
        });

        // 30% trường hợp trễ hạn kéo dài sang bậc 2 (+5% chênh lệch)
        if (!isPastDueOpen && rand() < 0.3) {
          const tier2Delta = Math.round(cyclePrincipal * 0.05);
          cycleLateFee += tier2Delta;
          lateFee += tier2Delta;
          pushEntry({
            action: "LATE_FEE",
            amount: tier2Delta,
            deltaUsed: tier2Delta,
            cycleMonth: cm.ym,
            note: `Phí trễ hạn bậc 2 (10%) kỳ ${cm.ym}`,
            createdAt: `${nextY}-${pad2(nextM)}-13T00:10:00+07:00`,
            lateFeeTier: 2,
          });
        }
      }

      // Nếu là kỳ mở quá hạn 2026-10 cho PAST_DUE / FROZEN -> dừng tại đây
      if (isPastDueOpen) {
        overdueCycleMonth = cm.ym;
        overdueCycleDueDate = nextDueDate;
        overdueCyclePrincipal = cyclePrincipal;
        if (finalCohort === "PAST_DUE") {
          status = "PAST_DUE";
          lockReason = null;
        } else {
          status = "FROZEN";
          lockReason = wIdx % 2 === 0 ? "ADMIN_FREEZE" : "OVERDUE_REPEAT";
        }
        break;
      }

      // Thanh toán tất toán toàn bộ kỳ (riêng 2026-11 thanh toán sớm ngày 28-30/11 để không vượt quá 2026-12-01)
      const repayTs = isFinal2026_11
        ? `2026-11-${pad2(28 + (wIdx % 3))}T10:30:00+07:00`
        : `${nextY}-${pad2(nextM)}-${pad2(isLate ? 15 : 2 + (wIdx % 3))}T10:30:00+07:00`;
      const totalRepay = cyclePrincipal + cycleServiceFee + cycleLateFee;
      const repayTxKey = nextIdemp("repay");

      txList.push({
        key: repayTxKey,
        type: "TRANSFER",
        sourceUserId: u.id,
        sourceBalBefore: 25000000,
        sourceBalAfter: 25000000 - totalRepay,
        destUserId: SYSTEM_POSTPAID_WALLET_ID,
        destBalBefore: 100000000000,
        destBalAfter: 100000000000 + cyclePrincipal,
        amount: totalRepay,
        userFee: 0,
        merchantFee: 0,
        description: `Thanh toán dư nợ Ví trả sau kỳ ${cm.ym}`,
        createdAt: repayTs,
        snapshot: {
          funding_source: "POSTPAID_REPAY",
          principal: cyclePrincipal,
          service_fee: cycleServiceFee,
          late_fee: cycleLateFee,
        },
      });

      if (cycleLateFee > 0) {
        lateFee -= cycleLateFee;
        pushEntry({
          action: "REPAY_LATE_FEE",
          amount: cycleLateFee,
          deltaUsed: -cycleLateFee,
          cycleMonth: cm.ym,
          note: `Thanh toán phí trễ hạn kỳ ${cm.ym}`,
          createdAt: repayTs,
          txKey: repayTxKey,
        });
        feeList.push({
          txKey: repayTxKey,
          merchantUserId: null,
          payerUserId: u.id,
          feeType: "POSTPAID_LATE_FEE",
          amount: cycleLateFee,
          createdAt: repayTs,
        });
      }

      if (cycleServiceFee > 0) {
        serviceFee -= cycleServiceFee;
        pushEntry({
          action: "REPAY_SERVICE_FEE",
          amount: cycleServiceFee,
          deltaUsed: -cycleServiceFee,
          cycleMonth: cm.ym,
          note: `Thanh toán phí dịch vụ Ví trả sau kỳ ${cm.ym}`,
          createdAt: repayTs,
          txKey: repayTxKey,
        });
        feeList.push({
          txKey: repayTxKey,
          merchantUserId: null,
          payerUserId: u.id,
          feeType: "POSTPAID_SERVICE_FEE",
          amount: cycleServiceFee,
          createdAt: repayTs,
        });
      }

      billed -= cyclePrincipal;
      pushEntry({
        action: "REPAY_PRINCIPAL",
        amount: cyclePrincipal,
        deltaUsed: -cyclePrincipal,
        cycleMonth: cm.ym,
        note: `Thanh toán nợ gốc Ví trả sau kỳ ${cm.ym}`,
        createdAt: repayTs,
        txKey: repayTxKey,
      });

      dueDate = null;

      // Định kỳ 1 lần tăng hạn mức cho nhóm uy tín
      if (!lastLimitAdjCycle && cm.month === 6 && overdueCount === 0 && creditLimit < 5000000 && rand() < 0.25) {
        creditLimit += 1000000;
        lastLimitAdjCycle = cm.ym;
        pushEntry({
          action: "LIMIT_ADJUST",
          amount: creditLimit,
          deltaUsed: 0,
          cycleMonth: cm.ym,
          note: `Tăng hạn mức Ví trả sau lên ${creditLimit.toLocaleString()}đ`,
          createdAt: `${cm.year}-06-28T09:00:00+07:00`,
        });
      }
    }

    // Kiểm định chặt bất biến ngay trong bộ nhớ trước khi ghi DB
    const sumDelta = entries
      .filter((e) => e.userId === u.id)
      .reduce((acc, e) => acc + e.deltaUsed, 0);
    if (sumDelta !== used) {
      throw new Error(`Postpaid invariant mismatch cho ${u.id}: SUM(delta_used)=${sumDelta} != used=${used}`);
    }
    if (billed + serviceFee + lateFee > used) {
      throw new Error(`Postpaid debt bounds violated cho ${u.id}`);
    }

    wallets.push({
      userId: u.id,
      status,
      creditLimit,
      usedAmount: used,
      billedAmount: billed,
      serviceFeeAmount: serviceFee,
      lateFeeAmount: lateFee,
      currentCycleMonth,
      dueDate,
      activatedAt,
      updatedAt: lastEventAt,
      overdueCount,
      lockReason,
      lastOverdueCountedCycle: lastOverdueCycle,
      overdueCycleMonth,
      overdueCycleDueDate,
      overdueCyclePrincipal,
      lastLimitAdjustedCycle: lastLimitAdjCycle,
    });
  }

  return { wallets, entries, txList, feeList };
}

/**
 * Pha 3 & Pha 4: Ghi 150 ví trả sau + entries + transactions + fee_ledger_entries
 * và cập nhật SYSTEM_FEE_WALLET.balance khớp tổng phí sổ cái mới.
 */
async function seedPostpaidAndSyncFeeWallet(
  client,
  runningFeeBalance,
  phase2TotalFeeAmt,
) {
  const startMs = Date.now();

  // Chọn 150 USER từ tập seed phân bổ 2022..2025 (tuyệt đối không chạm 5 ví trả sau cũ)
  const usersRes = await client.query(
    `
    WITH ranked AS (
      SELECT
        u.id,
        TO_CHAR(u.created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_wall,
        TO_CHAR(u.created_at, 'YYYY-MM') AS created_ym,
        EXTRACT(YEAR FROM u.created_at)::int AS yr,
        ROW_NUMBER() OVER (PARTITION BY EXTRACT(YEAR FROM u.created_at) ORDER BY u.created_at ASC, u.id ASC) AS yr_rn
      FROM public.users u
      WHERE u.role = 'USER'
        AND u.email LIKE $1
        AND u.created_at < '2025-11-01'::timestamp
    )
    SELECT id, created_wall, created_ym
    FROM ranked
    WHERE (yr = 2022 AND yr_rn <= 35)
       OR (yr = 2023 AND yr_rn <= 35)
       OR (yr = 2024 AND yr_rn <= 40)
       OR (yr = 2025 AND yr_rn <= 40)
    ORDER BY created_wall ASC, id ASC
    `,
    [SEED_EMAIL_LIKE],
  );
  const selectedUsers = usersRes.rows.map((r) => ({
    id: r.id,
    createdWall: r.created_wall,
    createdYm: r.created_ym,
  }));

  const merchRes = await client.query(
    `SELECT id FROM public.users WHERE role = 'MERCHANT' AND email LIKE $1 AND created_at <= '2022-01-01 00:01:00'::timestamp ORDER BY id ASC LIMIT 30`,
    [SEED_EMAIL_LIKE],
  );
  const merchants = merchRes.rows;
  if (selectedUsers.length === 0 || merchants.length === 0) {
    throw new Error("Không đủ user/merchant seed cho Pha 3 Postpaid.");
  }

  const sim = simulatePostpaidCohort(selectedUsers, merchants);

  await client.query("BEGIN");

  // 1. Chèn transactions của Postpaid và ánh xạ key -> id thật từ transaction_ref_seq
  const txIdMap = new Map();
  const TX_CHUNK = 1000;
  for (let i = 0; i < sim.txList.length; i += TX_CHUNK) {
    const ch = sim.txList.slice(i, i + TX_CHUNK);
    const ins = await client.query(
      `
      INSERT INTO public.transactions (
        transaction_type, source_user_id, source_balance_before, source_balance_after,
        destination_user_id, dest_balance_before, dest_balance_after,
        amount, user_fee, merchant_fee, status, description, idempotency_key,
        created_at, completed_at, fee_rate_snapshot
      )
      SELECT
        t.tx_type::public.transaction_type_enum, t.src_id, t.src_before, t.src_after,
        t.dst_id, t.dst_before, t.dst_after,
        t.amount, t.user_fee, t.merchant_fee, 'SUCCESS', t.descr, t.idemp,
        t.created_at::timestamptz, t.created_at::timestamptz, t.snap::jsonb
      FROM unnest(
        $1::text[], $2::uuid[], $3::bigint[], $4::bigint[],
        $5::uuid[], $6::bigint[], $7::bigint[],
        $8::bigint[], $9::bigint[], $10::bigint[],
        $11::text[], $12::varchar[], $13::text[], $14::text[]
      ) AS t(
        tx_type, src_id, src_before, src_after, dst_id, dst_before, dst_after,
        amount, user_fee, merchant_fee, descr, idemp, created_at, snap
      )
      RETURNING id, idempotency_key
      `,
      [
        ch.map((x) => x.type),
        ch.map((x) => x.sourceUserId),
        ch.map((x) => x.sourceBalBefore),
        ch.map((x) => x.sourceBalAfter),
        ch.map((x) => x.destUserId),
        ch.map((x) => x.destBalBefore),
        ch.map((x) => x.destBalAfter),
        ch.map((x) => x.amount),
        ch.map((x) => x.userFee),
        ch.map((x) => x.merchantFee),
        ch.map((x) => x.description),
        ch.map((x) => x.key),
        ch.map((x) => x.createdAt),
        ch.map((x) => JSON.stringify(x.snapshot)),
      ],
    );
    for (const row of ins.rows) {
      txIdMap.set(row.idempotency_key, row.id);
    }
  }

  // 2. Chèn postpaid_wallets
  for (const w of sim.wallets) {
    await client.query(
      `
      INSERT INTO public.postpaid_wallets (
        user_id, status, credit_limit, used_amount, billed_amount, service_fee_amount,
        late_fee_amount, current_cycle_month, due_date, activated_at, updated_at,
        overdue_count, lock_reason, last_overdue_counted_cycle,
        overdue_cycle_month, overdue_cycle_due_date, overdue_cycle_principal, last_limit_adjusted_cycle
      )
      VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9::date, $10::timestamptz, $11::timestamptz,
        $12, $13, $14, $15, $16::date, $17, $18
      )
      `,
      [
        w.userId,
        w.status,
        w.creditLimit,
        w.usedAmount,
        w.billedAmount,
        w.serviceFeeAmount,
        w.lateFeeAmount,
        w.currentCycleMonth,
        w.dueDate,
        w.activatedAt,
        w.updatedAt,
        w.overdueCount,
        w.lockReason,
        w.lastOverdueCountedCycle,
        w.overdueCycleMonth,
        w.overdueCycleDueDate,
        w.overdueCyclePrincipal,
        w.lastLimitAdjustedCycle,
      ],
    );
  }

  // 3. Chèn postpaid_entries
  const ENTRY_CHUNK = 1500;
  for (let i = 0; i < sim.entries.length; i += ENTRY_CHUNK) {
    const ch = sim.entries.slice(i, i + ENTRY_CHUNK);
    await client.query(
      `
      INSERT INTO public.postpaid_entries (
        user_id, tx_id, ref_tx_id, action, amount, delta_used,
        used_before, used_after, cycle_month, note, created_at, late_fee_tier
      )
      SELECT
        t.user_id, t.tx_id, t.ref_tx_id, t.action, t.amount, t.delta_used,
        t.used_before, t.used_after, t.cycle_month, t.note, t.created_at::timestamptz, t.late_fee_tier
      FROM unnest(
        $1::uuid[], $2::varchar[], $3::varchar[], $4::varchar[],
        $5::bigint[], $6::bigint[], $7::bigint[], $8::bigint[],
        $9::varchar[], $10::text[], $11::text[], $12::smallint[]
      ) AS t(
        user_id, tx_id, ref_tx_id, action, amount, delta_used,
        used_before, used_after, cycle_month, note, created_at, late_fee_tier
      )
      `,
      [
        ch.map((e) => e.userId),
        ch.map((e) => (e.txKey ? txIdMap.get(e.txKey) : null)),
        ch.map((e) => (e.refTxKey ? txIdMap.get(e.refTxKey) : null)),
        ch.map((e) => e.action),
        ch.map((e) => e.amount),
        ch.map((e) => e.deltaUsed),
        ch.map((e) => e.usedBefore),
        ch.map((e) => e.usedAfter),
        ch.map((e) => e.cycleMonth),
        ch.map((e) => e.note),
        ch.map((e) => e.createdAt),
        ch.map((e) => e.lateFeeTier),
      ],
    );
  }

  // 4. Chèn fee_ledger_entries cho Postpaid (QR_FEE, POSTPAID_SERVICE_FEE, POSTPAID_LATE_FEE) với chuỗi số dư liên tục
  sim.feeList.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  let feeCursor = BigInt(runningFeeBalance);
  let postpaidFeeSum = 0n;
  const chainedFees = sim.feeList.map((f, idx) => {
    const amt = BigInt(f.amount);
    const before = feeCursor;
    const after = before + amt;
    feeCursor = after;
    postpaidFeeSum += amt;
    return {
      id: uuidv7(),
      txId: txIdMap.get(f.txKey),
      merchantUserId: f.merchantUserId,
      payerUserId: f.payerUserId,
      feeType: f.feeType,
      amount: f.amount,
      before: before.toString(),
      after: after.toString(),
      idempotencyKey: `${SEED_TAG}-ppfee-${idx + 1}`,
      createdAt: f.createdAt,
    };
  });

  const FEE_CHUNK = 1500;
  for (let i = 0; i < chainedFees.length; i += FEE_CHUNK) {
    const ch = chainedFees.slice(i, i + FEE_CHUNK);
    await client.query(
      `
      INSERT INTO public.fee_ledger_entries (
        id, transaction_id, merchant_user_id, payer_user_id, fee_type, amount,
        fee_wallet_user_id, fee_wallet_balance_before, fee_wallet_balance_after,
        idempotency_key, created_at
      )
      SELECT
        t.id, t.tx_id, t.m_id, t.p_id, t.fee_type, t.amount,
        $1::uuid, t.bal_before, t.bal_after, t.idemp, t.created_at::timestamptz
      FROM unnest(
        $2::uuid[], $3::varchar[], $4::uuid[], $5::uuid[], $6::varchar[],
        $7::bigint[], $8::bigint[], $9::bigint[], $10::varchar[], $11::text[]
      ) AS t(id, tx_id, m_id, p_id, fee_type, amount, bal_before, bal_after, idemp, created_at)
      `,
      [
        SYSTEM_FEE_WALLET_ID,
        ch.map((x) => x.id),
        ch.map((x) => x.txId),
        ch.map((x) => x.merchantUserId),
        ch.map((x) => x.payerUserId),
        ch.map((x) => x.feeType),
        ch.map((x) => x.amount),
        ch.map((x) => x.before),
        ch.map((x) => x.after),
        ch.map((x) => x.idempotencyKey),
        ch.map((x) => x.createdAt),
      ],
    );
  }

  // 5. Cập nhật users.balance của SYSTEM_FEE_WALLET khớp tuyệt đối tổng phí mới (Pha 2 + Pha 3)
  const grandTotalNewFees = BigInt(phase2TotalFeeAmt) + postpaidFeeSum;
  await client.query(
    `UPDATE public.users SET balance = balance + $1::bigint, updated_at = NOW() WHERE id = $2::uuid`,
    [grandTotalNewFees.toString(), SYSTEM_FEE_WALLET_ID],
  );

  // 6. Đối soát SYSTEM_POSTPAID_WALLET.balance = 100 tỷ - tổng nợ gốc đang cho vay
  const { principalOutstanding, reconciledBalance: postpaidPoolBalance } =
    await reconcileSystemPostpaidWalletBalanceTx(client);

  await client.query("COMMIT");

  const sec = ((Date.now() - startMs) / 1000).toFixed(2);
  console.log(
    `[Phase 3 & 4] Đã nạp ${sim.wallets.length} postpaid_wallets, ${sim.entries.length} postpaid_entries, ${sim.txList.length} tx, ${chainedFees.length} fee entries; cộng ${grandTotalNewFees.toString()}đ vào SYSTEM_FEE_WALLET; đối soát SYSTEM_POSTPAID_WALLET = ${postpaidPoolBalance.toString()}đ (nợ gốc đang cho vay: ${principalOutstanding.toString()}đ) (${sec}s).`,
  );

  return {
    walletsCount: sim.wallets.length,
    entriesCount: sim.entries.length,
    postpaidTxCount: sim.txList.length,
    postpaidFeeCount: chainedFees.length,
    postpaidFeeSum,
    grandTotalNewFees,
    postpaidPoolBalance,
    principalOutstanding,
  };
}

/**
 * Kiểm định toàn bộ bất biến DB & Parity sau khi nạp + backfill.
 */
async function verifyEndToEndParity(db, expectedFeeWalletBalance) {
  console.log("[Verify] Đang kiểm định bất biến Postpaid, SYSTEM_FEE_WALLET, Trigger & MongoDB...");

  // 1. Trigger phải được bật đủ
  const triggerCount = await verifyAllTriggersEnabled(db);

  // 2. Bất biến Postpaid trên toàn bộ ví trả sau mới nạp (@seed5y.ewallet.local):
  //    SUM(delta_used) == used_amount & billed+service+late <= used_amount (không kiểm định 5 ví test tay cũ)
  const ppCheck = await db.query(
    `
    SELECT
      w.user_id,
      w.used_amount,
      COALESCE(SUM(e.delta_used), 0)::bigint AS sum_delta,
      (w.billed_amount + w.service_fee_amount + w.late_fee_amount) AS sum_parts
    FROM public.postpaid_wallets w
    JOIN public.users u ON u.id = w.user_id
    LEFT JOIN public.postpaid_entries e ON e.user_id = w.user_id
    WHERE u.email LIKE $1
    GROUP BY w.user_id, w.used_amount, w.billed_amount, w.service_fee_amount, w.late_fee_amount
    HAVING w.used_amount::bigint <> COALESCE(SUM(e.delta_used), 0)::bigint
        OR (w.billed_amount + w.service_fee_amount + w.late_fee_amount) > w.used_amount
    `,
    [SEED_EMAIL_LIKE],
  );
  if (ppCheck.rows.length > 0) {
    throw new Error(`Postpaid invariant mismatch: ${JSON.stringify(ppCheck.rows.slice(0, 5))}`);
  }

  // 3. Kiểm tra SYSTEM_FEE_WALLET balance
  const feeBalRes = await db.query(
    `SELECT balance::bigint AS bal FROM public.users WHERE id = $1::uuid`,
    [SYSTEM_FEE_WALLET_ID],
  );
  const actualBal = BigInt(feeBalRes.rows[0].bal);
  if (expectedFeeWalletBalance !== null && actualBal !== BigInt(expectedFeeWalletBalance)) {
    throw new Error(
      `SYSTEM_FEE_WALLET balance mismatch: expected=${expectedFeeWalletBalance}, actual=${actualBal}`,
    );
  }

  // 3b. Kiểm tra bất biến Quỹ nguồn Ví trả sau: balance + nợ gốc đang cho vay == 100 tỷ
  const poolVerifyRes = await db.query(
    `
    SELECT
      (SELECT balance::bigint FROM public.users WHERE id = $1::uuid) AS pool_balance,
      (SELECT COALESCE(SUM(used_amount - service_fee_amount - late_fee_amount), 0)::bigint FROM public.postpaid_wallets) AS principal_outstanding
    `,
    [SYSTEM_POSTPAID_WALLET_ID],
  );
  const actualPoolBal = BigInt(poolVerifyRes.rows[0].pool_balance);
  const totalPrincipalOut = BigInt(poolVerifyRes.rows[0].principal_outstanding);
  if (actualPoolBal + totalPrincipalOut !== POSTPAID_POOL_INITIAL_CAPITAL || actualPoolBal > POSTPAID_POOL_INITIAL_CAPITAL) {
    throw new Error(
      `SYSTEM_POSTPAID_WALLET invariant mismatch: pool=${actualPoolBal}, principalOutstanding=${totalPrincipalOut}, sum=${actualPoolBal + totalPrincipalOut} (expected ${POSTPAID_POOL_INITIAL_CAPITAL})`,
    );
  }

  // 4. Kiểm tra không có vi phạm user.created_at > tx.created_at trên tập seed5y
  const temporalCheck = await db.query(
    `
    SELECT COUNT(*)::bigint AS violations
    FROM public.transactions t
    JOIN public.users u ON u.id = t.source_user_id
    WHERE t.idempotency_key LIKE $1
      AND u.email LIKE $2
      AND u.created_at > (t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')
    `,
    [SEED_IDEMPOTENCY_LIKE, SEED_EMAIL_LIKE],
  );
  if (Number(temporalCheck.rows[0].violations) > 0) {
    throw new Error(`Phát hiện ${temporalCheck.rows[0].violations} giao dịch có source_user.created_at > tx.created_at`);
  }

  // 5. Kiểm tra 6 nguồn phí trong fee_ledger_entries
  const feeTypesRes = await db.query(`
    SELECT fee_type, COUNT(*)::bigint AS cnt, SUM(amount)::numeric(22,0)::text AS total_amt
    FROM public.fee_ledger_entries
    GROUP BY 1 ORDER BY 1
  `);
  console.log("[Verify] Tổng hợp fee_ledger_entries theo loại phí:");
  console.table(feeTypesRes.rows);

  // 6. Kiểm tra phân bổ năm trên dashboard_tx_hourly
  const yearCheck = await db.query(`
    SELECT
      EXTRACT(YEAR FROM bucket_hour AT TIME ZONE 'Asia/Ho_Chi_Minh')::int AS yr,
      SUM(tx_count)::bigint AS tx_cnt,
      SUM(total_amount)::numeric(22,0)::text AS total_amt
    FROM public.dashboard_tx_hourly
    GROUP BY 1 ORDER BY 1
  `);
  console.log("[Verify] Tổng hợp 5 năm trên dashboard_tx_hourly:");
  console.table(yearCheck.rows);

  // 7. Kiểm tra MongoDB parity nếu đã kết nối
  let mongoParity = null;
  if (mongoose.connection.readyState === 1) {
    const rawCount = await UserLoginEvent.collection.countDocuments({ status: "SUCCESS" });
    const rollupAgg = await LoginStatsDailyUser.collection
      .aggregate([{ $group: { _id: null, total: { $sum: "$login_count" }, days: { $addToSet: "$date_vn" } } }])
      .toArray();
    const rollupSum = rollupAgg[0]?.total || 0;
    const todayStartInstant = new Date(
      `${new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10)}T00:00:00.000+07:00`,
    );
    const closedRawCount = await UserLoginEvent.collection.countDocuments({
      status: "SUCCESS",
      logged_in_at: { $lt: todayStartInstant },
    });
    if (rollupSum !== closedRawCount) {
      throw new Error(`MongoDB login rollup mismatch: rawClosed=${closedRawCount}, rollup=${rollupSum}`);
    }
    mongoParity = { rawCount, closedRawCount, rollupSum, distinctDays: rollupAgg[0]?.days?.length || 0 };
    console.log("[Verify] MongoDB Login Parity PASSED:", mongoParity);
  }

  console.log(
    `[Verify] ALL CHECKS PASSED (triggersEnabled=${triggerCount}, postpaidInvariants=OK, systemFeeWallet=${actualBal.toString()}, systemPostpaidWallet=${actualPoolBal.toString()}, principalOutstanding=${totalPrincipalOut.toString()}).`,
  );
  return {
    triggerCount,
    actualFeeWalletBalance: actualBal,
    actualPostpaidPoolBalance: actualPoolBal,
    principalOutstanding: totalPrincipalOut,
    mongoParity,
  };
}

/**
 * Rollback cô lập toàn bộ dữ liệu mang dấu nhận diện seed5y trên PostgreSQL & MongoDB.
 */
async function runRollback(db = pool, { skipMongo = false } = {}) {
  const startMs = Date.now();
  const client = await db.connect();
  let triggersDisabled = false;
  try {
    console.log("[Rollback] Bắt đầu gỡ dữ liệu mang dấu nhận diện seed5y...");
    await setRollupTriggersEnabled(client, false);
    triggersDisabled = true;

    await client.query("BEGIN");
    const feeSumRes = await client.query(
      `SELECT COALESCE(SUM(amount), 0)::bigint AS fee_sum FROM public.fee_ledger_entries WHERE idempotency_key LIKE $1`,
      [SEED_IDEMPOTENCY_LIKE],
    );
    const deletedFeeSum = BigInt(feeSumRes.rows[0].fee_sum || 0);

    const steps = [
      ["postpaid_entries", `DELETE FROM public.postpaid_entries WHERE user_id IN (SELECT id FROM public.users WHERE email LIKE $1)`, [SEED_EMAIL_LIKE]],
      ["postpaid_wallets", `DELETE FROM public.postpaid_wallets WHERE user_id IN (SELECT id FROM public.users WHERE email LIKE $1)`, [SEED_EMAIL_LIKE]],
      ["fee_ledger_entries", `DELETE FROM public.fee_ledger_entries WHERE idempotency_key LIKE $1`, [SEED_IDEMPOTENCY_LIKE]],
      ["payment_request_items", `DELETE FROM public.payment_request_items WHERE payment_request_id IN (SELECT id FROM public.payment_requests WHERE reference_code LIKE $1)`, [SEED_REF_LIKE]],
      ["payment_requests", `DELETE FROM public.payment_requests WHERE reference_code LIKE $1`, [SEED_REF_LIKE]],
      ["merchant_monthly_usage", `DELETE FROM public.merchant_monthly_usage WHERE user_id IN (SELECT id FROM public.users WHERE email LIKE $1)`, [SEED_EMAIL_LIKE]],
      ["transactions", `DELETE FROM public.transactions WHERE idempotency_key LIKE $1`, [SEED_IDEMPOTENCY_LIKE]],
      ["linked_bank_accounts", `DELETE FROM public.linked_bank_accounts WHERE user_id IN (SELECT id FROM public.users WHERE email LIKE $1)`, [SEED_EMAIL_LIKE]],
      ["user_kyc", `DELETE FROM public.user_kyc WHERE id LIKE $1`, [SEED_KYC_LIKE]],
      ["users", `DELETE FROM public.users WHERE email LIKE $1`, [SEED_EMAIL_LIKE]],
    ];

    const deletedCounts = {};
    for (const [name, sql, params] of steps) {
      const r = await client.query(sql, params);
      deletedCounts[name] = r.rowCount || 0;
      console.log(`  - Đã xóa ${name}: ${deletedCounts[name]}`);
    }

    if (deletedFeeSum > 0n) {
      await client.query(
        `UPDATE public.users SET balance = balance - $1::bigint, updated_at = NOW() WHERE id = $2::uuid`,
        [deletedFeeSum.toString(), SYSTEM_FEE_WALLET_ID],
      );
      console.log(`  - Đã hoàn nguyên SYSTEM_FEE_WALLET.balance: -${deletedFeeSum.toString()}đ`);
    }

    const { principalOutstanding: remPrincipal, reconciledBalance: restoredPoolBal } =
      await reconcileSystemPostpaidWalletBalanceTx(client);
    console.log(
      `  - Đã đối soát lại SYSTEM_POSTPAID_WALLET.balance = ${restoredPoolBal.toString()}đ (nợ gốc còn lại: ${remPrincipal.toString()}đ)`,
    );
    await client.query("COMMIT");

    await setRollupTriggersEnabled(client, true);
    triggersDisabled = false;
    await verifyAllTriggersEnabled(db);

    console.log("[Rollback] Chạy lại backfill Dashboard & Reports PG...");
    await runDashboardBackfill(db);
    await runReportBackfill(db);

    if (!skipMongo && process.env.MONGODB_URI) {
      if (mongoose.connection.readyState !== 1) {
        await mongoose.connect(process.env.MONGODB_URI, {
          serverSelectionTimeoutMS: 5000,
          bufferCommands: false,
        });
      }
      const delRes = await UserLoginEvent.collection.deleteMany({ seed_batch: SEED_TAG });
      console.log(`  - Đã xóa MongoDB user_login_events (seed_batch=${SEED_TAG}): ${delRes.deletedCount}`);
      await backfillLoginStatsDailyUsers();
    }

    const sec = ((Date.now() - startMs) / 1000).toFixed(2);
    console.log(`[Rollback] Hoàn tất trong ${sec}s.`);
    return { deletedCounts, deletedFeeSum: deletedFeeSum.toString() };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    if (triggersDisabled) {
      await setRollupTriggersEnabled(client, true).catch((e) => {
        console.error("Cảnh báo: không thể tự động bật lại trigger trong finally:", e.message);
      });
    }
    client.release();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const accountPlan = buildAccountPlan();
  const txPlan = buildTransactionPlan();
  const planSummary = summarizePlan(accountPlan, txPlan);

  let connectedMongoHere = false;
  if (!args.skipMongo && process.env.MONGODB_URI) {
    await mongoose.connect(process.env.MONGODB_URI, {
      serverSelectionTimeoutMS: 5000,
      bufferCommands: false,
    });
    connectedMongoHere = true;
  }

  let triggerRestoreClient = null;
  let triggersDisabled = false;
  const restoreTriggersOnSignal = async (sig) => {
    console.warn(`\nNhận tín hiệu ${sig} — đang khôi phục 12 trigger rollup trước khi thoát...`);
    if (triggersDisabled && triggerRestoreClient) {
      await setRollupTriggersEnabled(triggerRestoreClient, true).catch(() => {});
      triggersDisabled = false;
    }
    process.exit(130);
  };
  process.once("SIGINT", () => void restoreTriggersOnSignal("SIGINT"));
  process.once("SIGTERM", () => void restoreTriggersOnSignal("SIGTERM"));

  try {
    if (args.rollback) {
      await runRollback(pool, { skipMongo: args.skipMongo });
      return;
    }

    if (args.verifyOnly) {
      await verifyEndToEndParity(pool, null);
      return;
    }

    const preState = await checkExistingSeedState(pool);

    console.log("======================================================================");
    console.log("  KẾ HOẠCH NẠP DỮ LIỆU 5 NĂM LIÊN TỤC (2022-01-01 -> 2026-12-01)");
    console.log("======================================================================");
    console.table(planSummary.byYear);
    console.log("Tổng dự kiến bổ sung:", {
      ...planSummary.totals,
      postpaidWallets: 150,
      estPostpaidEntries: "~18,000",
      estMongoLoginDocs: "~40,000 (2022-01-01..2023-12-31 & 2026-11-18..2026-12-01)",
      estPgGrowthGB: "~5.5 GB",
    });
    console.log("Trạng thái hiện hữu trước khi chạy:", {
      ...preState,
      systemFeeWalletBalance: preState.systemFeeWalletBalance.toString(),
    });

    if (preState.phoneCollisionCount > 0) {
      throw new Error(
        `Phát hiện ${preState.phoneCollisionCount} tài khoản không thuộc seed5y đang dùng đầu số 0351/0352.`,
      );
    }

    if (args.dryRun) {
      console.log("\n[--dry-run] Hoàn tất kiểm tra an toàn — KHÔNG ghi thay đổi nào vào PostgreSQL/MongoDB.");
      if (preState.pgSeedUsers > 0 || preState.pgSeedTx > 0 || preState.mongoSeedDocs > 0) {
        console.log("[--dry-run] Lưu ý: Đã phát hiện bản ghi seed5y hiện có. Chạy --rollback trước nếu muốn nạp lại từ đầu.");
      }
      return;
    }

    if (preState.pgSeedUsers > 0 || preState.pgSeedTx > 0 || preState.pgSeedPaymentRequests > 0) {
      throw new Error(
        `Đã tồn tại dữ liệu seed5y trong PostgreSQL (users=${preState.pgSeedUsers}, tx=${preState.pgSeedTx}). Hãy chạy --rollback trước khi nạp lại.`,
      );
    }

    const overallStart = Date.now();
    const client = await pool.connect();
    triggerRestoreClient = client;

    let phase2Res;
    let phase3Res;
    try {
      console.log("\n[Phase 0] Tạm tắt 12 trigger rollup PG trên transactions, fee_ledger_entries, payment_requests...");
      await setRollupTriggersEnabled(client, false);
      triggersDisabled = true;

      console.log("\n[Phase 1] Đang nạp 16,000 tài khoản mới + user_kyc + linked_bank_accounts...");
      await seedAccountsPhase(client, accountPlan);
      await prepareCohortTempTables(client);

      console.log("\n[Phase 2] Đang nạp ~6.0M giao dịch + payment_requests + items + fee_ledger_entries theo lát tháng...");
      phase2Res = await seedTransactionsPhase(client, txPlan, preState.systemFeeWalletBalance);

      console.log("\n[Phase 3 & 4] Đang mô phỏng 150 Ví trả sau (2022-01..2026-11) & đồng bộ SYSTEM_FEE_WALLET...");
      phase3Res = await seedPostpaidAndSyncFeeWallet(
        client,
        phase2Res.endingFeeWalletBalance,
        phase2Res.totalFeeAmt,
      );
    } finally {
      if (triggersDisabled) {
        console.log("\n[Phase 5a] Đang bật lại 12 trigger rollup PG...");
        await setRollupTriggersEnabled(client, true);
        triggersDisabled = false;
      }
      client.release();
      triggerRestoreClient = null;
    }

    console.log("\n[Phase 5b] Chạy ANALYZE các bảng gốc để tối ưu kế hoạch truy vấn...");
    const analyzeTables = [
      "users",
      "user_kyc",
      "linked_bank_accounts",
      "transactions",
      "payment_requests",
      "payment_request_items",
      "fee_ledger_entries",
      "merchant_monthly_usage",
      "postpaid_wallets",
      "postpaid_entries",
    ];
    for (const tbl of analyzeTables) {
      await pool.query(`ANALYZE public.${tbl}`);
    }

    console.log("\n[Phase 5c] Chạy backfill Dashboard Hybrid Rollup (dashboard_tx_hourly)...");
    await runDashboardBackfill(pool);

    console.log("\n[Phase 5d] Chạy backfill Reports Hybrid Rollup (3 bảng report_*_hourly)...");
    await runReportBackfill(pool);

    for (const tbl of [
      "dashboard_tx_hourly",
      "report_merchant_fee_hourly",
      "report_merchant_tx_hourly",
      "report_gateway_hourly",
    ]) {
      await pool.query(`ANALYZE public.${tbl}`);
    }

    if (!args.skipMongo && mongoose.connection.readyState === 1) {
      console.log("\n[Phase 6] Bổ sung MongoDB user_login_events (2022-2023 & 18/11-01/12/2026) + backfill...");
      await seedUserLoginEvents({
        append: true,
        seedBatch: SEED_TAG,
        db: pool,
        reuseConnections: true,
        ranges: [
          { start: "2022-01-01", end: "2022-12-31", minPerDay: 18, maxPerDay: 34 },
          { start: "2023-01-01", end: "2023-12-31", minPerDay: 28, maxPerDay: 52 },
          { start: "2026-11-18", end: "2026-12-01", minPerDay: 40, maxPerDay: 75 },
        ],
      });
    }

    const expectedFeeBal = preState.systemFeeWalletBalance + phase3Res.grandTotalNewFees;
    console.log("\n[Phase 7] Kiểm định đối soát đầu-cuối (Parity = 0 sai lệch)...");
    await verifyEndToEndParity(pool, expectedFeeBal);

    const totalSec = ((Date.now() - overallStart) / 1000).toFixed(1);
    console.log(`\n=== HOÀN TẤT TOÀN BỘ KẾ HOẠCH NẠP DỮ LIỆU 5 NĂM TRONG ${totalSec}s ===`);
  } finally {
    const cleanup = [pool.end()];
    if (connectedMongoHere) {
      cleanup.push(mongoose.disconnect());
    }
    await Promise.allSettled(cleanup);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("seed_5y_core_dataset thất bại:", err);
    process.exit(1);
  });
}

module.exports = {
  buildAccountPlan,
  buildTransactionPlan,
  summarizePlan,
  simulatePostpaidCohort,
  runRollback,
  SEED_TAG,
  SEED_EMAIL_DOMAIN,
};
