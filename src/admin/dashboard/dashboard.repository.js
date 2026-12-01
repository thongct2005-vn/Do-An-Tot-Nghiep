// dashboard.repository.js: Truy vấn KPI dòng tiền, phân bổ trạng thái và chuỗi thời gian giao dịch cho Admin Dashboard.
const pool = require("../../config/database");
const {
  getTruncConfig,
  buildHybridBranches,
  resolveConsistencyCutoff,
  queryHybridWithFallback,
} = require("./dashboard.helpers");
const { ensureReportRollupConsistent } = require("../reports/reportRollup");

const adminDashboardRepository = {
  /**
   * Tổng hợp 5 chỉ số KPI dòng tiền trong khoảng nửa mở [startInstant, nextDayInstant).
   */
  async getKpiSummary(startInstant, nextDayInstant, options = {}) {
    const rollupUntil = await resolveConsistencyCutoff(options);
    const rows = await queryHybridWithFallback(
      startInstant,
      nextDayInstant,
      rollupUntil,
      (cutoff) =>
        buildHybridBranches({
          startInstant,
          nextDayInstant,
          rollupUntil: cutoff,
          rollupBranchSql: (sIdx, eIdx) => `
        SELECT
          COALESCE(SUM(tx_count), 0) AS total_transactions,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type) = 'TOPUP' AND UPPER(status) IN ('SUCCESS', 'COMPLETED') THEN total_amount ELSE 0 END), 0) AS total_topup,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type) = 'WITHDRAW' AND UPPER(status) IN ('SUCCESS', 'COMPLETED') THEN total_amount ELSE 0 END), 0) AS total_withdraw,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type) = 'PAYMENT' AND UPPER(status) IN ('SUCCESS', 'COMPLETED') THEN total_amount ELSE 0 END), 0) AS total_qr_payment,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type) = 'TRANSFER' AND UPPER(status) IN ('SUCCESS', 'COMPLETED') THEN total_amount ELSE 0 END), 0) AS total_transfer
        FROM public.dashboard_tx_hourly
        WHERE bucket_hour >= ${sIdx} AND bucket_hour < ${eIdx}
      `,
          tailBranchSql: (sIdx, eIdx) => `
        SELECT
          COUNT(*) AS total_transactions,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type::text) = 'TOPUP' AND UPPER(status::text) IN ('SUCCESS', 'COMPLETED') THEN amount ELSE 0 END), 0) AS total_topup,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type::text) = 'WITHDRAW' AND UPPER(status::text) IN ('SUCCESS', 'COMPLETED') THEN amount ELSE 0 END), 0) AS total_withdraw,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type::text) = 'PAYMENT' AND UPPER(status::text) IN ('SUCCESS', 'COMPLETED') THEN amount ELSE 0 END), 0) AS total_qr_payment,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type::text) = 'TRANSFER' AND UPPER(status::text) IN ('SUCCESS', 'COMPLETED') THEN amount ELSE 0 END), 0) AS total_transfer
        FROM public.transactions
        WHERE created_at >= ${sIdx} AND created_at < ${eIdx}
      `,
        }),
      (branches) => `
      SELECT
        COALESCE(SUM(total_transactions), 0)::int AS total_transactions,
        COALESCE(SUM(total_topup), 0) AS total_topup,
        COALESCE(SUM(total_withdraw), 0) AS total_withdraw,
        COALESCE(SUM(total_qr_payment), 0) AS total_qr_payment,
        COALESCE(SUM(total_transfer), 0) AS total_transfer
      FROM (
        ${branches.join("\n        UNION ALL\n")}
      ) combined
    `,
    );

    if (!rows) {
      return {
        total_transactions: 0,
        total_topup: 0,
        total_withdraw: 0,
        total_qr_payment: 0,
        total_transfer: 0,
      };
    }

    return (
      rows[0] || {
        total_transactions: 0,
        total_topup: 0,
        total_withdraw: 0,
        total_qr_payment: 0,
        total_transfer: 0,
      }
    );
  },

  /**
   * Tổng hợp tỷ lệ trạng thái giao dịch theo từng loại (TOPUP, WITHDRAW, TRANSFER, PAYMENT).
   */
  async getStatusDistributionByType(startInstant, nextDayInstant, options = {}) {
    const rollupUntil = await resolveConsistencyCutoff(options);
    const rows = await queryHybridWithFallback(
      startInstant,
      nextDayInstant,
      rollupUntil,
      (cutoff) =>
        buildHybridBranches({
          startInstant,
          nextDayInstant,
          rollupUntil: cutoff,
          rollupBranchSql: (sIdx, eIdx) => `
        SELECT
          UPPER(transaction_type) AS transaction_type,
          COALESCE(SUM(tx_count), 0) AS total_count,
          COALESCE(SUM(CASE WHEN UPPER(status) IN ('SUCCESS', 'COMPLETED') THEN tx_count ELSE 0 END), 0) AS completed_count,
          COALESCE(SUM(CASE WHEN UPPER(status) = 'PENDING' THEN tx_count ELSE 0 END), 0) AS pending_count,
          COALESCE(SUM(CASE WHEN UPPER(status) IN ('FAILED', 'CANCELLED', 'EXPIRED') THEN tx_count ELSE 0 END), 0) AS failed_count
        FROM public.dashboard_tx_hourly
        WHERE bucket_hour >= ${sIdx} AND bucket_hour < ${eIdx}
        GROUP BY UPPER(transaction_type)
      `,
          tailBranchSql: (sIdx, eIdx) => `
        SELECT
          UPPER(transaction_type::text) AS transaction_type,
          COUNT(*) AS total_count,
          COUNT(*) FILTER (WHERE UPPER(status::text) IN ('SUCCESS', 'COMPLETED')) AS completed_count,
          COUNT(*) FILTER (WHERE UPPER(status::text) = 'PENDING') AS pending_count,
          COUNT(*) FILTER (WHERE UPPER(status::text) IN ('FAILED', 'CANCELLED', 'EXPIRED')) AS failed_count
        FROM public.transactions
        WHERE created_at >= ${sIdx} AND created_at < ${eIdx}
        GROUP BY UPPER(transaction_type::text)
      `,
        }),
      (branches) => `
      SELECT
        transaction_type,
        COALESCE(SUM(total_count), 0)::int AS total_count,
        COALESCE(SUM(completed_count), 0)::int AS completed_count,
        COALESCE(SUM(pending_count), 0)::int AS pending_count,
        COALESCE(SUM(failed_count), 0)::int AS failed_count
      FROM (
        ${branches.join("\n        UNION ALL\n")}
      ) combined
      GROUP BY transaction_type
    `,
    );

    return rows || [];
  },

  /**
   * Tổng hợp dòng tiền (Nạp, Rút, Thanh toán QR) theo bucket thời gian.
   */
  async getCashflowRowsByBucket(startInstant, nextDayInstant, groupBy, options = {}) {
    const rollupUntil = await resolveConsistencyCutoff(options);
    const { unit, format } = getTruncConfig(groupBy);

    const rows = await queryHybridWithFallback(
      startInstant,
      nextDayInstant,
      rollupUntil,
      (cutoff) =>
        buildHybridBranches({
          startInstant,
          nextDayInstant,
          rollupUntil: cutoff,
          rollupBranchSql: (sIdx, eIdx) => `
        SELECT
          DATE_TRUNC('${unit}', bucket_hour AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type) = 'TOPUP' AND UPPER(status) IN ('SUCCESS', 'COMPLETED') THEN total_amount ELSE 0 END), 0) AS topup,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type) = 'WITHDRAW' AND UPPER(status) IN ('SUCCESS', 'COMPLETED') THEN total_amount ELSE 0 END), 0) AS withdraw,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type) = 'PAYMENT' AND UPPER(status) IN ('SUCCESS', 'COMPLETED') THEN total_amount ELSE 0 END), 0) AS qr_payment
        FROM public.dashboard_tx_hourly
        WHERE bucket_hour >= ${sIdx} AND bucket_hour < ${eIdx}
        GROUP BY 1
      `,
          tailBranchSql: (sIdx, eIdx) => `
        SELECT
          DATE_TRUNC('${unit}', created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type::text) = 'TOPUP' AND UPPER(status::text) IN ('SUCCESS', 'COMPLETED') THEN amount ELSE 0 END), 0) AS topup,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type::text) = 'WITHDRAW' AND UPPER(status::text) IN ('SUCCESS', 'COMPLETED') THEN amount ELSE 0 END), 0) AS withdraw,
          COALESCE(SUM(CASE WHEN UPPER(transaction_type::text) = 'PAYMENT' AND UPPER(status::text) IN ('SUCCESS', 'COMPLETED') THEN amount ELSE 0 END), 0) AS qr_payment
        FROM public.transactions
        WHERE created_at >= ${sIdx} AND created_at < ${eIdx}
        GROUP BY 1
      `,
        }),
      (branches) => `
      SELECT
        TO_CHAR(bucket_ts, '${format}') AS bucket_key,
        COALESCE(SUM(topup), 0) AS topup,
        COALESCE(SUM(withdraw), 0) AS withdraw,
        COALESCE(SUM(qr_payment), 0) AS qr_payment
      FROM (
        ${branches.join("\n        UNION ALL\n")}
      ) combined
      GROUP BY bucket_ts
      ORDER BY bucket_ts ASC
    `,
    );

    return rows || [];
  },

  /**
   * Tổng hợp số lượng giao dịch phát sinh theo bucket thời gian (không cộng dồn).
   */
  async getTransactionVolumeRowsByBucket(startInstant, nextDayInstant, groupBy, options = {}) {
    const rollupUntil = await resolveConsistencyCutoff(options);
    const { unit, format } = getTruncConfig(groupBy);

    const rows = await queryHybridWithFallback(
      startInstant,
      nextDayInstant,
      rollupUntil,
      (cutoff) =>
        buildHybridBranches({
          startInstant,
          nextDayInstant,
          rollupUntil: cutoff,
          rollupBranchSql: (sIdx, eIdx) => `
        SELECT
          DATE_TRUNC('${unit}', bucket_hour AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
          COALESCE(SUM(tx_count), 0) AS count,
          COALESCE(SUM(CASE WHEN UPPER(status) IN ('SUCCESS', 'COMPLETED') THEN tx_count ELSE 0 END), 0) AS completed_count,
          COALESCE(SUM(CASE WHEN UPPER(status) = 'PENDING' THEN tx_count ELSE 0 END), 0) AS pending_count,
          COALESCE(SUM(CASE WHEN UPPER(status) IN ('FAILED', 'CANCELLED', 'EXPIRED') THEN tx_count ELSE 0 END), 0) AS failed_count
        FROM public.dashboard_tx_hourly
        WHERE bucket_hour >= ${sIdx} AND bucket_hour < ${eIdx}
        GROUP BY 1
      `,
          tailBranchSql: (sIdx, eIdx) => `
        SELECT
          DATE_TRUNC('${unit}', created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
          COUNT(*) AS count,
          COUNT(*) FILTER (WHERE UPPER(status::text) IN ('SUCCESS', 'COMPLETED')) AS completed_count,
          COUNT(*) FILTER (WHERE UPPER(status::text) = 'PENDING') AS pending_count,
          COUNT(*) FILTER (WHERE UPPER(status::text) IN ('FAILED', 'CANCELLED', 'EXPIRED')) AS failed_count
        FROM public.transactions
        WHERE created_at >= ${sIdx} AND created_at < ${eIdx}
        GROUP BY 1
      `,
        }),
      (branches) => `
      SELECT
        TO_CHAR(bucket_ts, '${format}') AS bucket_key,
        COALESCE(SUM(count), 0)::int AS count,
        COALESCE(SUM(completed_count), 0)::int AS completed_count,
        COALESCE(SUM(pending_count), 0)::int AS pending_count,
        COALESCE(SUM(failed_count), 0)::int AS failed_count
      FROM (
        ${branches.join("\n        UNION ALL\n")}
      ) combined
      GROUP BY bucket_ts
      ORDER BY bucket_ts ASC
    `,
    );

    return rows || [];
  },

  /**
   * Tổng hợp doanh thu thực thu Ví trả sau (phí dịch vụ + phí trễ hạn) từ fee_ledger_entries
   * trong khoảng nửa mở [startInstant, nextDayInstant).
   */
  async getPostpaidRevenueSummary(startInstant, nextDayInstant) {
    try {
      const { rows } = await pool.query(
        `
        SELECT
          COALESCE(SUM(l.amount), 0)::bigint AS total_revenue,
          COALESCE(SUM(l.amount) FILTER (WHERE l.fee_type = 'POSTPAID_SERVICE_FEE'), 0)::bigint AS service_fee_revenue,
          COALESCE(SUM(l.amount) FILTER (WHERE l.fee_type = 'POSTPAID_LATE_FEE'), 0)::bigint AS late_fee_revenue,
          COUNT(DISTINCT l.transaction_id)::int AS fee_tx_count
        FROM public.fee_ledger_entries l
        JOIN public.transactions t ON t.id = l.transaction_id
        WHERE l.fee_type IN ('POSTPAID_SERVICE_FEE', 'POSTPAID_LATE_FEE')
          AND UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED')
          AND l.created_at >= $1
          AND l.created_at < $2
        `,
        [startInstant, nextDayInstant],
      );

      const row = rows[0];
      return {
        total_revenue: Number(row?.total_revenue || 0),
        service_fee_revenue: Number(row?.service_fee_revenue || 0),
        late_fee_revenue: Number(row?.late_fee_revenue || 0),
        fee_tx_count: Number(row?.fee_tx_count || 0),
      };
    } catch (err) {
      if (err && err.code === "42P01") {
        return {
          total_revenue: 0,
          service_fee_revenue: 0,
          late_fee_revenue: 0,
          fee_tx_count: 0,
        };
      }
      throw err;
    }
  },

  /**
   * Tổng hợp doanh thu phí Merchant (QR_FEE cho PAYMENT và TRANSFER thành công, loại trừ REVERSAL)
   * trong khoảng nửa mở [startInstant, nextDayInstant), tận dụng report_merchant_fee_hourly + fallback 42P01.
   */
  async getMerchantFeeRevenueSummary(startInstant, nextDayInstant, options = {}) {
    const empty = {
      total_revenue: 0,
      payment_fee_revenue: 0,
      transfer_fee_revenue: 0,
      fee_tx_count: 0,
    };

    let rollupUntil = null;
    if (options && options.reportRollupUntil !== undefined) {
      rollupUntil = options.reportRollupUntil;
    } else if (!options || options.ensureConsistent !== false) {
      try {
        rollupUntil = await ensureReportRollupConsistent(pool);
      } catch (err) {
        if (err && err.code === "42P01") {
          rollupUntil = null;
        } else {
          throw err;
        }
      }
    }

    const buildMerchantFeeQuery = (cutoff) =>
      buildHybridBranches({
        startInstant,
        nextDayInstant,
        rollupUntil: cutoff,
        rollupBranchSql: (sIdx, eIdx) => `
        SELECT
          COALESCE(SUM(fee_amount), 0)::numeric AS total_revenue,
          COALESCE(SUM(fee_amount) FILTER (WHERE transaction_type = 'PAYMENT'), 0)::numeric AS payment_fee_revenue,
          COALESCE(SUM(fee_amount) FILTER (WHERE transaction_type = 'TRANSFER'), 0)::numeric AS transfer_fee_revenue,
          COALESCE(SUM(fee_tx_count), 0)::bigint AS fee_tx_count
        FROM public.report_merchant_fee_hourly
        WHERE bucket_hour >= ${sIdx} AND bucket_hour < ${eIdx}
          AND transaction_type IN ('PAYMENT', 'TRANSFER')
      `,
        tailBranchSql: (sIdx, eIdx) => `
        SELECT
          COALESCE(SUM(l.amount), 0)::numeric AS total_revenue,
          COALESCE(SUM(l.amount) FILTER (WHERE t.transaction_type::text = 'PAYMENT'), 0)::numeric AS payment_fee_revenue,
          COALESCE(SUM(l.amount) FILTER (WHERE t.transaction_type::text = 'TRANSFER'), 0)::numeric AS transfer_fee_revenue,
          COUNT(*)::bigint AS fee_tx_count
        FROM public.fee_ledger_entries l
        JOIN public.transactions t ON t.id = l.transaction_id
        JOIN public.users u ON u.id = t.destination_user_id AND u.role = 'MERCHANT'
        WHERE l.fee_type = 'QR_FEE'
          AND UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED')
          AND t.transaction_type::text IN ('PAYMENT', 'TRANSFER')
          AND COALESCE(t.fee_rate_snapshot->>'operation_type', '') <> 'REVERSAL'
          AND l.created_at >= ${sIdx}
          AND l.created_at < ${eIdx}
      `,
      });

    const wrapCombinedSql = (branches) => `
      SELECT
        COALESCE(SUM(total_revenue), 0)::bigint AS total_revenue,
        COALESCE(SUM(payment_fee_revenue), 0)::bigint AS payment_fee_revenue,
        COALESCE(SUM(transfer_fee_revenue), 0)::bigint AS transfer_fee_revenue,
        COALESCE(SUM(fee_tx_count), 0)::int AS fee_tx_count
      FROM (
        ${branches.join("\n        UNION ALL\n")}
      ) combined
    `;

    try {
      const rows = await queryHybridWithFallback(
        startInstant,
        nextDayInstant,
        rollupUntil,
        buildMerchantFeeQuery,
        wrapCombinedSql,
      );
      const row = rows?.[0];
      if (!row) return empty;
      return {
        total_revenue: Number(row.total_revenue || 0),
        payment_fee_revenue: Number(row.payment_fee_revenue || 0),
        transfer_fee_revenue: Number(row.transfer_fee_revenue || 0),
        fee_tx_count: Number(row.fee_tx_count || 0),
      };
    } catch (err) {
      if (err && err.code === "42P01") {
        return empty;
      }
      throw err;
    }
  },
};

module.exports = adminDashboardRepository;
