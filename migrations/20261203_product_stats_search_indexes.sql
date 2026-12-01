-- Bổ sung pg_trgm và index tối ưu tìm kiếm theo mã/tên sản phẩm + thống kê theo ngày thanh toán cho Merchant.
-- IMPORTANT: CREATE INDEX CONCURRENTLY không được chạy bên trong BEGIN ... COMMIT transaction block.
-- Thực thi ngoài transaction block (autocommit) bằng:
--   node scripts/run_concurrent_index_migration.js migrations/20261203_product_stats_search_indexes.sql idx_pr_dest_success_paid_at_inc idx_pri_pr_id_cover idx_pri_product_id_trgm idx_pri_name_trgm

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pr_dest_success_paid_at_inc
  ON public.payment_requests (destination_user_id, paid_at ASC)
  INCLUDE (transaction_id, amount)
  WHERE status = 'SUCCESS' AND paid_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pri_pr_id_cover
  ON public.payment_request_items (payment_request_id)
  INCLUDE (product_id, name, quantity, unit_price);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pri_product_id_trgm
  ON public.payment_request_items USING gin (product_id gin_trgm_ops);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pri_name_trgm
  ON public.payment_request_items USING gin (name gin_trgm_ops);

