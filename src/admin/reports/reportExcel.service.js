// reportExcel.service.js: Chuẩn bị bộ dữ liệu 6 sheet báo cáo quản trị từ 1 snapshot PostgreSQL + 2 lượt đọc MongoDB độc lập,
// đồng bộ tuyệt đối với 5 Tab Web Admin và ghi vết audit_outbox.
const { uuidv7 } = require("uuidv7");
const adminReportsHelpers = require("./reports.helpers");
const reportExcelRepository = require("./reportExcel.repository");
const adminUserService = require("../user/user.service");
const { formatMerchantCode } = require("../merchants/merchants.helpers");
const { buildExecutiveReportXlsx } = require("./reportExcel.export");

function buildExecutiveFileName(startDate, endDate) {
  return `Bao_cao_quan_tri_vi_dien_tu_${startDate.replace(/-/g, "")}_${endDate.replace(/-/g, "")}.xlsx`;
}

/**
 * Tự động xác định độ mịn thời gian (day|week|month|quarter|year) khớp với resolveReportAutoGroupBy trên Web Admin.
 */
function resolveExportAutoGroupBy(totalDays) {
  if (totalDays <= 31) return "day";
  if (totalDays <= 120) return "week";
  if (totalDays <= 548) return "month";
  if (totalDays <= 1460) return "quarter";
  return "year";
}

function mapLoginBucketsToReportBuckets(baseBuckets, groupBy, loginData) {
  const loginBucketMap = new Map();
  if (!loginData) return loginBucketMap;

  const loginGroupBy = loginData.period?.group_by;
  const rawLoginBuckets = Array.isArray(loginData.buckets)
    ? loginData.buckets
    : [];

  if (baseBuckets.length === 1) {
    loginBucketMap.set(baseBuckets[0].key, {
      total_logins: Number(loginData.summary?.total_logins || 0),
      unique_users: Number(loginData.summary?.unique_users || 0),
    });
    return loginBucketMap;
  }

  if (loginGroupBy === groupBy) {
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
    return loginBucketMap;
  }

  for (const lb of rawLoginBuckets) {
    const refDate = String(lb.start_date || lb.bucket_key || "").slice(0, 10);
    const target = baseBuckets.find(
      (b) => b.start_date <= refDate && refDate <= b.end_date,
    );
    if (!target) continue;
    const prev = loginBucketMap.get(target.key) || {
      total_logins: 0,
      unique_users: 0,
    };
    prev.total_logins += Number(lb.total_logins || 0);
    prev.unique_users = Math.max(
      prev.unique_users,
      Number(lb.unique_users || 0),
    );
    loginBucketMap.set(target.key, prev);
  }
  return loginBucketMap;
}

const reportExcelService = {
  buildExecutiveFileName,
  resolveExportAutoGroupBy,

  /**
   * Thu thập dữ liệu 6 sheet (PostgreSQL REPEATABLE READ snapshot + 2 truy vấn MongoDB độc lập),
   * dựng tệp XLSX chống dồn cột và ghi audit_outbox.
   */
  async exportExecutiveWorkbook(
    query = {},
    {
      adminUser = {},
      db,
      reportRollupUntil,
      dashRollupUntil,
      getLoginStats,
      now,
    } = {},
  ) {
    const parsed = adminReportsHelpers.parseExportQuery(query, { now });
    const groupBy = query.group_by
      ? adminReportsHelpers.parseGroupBy(query.group_by)
      : resolveExportAutoGroupBy(parsed.totalDays);
    const previous = adminReportsHelpers.computePreviousRange(parsed);
    const baseBuckets = adminReportsHelpers.generateReportTimeBuckets(
      parsed.startDate,
      parsed.endDate,
      groupBy,
    );

    const reportId = uuidv7();
    const generatedAt = (now instanceof Date ? now : new Date()).toISOString();
    const fileName = buildExecutiveFileName(parsed.startDate, parsed.endDate);

    const loginFetcher =
      typeof getLoginStats === "function"
        ? getLoginStats
        : (args) => adminUserService.getLoginStats(args);

    const safeLoginStats = async (startDate, endDate, { summaryOnly = false } = {}) => {
      try {
        const res = await loginFetcher({
          start_date: startDate,
          end_date: endDate,
          now,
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

    const [pgSnapshot, currLoginRes, prevLoginRes] = await Promise.all([
      reportExcelRepository.readExecutiveReportSnapshot(
        { ...parsed, groupBy, previous },
        {
          db,
          reportRollupUntil,
          dashRollupUntil,
        },
      ),
      safeLoginStats(parsed.startDate, parsed.endDate),
      safeLoginStats(previous.startDate, previous.endDate, {
        summaryOnly: true,
      }),
    ]);

    const loginsAvailable = Boolean(currLoginRes.available);
    const prevLoginsAvailable = Boolean(prevLoginRes.available);

    // --- Sheet 02: Doanh thu phí (6 nguồn thực thu) ---
    const feeMap = new Map(
      (pgSnapshot.feeCurrRows || []).map((r) => [String(r.bucket_key), r]),
    );
    const feeTotals = {
      qr_fee_payment: 0,
      qr_fee_transfer: 0,
      user_fee: 0,
      withdraw_fee: 0,
      postpaid_service_fee: 0,
      postpaid_late_fee: 0,
      total_fee: 0,
      entry_count: 0,
    };
    const feeRows = baseBuckets.map((b) => {
      const m = feeMap.get(b.key);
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

      feeTotals.qr_fee_payment += qrFeePayment;
      feeTotals.qr_fee_transfer += qrFeeTransfer;
      feeTotals.user_fee += userFee;
      feeTotals.withdraw_fee += withdrawFee;
      feeTotals.postpaid_service_fee += postpaidServiceFee;
      feeTotals.postpaid_late_fee += postpaidLateFee;
      feeTotals.total_fee += totalFee;
      feeTotals.entry_count += entryCount;

      return {
        label: b.label,
        bucket_key: b.key,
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

    // --- Sheet 03: Dòng tiền & Giao dịch ---
    const cfMap = new Map(
      (pgSnapshot.cashflowCurrRows || []).map((r) => [String(r.bucket_key), r]),
    );
    const cashflowTotals = {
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
    const cashflowRows = baseBuckets.map((b) => {
      const m = cfMap.get(b.key);
      const topup = Number(m?.topup || 0);
      const withdraw = Number(m?.withdraw || 0);
      const netFlow = topup - withdraw;
      const payment = Number(m?.payment || 0);
      const transfer = Number(m?.transfer || 0);
      const paymentReversal = Number(m?.payment_reversal || 0);
      const totalCount = Number(m?.total_count || 0);
      const successCount = Number(m?.success_count || 0);
      const pendingCount = Number(m?.pending_count || 0);
      const failedCount = Number(m?.failed_count || 0);

      cashflowTotals.topup += topup;
      cashflowTotals.withdraw += withdraw;
      cashflowTotals.payment += payment;
      cashflowTotals.transfer += transfer;
      cashflowTotals.payment_reversal += paymentReversal;
      cashflowTotals.total_count += totalCount;
      cashflowTotals.success_count += successCount;
      cashflowTotals.pending_count += pendingCount;
      cashflowTotals.failed_count += failedCount;

      return {
        label: b.label,
        bucket_key: b.key,
        topup,
        withdraw,
        net_flow: netFlow,
        payment,
        transfer,
        payment_reversal: paymentReversal,
        total_count: totalCount,
        success_count: successCount,
        pending_count: pendingCount,
        failed_count: failedCount,
      };
    });
    cashflowTotals.net_flow = cashflowTotals.topup - cashflowTotals.withdraw;

    // --- Sheet 04: Toàn bộ Đối tác Merchant trong kỳ ---
    const rawMerchants = Array.isArray(pgSnapshot.merchantsData?.rows)
      ? pgSnapshot.merchantsData.rows
      : [];
    const merchantTotals = {
      total_merchants: rawMerchants.length,
      payment_fee: 0,
      transfer_fee: 0,
      total_fee: 0,
      gross: 0,
      tx_count: 0,
    };
    const merchantRows = rawMerchants.map((r, idx) => {
      const paymentFee = Number(r.payment_fee || 0);
      const transferFee = Number(r.transfer_fee || 0);
      const totalFee = Number(r.total_fee ?? paymentFee + transferFee);
      const gross = Number(r.gross || 0);
      const txCount = Number(r.tx_count || 0);

      merchantTotals.payment_fee += paymentFee;
      merchantTotals.transfer_fee += transferFee;
      merchantTotals.total_fee += totalFee;
      merchantTotals.gross += gross;
      merchantTotals.tx_count += txCount;

      return {
        stt: idx + 1,
        merchant_id: String(r.merchant_id || ""),
        merchant_name: String(r.merchant_name || "Chưa cập nhật"),
        merchant_code: formatMerchantCode(r.merchant_id),
        payment_fee: paymentFee,
        transfer_fee: transferFee,
        total_fee: totalFee,
        gross,
        tx_count: txCount,
      };
    });

    // --- Sheet 05: Cổng thanh toán ---
    const gwMap = new Map(
      (pgSnapshot.gatewayCurrRows || []).map((r) => [String(r.bucket_key), r]),
    );
    const gatewayTotals = {
      total: 0,
      success: 0,
      pending: 0,
      expired: 0,
      failed: 0,
      cancelled: 0,
      resolved: 0,
    };
    const gatewayRows = baseBuckets.map((b) => {
      const m = gwMap.get(b.key);
      const total = Number(m?.total || 0);
      const success = Number(m?.success || 0);
      const pending = Number(m?.pending || 0);
      const expired = Number(m?.expired || 0);
      const failed = Number(m?.failed || 0);
      const cancelled = Number(m?.cancelled || 0);
      const resolved = success + expired + failed + cancelled;

      gatewayTotals.total += total;
      gatewayTotals.success += success;
      gatewayTotals.pending += pending;
      gatewayTotals.expired += expired;
      gatewayTotals.failed += failed;
      gatewayTotals.cancelled += cancelled;
      gatewayTotals.resolved += resolved;

      return {
        label: b.label,
        bucket_key: b.key,
        total,
        success,
        pending,
        expired,
        failed,
        cancelled,
        resolved,
      };
    });

    // --- Sheet 06: Tăng trưởng & Hoạt động ---
    const accMap = new Map(
      (pgSnapshot.newAccountsData?.buckets || []).map((r) => [
        String(r.bucket_key),
        r,
      ]),
    );
    const txMap = new Map(
      (pgSnapshot.txActivityData?.buckets || []).map((r) => [
        String(r.bucket_key),
        r,
      ]),
    );
    const loginBucketMap = loginsAvailable
      ? mapLoginBucketsToReportBuckets(baseBuckets, groupBy, currLoginRes.data)
      : new Map();

    const growthTotals = {
      new_users: 0,
      new_merchants: 0,
      total_new_accounts: 0,
      total_logins: loginsAvailable
        ? Number(currLoginRes.data?.summary?.total_logins || 0)
        : null,
      unique_users: loginsAvailable
        ? Number(currLoginRes.data?.summary?.unique_users || 0)
        : null,
      tx_success_count: 0,
      tx_success_gross: 0,
    };
    const growthRows = baseBuckets.map((b) => {
      const a = accMap.get(b.key);
      const t = txMap.get(b.key);
      const l = loginsAvailable ? loginBucketMap.get(b.key) : null;

      const newUsers = Number(a?.new_users || 0);
      const newMerchants = Number(a?.new_merchants || 0);
      const totalNewAccounts = newUsers + newMerchants;
      const totalLogins = loginsAvailable ? Number(l?.total_logins || 0) : null;
      const uniqueUsers = loginsAvailable ? Number(l?.unique_users || 0) : null;
      const txSuccessCount = Number(t?.tx_success_count || 0);
      const txSuccessGross = Number(t?.tx_success_gross || 0);

      growthTotals.new_users += newUsers;
      growthTotals.new_merchants += newMerchants;
      growthTotals.total_new_accounts += totalNewAccounts;
      growthTotals.tx_success_count += txSuccessCount;
      growthTotals.tx_success_gross += txSuccessGross;

      return {
        label: b.label,
        bucket_key: b.key,
        new_users: newUsers,
        new_merchants: newMerchants,
        total_new_accounts: totalNewAccounts,
        total_logins: totalLogins,
        unique_users: uniqueUsers,
        tx_success_count: txSuccessCount,
        tx_success_gross: txSuccessGross,
      };
    });

    const prevAccounts = pgSnapshot.newAccountsData?.previous || {
      new_users: 0,
      new_merchants: 0,
    };
    const prevTotals = {
      total_fee: pgSnapshot.feePrevTotals.total_fee,
      topup: pgSnapshot.cashflowPrevTotals.topup,
      withdraw: pgSnapshot.cashflowPrevTotals.withdraw,
      net_flow: pgSnapshot.cashflowPrevTotals.net_flow,
      payment: pgSnapshot.cashflowPrevTotals.payment,
      payment_reversal: pgSnapshot.cashflowPrevTotals.payment_reversal,
      tx_total_count: pgSnapshot.cashflowPrevTotals.total_count,
      tx_success_count: pgSnapshot.cashflowPrevTotals.success_count,
      gateway_success: pgSnapshot.gatewayPrevTotals.success,
      gateway_resolved: pgSnapshot.gatewayPrevTotals.resolved,
      total_new_accounts:
        Number(prevAccounts.new_users || 0) +
        Number(prevAccounts.new_merchants || 0),
      unique_users: prevLoginsAvailable
        ? Number(prevLoginRes.data?.summary?.unique_users || 0)
        : null,
    };

    const workbookPayload = {
      meta: {
        report_id: reportId,
        file_name: fileName,
        admin_id: adminUser.user_id || adminUser.id || null,
        admin_name:
          adminUser.full_name || adminUser.email || "Quản trị viên hệ thống",
        period: {
          ...parsed.period,
          group_by: groupBy,
        },
        previous_period: previous.period,
        generated_at: generatedAt,
        snapshot_at: pgSnapshot.snapshotAt,
        logins_available: loginsAvailable,
        prev_logins_available: prevLoginsAvailable,
      },
      feeRevenue: { rows: feeRows, totals: feeTotals },
      cashflow: { rows: cashflowRows, totals: cashflowTotals },
      liquidity: pgSnapshot.liquiditySnapshot || {
        snapshot_at: pgSnapshot.snapshotAt,
        user_wallet_count: 0,
        user_balance: 0,
        merchant_wallet_count: 0,
        merchant_balance: 0,
        customer_wallet_count: 0,
        customer_float_balance: 0,
        system_fee_wallet_count: 0,
        system_fee_balance: 0,
        system_postpaid_wallet_count: 0,
        system_postpaid_balance: 0,
        system_other_wallet_count: 0,
        system_other_balance: 0,
        system_wallet_count: 0,
        system_total_balance: 0,
        other_balance: 0,
        total_wallet_count: 0,
        total_system_balance: 0,
      },
      merchants: { rows: merchantRows, totals: merchantTotals },
      gateway: { rows: gatewayRows, totals: gatewayTotals },
      growth: { rows: growthRows, totals: growthTotals },
      previous: prevTotals,
    };

    const buffer = await buildExecutiveReportXlsx(workbookPayload);

    await reportExcelRepository.recordExportAudit(
      {
        report_id: reportId,
        file_name: fileName,
        admin_id: workbookPayload.meta.admin_id,
        admin_name: workbookPayload.meta.admin_name,
        period: workbookPayload.meta.period,
        snapshot_at: pgSnapshot.snapshotAt,
        logins_available: loginsAvailable,
        sheet_count: 6,
        merchant_count: merchantRows.length,
      },
      { db },
    );

    return {
      buffer,
      fileName,
      reportId,
      meta: workbookPayload.meta,
    };
  },
};

module.exports = reportExcelService;
