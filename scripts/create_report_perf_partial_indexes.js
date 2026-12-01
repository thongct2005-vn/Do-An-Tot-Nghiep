const path = require("path");
const { performance } = require("perf_hooks");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
const pool = require("../src/config/database");

const INDEX_SPECS = [
  {
    name: "idx_transactions_transfer_reversal_created",
    table: "transactions",
    ddl: "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_transactions_transfer_reversal_created ON public.transactions (created_at) INCLUDE (amount, status) WHERE transaction_type = 'TRANSFER' AND (fee_rate_snapshot->>'operation_type') = 'REVERSAL'",
  },
  {
    name: "idx_fee_ledger_non_qr_created_tx",
    table: "fee_ledger_entries",
    ddl: "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_fee_ledger_non_qr_created_tx ON public.fee_ledger_entries (created_at, fee_type, transaction_id) INCLUDE (amount) WHERE fee_type <> 'QR_FEE'",
  },
  {
    name: "idx_report_gateway_hourly_merchant_bucket",
    table: "report_gateway_hourly",
    ddl: "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_report_gateway_hourly_merchant_bucket ON public.report_gateway_hourly (merchant_id, bucket_hour) INCLUDE (total_requests, success_count, pending_count, expired_count, failed_count, cancelled_count) WHERE has_order_id = true",
  },
];

async function main() {
  const client = await pool.connect();
  try {
    await client.query("SET statement_timeout = 0");
    await client.query("SET lock_timeout = '10s'");
    await client.query("SET maintenance_work_mem = '256MB'");

    for (const spec of INDEX_SPECS) {
      const invalidCheck = await client.query(
        `
        SELECT c.relname, i.indisvalid
        FROM pg_class c
        JOIN pg_index i ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = $1
        `,
        [spec.name],
      );
      if (invalidCheck.rowCount > 0 && !invalidCheck.rows[0].indisvalid) {
        console.log(`Dropping previous INVALID index ${spec.name}...`);
        await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${spec.name}`);
      }

      const t0 = performance.now();
      console.log(`Creating ${spec.name} on ${spec.table}...`);
      await client.query(spec.ddl);
      console.log(`Done ${spec.name} in ${((performance.now() - t0) / 1000).toFixed(2)}s`);
    }

    const indexNames = INDEX_SPECS.map((s) => s.name);
    const verify = await client.query(
      `
      SELECT
        t.tablename,
        c.relname AS indexname,
        i.indisvalid,
        pg_size_pretty(pg_relation_size(c.oid)) AS index_size
      FROM pg_indexes t
      JOIN pg_class c ON c.relname = t.indexname
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
      JOIN pg_index i ON c.oid = i.indexrelid
      WHERE t.schemaname = 'public'
        AND t.indexname = ANY($1::text[])
      ORDER BY t.tablename, c.relname
      `,
      [indexNames],
    );
    console.table(verify.rows);

    if (verify.rowCount !== INDEX_SPECS.length || verify.rows.some((r) => !r.indisvalid)) {
      throw new Error("One or more report performance partial indexes are missing or invalid!");
    }

    await client.query("ANALYZE public.transactions");
    await client.query("ANALYZE public.fee_ledger_entries");
    await client.query("ANALYZE public.report_gateway_hourly");

    const revExplain = await client.query(
      `
      EXPLAIN (ANALYZE, BUFFERS)
      SELECT DATE_TRUNC('month', t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') AS bucket_ts,
             COUNT(*)::bigint AS cnt
      FROM public.transactions t
      WHERE t.created_at >= '2026-01-01T00:00:00+07:00'::timestamptz
        AND t.created_at < '2026-12-01T00:00:00+07:00'::timestamptz
        AND t.transaction_type = 'TRANSFER'
        AND (t.fee_rate_snapshot->>'operation_type') = 'REVERSAL'
      GROUP BY 1
      `,
    );
    console.log("=== EXPLAIN REVERSAL 1y ===");
    revExplain.rows.forEach((r) => console.log(" ", r["QUERY PLAN"]));

    const nonQrExplain = await client.query(
      `
      EXPLAIN (ANALYZE, BUFFERS)
      SELECT TO_CHAR(DATE_TRUNC('month', l.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD') AS bucket_key,
             COUNT(*)::bigint AS entry_count
      FROM public.fee_ledger_entries l
      JOIN public.transactions t ON t.id = l.transaction_id
      WHERE l.fee_type <> 'QR_FEE'
        AND l.fee_type = ANY(ARRAY['USER_FEE','WITHDRAW_FEE','POSTPAID_SERVICE_FEE','POSTPAID_LATE_FEE']::text[])
        AND l.created_at >= '2026-01-01T00:00:00+07:00'::timestamptz
        AND l.created_at < '2026-12-01T00:00:00+07:00'::timestamptz
        AND UPPER(t.status::text) IN ('SUCCESS', 'COMPLETED')
        AND COALESCE(t.fee_rate_snapshot->>'operation_type', '') <> 'REVERSAL'
      GROUP BY 1
      `,
    );
    console.log("=== EXPLAIN NON-QR FEE 1y ===");
    nonQrExplain.rows.forEach((r) => console.log(" ", r["QUERY PLAN"]));
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Report performance partial index creation failed:", err);
  process.exit(1);
});
