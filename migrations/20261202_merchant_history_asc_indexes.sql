-- Tối ưu truy vấn phân trang keyset (đặc biệt chiều ASC và quét vùng dữ liệu cũ) cho lịch sử giao dịch Merchant.
-- IMPORTANT: CREATE INDEX CONCURRENTLY không được chạy bên trong BEGIN ... COMMIT transaction block.
-- Thực thi ngoài transaction block (autocommit) bằng:
--   node scripts/run_concurrent_index_migration.js migrations/20261202_merchant_history_asc_indexes.sql idx_transactions_dest_not_failed_created_asc_id idx_transactions_source_created_asc_id idx_postpaid_entries_tx_action

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_transactions_dest_not_failed_created_asc_id
  ON public.transactions (destination_user_id, created_at ASC, id ASC)
  INCLUDE (transaction_type, amount, status)
  WHERE status <> 'FAILED';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_transactions_source_created_asc_id
  ON public.transactions (source_user_id, created_at ASC, id ASC)
  INCLUDE (transaction_type, amount, status);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_postpaid_entries_tx_action
  ON public.postpaid_entries (tx_id, action)
  WHERE tx_id IS NOT NULL;

