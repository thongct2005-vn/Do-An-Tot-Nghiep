-- IMPORTANT: CREATE INDEX CONCURRENTLY cannot run inside a BEGIN ... COMMIT transaction block.
-- Run each statement independently (autocommit) or execute backend/scripts/create_report_perf_partial_indexes.js.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_transactions_transfer_reversal_created
  ON public.transactions (created_at)
  INCLUDE (amount, status)
  WHERE transaction_type = 'TRANSFER'
    AND (fee_rate_snapshot->>'operation_type') = 'REVERSAL';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_fee_ledger_non_qr_created_tx
  ON public.fee_ledger_entries (created_at, fee_type, transaction_id)
  INCLUDE (amount)
  WHERE fee_type <> 'QR_FEE';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_report_gateway_hourly_merchant_bucket
  ON public.report_gateway_hourly (merchant_id, bucket_hour)
  INCLUDE (total_requests, success_count, pending_count, expired_count, failed_count, cancelled_count)
  WHERE has_order_id = true;
