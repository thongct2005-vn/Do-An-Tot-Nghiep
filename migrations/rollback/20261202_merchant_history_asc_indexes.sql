-- Rollback cho 20261202_merchant_history_asc_indexes.sql.
-- IMPORTANT: DROP INDEX CONCURRENTLY không được chạy bên trong BEGIN ... COMMIT transaction block.

DROP INDEX CONCURRENTLY IF EXISTS public.idx_transactions_dest_not_failed_created_asc_id;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_transactions_source_created_asc_id;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_postpaid_entries_tx_action;

