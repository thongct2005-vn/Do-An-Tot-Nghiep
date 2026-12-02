// reports.repository.js: Lớp truy vấn báo cáo Admin tối ưu hóa trên 27 bảng gốc (Hybrid Rollup v1 + 3 Partial/Composite Indexes).
const pool = require("../../config/database");
const {
  ensureReportRollupConsistent,
  isMissingRelationError,
} = require("./reportRollup");
const {
  ensureRollupConsistent: ensureDashboardRollupConsistent,
  computeHybridWindow,
} = require("../dashboard/dashboardRollup");
const { with42P01Fallback } = require("./reports.helpers");
const { UUID_REGEX } = require("../../utils/common/validators");

function resolveOptionalUuidEnv(envKey) {
  const raw = String(process.env[envKey] || "").trim();
  return raw && UUID_REGEX.test(raw) ? raw : null;
}

const VALID_PG_TRUNC_UNITS = new Set(["day", "week", "month", "quarter", "year"]);
const PREV_BUCKET_KEY = "__PREV__";

function assertPgTruncUnit(groupBy) {
  if (!VALID_PG_TRUNC_UNITS.has(groupBy)) {
    throw new Error(`Invalid groupBy unit: ${groupBy}`);
  }
  return groupBy;
}

const FEE_GROUP_NON_QR_TYPES = {
  ALL: [
    "USER_FEE",
    "WITHDRAW_FEE",
    "POSTPAID_SERVICE_FEE",
    "POSTPAID_LATE_FEE",
  ],
  MERCHANT: [],
  USER_WITHDRAW: ["USER_FEE", "WITHDRAW_FEE"],
  POSTPAID: ["POSTPAID_SERVICE_FEE", "POSTPAID_LATE_FEE"],
};

function makeParamAdder(params) {
  return (value) => {
    params.push(value);
    return `$${params.length}`;
  };
}

/**
 * Truy vấn nhánh QR_FEE thực thu:
 * Đọc trực tiếp từ report_merchant_fee_hourly (bỏ UPPER) + đuôi fee_ledger_entries,
 * tự động fallback sang fee_ledger_entries trực tiếp khi thiếu bảng rollup (42P01).
 */
async function queryQrFeeBuckets(
  db,
  { startInstant, nextDayInstant, groupBy, rollupUntil },
) {
  const unit = assertPgTruncUnit(groupBy);

  const runDirect = async () => {
    try {
      const { rows } = await db.query(
        `
        SELECT
          TO_CHAR(DATE_TRUNC('${unit}', l.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD') AS bucket_key,
          COALESCE(SUM(l.amount) FILTER (WHERE t.transaction_type = 'PAYMENT'), 0)::bigint AS qr_fee_payment,
          COALESCE(SUM(l.amount) FILTER (WHERE t.transaction_type = 'TRANSFER'), 0)::bigint AS qr_fee_transfer,
          COUNT(*)::bigint AS entry_count
        FROM public.fee_ledger_entries l
        JOIN public.transactions t ON t.id = l.transaction_id
        JOIN public.users u ON u.id = t.destination_user_id AND u.role = 'MERCHANT'
        WHERE l.fee_type = 'QR_FEE'
          AND UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED')
          AND t.transaction_type IN ('PAYMENT', 'TRANSFER')
          AND COALESCE(t.fee_rate_snapshot->>'operation_type', '') <> 'REVERSAL'
          AND l.created_at >= $1
          AND l.created_at < $2
        GROUP BY 1
        ORDER BY 1 ASC
        `,
        [startInstant, nextDayInstant],
      );
      return rows;
    } catch (err) {
      if (isMissingRelationError(err)) {
        return [];
      }
      throw err;
    }
  };

  return with42P01Fallback(
    rollupUntil,
    async (cutoff) => {
      const hybrid = computeHybridWindow(startInstant, nextDayInstant, cutoff);
      const params = [];
      const addParam = makeParamAdder(params);
      const branches = [];

      if (hybrid.useRollup) {
        const s = addParam(startInstant);
        const e = addParam(hybrid.splitInstant);
        branches.push(`
          SELECT
            DATE_TRUNC('${unit}', bucket_hour AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
            COALESCE(SUM(fee_amount) FILTER (WHERE transaction_type = 'PAYMENT'), 0)::numeric AS qr_fee_payment,
            COALESCE(SUM(fee_amount) FILTER (WHERE transaction_type = 'TRANSFER'), 0)::numeric AS qr_fee_transfer,
            COALESCE(SUM(fee_tx_count), 0)::bigint AS entry_count
          FROM public.report_merchant_fee_hourly
          WHERE bucket_hour >= ${s}
            AND bucket_hour < ${e}
            AND transaction_type IN ('PAYMENT', 'TRANSFER')
          GROUP BY 1
        `);
      }

      if (hybrid.useTail) {
        const s = addParam(hybrid.splitInstant);
        const e = addParam(nextDayInstant);
        branches.push(`
          SELECT
            DATE_TRUNC('${unit}', l.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
            COALESCE(SUM(l.amount) FILTER (WHERE t.transaction_type = 'PAYMENT'), 0)::numeric AS qr_fee_payment,
            COALESCE(SUM(l.amount) FILTER (WHERE t.transaction_type = 'TRANSFER'), 0)::numeric AS qr_fee_transfer,
            COUNT(*)::bigint AS entry_count
          FROM public.fee_ledger_entries l
          JOIN public.transactions t ON t.id = l.transaction_id
          JOIN public.users u ON u.id = t.destination_user_id AND u.role = 'MERCHANT'
          WHERE l.fee_type = 'QR_FEE'
            AND UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED')
            AND t.transaction_type IN ('PAYMENT', 'TRANSFER')
            AND COALESCE(t.fee_rate_snapshot->>'operation_type', '') <> 'REVERSAL'
            AND l.created_at >= ${s}
            AND l.created_at < ${e}
          GROUP BY 1
        `);
      }

      if (branches.length === 0) return [];

      const { rows } = await db.query(
        `
        SELECT
          TO_CHAR(bucket_ts, 'YYYY-MM-DD') AS bucket_key,
          COALESCE(SUM(qr_fee_payment), 0)::bigint AS qr_fee_payment,
          COALESCE(SUM(qr_fee_transfer), 0)::bigint AS qr_fee_transfer,
          COALESCE(SUM(entry_count), 0)::bigint AS entry_count
        FROM (
          ${branches.join("\n          UNION ALL\n")}
        ) combined
        GROUP BY bucket_ts
        ORDER BY bucket_ts ASC
        `,
        params,
      );
      return rows;
    },
    runDirect,
  );
}

/**
 * Truy vấn 4 nguồn phí ngoài QR_FEE (USER_FEE, WITHDRAW_FEE, POSTPAID_SERVICE_FEE, POSTPAID_LATE_FEE).
 * Gắn điều kiện l.fee_type <> 'QR_FEE' để luôn khớp partial covering index idx_fee_ledger_non_qr_created_tx.
 */
async function queryNonQrFeeBuckets(
  db,
  { startInstant, nextDayInstant, groupBy, feeTypes },
) {
  if (!Array.isArray(feeTypes) || feeTypes.length === 0) {
    return [];
  }
  const unit = assertPgTruncUnit(groupBy);

  try {
    const { rows } = await db.query(
      `
      SELECT
        TO_CHAR(DATE_TRUNC('${unit}', l.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD') AS bucket_key,
        COALESCE(SUM(l.amount) FILTER (WHERE l.fee_type = 'USER_FEE'), 0)::bigint AS user_fee,
        COALESCE(SUM(l.amount) FILTER (WHERE l.fee_type = 'WITHDRAW_FEE'), 0)::bigint AS withdraw_fee,
        COALESCE(SUM(l.amount) FILTER (WHERE l.fee_type = 'POSTPAID_SERVICE_FEE'), 0)::bigint AS postpaid_service_fee,
        COALESCE(SUM(l.amount) FILTER (WHERE l.fee_type = 'POSTPAID_LATE_FEE'), 0)::bigint AS postpaid_late_fee,
        COUNT(*)::bigint AS entry_count
      FROM public.fee_ledger_entries l
      JOIN public.transactions t ON t.id = l.transaction_id
      WHERE l.fee_type <> 'QR_FEE'
        AND l.fee_type = ANY($3::text[])
        AND l.created_at >= $1
        AND l.created_at < $2
        AND UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED')
        AND COALESCE(t.fee_rate_snapshot->>'operation_type', '') <> 'REVERSAL'
      GROUP BY 1
      ORDER BY 1 ASC
      `,
      [startInstant, nextDayInstant, feeTypes],
    );
    return rows;
  } catch (err) {
    if (isMissingRelationError(err)) {
      return [];
    }
    throw err;
  }
}

const adminReportsRepository = {
  async getReportCutoff(db = pool) {
    return ensureReportRollupConsistent(db);
  },

  async getDashboardCutoff(db = pool) {
    return ensureDashboardRollupConsistent(db);
  },

  /**
   * Tab 1: Tổng hợp 6 nguồn phí thực thu theo bucket thời gian (Hybrid Rollup v1 QR_FEE + Partial Index Non-QR).
   */
  async getFeeRevenueByBucket(
    { startInstant, nextDayInstant, groupBy, feeGroup = "ALL" },
    { db = pool, rollupUntil } = {},
  ) {
    const includeQr = feeGroup === "ALL" || feeGroup === "MERCHANT";
    const nonQrTypes = FEE_GROUP_NON_QR_TYPES[feeGroup] || [];

    const effectiveCutoff = includeQr
      ? rollupUntil !== undefined
        ? rollupUntil
        : await this.getReportCutoff(db)
      : null;

    const [qrRows, nonQrRows] = await Promise.all([
      includeQr
        ? queryQrFeeBuckets(db, {
            startInstant,
            nextDayInstant,
            groupBy,
            rollupUntil: effectiveCutoff,
          })
        : Promise.resolve([]),
      nonQrTypes.length > 0
        ? queryNonQrFeeBuckets(db, {
            startInstant,
            nextDayInstant,
            groupBy,
            feeTypes: nonQrTypes,
          })
        : Promise.resolve([]),
    ]);

    const merged = new Map();
    const getOrCreate = (key) => {
      if (!merged.has(key)) {
        merged.set(key, {
          bucket_key: key,
          qr_fee_payment: 0,
          qr_fee_transfer: 0,
          user_fee: 0,
          withdraw_fee: 0,
          postpaid_service_fee: 0,
          postpaid_late_fee: 0,
          entry_count: 0,
        });
      }
      return merged.get(key);
    };

    for (const r of qrRows) {
      const entry = getOrCreate(String(r.bucket_key));
      entry.qr_fee_payment += Number(r.qr_fee_payment || 0);
      entry.qr_fee_transfer += Number(r.qr_fee_transfer || 0);
      entry.entry_count += Number(r.entry_count || 0);
    }

    for (const r of nonQrRows) {
      const entry = getOrCreate(String(r.bucket_key));
      entry.user_fee += Number(r.user_fee || 0);
      entry.withdraw_fee += Number(r.withdraw_fee || 0);
      entry.postpaid_service_fee += Number(r.postpaid_service_fee || 0);
      entry.postpaid_late_fee += Number(r.postpaid_late_fee || 0);
      entry.entry_count += Number(r.entry_count || 0);
    }

    return Array.from(merged.values()).sort((a, b) =>
      a.bucket_key.localeCompare(b.bucket_key),
    );
  },

  /**
   * Tab 2: Dòng tiền & Giao dịch theo bucket từ dashboard_tx_hourly + nhánh REVERSAL khớp partial index + đuôi transactions.
   */
  async getCashflowByBucket(
    { startInstant, nextDayInstant, groupBy, transactionType = "ALL" },
    { db = pool, dashRollupUntil } = {},
  ) {
    const unit = assertPgTruncUnit(groupBy);
    const effectiveCutoff =
      dashRollupUntil !== undefined
        ? dashRollupUntil
        : await this.getDashboardCutoff(db);

    const buildOuterSelect = (innerUnionSql, params, addParam) => {
      const filterClause =
        transactionType && transactionType !== "ALL"
          ? `WHERE effective_type = ${addParam(transactionType)}`
          : "";
      return `
        WITH raw_events AS (
          ${innerUnionSql}
        ),
        by_type AS (
          SELECT
            bucket_ts,
            effective_type,
            COALESCE(SUM(success_amount), 0)::numeric AS success_amount,
            COALESCE(SUM(total_count), 0)::bigint AS total_count,
            COALESCE(SUM(success_count), 0)::bigint AS success_count,
            COALESCE(SUM(pending_count), 0)::bigint AS pending_count,
            COALESCE(SUM(failed_count), 0)::bigint AS failed_count
          FROM raw_events
          GROUP BY bucket_ts, effective_type
        ),
        filtered AS (
          SELECT * FROM by_type
          ${filterClause}
        )
        SELECT
          TO_CHAR(bucket_ts, 'YYYY-MM-DD') AS bucket_key,
          COALESCE(SUM(success_amount) FILTER (WHERE effective_type = 'TOPUP'), 0)::bigint AS topup,
          COALESCE(SUM(success_amount) FILTER (WHERE effective_type = 'WITHDRAW'), 0)::bigint AS withdraw,
          COALESCE(SUM(success_amount) FILTER (WHERE effective_type = 'PAYMENT'), 0)::bigint AS payment,
          COALESCE(SUM(success_amount) FILTER (WHERE effective_type = 'TRANSFER'), 0)::bigint AS transfer,
          COALESCE(SUM(success_amount) FILTER (WHERE effective_type = 'PAYMENT_REVERSAL'), 0)::bigint AS payment_reversal,
          COALESCE(SUM(total_count), 0)::bigint AS total_count,
          COALESCE(SUM(success_count), 0)::bigint AS success_count,
          COALESCE(SUM(pending_count), 0)::bigint AS pending_count,
          COALESCE(SUM(failed_count), 0)::bigint AS failed_count
        FROM filtered
        GROUP BY bucket_ts
        ORDER BY bucket_ts ASC
      `;
    };

    const runDirect = async () => {
      const params = [];
      const addParam = makeParamAdder(params);
      const s = addParam(startInstant);
      const e = addParam(nextDayInstant);
      const directBranch = `
        SELECT
          DATE_TRUNC('${unit}', t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
          CASE
            WHEN UPPER(t.transaction_type::text) = 'REFUND'
              OR (t.transaction_type = 'TRANSFER' AND (t.fee_rate_snapshot->>'operation_type') = 'REVERSAL')
              THEN 'PAYMENT_REVERSAL'
            ELSE UPPER(t.transaction_type::text)
          END AS effective_type,
          COALESCE(SUM(t.amount) FILTER (WHERE UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED')), 0)::numeric AS success_amount,
          COUNT(*)::bigint AS total_count,
          COUNT(*) FILTER (WHERE UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED'))::bigint AS success_count,
          COUNT(*) FILTER (WHERE UPPER(t.status::text) = 'PENDING')::bigint AS pending_count,
          COUNT(*) FILTER (WHERE UPPER(t.status::text) IN ('FAILED', 'CANCELLED', 'EXPIRED'))::bigint AS failed_count
        FROM public.transactions t
        WHERE t.created_at >= ${s} AND t.created_at < ${e}
        GROUP BY 1, 2
      `;
      const sql = buildOuterSelect(directBranch, params, addParam);
      const { rows } = await db.query(sql, params);
      return rows;
    };

    return with42P01Fallback(
      effectiveCutoff,
      async (cutoff) => {
        const hybrid = computeHybridWindow(startInstant, nextDayInstant, cutoff);
        const params = [];
        const addParam = makeParamAdder(params);
        const branches = [];

        if (hybrid.useRollup) {
          const s = addParam(startInstant);
          const e = addParam(hybrid.splitInstant);
          branches.push(`
            SELECT
              DATE_TRUNC('${unit}', bucket_hour AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
              CASE
                WHEN UPPER(transaction_type) = 'REFUND' THEN 'PAYMENT_REVERSAL'
                ELSE UPPER(transaction_type)
              END AS effective_type,
              COALESCE(SUM(total_amount) FILTER (WHERE UPPER(status) IN ('SUCCESS', 'COMPLETED')), 0)::numeric AS success_amount,
              COALESCE(SUM(tx_count), 0)::bigint AS total_count,
              COALESCE(SUM(tx_count) FILTER (WHERE UPPER(status) IN ('SUCCESS', 'COMPLETED')), 0)::bigint AS success_count,
              COALESCE(SUM(tx_count) FILTER (WHERE UPPER(status) = 'PENDING'), 0)::bigint AS pending_count,
              COALESCE(SUM(tx_count) FILTER (WHERE UPPER(status) IN ('FAILED', 'CANCELLED', 'EXPIRED')), 0)::bigint AS failed_count
            FROM public.dashboard_tx_hourly
            WHERE bucket_hour >= ${s} AND bucket_hour < ${e}
            GROUP BY 1, 2
          `);

          // Bù trừ giao dịch TRANSFER có operation_type = 'REVERSAL' sử dụng partial covering index idx_transactions_transfer_reversal_created
          branches.push(`
            SELECT
              DATE_TRUNC('${unit}', t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
              adj.effective_type,
              (adj.sign * COALESCE(SUM(t.amount) FILTER (WHERE UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED')), 0))::numeric AS success_amount,
              (adj.sign * COUNT(*))::bigint AS total_count,
              (adj.sign * COUNT(*) FILTER (WHERE UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED')))::bigint AS success_count,
              (adj.sign * COUNT(*) FILTER (WHERE UPPER(t.status::text) = 'PENDING'))::bigint AS pending_count,
              (adj.sign * COUNT(*) FILTER (WHERE UPPER(t.status::text) IN ('FAILED', 'CANCELLED', 'EXPIRED')))::bigint AS failed_count
            FROM public.transactions t
            CROSS JOIN (VALUES ('TRANSFER', -1), ('PAYMENT_REVERSAL', 1)) AS adj(effective_type, sign)
            WHERE t.created_at >= ${s} AND t.created_at < ${e}
              AND t.transaction_type = 'TRANSFER'
              AND (t.fee_rate_snapshot->>'operation_type') = 'REVERSAL'
            GROUP BY 1, 2, adj.sign
          `);
        }

        if (hybrid.useTail) {
          const s = addParam(hybrid.splitInstant);
          const e = addParam(nextDayInstant);
          branches.push(`
            SELECT
              DATE_TRUNC('${unit}', t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
              CASE
                WHEN UPPER(t.transaction_type::text) = 'REFUND'
                  OR (t.transaction_type = 'TRANSFER' AND (t.fee_rate_snapshot->>'operation_type') = 'REVERSAL')
                  THEN 'PAYMENT_REVERSAL'
                ELSE UPPER(t.transaction_type::text)
              END AS effective_type,
              COALESCE(SUM(t.amount) FILTER (WHERE UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED')), 0)::numeric AS success_amount,
              COUNT(*)::bigint AS total_count,
              COUNT(*) FILTER (WHERE UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED'))::bigint AS success_count,
              COUNT(*) FILTER (WHERE UPPER(t.status::text) = 'PENDING')::bigint AS pending_count,
              COUNT(*) FILTER (WHERE UPPER(t.status::text) IN ('FAILED', 'CANCELLED', 'EXPIRED'))::bigint AS failed_count
            FROM public.transactions t
            WHERE t.created_at >= ${s} AND t.created_at < ${e}
            GROUP BY 1, 2
          `);
        }

        if (branches.length === 0) return [];

        const sql = buildOuterSelect(
          branches.join("\n          UNION ALL\n"),
          params,
          addParam,
        );
        const { rows } = await db.query(sql, params);
        return rows;
      },
      runDirect,
    );
  },

  /**
   * Tab 3 & Sheet 04 Excel: Đối tác Merchant.
   * Đọc trực tiếp Hybrid Rollup v1 (report_merchant_fee_hourly + report_merchant_tx_hourly, bỏ UPPER) + đuôi,
   * fallback bảng gốc khi thiếu bảng (42P01). Hỗ trợ limit = null để xuất toàn bộ Merchant trong kỳ cho Excel.
   */
  async getMerchantsReport(
    {
      startInstant,
      nextDayInstant,
      transactionType = "ALL",
      merchantId = null,
      search = null,
      sortBy = "revenue",
      limit = 20,
      offset = 0,
      includeTop10 = true,
    },
    { db = pool, rollupUntil } = {},
  ) {
    const effectiveCutoff =
      rollupUntil !== undefined ? rollupUntil : await this.getReportCutoff(db);

    const orderByMap = {
      revenue: "c.total_fee DESC, c.gross DESC, c.merchant_id ASC",
      gross: "c.gross DESC, c.total_fee DESC, c.merchant_id ASC",
      transactions: "c.tx_count DESC, c.total_fee DESC, c.merchant_id ASC",
    };
    const orderByClause = orderByMap[sortBy] || orderByMap.revenue;
    const typeFilter =
      transactionType && transactionType !== "ALL" ? transactionType : null;
    const isUnlimited = limit === null || limit === undefined;

    const buildUserConds = (addParam) => {
      const userConds = [`u.role = 'MERCHANT'`];
      if (merchantId) {
        userConds.push(`u.id = ${addParam(merchantId)}::uuid`);
      }
      if (search && search.trim()) {
        const idx = addParam(`%${search.trim()}%`);
        userConds.push(`(
          u.full_name ILIKE ${idx}
          OR u.phone LIKE ${idx}
          OR COALESCE(u.email, '') ILIKE ${idx}
          OR u.id::text ILIKE ${idx}
          OR ('MER-' || UPPER(RIGHT(REPLACE(u.id::text, '-', ''), 5))) ILIKE ${idx}
        )`);
      }
      return userConds;
    };

    const buildFinalJsonSelect = (addParam) => {
      const pagingClause = isUnlimited
        ? ""
        : `LIMIT ${addParam(limit)} OFFSET ${addParam(offset)}`;
      const top10Cte = includeTop10
        ? `,
        top10 AS (
          SELECT c.*
          FROM combined c
          ORDER BY ${orderByClause}
          LIMIT 10
        )`
        : "";
      const top10Json = includeTop10
        ? `COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY ${orderByClause}) FROM top10 c), '[]'::jsonb)`
        : `'[]'::jsonb`;

      return `
        totals AS (
          SELECT
            COUNT(*)::int AS total_merchants,
            COALESCE(SUM(payment_fee), 0)::bigint AS payment_fee,
            COALESCE(SUM(transfer_fee), 0)::bigint AS transfer_fee,
            COALESCE(SUM(total_fee), 0)::bigint AS total_fee,
            COALESCE(SUM(gross), 0)::bigint AS gross,
            COALESCE(SUM(tx_count), 0)::bigint AS tx_count
          FROM combined
        )${top10Cte},
        paged AS (
          SELECT c.*
          FROM combined c
          ORDER BY ${orderByClause}
          ${pagingClause}
        )
        SELECT jsonb_build_object(
          'totals', (SELECT to_jsonb(t) FROM totals t),
          'top10', ${top10Json},
          'rows', COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY ${orderByClause}) FROM paged c), '[]'::jsonb)
        ) AS data
      `;
    };

    const buildV1OrDirectQuery = (hybrid) => {
      const params = [];
      const addParam = makeParamAdder(params);
      const feeBranches = [];
      const txBranches = [];

      if (hybrid.useRollup) {
        const s = addParam(startInstant);
        const e = addParam(hybrid.splitInstant);
        const feeConds = [`bucket_hour >= ${s}`, `bucket_hour < ${e}`];
        const txConds = [`bucket_hour >= ${s}`, `bucket_hour < ${e}`];
        if (merchantId) {
          const m = addParam(merchantId);
          feeConds.push(`merchant_id = ${m}::uuid`);
          txConds.push(`merchant_id = ${m}::uuid`);
        }
        if (typeFilter) {
          const t = addParam(typeFilter);
          feeConds.push(`transaction_type = ${t}`);
          txConds.push(`transaction_type = ${t}`);
        } else {
          feeConds.push(`transaction_type IN ('PAYMENT', 'TRANSFER')`);
          txConds.push(`transaction_type IN ('PAYMENT', 'TRANSFER')`);
        }

        feeBranches.push(`
          SELECT
            merchant_id,
            COALESCE(SUM(fee_amount) FILTER (WHERE transaction_type = 'PAYMENT'), 0)::numeric AS payment_fee,
            COALESCE(SUM(fee_amount) FILTER (WHERE transaction_type = 'TRANSFER'), 0)::numeric AS transfer_fee
          FROM public.report_merchant_fee_hourly
          WHERE ${feeConds.join(" AND ")}
          GROUP BY merchant_id
        `);

        txBranches.push(`
          SELECT
            merchant_id,
            COALESCE(SUM(tx_amount), 0)::numeric AS gross,
            COALESCE(SUM(tx_count), 0)::bigint AS tx_count
          FROM public.report_merchant_tx_hourly
          WHERE ${txConds.join(" AND ")}
          GROUP BY merchant_id
        `);
      }

      if (hybrid.useTail) {
        const s = addParam(hybrid.splitInstant);
        const e = addParam(nextDayInstant);
        const feeConds = [
          `l.fee_type = 'QR_FEE'`,
          `UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED')`,
          `COALESCE(t.fee_rate_snapshot->>'operation_type', '') <> 'REVERSAL'`,
          `l.created_at >= ${s}`,
          `l.created_at < ${e}`,
        ];
        const txConds = [
          `UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED')`,
          `COALESCE(t.fee_rate_snapshot->>'operation_type', '') <> 'REVERSAL'`,
          `t.created_at >= ${s}`,
          `t.created_at < ${e}`,
        ];
        if (merchantId) {
          const m = addParam(merchantId);
          feeConds.push(`t.destination_user_id = ${m}::uuid`);
          txConds.push(`t.destination_user_id = ${m}::uuid`);
        }
        if (typeFilter) {
          const t = addParam(typeFilter);
          feeConds.push(`t.transaction_type = ${t}`);
          txConds.push(`t.transaction_type = ${t}`);
        } else {
          feeConds.push(`t.transaction_type IN ('PAYMENT', 'TRANSFER')`);
          txConds.push(`t.transaction_type IN ('PAYMENT', 'TRANSFER')`);
        }

        feeBranches.push(`
          SELECT
            u.id AS merchant_id,
            COALESCE(SUM(l.amount) FILTER (WHERE t.transaction_type = 'PAYMENT'), 0)::numeric AS payment_fee,
            COALESCE(SUM(l.amount) FILTER (WHERE t.transaction_type = 'TRANSFER'), 0)::numeric AS transfer_fee
          FROM public.fee_ledger_entries l
          JOIN public.transactions t ON t.id = l.transaction_id
          JOIN public.users u ON u.id = t.destination_user_id AND u.role = 'MERCHANT'
          WHERE ${feeConds.join(" AND ")}
          GROUP BY u.id
        `);

        txBranches.push(`
          SELECT
            u.id AS merchant_id,
            COALESCE(SUM(t.amount), 0)::numeric AS gross,
            COUNT(*)::bigint AS tx_count
          FROM public.transactions t
          JOIN public.users u ON u.id = t.destination_user_id AND u.role = 'MERCHANT'
          WHERE ${txConds.join(" AND ")}
          GROUP BY u.id
        `);
      }

      const userConds = buildUserConds(addParam);
      const finalSelect = buildFinalJsonSelect(addParam);

      const feeUnion =
        feeBranches.length > 0
          ? feeBranches.join("\n          UNION ALL\n")
          : `SELECT NULL::uuid AS merchant_id, 0::numeric AS payment_fee, 0::numeric AS transfer_fee WHERE false`;
      const txUnion =
        txBranches.length > 0
          ? txBranches.join("\n          UNION ALL\n")
          : `SELECT NULL::uuid AS merchant_id, 0::numeric AS gross, 0::bigint AS tx_count WHERE false`;

      const sql = `
        WITH fee_agg AS (
          SELECT
            merchant_id,
            COALESCE(SUM(payment_fee), 0)::bigint AS payment_fee,
            COALESCE(SUM(transfer_fee), 0)::bigint AS transfer_fee
          FROM (
            ${feeUnion}
          ) f
          GROUP BY merchant_id
        ),
        tx_agg AS (
          SELECT
            merchant_id,
            COALESCE(SUM(gross), 0)::bigint AS gross,
            COALESCE(SUM(tx_count), 0)::bigint AS tx_count
          FROM (
            ${txUnion}
          ) tx
          GROUP BY merchant_id
        ),
        combined AS (
          SELECT
            u.id AS merchant_id,
            COALESCE(NULLIF(TRIM(u.full_name), ''), 'Chưa cập nhật') AS merchant_name,
            COALESCE(u.phone, '') AS phone,
            COALESCE(f.payment_fee, 0)::bigint AS payment_fee,
            COALESCE(f.transfer_fee, 0)::bigint AS transfer_fee,
            (COALESCE(f.payment_fee, 0) + COALESCE(f.transfer_fee, 0))::bigint AS total_fee,
            COALESCE(t.gross, 0)::bigint AS gross,
            COALESCE(t.tx_count, 0)::bigint AS tx_count
          FROM (
            SELECT COALESCE(f.merchant_id, t.merchant_id) AS merchant_id
            FROM fee_agg f
            FULL OUTER JOIN tx_agg t ON f.merchant_id = t.merchant_id
          ) ids
          JOIN public.users u ON u.id = ids.merchant_id
          LEFT JOIN fee_agg f ON f.merchant_id = u.id
          LEFT JOIN tx_agg t ON t.merchant_id = u.id
          WHERE ${userConds.join(" AND ")}
        ),
        ${finalSelect}
      `;
      return { sql, params };
    };

    const empty = {
      totals: {
        total_merchants: 0,
        payment_fee: 0,
        transfer_fee: 0,
        total_fee: 0,
        gross: 0,
        tx_count: 0,
      },
      top10: [],
      rows: [],
    };

    const runDirect = async () => {
      try {
        const directHybrid = computeHybridWindow(startInstant, nextDayInstant, null);
        const { sql, params } = buildV1OrDirectQuery(directHybrid);
        const { rows } = await db.query(sql, params);
        return rows[0]?.data || empty;
      } catch (err) {
        if (isMissingRelationError(err)) {
          return empty;
        }
        throw err;
      }
    };

    return with42P01Fallback(
      effectiveCutoff,
      async (cutoff) => {
        const hybrid = computeHybridWindow(startInstant, nextDayInstant, cutoff);
        const { sql, params } = buildV1OrDirectQuery(hybrid);
        const { rows } = await db.query(sql, params);
        return rows[0]?.data || empty;
      },
      runDirect,
    );
  },

  /**
   * Tab 4 & Sheet 05 Excel: Cổng thanh toán theo chuỗi thời gian.
   * Đọc trực tiếp report_gateway_hourly (dùng index idx_report_gateway_hourly_merchant_bucket khi lọc đơn Merchant) + đuôi,
   * fallback payment_requests trực tiếp khi thiếu bảng rollup (42P01).
   */
  async getGatewayByBucket(
    { startInstant, nextDayInstant, groupBy, merchantId = null },
    { db = pool, rollupUntil } = {},
  ) {
    const unit = assertPgTruncUnit(groupBy);
    const effectiveCutoff =
      rollupUntil !== undefined ? rollupUntil : await this.getReportCutoff(db);

    const runDirect = async () => {
      try {
        const params = [];
        const addParam = makeParamAdder(params);
        const s = addParam(startInstant);
        const e = addParam(nextDayInstant);
        const conds = [
          `pr.order_id IS NOT NULL`,
          `pr.created_at >= ${s}`,
          `pr.created_at < ${e}`,
        ];
        if (merchantId) {
          conds.push(`u.id = ${addParam(merchantId)}::uuid`);
        }
        const { rows } = await db.query(
          `
          SELECT
            TO_CHAR(DATE_TRUNC('${unit}', pr.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD') AS bucket_key,
            COUNT(*)::bigint AS total,
            COUNT(*) FILTER (WHERE pr.status IN ('SUCCESS', 'PAID'))::bigint AS success,
            COUNT(*) FILTER (WHERE pr.status = 'PENDING')::bigint AS pending,
            COUNT(*) FILTER (WHERE pr.status = 'EXPIRED')::bigint AS expired,
            COUNT(*) FILTER (WHERE pr.status = 'FAILED')::bigint AS failed,
            COUNT(*) FILTER (WHERE pr.status = 'CANCELLED')::bigint AS cancelled
          FROM public.payment_requests pr
          JOIN public.users u ON u.id = pr.destination_user_id AND u.role = 'MERCHANT'
          WHERE ${conds.join(" AND ")}
          GROUP BY 1
          ORDER BY 1 ASC
          `,
          params,
        );
        return rows;
      } catch (err) {
        if (isMissingRelationError(err)) {
          return [];
        }
        throw err;
      }
    };

    return with42P01Fallback(
      effectiveCutoff,
      async (cutoff) => {
        const hybrid = computeHybridWindow(startInstant, nextDayInstant, cutoff);
        const params = [];
        const addParam = makeParamAdder(params);
        const branches = [];

        if (hybrid.useRollup) {
          const s = addParam(startInstant);
          const e = addParam(hybrid.splitInstant);
          const conds = [
            `has_order_id = true`,
            `bucket_hour >= ${s}`,
            `bucket_hour < ${e}`,
          ];
          if (merchantId) {
            conds.push(`merchant_id = ${addParam(merchantId)}::uuid`);
          }
          branches.push(`
            SELECT
              DATE_TRUNC('${unit}', bucket_hour AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
              COALESCE(SUM(total_requests), 0)::bigint AS total,
              COALESCE(SUM(success_count), 0)::bigint AS success,
              COALESCE(SUM(pending_count), 0)::bigint AS pending,
              COALESCE(SUM(expired_count), 0)::bigint AS expired,
              COALESCE(SUM(failed_count), 0)::bigint AS failed,
              COALESCE(SUM(cancelled_count), 0)::bigint AS cancelled
            FROM public.report_gateway_hourly
            WHERE ${conds.join(" AND ")}
            GROUP BY 1
          `);
        }

        if (hybrid.useTail) {
          const s = addParam(hybrid.splitInstant);
          const e = addParam(nextDayInstant);
          const conds = [
            `pr.order_id IS NOT NULL`,
            `pr.created_at >= ${s}`,
            `pr.created_at < ${e}`,
          ];
          if (merchantId) {
            conds.push(`u.id = ${addParam(merchantId)}::uuid`);
          }
          branches.push(`
            SELECT
              DATE_TRUNC('${unit}', pr.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
              COUNT(*)::bigint AS total,
              COUNT(*) FILTER (WHERE pr.status IN ('SUCCESS', 'PAID'))::bigint AS success,
              COUNT(*) FILTER (WHERE pr.status = 'PENDING')::bigint AS pending,
              COUNT(*) FILTER (WHERE pr.status = 'EXPIRED')::bigint AS expired,
              COUNT(*) FILTER (WHERE pr.status = 'FAILED')::bigint AS failed,
              COUNT(*) FILTER (WHERE pr.status = 'CANCELLED')::bigint AS cancelled
            FROM public.payment_requests pr
            JOIN public.users u ON u.id = pr.destination_user_id AND u.role = 'MERCHANT'
            WHERE ${conds.join(" AND ")}
            GROUP BY 1
          `);
        }

        if (branches.length === 0) return [];

        const { rows } = await db.query(
          `
          SELECT
            TO_CHAR(bucket_ts, 'YYYY-MM-DD') AS bucket_key,
            COALESCE(SUM(total), 0)::bigint AS total,
            COALESCE(SUM(success), 0)::bigint AS success,
            COALESCE(SUM(pending), 0)::bigint AS pending,
            COALESCE(SUM(expired), 0)::bigint AS expired,
            COALESCE(SUM(failed), 0)::bigint AS failed,
            COALESCE(SUM(cancelled), 0)::bigint AS cancelled
          FROM (
            ${branches.join("\n            UNION ALL\n")}
          ) combined
          GROUP BY bucket_ts
          ORDER BY bucket_ts ASC
          `,
          params,
        );
        return rows;
      },
      runDirect,
    );
  },

  /**
   * Tab 5 & Sheet 06 Excel: Tăng trưởng tài khoản mới (gộp 1 lượt quét duy nhất cho cả kỳ hiện tại và kỳ liền trước).
   */
  async getNewAccountsGrowth(
    { startDate, nextDayDate, prevStartDate, groupBy, role = "ALL" },
    { db = pool } = {},
  ) {
    const unit = assertPgTruncUnit(groupBy);
    const startWall = `${startDate} 00:00:00`;
    const nextWall = `${nextDayDate} 00:00:00`;
    const prevStartWall = `${prevStartDate} 00:00:00`;

    const params = [startWall, nextWall, prevStartWall];
    let roleClause = `role IN ('USER', 'MERCHANT')`;
    if (role === "USER" || role === "MERCHANT") {
      params.push(role);
      roleClause = `role = $4`;
    }

    const { rows } = await db.query(
      `
      SELECT
        CASE
          WHEN created_at < $1::timestamp THEN '${PREV_BUCKET_KEY}'
          ELSE TO_CHAR(DATE_TRUNC('${unit}', created_at), 'YYYY-MM-DD')
        END AS bucket_key,
        COUNT(*) FILTER (WHERE role = 'USER')::bigint AS new_users,
        COUNT(*) FILTER (WHERE role = 'MERCHANT')::bigint AS new_merchants
      FROM public.users
      WHERE ${roleClause}
        AND created_at >= $3::timestamp
        AND created_at < $2::timestamp
      GROUP BY 1
      ORDER BY 1 ASC
      `,
      params,
    );

    const buckets = [];
    const previous = { new_users: 0, new_merchants: 0 };
    for (const r of rows || []) {
      if (String(r.bucket_key) === PREV_BUCKET_KEY) {
        previous.new_users += Number(r.new_users || 0);
        previous.new_merchants += Number(r.new_merchants || 0);
      } else {
        buckets.push(r);
      }
    }

    return { buckets, previous };
  },

  /**
   * Tab 5 & Sheet 06 Excel: Giao dịch thành công (gộp 1 lượt quét duy nhất cho cả kỳ hiện tại và kỳ liền trước).
   */
  async getTxActivityGrowth(
    { startInstant, nextDayInstant, prevStartInstant, groupBy },
    { db = pool, dashRollupUntil } = {},
  ) {
    const unit = assertPgTruncUnit(groupBy);
    const effectiveCutoff =
      dashRollupUntil !== undefined
        ? dashRollupUntil
        : await this.getDashboardCutoff(db);

    const splitBucketsAndPrev = (rows) => {
      const buckets = [];
      const previous = { tx_success_count: 0, tx_success_gross: 0 };
      for (const r of rows || []) {
        if (String(r.bucket_key) === PREV_BUCKET_KEY) {
          previous.tx_success_count += Number(r.tx_success_count || 0);
          previous.tx_success_gross += Number(r.tx_success_gross || 0);
        } else {
          buckets.push(r);
        }
      }
      return { buckets, previous };
    };

    const runDirect = async () => {
      const { rows } = await db.query(
        `
        SELECT
          CASE
            WHEN created_at < $1 THEN '${PREV_BUCKET_KEY}'
            ELSE TO_CHAR(DATE_TRUNC('${unit}', created_at AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD')
          END AS bucket_key,
          COUNT(*)::bigint AS tx_success_count,
          COALESCE(SUM(amount), 0)::bigint AS tx_success_gross
        FROM public.transactions
        WHERE UPPER(status::text) IN ('SUCCESS', 'COMPLETED')
          AND created_at >= $3
          AND created_at < $2
        GROUP BY 1
        ORDER BY 1 ASC
        `,
        [startInstant, nextDayInstant, prevStartInstant],
      );
      return splitBucketsAndPrev(rows);
    };

    return with42P01Fallback(
      effectiveCutoff,
      async (cutoff) => {
        const combinedHybrid = computeHybridWindow(
          prevStartInstant,
          nextDayInstant,
          cutoff,
        );

        const params = [];
        const addParam = makeParamAdder(params);
        const currStartParam = addParam(startInstant);
        const branches = [];

        if (combinedHybrid.useRollup) {
          const s = addParam(prevStartInstant);
          const e = addParam(combinedHybrid.splitInstant);
          branches.push(`
            SELECT
              CASE
                WHEN bucket_hour < ${currStartParam} THEN '${PREV_BUCKET_KEY}'
                ELSE TO_CHAR(DATE_TRUNC('${unit}', bucket_hour AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD')
              END AS bucket_key,
              COALESCE(SUM(tx_count), 0)::bigint AS tx_success_count,
              COALESCE(SUM(total_amount), 0)::numeric AS tx_success_gross
            FROM public.dashboard_tx_hourly
            WHERE UPPER(status) IN ('SUCCESS', 'COMPLETED')
              AND bucket_hour >= ${s}
              AND bucket_hour < ${e}
            GROUP BY 1
          `);
        }

        if (combinedHybrid.useTail) {
          const s = addParam(combinedHybrid.splitInstant);
          const e = addParam(nextDayInstant);
          branches.push(`
            SELECT
              CASE
                WHEN created_at < ${currStartParam} THEN '${PREV_BUCKET_KEY}'
                ELSE TO_CHAR(DATE_TRUNC('${unit}', created_at AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD')
              END AS bucket_key,
              COUNT(*)::bigint AS tx_success_count,
              COALESCE(SUM(amount), 0)::numeric AS tx_success_gross
            FROM public.transactions
            WHERE UPPER(status::text) IN ('SUCCESS', 'COMPLETED')
              AND created_at >= ${s}
              AND created_at < ${e}
            GROUP BY 1
          `);
        }

        if (branches.length === 0) {
          return {
            buckets: [],
            previous: { tx_success_count: 0, tx_success_gross: 0 },
          };
        }

        const { rows } = await db.query(
          `
          SELECT
            bucket_key,
            COALESCE(SUM(tx_success_count), 0)::bigint AS tx_success_count,
            COALESCE(SUM(tx_success_gross), 0)::bigint AS tx_success_gross
          FROM (
            ${branches.join("\n            UNION ALL\n")}
          ) combined
          GROUP BY bucket_key
          ORDER BY bucket_key ASC
          `,
          params,
        );
        return splitBucketsAndPrev(rows);
      },
      runDirect,
    );
  },

  /**
   * Snapshot số dư & thanh khoản tức thời toàn hệ thống từ bảng users
   * (không phụ thuộc khoảng ngày lọc hay bộ lọc loại giao dịch).
   */
  async getSystemLiquiditySnapshot({ db = pool, snapshotAt = null } = {}) {
    const feeWalletId = resolveOptionalUuidEnv("SYSTEM_FEE_WALLET_ID");
    const postpaidWalletId = resolveOptionalUuidEnv("SYSTEM_POSTPAID_WALLET_ID");

    const { rows } = await db.query(
      `
      SELECT
        NOW() AS snapshot_at,
        COUNT(*) FILTER (WHERE role = 'USER')::int AS user_wallet_count,
        COALESCE(SUM(balance) FILTER (WHERE role = 'USER'), 0)::bigint AS user_balance,
        COUNT(*) FILTER (WHERE role = 'MERCHANT')::int AS merchant_wallet_count,
        COALESCE(SUM(balance) FILTER (WHERE role = 'MERCHANT'), 0)::bigint AS merchant_balance,
        COUNT(*) FILTER (
          WHERE role = 'SYSTEM'
            AND (id = $1::uuid OR full_name = 'SYSTEM_FEE_WALLET')
        )::int AS system_fee_wallet_count,
        COALESCE(SUM(balance) FILTER (
          WHERE role = 'SYSTEM'
            AND (id = $1::uuid OR full_name = 'SYSTEM_FEE_WALLET')
        ), 0)::bigint AS system_fee_balance,
        COUNT(*) FILTER (
          WHERE role = 'SYSTEM'
            AND (id = $2::uuid OR full_name = 'SYSTEM_POSTPAID_WALLET')
            AND NOT (id = $1::uuid OR full_name = 'SYSTEM_FEE_WALLET')
        )::int AS system_postpaid_wallet_count,
        COALESCE(SUM(balance) FILTER (
          WHERE role = 'SYSTEM'
            AND (id = $2::uuid OR full_name = 'SYSTEM_POSTPAID_WALLET')
            AND NOT (id = $1::uuid OR full_name = 'SYSTEM_FEE_WALLET')
        ), 0)::bigint AS system_postpaid_balance,
        COUNT(*) FILTER (
          WHERE role = 'SYSTEM'
            AND NOT (id = $1::uuid OR full_name = 'SYSTEM_FEE_WALLET')
            AND NOT (id = $2::uuid OR full_name = 'SYSTEM_POSTPAID_WALLET')
        )::int AS system_other_wallet_count,
        COALESCE(SUM(balance) FILTER (
          WHERE role = 'SYSTEM'
            AND NOT (id = $1::uuid OR full_name = 'SYSTEM_FEE_WALLET')
            AND NOT (id = $2::uuid OR full_name = 'SYSTEM_POSTPAID_WALLET')
        ), 0)::bigint AS system_other_balance,
        COALESCE(SUM(balance), 0)::bigint AS total_system_balance
      FROM public.users
      `,
      [feeWalletId, postpaidWalletId],
    );

    const row = rows[0] || {};
    const userWalletCount = Number(row.user_wallet_count || 0);
    const userBalance = Number(row.user_balance || 0);
    const merchantWalletCount = Number(row.merchant_wallet_count || 0);
    const merchantBalance = Number(row.merchant_balance || 0);
    const customerWalletCount = userWalletCount + merchantWalletCount;
    const customerFloatBalance = userBalance + merchantBalance;

    const systemFeeWalletCount = Number(row.system_fee_wallet_count || 0);
    const systemFeeBalance = Number(row.system_fee_balance || 0);
    const systemPostpaidWalletCount = Number(row.system_postpaid_wallet_count || 0);
    const systemPostpaidBalance = Number(row.system_postpaid_balance || 0);
    const systemOtherWalletCount = Number(row.system_other_wallet_count || 0);
    const systemOtherBalance = Number(row.system_other_balance || 0);
    const systemWalletCount =
      systemFeeWalletCount + systemPostpaidWalletCount + systemOtherWalletCount;
    const systemTotalBalance =
      systemFeeBalance + systemPostpaidBalance + systemOtherBalance;

    const totalSystemBalance =
      row.total_system_balance !== undefined && row.total_system_balance !== null
        ? Number(row.total_system_balance)
        : customerFloatBalance + systemTotalBalance;
    const otherBalance =
      totalSystemBalance - (customerFloatBalance + systemTotalBalance);
    const totalWalletCount = customerWalletCount + systemWalletCount;

    const resolvedSnapshotAt =
      snapshotAt ||
      (row.snapshot_at
        ? new Date(row.snapshot_at).toISOString()
        : new Date().toISOString());

    return {
      snapshot_at: resolvedSnapshotAt,
      user_wallet_count: userWalletCount,
      user_balance: userBalance,
      merchant_wallet_count: merchantWalletCount,
      merchant_balance: merchantBalance,
      customer_wallet_count: customerWalletCount,
      customer_float_balance: customerFloatBalance,
      system_fee_wallet_count: systemFeeWalletCount,
      system_fee_balance: systemFeeBalance,
      system_postpaid_wallet_count: systemPostpaidWalletCount,
      system_postpaid_balance: systemPostpaidBalance,
      system_other_wallet_count: systemOtherWalletCount,
      system_other_balance: systemOtherBalance,
      system_wallet_count: systemWalletCount,
      system_total_balance: systemTotalBalance,
      other_balance: otherBalance,
      total_wallet_count: totalWalletCount,
      total_system_balance: totalSystemBalance,
    };
  },
};

module.exports = adminReportsRepository;
