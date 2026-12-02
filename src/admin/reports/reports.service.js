// reports.service.js: Khung nghiệp vụ cho 5 báo cáo chuyên đề và xuất Excel quản trị 4 sheet.
const adminReportsHelpers = require("./reports.helpers");
const adminReportsRepository = require("./reports.repository");
const adminUserService = require("../user/user.service");
const { formatMerchantCode } = require("../merchants/merchants.helpers");
const {
  computeAdaptivePercent,
  computeAdaptivePercentGroup,
} = require("../../utils/common/percent");

const FEE_SOURCE_KEYS = [
  "qr_fee_payment",
  "qr_fee_transfer",
  "user_fee",
  "withdraw_fee",
  "postpaid_service_fee",
  "postpaid_late_fee",
];

function roundAvgMoney(total, count) {
  if (!count || count <= 0) return 0;
  return Math.round(total / count);
}

function roundAvgCount(total, count) {
  if (!count || count <= 0) return 0;
  return Number((total / count).toFixed(2));
}

const adminReportsService = {
  helpers: adminReportsHelpers,
  repository: adminReportsRepository,

  /**
   * Tab 1: GET /api/v2/admin/reports/fee-revenue
   */
  async getFeeRevenue(query = {}, options = {}) {
    const parsed = adminReportsHelpers.parseFeeRevenueQuery(query, options);
    const baseBuckets = adminReportsHelpers.generateReportTimeBuckets(
      parsed.startDate,
      parsed.endDate,
      parsed.groupBy,
    );

    const dbRows = await adminReportsRepository.getFeeRevenueByBucket(
      {
        startInstant: parsed.startInstant,
        nextDayInstant: parsed.nextDayInstant,
        groupBy: parsed.groupBy,
        feeGroup: parsed.feeGroup,
      },
      options,
    );

    const rowMap = new Map(dbRows.map((r) => [String(r.bucket_key), r]));

    const totals = {
      qr_fee_payment: 0,
      qr_fee_transfer: 0,
      user_fee: 0,
      withdraw_fee: 0,
      postpaid_service_fee: 0,
      postpaid_late_fee: 0,
      total_fee: 0,
      entry_count: 0,
    };

    const rows = baseBuckets.map((b) => {
      const m = rowMap.get(b.key);
      const qrFeePayment = Number(m?.qr_fee_payment || 0);
      const qrFeeTransfer = Number(m?.qr_fee_transfer || 0);
      const userFee = Number(m?.user_fee || 0);
      const withdrawFee = Number(m?.withdraw_fee || 0);
      const postpaidServiceFee = Number(m?.postpaid_service_fee || 0);
      const postpaidLateFee = Number(m?.postpaid_late_fee || 0);
      const totalFee =
        qrFeePayment +
        qrFeeTransfer +
        userFee +
        withdrawFee +
        postpaidServiceFee +
        postpaidLateFee;
      const entryCount = Number(m?.entry_count || 0);

      totals.qr_fee_payment += qrFeePayment;
      totals.qr_fee_transfer += qrFeeTransfer;
      totals.user_fee += userFee;
      totals.withdraw_fee += withdrawFee;
      totals.postpaid_service_fee += postpaidServiceFee;
      totals.postpaid_late_fee += postpaidLateFee;
      totals.total_fee += totalFee;
      totals.entry_count += entryCount;

      return {
        bucket_key: b.key,
        label: b.label,
        start_date: b.start_date,
        end_date: b.end_date,
        qr_fee_payment: qrFeePayment,
        qr_fee_transfer: qrFeeTransfer,
        user_fee: userFee,
        withdraw_fee: withdrawFee,
        postpaid_service_fee: postpaidServiceFee,
        postpaid_late_fee: postpaidLateFee,
        total_fee: totalFee,
        entry_count: entryCount,
      };
    });

    const bucketCount = rows.length;
    const averages = {
      qr_fee_payment: roundAvgMoney(totals.qr_fee_payment, bucketCount),
      qr_fee_transfer: roundAvgMoney(totals.qr_fee_transfer, bucketCount),
      user_fee: roundAvgMoney(totals.user_fee, bucketCount),
      withdraw_fee: roundAvgMoney(totals.withdraw_fee, bucketCount),
      postpaid_service_fee: roundAvgMoney(
        totals.postpaid_service_fee,
        bucketCount,
      ),
      postpaid_late_fee: roundAvgMoney(totals.postpaid_late_fee, bucketCount),
      total_fee: roundAvgMoney(totals.total_fee, bucketCount),
      entry_count: roundAvgCount(totals.entry_count, bucketCount),
    };

    const shareValues = computeAdaptivePercentGroup(
      FEE_SOURCE_KEYS.map((k) => totals[k]),
      totals.total_fee,
    );
    const shares = {
      qr_fee_payment: shareValues[0],
      qr_fee_transfer: shareValues[1],
      user_fee: shareValues[2],
      withdraw_fee: shareValues[3],
      postpaid_service_fee: shareValues[4],
      postpaid_late_fee: shareValues[5],
      total_fee: totals.total_fee > 0 ? 100 : 0,
    };

    const chart = {
      buckets: rows.map((r) => ({
        key: r.bucket_key,
        label: r.label,
        start_date: r.start_date,
        end_date: r.end_date,
      })),
      series: [
        {
          key: "merchant_qr",
          label: "Phí Merchant QR",
          type: "bar",
          stack: "fee",
          values: rows.map((r) => r.qr_fee_payment + r.qr_fee_transfer),
        },
        {
          key: "user_withdraw",
          label: "Phí Người dùng & Rút tiền",
          type: "bar",
          stack: "fee",
          values: rows.map((r) => r.user_fee + r.withdraw_fee),
        },
        {
          key: "postpaid",
          label: "Phí Ví trả sau",
          type: "bar",
          stack: "fee",
          values: rows.map((r) => r.postpaid_service_fee + r.postpaid_late_fee),
        },
        {
          key: "total_fee",
          label: "Tổng phí thực thu",
          type: "line",
          axis: "left",
          values: rows.map((r) => r.total_fee),
        },
      ],
    };

    return adminReportsHelpers.buildReportEnvelope({
      period: parsed.period,
      filters: parsed.filters,
      meta: {
        bucket_count: bucketCount,
        fee_sources: FEE_SOURCE_KEYS.length,
      },
      summary: { totals, averages, shares },
      chart,
      rows,
    });
  },

  /**
   * Tab 2: GET /api/v2/admin/reports/cashflow
   */
  async getCashflow(query = {}, options = {}) {
    const parsed = adminReportsHelpers.parseCashflowQuery(query, options);
    const baseBuckets = adminReportsHelpers.generateReportTimeBuckets(
      parsed.startDate,
      parsed.endDate,
      parsed.groupBy,
    );

    const [dbRows, liquiditySnapshot] = await Promise.all([
      adminReportsRepository.getCashflowByBucket(
        {
          startInstant: parsed.startInstant,
          nextDayInstant: parsed.nextDayInstant,
          groupBy: parsed.groupBy,
          transactionType: parsed.transactionType,
        },
        options,
      ),
      adminReportsRepository.getSystemLiquiditySnapshot({
        db: options.db,
        snapshotAt: options.snapshotAt || null,
      }),
    ]);

    const rowMap = new Map(dbRows.map((r) => [String(r.bucket_key), r]));

    const totals = {
      topup: 0,
      withdraw: 0,
      net_flow: 0,
      payment: 0,
      transfer: 0,
      payment_reversal: 0,
      total_volume: 0,
      total_count: 0,
      success_count: 0,
      pending_count: 0,
      failed_count: 0,
      success_rate: null,
    };

    const rows = baseBuckets.map((b) => {
      const m = rowMap.get(b.key);
      const topup = Number(m?.topup || 0);
      const withdraw = Number(m?.withdraw || 0);
      const netFlow = topup - withdraw;
      const payment = Number(m?.payment || 0);
      const transfer = Number(m?.transfer || 0);
      const paymentReversal = Number(m?.payment_reversal || 0);
      const totalVolume = topup + withdraw + payment + transfer + paymentReversal;
      const totalCount = Number(m?.total_count || 0);
      const successCount = Number(m?.success_count || 0);
      const pendingCount = Number(m?.pending_count || 0);
      const failedCount = Number(m?.failed_count || 0);
      const successRate =
        totalCount > 0 ? computeAdaptivePercent(successCount, totalCount) : null;

      totals.topup += topup;
      totals.withdraw += withdraw;
      totals.payment += payment;
      totals.transfer += transfer;
      totals.payment_reversal += paymentReversal;
      totals.total_volume += totalVolume;
      totals.total_count += totalCount;
      totals.success_count += successCount;
      totals.pending_count += pendingCount;
      totals.failed_count += failedCount;

      return {
        bucket_key: b.key,
        label: b.label,
        start_date: b.start_date,
        end_date: b.end_date,
        topup,
        withdraw,
        net_flow: netFlow,
        payment,
        transfer,
        payment_reversal: paymentReversal,
        total_volume: totalVolume,
        total_count: totalCount,
        success_count: successCount,
        pending_count: pendingCount,
        failed_count: failedCount,
        success_rate: successRate,
      };
    });

    totals.net_flow = totals.topup - totals.withdraw;
    totals.success_rate =
      totals.total_count > 0
        ? computeAdaptivePercent(totals.success_count, totals.total_count)
        : null;

    const bucketCount = rows.length;
    const averages = {
      topup: roundAvgMoney(totals.topup, bucketCount),
      withdraw: roundAvgMoney(totals.withdraw, bucketCount),
      net_flow: roundAvgMoney(totals.net_flow, bucketCount),
      payment: roundAvgMoney(totals.payment, bucketCount),
      transfer: roundAvgMoney(totals.transfer, bucketCount),
      payment_reversal: roundAvgMoney(totals.payment_reversal, bucketCount),
      total_volume: roundAvgMoney(totals.total_volume, bucketCount),
      total_count: roundAvgCount(totals.total_count, bucketCount),
      success_count: roundAvgCount(totals.success_count, bucketCount),
      pending_count: roundAvgCount(totals.pending_count, bucketCount),
      failed_count: roundAvgCount(totals.failed_count, bucketCount),
      success_rate: totals.success_rate,
    };

    const shareValues = computeAdaptivePercentGroup(
      [
        totals.topup,
        totals.withdraw,
        totals.payment,
        totals.transfer,
        totals.payment_reversal,
      ],
      totals.total_volume,
    );
    const shares = {
      topup: shareValues[0],
      withdraw: shareValues[1],
      payment: shareValues[2],
      transfer: shareValues[3],
      payment_reversal: shareValues[4],
      total_volume: totals.total_volume > 0 ? 100 : 0,
      success_rate: totals.success_rate,
    };

    const chart = {
      buckets: rows.map((r) => ({
        key: r.bucket_key,
        label: r.label,
        start_date: r.start_date,
        end_date: r.end_date,
      })),
      series: [
        {
          key: "topup",
          label: "Nạp tiền",
          type: "bar",
          stack: "cashflow",
          values: rows.map((r) => r.topup),
        },
        {
          key: "withdraw",
          label: "Rút tiền",
          type: "bar",
          stack: "cashflow",
          values: rows.map((r) => r.withdraw),
        },
        {
          key: "payment",
          label: "Thanh toán QR",
          type: "bar",
          stack: "cashflow",
          values: rows.map((r) => r.payment),
        },
        {
          key: "transfer",
          label: "Chuyển tiền",
          type: "bar",
          stack: "cashflow",
          values: rows.map((r) => r.transfer),
        },
        {
          key: "payment_reversal",
          label: "Hoàn tiền Merchant",
          type: "bar",
          stack: "cashflow",
          values: rows.map((r) => r.payment_reversal),
        },
        {
          key: "success_rate",
          label: "Tỷ lệ thành công (%)",
          type: "line",
          axis: "right",
          unit: "%",
          values: rows.map((r) => r.success_rate),
        },
      ],
    };

    return adminReportsHelpers.buildReportEnvelope({
      period: parsed.period,
      filters: parsed.filters,
      meta: { bucket_count: bucketCount },
      summary: { totals, averages, shares },
      chart,
      rows,
      liquidity_snapshot: liquiditySnapshot,
    });
  },

  /**
   * Tab 3: GET /api/v2/admin/reports/merchants
   */
  async getMerchants(query = {}, options = {}) {
    const parsed = adminReportsHelpers.parseMerchantsQuery(query, options);
    const data = await adminReportsRepository.getMerchantsReport(
      {
        startInstant: parsed.startInstant,
        nextDayInstant: parsed.nextDayInstant,
        transactionType: parsed.transactionType,
        merchantId: parsed.merchantId,
        search: parsed.search,
        sortBy: parsed.sortBy,
        limit: parsed.limit,
        offset: parsed.offset,
      },
      options,
    );

    const rawTotals = data?.totals || {};
    const totalMerchants = Number(rawTotals.total_merchants || 0);
    const totalPaymentFee = Number(rawTotals.payment_fee || 0);
    const totalTransferFee = Number(rawTotals.transfer_fee || 0);
    const totalFee = Number(rawTotals.total_fee || 0);
    const totalGross = Number(rawTotals.gross || 0);
    const totalTxCount = Number(rawTotals.tx_count || 0);
    const overallEffectiveRate =
      totalGross > 0 ? computeAdaptivePercent(totalFee, totalGross) : 0;

    const mapMerchantRow = (r) => {
      const paymentFee = Number(r.payment_fee || 0);
      const transferFee = Number(r.transfer_fee || 0);
      const mTotalFee = Number(
        r.total_fee !== undefined ? r.total_fee : paymentFee + transferFee,
      );
      const gross = Number(r.gross || 0);
      const txCount = Number(r.tx_count || 0);
      return {
        merchant_id: r.merchant_id,
        merchant_code: formatMerchantCode(r.merchant_id),
        merchant_name: r.merchant_name || "Chưa cập nhật",
        phone: r.phone || "",
        payment_fee: paymentFee,
        transfer_fee: transferFee,
        total_fee: mTotalFee,
        gross,
        tx_count: txCount,
        effective_fee_rate:
          gross > 0 ? computeAdaptivePercent(mTotalFee, gross) : 0,
        revenue_share:
          totalFee > 0 ? computeAdaptivePercent(mTotalFee, totalFee) : 0,
      };
    };

    const top10 = (Array.isArray(data?.top10) ? data.top10 : []).map(
      mapMerchantRow,
    );
    const rows = (Array.isArray(data?.rows) ? data.rows : []).map(
      mapMerchantRow,
    );

    const totals = {
      merchant_count: totalMerchants,
      payment_fee: totalPaymentFee,
      transfer_fee: totalTransferFee,
      total_fee: totalFee,
      gross: totalGross,
      tx_count: totalTxCount,
      effective_fee_rate: overallEffectiveRate,
      revenue_share: totalFee > 0 ? 100 : 0,
    };

    const averages = {
      payment_fee: roundAvgMoney(totalPaymentFee, totalMerchants),
      transfer_fee: roundAvgMoney(totalTransferFee, totalMerchants),
      total_fee: roundAvgMoney(totalFee, totalMerchants),
      gross: roundAvgMoney(totalGross, totalMerchants),
      tx_count: roundAvgCount(totalTxCount, totalMerchants),
      effective_fee_rate: overallEffectiveRate,
      revenue_share:
        totalMerchants > 0 && totalFee > 0
          ? Number((100 / totalMerchants).toFixed(2))
          : 0,
    };

    const [paymentShare, transferShare] = computeAdaptivePercentGroup(
      [totalPaymentFee, totalTransferFee],
      totalFee,
    );
    const shares = {
      payment_fee: paymentShare,
      transfer_fee: transferShare,
      total_fee: totalFee > 0 ? 100 : 0,
      effective_fee_rate: overallEffectiveRate,
      revenue_share: totalFee > 0 ? 100 : 0,
    };

    const chart = {
      buckets: top10.map((m) => ({
        key: m.merchant_id,
        label: m.merchant_name,
        merchant_code: m.merchant_code,
        revenue_share: m.revenue_share,
        gross: m.gross,
        tx_count: m.tx_count,
      })),
      series: [
        {
          key: "payment_fee",
          label: "Phí Thanh toán QR",
          type: "bar",
          stack: "merchant_fee",
          values: top10.map((m) => m.payment_fee),
        },
        {
          key: "transfer_fee",
          label: "Phí Chuyển tiền",
          type: "bar",
          stack: "merchant_fee",
          values: top10.map((m) => m.transfer_fee),
        },
        {
          key: "effective_fee_rate",
          label: "Tỷ suất phí hiệu dụng (%)",
          type: "line",
          axis: "right",
          unit: "%",
          values: top10.map((m) => m.effective_fee_rate),
        },
      ],
    };

    return adminReportsHelpers.buildReportEnvelope({
      period: parsed.period,
      filters: parsed.filters,
      meta: { total_merchants: totalMerchants, top_chart_limit: 10 },
      summary: { totals, averages, shares },
      chart,
      rows,
      pagination: {
        page: parsed.page,
        limit: parsed.limit,
        total: totalMerchants,
        total_pages: Math.max(1, Math.ceil(totalMerchants / parsed.limit)),
      },
    });
  },

  /**
   * Tab 4: GET /api/v2/admin/reports/gateway
   */
  async getGateway(query = {}, options = {}) {
    const parsed = adminReportsHelpers.parseGatewayQuery(query, options);
    const baseBuckets = adminReportsHelpers.generateReportTimeBuckets(
      parsed.startDate,
      parsed.endDate,
      parsed.groupBy,
    );

    const dbRows = await adminReportsRepository.getGatewayByBucket(
      {
        startInstant: parsed.startInstant,
        nextDayInstant: parsed.nextDayInstant,
        groupBy: parsed.groupBy,
        merchantId: parsed.merchantId,
      },
      options,
    );

    const rowMap = new Map(dbRows.map((r) => [String(r.bucket_key), r]));

    const totals = {
      total: 0,
      success: 0,
      pending: 0,
      expired: 0,
      failed: 0,
      cancelled: 0,
      resolved: 0,
      success_rate: null,
    };

    const rows = baseBuckets.map((b) => {
      const m = rowMap.get(b.key);
      const total = Number(m?.total || 0);
      const success = Number(m?.success || 0);
      const pending = Number(m?.pending || 0);
      const expired = Number(m?.expired || 0);
      const failed = Number(m?.failed || 0);
      const cancelled = Number(m?.cancelled || 0);
      const resolved = success + expired + failed + cancelled;
      const successRate =
        resolved > 0 ? computeAdaptivePercent(success, resolved) : null;

      totals.total += total;
      totals.success += success;
      totals.pending += pending;
      totals.expired += expired;
      totals.failed += failed;
      totals.cancelled += cancelled;
      totals.resolved += resolved;

      return {
        bucket_key: b.key,
        label: b.label,
        start_date: b.start_date,
        end_date: b.end_date,
        total,
        success,
        pending,
        expired,
        failed,
        cancelled,
        resolved,
        success_rate: successRate,
      };
    });

    totals.success_rate =
      totals.resolved > 0
        ? computeAdaptivePercent(totals.success, totals.resolved)
        : null;

    const bucketCount = rows.length;
    const averages = {
      total: roundAvgCount(totals.total, bucketCount),
      success: roundAvgCount(totals.success, bucketCount),
      pending: roundAvgCount(totals.pending, bucketCount),
      expired: roundAvgCount(totals.expired, bucketCount),
      failed: roundAvgCount(totals.failed, bucketCount),
      cancelled: roundAvgCount(totals.cancelled, bucketCount),
      resolved: roundAvgCount(totals.resolved, bucketCount),
      success_rate: totals.success_rate,
    };

    const [successShare, pendingShare, expiredShare, failedShare, cancelledShare] =
      computeAdaptivePercentGroup(
        [
          totals.success,
          totals.pending,
          totals.expired,
          totals.failed,
          totals.cancelled,
        ],
        totals.total,
      );
    const shares = {
      total: totals.total > 0 ? 100 : 0,
      success: successShare,
      pending: pendingShare,
      expired: expiredShare,
      failed: failedShare,
      cancelled: cancelledShare,
      resolved:
        totals.total > 0
          ? computeAdaptivePercent(totals.resolved, totals.total)
          : 0,
      success_rate: totals.success_rate,
    };

    const chart = {
      buckets: rows.map((r) => ({
        key: r.bucket_key,
        label: r.label,
        start_date: r.start_date,
        end_date: r.end_date,
      })),
      series: [
        {
          key: "success",
          label: "Thành công",
          type: "bar",
          stack: "gateway",
          values: rows.map((r) => r.success),
        },
        {
          key: "pending",
          label: "Đang chờ",
          type: "bar",
          stack: "gateway",
          values: rows.map((r) => r.pending),
        },
        {
          key: "expired",
          label: "Hết hạn",
          type: "bar",
          stack: "gateway",
          values: rows.map((r) => r.expired),
        },
        {
          key: "failed_cancelled",
          label: "Thất bại & Đã hủy",
          type: "bar",
          stack: "gateway",
          values: rows.map((r) => r.failed + r.cancelled),
        },
        {
          key: "success_rate",
          label: "Tỷ lệ thành công (%)",
          type: "line",
          axis: "right",
          unit: "%",
          values: rows.map((r) => r.success_rate),
        },
      ],
    };

    return adminReportsHelpers.buildReportEnvelope({
      period: parsed.period,
      filters: parsed.filters,
      meta: { bucket_count: bucketCount, cohort: "order_id_not_null" },
      summary: { totals, averages, shares },
      chart,
      rows,
    });
  },

  /**
   * Tab 5: GET /api/v2/admin/reports/growth-activity
   * Kết hợp đăng ký mới (PostgreSQL), giao dịch thành công (Hybrid Rollup), so sánh kỳ liền trước
   * và đăng nhập Mobile App từ MongoDB (unique_users toàn kỳ ở summary.totals, mềm khi MongoDB offline).
   */
  async getGrowthActivity(query = {}, options = {}) {
    const parsed = adminReportsHelpers.parseGrowthActivityQuery(query, options);
    const baseBuckets = adminReportsHelpers.generateReportTimeBuckets(
      parsed.startDate,
      parsed.endDate,
      parsed.groupBy,
    );

    const loginFetcher =
      typeof options.getLoginStats === "function"
        ? options.getLoginStats
        : (args) => adminUserService.getLoginStats(args);

    const safeFetchLogins = async (startDate, endDate, { summaryOnly = false } = {}) => {
      try {
        const res = await loginFetcher({
          start_date: startDate,
          end_date: endDate,
          now: options.now,
          summaryOnly,
        });
        if (!res || typeof res !== "object") {
          return { available: false, data: null };
        }
        return { available: true, data: res };
      } catch (_err) {
        return { available: false, data: null };
      }
    };

    const [accountData, txData, currLoginResult, prevLoginResult] =
      await Promise.all([
        adminReportsRepository.getNewAccountsGrowth(
          {
            startDate: parsed.startDate,
            nextDayDate: parsed.nextDayDate,
            prevStartDate: parsed.previous.startDate,
            groupBy: parsed.groupBy,
            role: parsed.role,
          },
          options,
        ),
        adminReportsRepository.getTxActivityGrowth(
          {
            startInstant: parsed.startInstant,
            nextDayInstant: parsed.nextDayInstant,
            prevStartInstant: parsed.previous.startInstant,
            groupBy: parsed.groupBy,
          },
          options,
        ),
        safeFetchLogins(parsed.startDate, parsed.endDate),
        safeFetchLogins(parsed.previous.startDate, parsed.previous.endDate, {
          summaryOnly: true,
        }),
      ]);

    const accountMap = new Map(
      (accountData?.buckets || []).map((r) => [String(r.bucket_key), r]),
    );
    const txMap = new Map(
      (txData?.buckets || []).map((r) => [String(r.bucket_key), r]),
    );

    const loginsAvailable = Boolean(currLoginResult.available);
    const loginBucketMap = new Map();

    if (loginsAvailable && currLoginResult.data) {
      const loginData = currLoginResult.data;
      const loginGroupBy = loginData.period?.group_by;
      const rawLoginBuckets = Array.isArray(loginData.buckets)
        ? loginData.buckets
        : [];

      if (baseBuckets.length === 1) {
        loginBucketMap.set(baseBuckets[0].key, {
          total_logins: Number(loginData.summary?.total_logins || 0),
          unique_users: Number(loginData.summary?.unique_users || 0),
        });
      } else if (loginGroupBy === parsed.groupBy) {
        for (const lb of rawLoginBuckets) {
          const rawKey = String(lb.bucket_key || "");
          const normalizedKey =
            loginGroupBy === "month" && rawKey.length === 7
              ? `${rawKey}-01`
              : rawKey;
          loginBucketMap.set(normalizedKey, {
            total_logins: Number(lb.total_logins || 0),
            unique_users: Number(lb.unique_users || 0),
          });
        }
      } else {
        for (const lb of rawLoginBuckets) {
          const refDate = String(lb.start_date || lb.bucket_key || "").slice(
            0,
            10,
          );
          const target = baseBuckets.find(
            (b) => b.start_date <= refDate && refDate <= b.end_date,
          );
          if (!target) continue;
          const prev = loginBucketMap.get(target.key) || {
            total_logins: 0,
            unique_users: 0,
            parts: 0,
          };
          prev.total_logins += Number(lb.total_logins || 0);
          prev.unique_users = Math.max(
            prev.unique_users,
            Number(lb.unique_users || 0),
          );
          prev.parts += 1;
          loginBucketMap.set(target.key, prev);
        }
      }
    }

    const totals = {
      new_users: 0,
      new_merchants: 0,
      total_new_accounts: 0,
      total_logins: loginsAvailable
        ? Number(currLoginResult.data?.summary?.total_logins || 0)
        : null,
      // Bắt buộc dùng số người dùng duy nhất toàn kỳ từ MongoDB, tuyệt đối không cộng dồn theo ngày
      unique_users: loginsAvailable
        ? Number(currLoginResult.data?.summary?.unique_users || 0)
        : null,
      tx_success_count: 0,
      tx_success_gross: 0,
    };

    let sumBucketUniqueUsers = 0;

    const rows = baseBuckets.map((b) => {
      const a = accountMap.get(b.key);
      const t = txMap.get(b.key);
      const l = loginsAvailable ? loginBucketMap.get(b.key) : null;

      const newUsers = Number(a?.new_users || 0);
      const newMerchants = Number(a?.new_merchants || 0);
      const totalNewAccounts = newUsers + newMerchants;
      const totalLogins = loginsAvailable ? Number(l?.total_logins || 0) : null;
      const uniqueUsers = loginsAvailable ? Number(l?.unique_users || 0) : null;
      const txSuccessCount = Number(t?.tx_success_count || 0);
      const txSuccessGross = Number(t?.tx_success_gross || 0);

      totals.new_users += newUsers;
      totals.new_merchants += newMerchants;
      totals.total_new_accounts += totalNewAccounts;
      totals.tx_success_count += txSuccessCount;
      totals.tx_success_gross += txSuccessGross;
      if (loginsAvailable) {
        sumBucketUniqueUsers += uniqueUsers;
      }

      return {
        bucket_key: b.key,
        label: b.label,
        start_date: b.start_date,
        end_date: b.end_date,
        new_users: newUsers,
        new_merchants: newMerchants,
        total_new_accounts: totalNewAccounts,
        total_logins: totalLogins,
        unique_users: uniqueUsers,
        tx_success_count: txSuccessCount,
        tx_success_gross: txSuccessGross,
      };
    });

    const bucketCount = rows.length;
    const averages = {
      new_users: roundAvgCount(totals.new_users, bucketCount),
      new_merchants: roundAvgCount(totals.new_merchants, bucketCount),
      total_new_accounts: roundAvgCount(totals.total_new_accounts, bucketCount),
      total_logins: loginsAvailable
        ? roundAvgCount(totals.total_logins, bucketCount)
        : null,
      unique_users: loginsAvailable
        ? roundAvgCount(sumBucketUniqueUsers, bucketCount)
        : null,
      tx_success_count: roundAvgCount(totals.tx_success_count, bucketCount),
      tx_success_gross: roundAvgMoney(totals.tx_success_gross, bucketCount),
    };

    const [userShare, merchantShare] = computeAdaptivePercentGroup(
      [totals.new_users, totals.new_merchants],
      totals.total_new_accounts,
    );
    const shares = {
      new_users: userShare,
      new_merchants: merchantShare,
      total_new_accounts: totals.total_new_accounts > 0 ? 100 : 0,
    };

    const prevNewUsers = Number(accountData?.previous?.new_users || 0);
    const prevNewMerchants = Number(accountData?.previous?.new_merchants || 0);
    const prevTotalAccounts = prevNewUsers + prevNewMerchants;
    const prevLoginsAvailable =
      loginsAvailable && Boolean(prevLoginResult.available);
    const prevTotalLogins = prevLoginsAvailable
      ? Number(prevLoginResult.data?.summary?.total_logins || 0)
      : null;
    const prevUniqueUsers = prevLoginsAvailable
      ? Number(prevLoginResult.data?.summary?.unique_users || 0)
      : null;
    const prevTxCount = Number(txData?.previous?.tx_success_count || 0);
    const prevTxGross = Number(txData?.previous?.tx_success_gross || 0);

    const previous_totals = {
      new_users: prevNewUsers,
      new_merchants: prevNewMerchants,
      total_new_accounts: prevTotalAccounts,
      total_logins: prevTotalLogins,
      unique_users: prevUniqueUsers,
      tx_success_count: prevTxCount,
      tx_success_gross: prevTxGross,
    };

    const growth_percent = {
      new_users: adminReportsHelpers.calcGrowthPercent(
        totals.new_users,
        prevNewUsers,
      ),
      new_merchants: adminReportsHelpers.calcGrowthPercent(
        totals.new_merchants,
        prevNewMerchants,
      ),
      total_new_accounts: adminReportsHelpers.calcGrowthPercent(
        totals.total_new_accounts,
        prevTotalAccounts,
      ),
      total_logins: prevLoginsAvailable
        ? adminReportsHelpers.calcGrowthPercent(
          totals.total_logins,
          prevTotalLogins,
        )
        : null,
      unique_users: prevLoginsAvailable
        ? adminReportsHelpers.calcGrowthPercent(
          totals.unique_users,
          prevUniqueUsers,
        )
        : null,
      tx_success_count: adminReportsHelpers.calcGrowthPercent(
        totals.tx_success_count,
        prevTxCount,
      ),
      tx_success_gross: adminReportsHelpers.calcGrowthPercent(
        totals.tx_success_gross,
        prevTxGross,
      ),
    };

    const chart = {
      buckets: rows.map((r) => ({
        key: r.bucket_key,
        label: r.label,
        start_date: r.start_date,
        end_date: r.end_date,
      })),
      series: [
        {
          key: "new_users",
          label: "Người dùng mới",
          type: "bar",
          stack: "accounts",
          values: rows.map((r) => r.new_users),
        },
        {
          key: "new_merchants",
          label: "Merchant mới",
          type: "bar",
          stack: "accounts",
          values: rows.map((r) => r.new_merchants),
        },
        {
          key: "tx_success_count",
          label: "Giao dịch thành công",
          type: "line",
          axis: "right",
          values: rows.map((r) => r.tx_success_count),
        },
        {
          key: "unique_users",
          label: "Người dùng đăng nhập (DAU)",
          type: "line",
          axis: "right",
          unit: "DAU",
          values: rows.map((r) => (loginsAvailable ? r.unique_users : null)),
        },
      ],
    };

    return adminReportsHelpers.buildReportEnvelope({
      period: parsed.period,
      filters: parsed.filters,
      meta: {
        bucket_count: bucketCount,
        logins_available: loginsAvailable,
        previous_period: parsed.previous.period,
      },
      summary: {
        totals,
        averages,
        shares,
        previous_totals,
        growth_percent,
      },
      chart,
      rows,
    });
  },
};

module.exports = adminReportsService;
