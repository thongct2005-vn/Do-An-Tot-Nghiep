// transaction.queries.js: Các đoạn SQL JOIN và bộ lọc nâng cao dựng động cho lịch sử giao dịch Merchant.
const {
  buildEffectiveTransactionTypeFilterSql,
} = require("../../../../utils/payment/historyFilters");

const POSTPAID_PAYER_JOIN = `
      LEFT JOIN LATERAL (
        SELECT pe.user_id, u.full_name, u.phone
          FROM postpaid_entries pe
          JOIN users u ON u.id = pe.user_id
         WHERE pe.tx_id = t.id AND pe.action = 'PURCHASE'
         LIMIT 1
      ) pp ON true`;

const FUNDING_SOURCE_SELECT = `'Ví LumaPay'::text AS funding_source`;

function buildDirectionExpr(txAlias = "t", userParam = "$1") {
  return `CASE
              WHEN ${txAlias}.transaction_type = 'TOPUP' THEN 'IN'
              WHEN ${txAlias}.source_user_id = ${userParam} THEN 'OUT'
              ELSE 'IN'
            END`;
}

function buildFundingSourceExpr(txAlias = "t", userParam = "$1", useExists = false) {
  if (useExists) {
    return `CASE
              WHEN ${txAlias}.linked_bank_account_id IS NOT NULL
                AND EXISTS (
                  SELECT 1
                    FROM linked_bank_accounts lba
                   WHERE lba.id = ${txAlias}.linked_bank_account_id
                     AND lba.user_id = ${userParam}
                )
              THEN 'BANK'
              ELSE 'MAIN_WALLET'
            END`;
  }
  return `CASE
            WHEN ${txAlias}.linked_bank_account_id IS NOT NULL AND lba.user_id = ${userParam} THEN 'BANK'
            ELSE 'MAIN_WALLET'
          END`;
}

function buildMerchantExtraFilters({
  direction = null,
  status = null,
  minAmount = null,
  maxAmount = null,
  fundingSource = null,
  startIndex,
}) {
  const hasDirection = Boolean(direction && String(direction).trim());
  const hasStatus = Boolean(status && String(status).trim());
  const hasMinAmount = minAmount !== null && minAmount !== undefined;
  const hasMaxAmount = maxAmount !== null && maxAmount !== undefined;
  const hasFundingSource = Boolean(fundingSource && String(fundingSource).trim());

  const iDirFlag = startIndex;
  const iDirVal = startIndex + 1;
  const iStatusFlag = startIndex + 2;
  const iStatusVal = startIndex + 3;
  const iMinFlag = startIndex + 4;
  const iMinVal = startIndex + 5;
  const iMaxFlag = startIndex + 6;
  const iMaxVal = startIndex + 7;
  const iFundFlag = startIndex + 8;
  const iFundVal = startIndex + 9;

  const sql = `
        AND (
          $${iDirFlag}::boolean = false
          OR (${buildDirectionExpr("t", "$1")}) = $${iDirVal}::text
        )
        AND ($${iStatusFlag}::boolean = false OR t.status = $${iStatusVal}::text)
        AND ($${iMinFlag}::boolean = false OR t.amount >= $${iMinVal}::bigint)
        AND ($${iMaxFlag}::boolean = false OR t.amount <= $${iMaxVal}::bigint)
        AND (
          $${iFundFlag}::boolean = false
          OR (${buildFundingSourceExpr("t", "$1", false)}) = $${iFundVal}::text
        )`;

  const values = [
    hasDirection,
    hasDirection ? String(direction).trim().toUpperCase() : null,
    hasStatus,
    hasStatus ? String(status).trim().toUpperCase() : null,
    hasMinAmount,
    hasMinAmount ? Number(minAmount) : null,
    hasMaxAmount,
    hasMaxAmount ? Number(maxAmount) : null,
    hasFundingSource,
    hasFundingSource ? String(fundingSource).trim().toUpperCase() : null,
  ];

  return { sql, values };
}

/**
 * Dựng các mệnh đề WHERE chỉ gắn trên bảng transactions (chỉ đẩy những bộ lọc đang bật)
 * để mỗi nhánh UNION quét trực tiếp index theo source_user_id / destination_user_id.
 */
function buildMerchantHistoryBranchFilters({
  startDate = null,
  endDate = null,
  type = null,
  direction = null,
  status = null,
  minAmount = null,
  maxAmount = null,
  fundingSource = null,
  startIndex = 2,
  txAlias = "t",
  userParam = "$1",
}) {
  const clauses = [];
  const values = [];
  const pushParam = (val) => {
    values.push(val);
    return `$${startIndex + values.length - 1}`;
  };

  if (startDate) {
    const pStart = pushParam(startDate);
    clauses.push(
      `${txAlias}.created_at >= ((${pStart}::text)::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'`,
    );
  }
  if (endDate) {
    const pEnd = pushParam(endDate);
    clauses.push(
      `${txAlias}.created_at < (((${pEnd}::text)::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`,
    );
  }
  if (type && String(type).trim()) {
    const pType = pushParam(String(type).trim().toUpperCase());
    clauses.push(buildEffectiveTransactionTypeFilterSql("true", pType, txAlias));
  }
  if (direction && String(direction).trim()) {
    const pDir = pushParam(String(direction).trim().toUpperCase());
    clauses.push(`(${buildDirectionExpr(txAlias, userParam)}) = ${pDir}::text`);
  }
  if (status && String(status).trim()) {
    const pStatus = pushParam(String(status).trim().toUpperCase());
    clauses.push(`${txAlias}.status = ${pStatus}::text`);
  }
  if (minAmount !== null && minAmount !== undefined) {
    const pMin = pushParam(Number(minAmount));
    clauses.push(`${txAlias}.amount >= ${pMin}::bigint`);
  }
  if (maxAmount !== null && maxAmount !== undefined) {
    const pMax = pushParam(Number(maxAmount));
    clauses.push(`${txAlias}.amount <= ${pMax}::bigint`);
  }
  if (fundingSource && String(fundingSource).trim()) {
    const pFund = pushParam(String(fundingSource).trim().toUpperCase());
    clauses.push(`(${buildFundingSourceExpr(txAlias, userParam, true)}) = ${pFund}::text`);
  }

  return {
    sql: clauses.length > 0 ? clauses.map((c) => `AND ${c}`).join("\n          ") : "",
    values,
  };
}

module.exports = {
  POSTPAID_PAYER_JOIN,
  FUNDING_SOURCE_SELECT,
  buildMerchantExtraFilters,
  buildMerchantHistoryBranchFilters,
};

