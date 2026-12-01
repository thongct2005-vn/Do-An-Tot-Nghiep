// transaction.repository.js: Truy vấn giao dịch, lịch sử, xuất Excel và thống kê doanh thu cho Merchant Production.
const pool = require("../../../../config/database");
const {
  buildEffectiveTransactionTypeSql,
  buildEffectiveTransactionTypeFilterSql,
} = require("../../../../utils/payment/historyFilters");
const transactionRepository = require("../../../transaction/transaction.repository");
const {
  POSTPAID_PAYER_JOIN,
  FUNDING_SOURCE_SELECT,
  buildMerchantExtraFilters,
  buildMerchantHistoryBranchFilters,
} = require("./transaction.queries");

const merchantTransactionRepository = {
  async checkIdempotencyKey(idempotencyKey) {
    const result = await pool.query(
      `SELECT status, response_body, request_hash, response_status_code
         FROM idempotency_keys
        WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    return result.rows[0];
  },

  async createIdempotencyKey(params) {
    return transactionRepository.createIdempotencyKey(params);
  },

  async updateIdempotencyKey(params) {
    return transactionRepository.updateIdempotencyKey(params);
  },

  async executeTransfer(client, params) {
    return transactionRepository.executeTransfer(client, params);
  },

  async _executeBankTransaction(params) {
    return transactionRepository._executeBankTransaction(params);
  },

  async topupMoney({
    sourceUserId,
    amount,
    fee = 0,
    idempotencyKey,
    transactionType = "TOPUP",
    status = "SUCCESS",
    linkedBankAccountId = null,
  }) {
    return merchantTransactionRepository._executeBankTransaction({
      isTopup: true,
      sourceUserId,
      amount,
      fee,
      idempotencyKey,
      transactionType,
      status,
      linkedBankAccountId,
    });
  },

  async withdrawMoney({
    sourceUserId,
    amount,
    fee = 0,
    idempotencyKey,
    transactionType = "WITHDRAW",
    status = "SUCCESS",
    linkedBankAccountId = null,
  }) {
    return merchantTransactionRepository._executeBankTransaction({
      isTopup: false,
      sourceUserId,
      amount,
      fee,
      idempotencyKey,
      transactionType,
      status,
      linkedBankAccountId,
    });
  },

  async transferMoney(params) {
    return transactionRepository.transferMoney(params);
  },

  async getTransferHistory(
    userId,
    {
      cursorId = null,
      cursorAmount = null,
      limit,
      keyword = null,
      type = null,
      direction = null,
      startDate = null,
      endDate = null,
      sort = "DESC",
      sortBy = "time",
      productId = null,
      status = null,
      minAmount = null,
      maxAmount = null,
      fundingSource = null,
    } = {},
  ) {
    // Ép kiểu số và chặn giá trị không hợp lệ để `pageLimit + 1` không thành NaN.
    const pageLimit = Math.max(1, Number(limit) || 20);
    const validCursorId =
      cursorId && String(cursorId).trim() !== "" ? String(cursorId).trim() : null;
    const hasCursor = Boolean(validCursorId);
    const hasKeyword = Boolean(keyword && keyword.trim());
    const normalizedProductId =
      productId && String(productId).trim() ? String(productId).trim() : null;
    const hasProductId = Boolean(normalizedProductId);
    const isAsc = String(sort).toUpperCase() === "ASC";
    const dirWord = isAsc ? "ASC" : "DESC";
    const isAmountSort = sortBy === "amount";
    const isIdSort = sortBy === "id";

    const safeKeyword = hasKeyword
      ? keyword.trim().replace(/[\\%_]/g, "\\$&")
      : null;

    const branchFilters = buildMerchantHistoryBranchFilters({
      startDate,
      endDate,
      type,
      direction,
      status,
      minAmount,
      maxAmount,
      fundingSource,
      startIndex: 2,
    });
    const baseBranchParams = [userId, ...branchFilters.values];

    // ---- Params cho query danh sách ----
    const params = [...baseBranchParams];
    const addParam = (val) => {
      params.push(val);
      return `$${params.length}`;
    };

    // Lấy dư 1 dòng (limit + 1) để biết còn trang sau hay không.
    const pLimit = addParam(pageLimit + 1);
    const pCursorId = hasCursor ? addParam(validCursorId) : null;
    const pCursorAmt =
      hasCursor && isAmountSort ? addParam(Number(cursorAmount || 0)) : null;
    const pKeyword = hasKeyword ? addParam(safeKeyword) : null;
    const pProductId = hasProductId ? addParam(normalizedProductId) : null;

    // ---- Params cho query đếm (không có limit/cursor) ----
    const countParams = [...baseBranchParams];
    const addCountParam = (val) => {
      countParams.push(val);
      return `$${countParams.length}`;
    };
    const cKeyword = hasKeyword ? addCountParam(safeKeyword) : null;
    const cProductId = hasProductId ? addCountParam(normalizedProductId) : null;

    let cursorRefCte = "";
    let branchCursorClause = "";
    if (hasCursor) {
      if (!isAmountSort && !isIdSort) {
        cursorRefCte = `cursor_ref AS (
        SELECT c.created_at
          FROM transactions c
         WHERE c.id = ${pCursorId}::varchar
         LIMIT 1
      ),
      `;
        branchCursorClause = `AND (t.created_at, t.id) ${isAsc ? ">" : "<"} ((SELECT created_at FROM cursor_ref), ${pCursorId}::varchar)`;
      } else if (isAmountSort) {
        branchCursorClause = isAsc
          ? `AND (t.amount > ${pCursorAmt}::bigint OR (t.amount = ${pCursorAmt}::bigint AND (LENGTH(t.id), t.id) < (LENGTH(${pCursorId}::text), ${pCursorId}::text)))`
          : `AND (t.amount < ${pCursorAmt}::bigint OR (t.amount = ${pCursorAmt}::bigint AND (LENGTH(t.id), t.id) < (LENGTH(${pCursorId}::text), ${pCursorId}::text)))`;
      } else {
        branchCursorClause = isAsc
          ? `AND (LENGTH(t.id), t.id) > (LENGTH(${pCursorId}::text), ${pCursorId}::text)`
          : `AND (LENGTH(t.id), t.id) < (LENGTH(${pCursorId}::text), ${pCursorId}::text)`;
      }
    }

    // Thứ tự sắp xếp; prefix là "t." (bảng gốc) hoặc "" (CTE).
    const buildOrderBy = (p) =>
      isAmountSort
        ? `${p}amount ${dirWord}, LENGTH(${p}id) DESC, ${p}id DESC`
        : isIdSort
          ? `LENGTH(${p}id) ${dirWord}, ${p}id ${dirWord}`
          : `${p}created_at ${dirWord}, ${p}id ${dirWord}`;

    // Cột cần mang ra khỏi nhánh để ORDER BY/LIMIT ở tầng page_tx.
    const branchSelectCols = isAmountSort
      ? "t.id, t.amount"
      : isIdSort
        ? "t.id"
        : "t.id, t.created_at";

    // JOIN + điều kiện keyword/product được đẩy vào từng nhánh,
    // nhờ đó LIMIT có thể áp dụng ngay trong nhánh (sau khi lọc).
    const buildSearchParts = (kwPh, pidPh) => {
      const joins = [];
      const conds = [];
      if (kwPh) {
        joins.push(
          POSTPAID_PAYER_JOIN,
          "LEFT JOIN users su ON t.source_user_id = su.id",
          "LEFT JOIN users du ON t.destination_user_id = du.id",
          "LEFT JOIN linked_bank_accounts lba ON t.linked_bank_account_id = lba.id",
          "LEFT JOIN banks b ON lba.bank_id = b.id",
          "LEFT JOIN payment_requests pr ON pr.transaction_id = t.id",
        );
        conds.push(`(
          (t.source_user_id = $1 AND du.full_name ILIKE '%' || ${kwPh} || '%')
          OR (t.destination_user_id = $1 AND COALESCE(pp.full_name, su.full_name) ILIKE '%' || ${kwPh} || '%')
          OR t.id ILIKE '%' || ${kwPh} || '%'
          OR t.description ILIKE '%' || ${kwPh} || '%'
          OR b.name ILIKE '%' || ${kwPh} || '%'
          OR pr.order_id ILIKE '%' || ${kwPh} || '%'
        )`);
      } else if (pidPh) {
        joins.push("LEFT JOIN payment_requests pr ON pr.transaction_id = t.id");
      }
      if (pidPh) {
        conds.push(`EXISTS (
          SELECT 1
            FROM payment_request_items pri
           WHERE pri.payment_request_id = pr.id
             AND pri.product_id = ${pidPh}::text
        )`);
      }
      return {
        joinsSql: joins.join("\n           "),
        whereSql: conds.map((c) => `AND ${c}`).join("\n             "),
      };
    };

    const buildBranch = ({ selectCols, side, search, cursorSql, limitPh }) => {
      const sideWhere =
        side === "source"
          ? "t.source_user_id = $1"
          : "t.destination_user_id = $1\n             AND t.status <> 'FAILED'";
      return `(
          SELECT ${selectCols}
            FROM transactions t
            ${search.joinsSql}
           WHERE ${sideWhere}
             ${branchFilters.sql}
             ${cursorSql}
             ${search.whereSql}
           ${limitPh ? `ORDER BY ${buildOrderBy("t.")}\n           LIMIT ${limitPh}` : ""}
        )`;
    };

    const listSearch = buildSearchParts(pKeyword, pProductId);
    const unionBranchesSql = `
        ${buildBranch({ selectCols: branchSelectCols, side: "source", search: listSearch, cursorSql: branchCursorClause, limitPh: pLimit })}
        UNION
        ${buildBranch({ selectCols: branchSelectCols, side: "dest", search: listSearch, cursorSql: branchCursorClause, limitPh: pLimit })}`;

    const cteSql = `WITH ${cursorRefCte}candidate_tx AS (${unionBranchesSql}
      ),
      page_tx AS (
        SELECT *
          FROM candidate_tx
         ORDER BY ${buildOrderBy("")}
         LIMIT ${pLimit}
      )`;

    const listSql = `
      ${cteSql}
      SELECT
        t.id,
        ${buildEffectiveTransactionTypeSql("t")} AS transaction_type,
        CASE WHEN pp.user_id IS NOT NULL THEN pp.user_id ELSE t.source_user_id END AS source_user_id,
        COALESCE(
          pp.full_name,
          CASE
            WHEN su.full_name = 'SYSTEM_POSTPAID_WALLET' THEN 'Ví trả sau'
            WHEN su.role = 'SYSTEM' THEN 'Hệ thống'
            ELSE su.full_name
          END
        ) AS source_display_name,
        CASE
          WHEN pp.phone IS NOT NULL AND LENGTH(pp.phone) >= 3
          THEN '*********' || RIGHT(pp.phone, 3)
          WHEN pp.phone IS NOT NULL THEN pp.phone
          WHEN su.role = 'SYSTEM' THEN NULL
          WHEN su.phone IS NOT NULL AND LENGTH(su.phone) >= 3
          THEN '*********' || RIGHT(su.phone, 3)
          ELSE su.phone
        END AS source_display_phone,
        
        t.destination_user_id,
        CASE
          WHEN du.full_name = 'SYSTEM_POSTPAID_WALLET' THEN 'Ví trả sau'
          WHEN du.role = 'SYSTEM' THEN 'Hệ thống'
          ELSE du.full_name
        END AS destination_display_name,
        CASE
          WHEN du.role = 'SYSTEM' THEN NULL
          WHEN du.phone IS NOT NULL AND LENGTH(du.phone) >= 3
          THEN '*********' || RIGHT(du.phone, 3)
          ELSE du.phone
        END AS destination_display_phone,

        t.amount,
        t.user_fee AS fee,
        CASE WHEN t.destination_user_id = $1 THEN t.merchant_fee ELSE 0 END AS merchant_fee,
        t.fee_rate_snapshot,
        CASE WHEN t.destination_user_id = $1 THEN (t.amount - COALESCE(t.merchant_fee, 0)) ELSE t.amount END AS net_amount,
        t.description,
        t.status,
        t.created_at,
        b.name AS bank_name,
        pr.order_id AS order_id,
        ${FUNDING_SOURCE_SELECT},
        CASE
          WHEN t.transaction_type = 'TOPUP' THEN 'IN'
          WHEN t.source_user_id = $1 THEN 'OUT'
          ELSE 'IN'
        END AS direction,
        CASE WHEN t.source_user_id = $1 THEN t.source_balance_before ELSE t.dest_balance_before END AS balance_before,
        CASE WHEN t.source_user_id = $1 THEN t.source_balance_after ELSE t.dest_balance_after END AS balance_after
      FROM page_tx pt
      JOIN transactions t ON t.id = pt.id
      ${POSTPAID_PAYER_JOIN}
      LEFT JOIN users su ON t.source_user_id = su.id
      LEFT JOIN users du ON t.destination_user_id = du.id
      LEFT JOIN linked_bank_accounts lba ON t.linked_bank_account_id = lba.id
      LEFT JOIN banks b ON lba.bank_id = b.id
      LEFT JOIN payment_requests pr ON pr.transaction_id = t.id
      ORDER BY ${buildOrderBy("t.")}
      `;

    // Đếm tổng chỉ cần ở trang đầu (không cursor); dùng cùng bộ lọc, không limit.
    let countSql = null;
    if (!hasCursor) {
      const countSearch = buildSearchParts(cKeyword, cProductId);
      countSql = `
      SELECT COUNT(*)::int AS total_count
        FROM (
          ${buildBranch({ selectCols: "t.id", side: "source", search: countSearch, cursorSql: "", limitPh: null })}
          UNION
          ${buildBranch({ selectCols: "t.id", side: "dest", search: countSearch, cursorSql: "", limitPh: null })}
        ) matched_tx
      `;
    }

    const [result, countResult] = await Promise.all([
      pool.query(listSql, params),
      countSql ? pool.query(countSql, countParams) : Promise.resolve(null),
    ]);

    const rawRows = result.rows;
    // Query lấy limit + 1 dòng: dư 1 dòng nghĩa là còn trang sau.
    const hasMore = rawRows.length > pageLimit;
    const rows = hasMore ? rawRows.slice(0, pageLimit) : rawRows;
    const lastRow = hasMore ? rows[rows.length - 1] : null;

    const totalCount = !hasCursor
      ? Number(countResult?.rows[0]?.total_count ?? rows.length)
      : null;

    const nextCursor = lastRow
      ? isAmountSort
        ? `${lastRow.amount}:${lastRow.id}`
        : lastRow.id
      : null;

    return {
      transaction_list: rows,
      next_cursor: nextCursor,
      ...(!hasCursor ? { total_count: totalCount } : {}),
    };
  },

  /**
   * Lấy toàn bộ giao dịch của merchant trong khoảng ngày (giờ VN) để xuất Excel, cũ -> mới.
   * Không phân trang; service truyền limit = MAX_ROWS + 1 để biết có vượt giới hạn hay không.
   */
  async exportHistory(
    userId,
    {
      keyword = null,
      type = null,
      direction = null,
      startDate,
      endDate,
      productId = null,
      status = null,
      minAmount = null,
      maxAmount = null,
      fundingSource = null,
      limit = null,
    },
  ) {
    const hasKeyword = Boolean(keyword && keyword.trim());
    const hasType = Boolean(type);
    const hasProductId = Boolean(productId);
    const safeKeyword = hasKeyword
      ? keyword.trim().replace(/[\\%_]/g, "\\$&")
      : null;

    const baseExportParams = [
      userId,
      hasKeyword,
      safeKeyword,
      startDate,
      endDate,
      hasType,
      type,
      limit,
      hasProductId,
      productId,
    ];
    const extraFilters = buildMerchantExtraFilters({
      direction,
      status,
      minAmount,
      maxAmount,
      fundingSource,
      startIndex: baseExportParams.length + 1,
    });

    const result = await pool.query(
      `
      SELECT
        t.id,
        ${buildEffectiveTransactionTypeSql("t")} AS transaction_type,
        CASE WHEN pp.user_id IS NOT NULL THEN pp.user_id ELSE t.source_user_id END AS source_user_id,
        COALESCE(
          pp.full_name,
          CASE
            WHEN su.full_name = 'SYSTEM_POSTPAID_WALLET' THEN 'Ví trả sau'
            WHEN su.role = 'SYSTEM' THEN 'Hệ thống'
            ELSE su.full_name
          END
        ) AS source_display_name,
        CASE
          WHEN pp.phone IS NOT NULL AND LENGTH(pp.phone) >= 3
          THEN '*********' || RIGHT(pp.phone, 3)
          WHEN pp.phone IS NOT NULL THEN pp.phone
          WHEN su.role = 'SYSTEM' THEN NULL
          WHEN su.phone IS NOT NULL AND LENGTH(su.phone) >= 3
          THEN '*********' || RIGHT(su.phone, 3)
          ELSE su.phone
        END AS source_display_phone,
        t.destination_user_id,
        CASE
          WHEN du.full_name = 'SYSTEM_POSTPAID_WALLET' THEN 'Ví trả sau'
          WHEN du.role = 'SYSTEM' THEN 'Hệ thống'
          ELSE du.full_name
        END AS destination_display_name,
        CASE
          WHEN du.role = 'SYSTEM' THEN NULL
          WHEN du.phone IS NOT NULL AND LENGTH(du.phone) >= 3
          THEN '*********' || RIGHT(du.phone, 3)
          ELSE du.phone
        END AS destination_display_phone,
        t.amount,
        t.user_fee AS fee,
        CASE WHEN t.destination_user_id = $1 THEN t.merchant_fee ELSE 0 END AS merchant_fee,
        t.fee_rate_snapshot,
        CASE WHEN t.destination_user_id = $1 THEN (t.amount - COALESCE(t.merchant_fee, 0)) ELSE t.amount END AS net_amount,
        t.description,
        t.status,
        t.created_at,
        b.name AS bank_name,
        pr.order_id AS order_id,
        ${FUNDING_SOURCE_SELECT},
        CASE
          WHEN t.transaction_type = 'TOPUP' THEN 'IN'
          WHEN t.source_user_id = $1 THEN 'OUT'
          ELSE 'IN'
        END AS direction,
        CASE WHEN t.source_user_id = $1 THEN t.source_balance_before ELSE t.dest_balance_before END AS balance_before,
        CASE WHEN t.source_user_id = $1 THEN t.source_balance_after ELSE t.dest_balance_after END AS balance_after
      FROM transactions t
      ${POSTPAID_PAYER_JOIN}
      LEFT JOIN users su ON t.source_user_id = su.id
      LEFT JOIN users du ON t.destination_user_id = du.id
      LEFT JOIN linked_bank_accounts lba ON t.linked_bank_account_id = lba.id
      LEFT JOIN banks b ON lba.bank_id = b.id
      LEFT JOIN payment_requests pr ON pr.transaction_id = t.id
      WHERE (t.source_user_id = $1 OR (t.destination_user_id = $1 AND t.status <> 'FAILED'))
        AND (
          $2::boolean = false
          OR (
            (t.source_user_id = $1 AND du.full_name ILIKE '%' || $3::text || '%')
            OR (t.destination_user_id = $1 AND COALESCE(pp.full_name, su.full_name) ILIKE '%' || $3::text || '%')
            OR t.id ILIKE '%' || $3::text || '%'
            OR t.description ILIKE '%' || $3::text || '%'
            OR b.name ILIKE '%' || $3::text || '%'
            OR pr.order_id ILIKE '%' || $3::text || '%'
          )
        )
        AND (
          $4::text IS NULL
          OR t.created_at >= (($4::text)::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'
        )
        AND (
          $5::text IS NULL
          OR t.created_at < ((($5::text)::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        )
        AND ${buildEffectiveTransactionTypeFilterSql("$6", "$7", "t")}
        AND (
          $9::boolean = false
          OR EXISTS (
            SELECT 1
            FROM payment_request_items pri
            WHERE pri.payment_request_id = pr.id
              AND pri.product_id = $10::text
          )
        )
        ${extraFilters.sql}
      ORDER BY t.created_at ASC, t.id ASC
      LIMIT $8::int
      `,
      [...baseExportParams, ...extraFilters.values],
    );

    return result.rows;
  },

  async getTransactionDetail(userId, transactionId) {
    const result = await pool.query(
      `
      SELECT
        t.id,
        ${buildEffectiveTransactionTypeSql("t")} AS transaction_type,
        t.status,
        t.amount,
        t.user_fee AS fee,
        CASE WHEN t.destination_user_id = $1 THEN t.merchant_fee ELSE 0 END AS merchant_fee,
        t.fee_rate_snapshot,
        CASE WHEN t.destination_user_id = $1 THEN (t.amount - COALESCE(t.merchant_fee, 0)) ELSE t.amount END AS net_amount,
        t.description,
        t.created_at,
        t.completed_at,
        CASE WHEN pp.user_id IS NOT NULL THEN pp.user_id ELSE t.source_user_id END AS source_user_id,
        COALESCE(
          pp.full_name,
          CASE
            WHEN su.full_name = 'SYSTEM_POSTPAID_WALLET' THEN 'Ví trả sau'
            WHEN su.role = 'SYSTEM' THEN 'Hệ thống'
            ELSE su.full_name
          END
        ) AS source_full_name,
        CASE
          WHEN pp.phone IS NOT NULL THEN pp.phone
          WHEN su.role = 'SYSTEM' THEN NULL
          ELSE su.phone
        END AS source_phone,
        ${FUNDING_SOURCE_SELECT},
        t.destination_user_id,
        CASE
          WHEN du.full_name = 'SYSTEM_POSTPAID_WALLET' THEN 'Ví trả sau'
          WHEN du.role = 'SYSTEM' THEN 'Hệ thống'
          ELSE du.full_name
        END AS destination_full_name,
        CASE WHEN du.role = 'SYSTEM' THEN NULL ELSE du.phone END AS destination_phone,
        CASE
          WHEN t.transaction_type = 'TOPUP' THEN 'IN'
          WHEN t.source_user_id = $1 THEN 'OUT'
          ELSE 'IN'
        END AS direction,
        CASE WHEN t.source_user_id = $1 THEN t.source_balance_before ELSE t.dest_balance_before END AS balance_before,
        CASE WHEN t.source_user_id = $1 THEN t.source_balance_after ELSE t.dest_balance_after END AS balance_after,
        b.name AS bank_name,
        b.code AS bank_code,
        b.logo_url AS bank_logo_url,
        lba.account_number,
        lba.account_holder_name,
        (t.linked_bank_account_id IS NOT NULL) AS has_linked_bank,
        pr.id AS payment_request_id,
        pr.order_id,
        pr.reference_code,
        pr.status AS payment_status,
        pr.description AS payment_description,
        pr.paid_at,
        pr.expires_at
      FROM transactions t
      ${POSTPAID_PAYER_JOIN}
      LEFT JOIN users su ON t.source_user_id = su.id
      LEFT JOIN users du ON t.destination_user_id = du.id
      LEFT JOIN linked_bank_accounts lba ON t.linked_bank_account_id = lba.id
      LEFT JOIN banks b ON lba.bank_id = b.id
      LEFT JOIN payment_requests pr ON pr.transaction_id = t.id
      WHERE t.id = $2
        AND (t.source_user_id = $1 OR (t.destination_user_id = $1 AND t.status <> 'FAILED'))
      `,
      [userId, transactionId],
    );
    return result.rows[0];
  },

  async getPaymentItems(paymentRequestId) {
    const result = await pool.query(
      `
      SELECT product_id, name, quantity, unit_price, description
      FROM payment_request_items
      WHERE payment_request_id = $1
      ORDER BY product_id, name
      `,
      [paymentRequestId],
    );
    return result.rows;
  },

  async getCurrentMonthSummary(userId) {
    return transactionRepository.getCurrentMonthSummary(userId);
  },

  buildDailyRevenueCteSql({ rawTxConditionSql, scopeRefundToRawTx = false } = {}) {
    const refundScope = scopeRefundToRawTx
      ? "AND pe.ref_tx_id = ANY(SELECT id::text FROM raw_tx)"
      : "AND pe.ref_tx_id IS NOT NULL";
    const reversalScope = scopeRefundToRawTx
      ? "AND (r.new_values->>'original_transaction_id') = ANY(SELECT id::text FROM raw_tx)"
      : "AND (r.new_values->>'original_transaction_id') IS NOT NULL";

    return `
      raw_tx AS (
        SELECT
          t.id,
          t.created_at,
          t.amount::bigint AS amount,
          COALESCE(t.merchant_fee, 0)::bigint AS merchant_fee
        FROM transactions t
        WHERE ${rawTxConditionSql}
      ),
      pe_ref AS (
        SELECT pe.ref_tx_id, SUM(pe.amount)::bigint AS pe_amt
        FROM postpaid_entries pe
        WHERE pe.action = 'REFUND'
          ${refundScope}
        GROUP BY pe.ref_tx_id
      ),
      rev_op AS (
        SELECT (r.new_values->>'original_transaction_id') AS tx_id,
               MAX((r.new_values->>'amount')::bigint)::bigint AS rev_amt
        FROM admin_user_change_history r
        WHERE r.action = 'ADMIN_OP_REVERSAL'
          ${reversalScope}
        GROUP BY (r.new_values->>'original_transaction_id')
      ),
      base_tx AS (
        SELECT
          rt.created_at,
          rt.amount,
          rt.merchant_fee,
          LEAST(rt.amount, GREATEST(COALESCE(pr.pe_amt, 0), COALESCE(rv.rev_amt, 0)))::bigint AS refunded_amount
        FROM raw_tx rt
        LEFT JOIN pe_ref pr ON pr.ref_tx_id = rt.id::text
        LEFT JOIN rev_op rv ON rv.tx_id = rt.id::text
      )
    `;
  },

  DAILY_REVENUE_SELECT_SQL: `
    SELECT
      TO_CHAR(b.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS date_str,
      COALESCE(SUM(b.amount - b.merchant_fee - b.refunded_amount), 0)::bigint AS revenue,
      COALESCE(SUM(GREATEST(0, b.amount - b.refunded_amount)), 0)::bigint AS gross_revenue,
      COALESCE(SUM(b.merchant_fee), 0)::bigint AS merchant_fee,
      COUNT(*) FILTER (WHERE b.refunded_amount = 0)::int AS order_count,
      COUNT(*) FILTER (WHERE b.refunded_amount > 0)::int AS refunded_count,
      COALESCE(SUM(b.refunded_amount), 0)::bigint AS refunded_amount,
      COALESCE(SUM(CASE WHEN b.refunded_amount > 0 THEN b.merchant_fee ELSE 0 END), 0)::bigint AS refunded_merchant_fee
    FROM base_tx b
    GROUP BY date_str
  `,

  async getDailyRevenueStats(
    userId,
    { startDate = null, endDate = null } = {},
  ) {
    const hasStartDate = Boolean(startDate);
    const hasEndDate = Boolean(endDate);

    const ctes = this.buildDailyRevenueCteSql({
      rawTxConditionSql: `
        t.destination_user_id = $1
        AND t.transaction_type = 'PAYMENT'
        AND t.status = 'SUCCESS'
        AND (
          $2::boolean = false
          OR t.created_at >= (($3::text)::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'
        )
        AND (
          $4::boolean = false
          OR t.created_at < ((($5::text)::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        )
      `,
      scopeRefundToRawTx: false,
    });

    const dailyResult = await pool.query(
      `
      WITH ${ctes}
      ${this.DAILY_REVENUE_SELECT_SQL}
      ORDER BY date_str ASC
      `,
      [userId, hasStartDate, startDate, hasEndDate, endDate],
    );

    return dailyResult.rows;
  },

  async getDailyRevenueStatsCursorPage(
    userId,
    {
      startDate = null,
      endDate = null,
      sortBy = "date",
      sort = "DESC",
      cursorDate = null,
      cursorValue = null,
      limit = 20,
    } = {},
  ) {
    const isAsc = String(sort || "DESC").toUpperCase() === "ASC";
    const safeSort = isAsc ? "ASC" : "DESC";
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
    const fetchLimit = safeLimit + 1;
    const normSortBy = ["date", "orders", "revenue"].includes(
      String(sortBy || "").toLowerCase(),
    )
      ? String(sortBy).toLowerCase()
      : "date";

    if (normSortBy === "date") {
      const startCond =
        "AND ($2::text IS NULL OR t.created_at >= (($2::text)::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')";
      const endCond =
        "AND ($3::text IS NULL OR t.created_at < ((($3::text)::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'))";
      const anchorCursorCond = isAsc
        ? "AND ($4::text IS NULL OR t.created_at >= ((($4::text)::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'))"
        : "AND ($4::text IS NULL OR t.created_at < (($4::text)::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')";
      const stepCursorCond = isAsc
        ? "AND t.created_at >= ((dc.day_date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')"
        : "AND t.created_at < (dc.day_date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')";

      const ctes = this.buildDailyRevenueCteSql({
        rawTxConditionSql: `
          EXISTS (SELECT 1 FROM bounds bd WHERE bd.min_day IS NOT NULL)
          AND t.destination_user_id = $1
          AND t.transaction_type = 'PAYMENT'
          AND t.status = 'SUCCESS'
          AND t.created_at >= ((SELECT min_day FROM bounds)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
          AND t.created_at < (((SELECT max_day FROM bounds) + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
          ${startCond}
          ${endCond}
        `,
        scopeRefundToRawTx: true,
      });

      const res = await pool.query(
        `
        WITH RECURSIVE day_cursor AS (
          SELECT
            1 AS step,
            (
              SELECT (t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
              FROM transactions t
              WHERE t.destination_user_id = $1
                AND t.transaction_type = 'PAYMENT'
                AND t.status = 'SUCCESS'
                ${startCond}
                ${endCond}
                ${anchorCursorCond}
              ORDER BY t.created_at ${safeSort}
              LIMIT 1
            ) AS day_date
          UNION ALL
          SELECT
            dc.step + 1,
            (
              SELECT (t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
              FROM transactions t
              WHERE t.destination_user_id = $1
                AND t.transaction_type = 'PAYMENT'
                AND t.status = 'SUCCESS'
                ${startCond}
                ${endCond}
                ${stepCursorCond}
              ORDER BY t.created_at ${safeSort}
              LIMIT 1
            )
          FROM day_cursor dc
          WHERE dc.day_date IS NOT NULL
            AND dc.step < $5::int
        ),
        bounds AS (
          SELECT MIN(day_date) AS min_day, MAX(day_date) AS max_day
          FROM day_cursor
          WHERE day_date IS NOT NULL
        ),
        ${ctes}
        ${this.DAILY_REVENUE_SELECT_SQL}
        ORDER BY date_str ${safeSort}
        LIMIT $5::int
        `,
        [userId, startDate || null, endDate || null, cursorDate || null, fetchLimit],
      );

      const rows = res.rows;
      const hasMore = rows.length > safeLimit;
      return {
        paginated: true,
        daily_stats: hasMore ? rows.slice(0, safeLimit) : rows,
        has_more: hasMore,
      };
    }

    const metricCol = normSortBy === "orders" ? "order_count" : "revenue";
    const cmpOp = isAsc ? ">" : "<";
    const ctes = this.buildDailyRevenueCteSql({
      rawTxConditionSql: `
        t.destination_user_id = $1
        AND t.transaction_type = 'PAYMENT'
        AND t.status = 'SUCCESS'
        AND ($2::text IS NULL OR t.created_at >= (($2::text)::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        AND ($3::text IS NULL OR t.created_at < ((($3::text)::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'))
      `,
      scopeRefundToRawTx: false,
    });

    const res = await pool.query(
      `
      WITH ${ctes},
      daily_rows AS (
        ${this.DAILY_REVENUE_SELECT_SQL}
      )
      SELECT *
      FROM daily_rows
      WHERE (
        $4::text IS NULL
        OR ${metricCol} ${cmpOp} $5::bigint
        OR (${metricCol} = $5::bigint AND date_str < $4::text)
      )
      ORDER BY ${metricCol} ${safeSort}, date_str DESC
      LIMIT $6::int
      `,
      [
        userId,
        startDate || null,
        endDate || null,
        cursorDate || null,
        cursorDate ? Number(cursorValue || 0) : 0,
        fetchLimit,
      ],
    );

    const rows = res.rows;
    const hasMore = rows.length > safeLimit;
    return {
      paginated: true,
      daily_stats: hasMore ? rows.slice(0, safeLimit) : rows,
      has_more: hasMore,
    };
  },

  async getMerchantStats(
    userId,
    {
      startDate = null,
      endDate = null,
      sortBy = "date",
      sort = "DESC",
      cursorDate = null,
      cursorValue = null,
      limit = 20,
      paginate = true,
    } = {},
  ) {
    if (paginate && cursorDate) {
      return this.getDailyRevenueStatsCursorPage(userId, {
        startDate,
        endDate,
        sortBy,
        sort,
        cursorDate,
        cursorValue,
        limit,
      });
    }

    const dailyRows = await this.getDailyRevenueStats(userId, {
      startDate,
      endDate,
    });

    let totalRevenue = 0;
    let grossRevenue = 0;
    let totalMerchantFee = 0;
    let totalOrders = 0;
    let refundedCount = 0;
    let refundedAmount = 0;
    let refundedMerchantFee = 0;

    for (const r of dailyRows) {
      totalRevenue += Number(r.revenue || 0);
      grossRevenue += Number(r.gross_revenue || 0);
      totalMerchantFee += Number(r.merchant_fee || 0);
      totalOrders += Number(r.order_count || 0);
      refundedCount += Number(r.refunded_count || 0);
      refundedAmount += Number(r.refunded_amount || 0);
      refundedMerchantFee += Number(r.refunded_merchant_fee || 0);
    }

    const avgOrderValue =
      totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0;

    return {
      summary: {
        total_revenue: totalRevenue,
        gross_revenue: grossRevenue,
        total_merchant_fee: totalMerchantFee,
        total_orders: totalOrders,
        avg_order_value: avgOrderValue,
        refunded_count: refundedCount,
        refunded_amount: refundedAmount,
        refunded_merchant_fee: refundedMerchantFee,
      },
      daily_stats: dailyRows,
    };
  },
};

module.exports = merchantTransactionRepository;