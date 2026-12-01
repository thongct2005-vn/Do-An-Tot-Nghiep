-- Rollback for 20261130_report_perf_partial_indexes.sql (run in autocommit mode).
DROP INDEX CONCURRENTLY IF EXISTS public.idx_transactions_transfer_reversal_created;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_fee_ledger_non_qr_created_tx;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_report_gateway_hourly_merchant_bucket;
