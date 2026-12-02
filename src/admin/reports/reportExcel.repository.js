// reportExcel.repository.js: Đọc đồng nhất dữ liệu 6 sheet + kỳ liền trước trong 1 snapshot REPEATABLE READ READ ONLY,
// tận dụng hạ tầng Hybrid Rollup v1 trên 27 bảng gốc và 3 partial/composite indexes.
const pool = require("../../config/database");
const adminReportsRepository = require("./reports.repository");
const {
  ensureReportRollupConsistent,
  isMissingRelationError,
} = require("./reportRollup");
const {
  ensureRollupConsistent: ensureDashboardRollupConsistent,
} = require("../dashboard/dashboardRollup");
const { recordAudit } = require("../../utils/db/audit");

function sumFeeRows(rows = []) {
  const acc = {
    qr_fee_payment: 0,
    qr_fee_transfer: 0,
    user_fee: 0,
    withdraw_fee: 0,
    postpaid_service_fee: 0,
    postpaid_late_fee: 0,
    total_fee: 0,
    entry_count: 0,
  };
  for (const r of rows) {
    const p = Number(r.qr_fee_payment || 0);
    const t = Number(r.qr_fee_transfer || 0);
    const u = Number(r.user_fee || 0);
    const w = Number(r.withdraw_fee || 0);
    const ps = Number(r.postpaid_service_fee || 0);
    const pl = Number(r.postpaid_late_fee || 0);
    acc.qr_fee_payment += p;
    acc.qr_fee_transfer += t;
    acc.user_fee += u;
    acc.withdraw_fee += w;
    acc.postpaid_service_fee += ps;
    acc.postpaid_late_fee += pl;
    acc.total_fee += p + t + u + w + ps + pl;
    acc.entry_count += Number(r.entry_count || 0);
  }
  return acc;
}

function sumCashflowRows(rows = []) {
  const acc = {
    topup: 0,
    withdraw: 0,
    net_flow: 0,
    payment: 0,
    transfer: 0,
    payment_reversal: 0,
    total_count: 0,
    success_count: 0,
    pending_count: 0,
    failed_count: 0,
  };
  for (const r of rows) {
    acc.topup += Number(r.topup || 0);
    acc.withdraw += Number(r.withdraw || 0);
    acc.payment += Number(r.payment || 0);
    acc.transfer += Number(r.transfer || 0);
    acc.payment_reversal += Number(r.payment_reversal || 0);
    acc.total_count += Number(r.total_count || 0);
    acc.success_count += Number(r.success_count || 0);
    acc.pending_count += Number(r.pending_count || 0);
    acc.failed_count += Number(r.failed_count || 0);
  }
  acc.net_flow = acc.topup - acc.withdraw;
  return acc;
}

function sumGatewayRows(rows = []) {
  const acc = {
    total: 0,
    success: 0,
    pending: 0,
    expired: 0,
    failed: 0,
    cancelled: 0,
    resolved: 0,
  };
  for (const r of rows) {
    acc.total += Number(r.total || 0);
    acc.success += Number(r.success || 0);
    acc.pending += Number(r.pending || 0);
    acc.expired += Number(r.expired || 0);
    acc.failed += Number(r.failed || 0);
    acc.cancelled += Number(r.cancelled || 0);
  }
  acc.resolved = acc.success + acc.expired + acc.failed + acc.cancelled;
  return acc;
}

const reportExcelRepository = {
  /**
   * Đọc đồng nhất toàn bộ dữ liệu PostgreSQL cho Workbook 6 sheet + chỉ số kỳ liền trước
   * trong cùng 1 transaction REPEATABLE READ READ ONLY.
   */
  async readExecutiveReportSnapshot(
    {
      startDate,
      endDate,
      nextDayDate,
      startInstant,
      nextDayInstant,
      groupBy,
      previous,
    },
    {
      db = pool,
      reportRollupUntil,
      dashRollupUntil,
    } = {},
  ) {
    // Đối soát rollup v1 & dashboard TRƯỚC khi mở transaction READ ONLY để tránh ghi trong giao dịch chỉ đọc
    const [effReportCutoff, effDashCutoff] = await Promise.all([
      reportRollupUntil !== undefined
        ? Promise.resolve(reportRollupUntil)
        : ensureReportRollupConsistent(db),
      dashRollupUntil !== undefined
        ? Promise.resolve(dashRollupUntil)
        : ensureDashboardRollupConsistent(db),
    ]);

    const client = await db.connect();
    try {
      await client.query(
        "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );

      const snapRes = await client.query("SELECT NOW() AS snapshot_at");
      const snapshotAt = snapRes.rows[0]?.snapshot_at
        ? new Date(snapRes.rows[0].snapshot_at).toISOString()
        : new Date().toISOString();

      const reportOpts = {
        db: client,
        rollupUntil: effReportCutoff,
      };
      const dashOpts = {
        db: client,
        dashRollupUntil: effDashCutoff,
      };

      // Thực thi tuần tự trên cùng 1 pg.Client để giữ nhất quán snapshot và tránh cảnh báo pg@9
      // 1. Sheet 02: Doanh thu phí (kỳ hiện tại + kỳ liền trước)
      const feeCurrRows = await adminReportsRepository.getFeeRevenueByBucket(
        { startInstant, nextDayInstant, groupBy, feeGroup: "ALL" },
        reportOpts,
      );
      const feePrevRows = await adminReportsRepository.getFeeRevenueByBucket(
        {
          startInstant: previous.startInstant,
          nextDayInstant: previous.nextDayInstant,
          groupBy: "year",
          feeGroup: "ALL",
        },
        reportOpts,
      );

      // 2. Sheet 03: Dòng tiền & Giao dịch (kỳ hiện tại + kỳ liền trước)
      const cashflowCurrRows = await adminReportsRepository.getCashflowByBucket(
        { startInstant, nextDayInstant, groupBy, transactionType: "ALL" },
        dashOpts,
      );
      const cashflowPrevRows = await adminReportsRepository.getCashflowByBucket(
        {
          startInstant: previous.startInstant,
          nextDayInstant: previous.nextDayInstant,
          groupBy: "year",
          transactionType: "ALL",
        },
        dashOpts,
      );

      // 3. Sheet 04: TOÀN BỘ Đối tác Merchant phát sinh trong kỳ (không cắt Top 20)
      const merchantsData = await adminReportsRepository.getMerchantsReport(
        {
          startInstant,
          nextDayInstant,
          transactionType: "ALL",
          merchantId: null,
          search: null,
          sortBy: "revenue",
          limit: null,
          offset: 0,
          includeTop10: false,
        },
        reportOpts,
      );

      // 4. Sheet 05: Cổng thanh toán (kỳ hiện tại + kỳ liền trước)
      const gatewayCurrRows = await adminReportsRepository.getGatewayByBucket(
        { startInstant, nextDayInstant, groupBy, merchantId: null },
        reportOpts,
      );
      const gatewayPrevRows = await adminReportsRepository.getGatewayByBucket(
        {
          startInstant: previous.startInstant,
          nextDayInstant: previous.nextDayInstant,
          groupBy: "year",
          merchantId: null,
        },
        reportOpts,
      );

      // 5. Sheet 06: Tăng trưởng tài khoản mới & Giao dịch thành công (đã gộp 1 lượt quét cho cả curr + prev)
      const newAccountsData = await adminReportsRepository.getNewAccountsGrowth(
        {
          startDate,
          nextDayDate,
          prevStartDate: previous.startDate,
          groupBy,
          role: "ALL",
        },
        { db: client },
      );
      const txActivityData = await adminReportsRepository.getTxActivityGrowth(
        {
          startInstant,
          nextDayInstant,
          prevStartInstant: previous.startInstant,
          groupBy,
        },
        dashOpts,
      );

      // 6. Snapshot số dư & thanh khoản hiện tại toàn hệ thống (đọc cùng giao dịch REPEATABLE READ)
      const liquiditySnapshot =
        await adminReportsRepository.getSystemLiquiditySnapshot({
          db: client,
          snapshotAt,
        });

      await client.query("COMMIT");

      return {
        snapshotAt,
        feeCurrRows,
        feePrevTotals: sumFeeRows(feePrevRows),
        cashflowCurrRows,
        cashflowPrevTotals: sumCashflowRows(cashflowPrevRows),
        liquiditySnapshot,
        merchantsData,
        gatewayCurrRows,
        gatewayPrevTotals: sumGatewayRows(gatewayPrevRows),
        newAccountsData,
        txActivityData,
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  },

  async recordExportAudit(payload, { db = pool } = {}) {
    try {
      await recordAudit(db, {
        eventType: "ADMIN_REPORT_EXPORTED",
        payload,
      });
    } catch (err) {
      if (isMissingRelationError(err)) {
        return;
      }
      throw err;
    }
  },
};

module.exports = reportExcelRepository;
