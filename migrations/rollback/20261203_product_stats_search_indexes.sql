-- Rollback migration 20261203_product_stats_search_indexes.sql
DROP INDEX CONCURRENTLY IF EXISTS public.idx_pri_name_trgm;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_pri_product_id_trgm;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_pri_pr_id_cover;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_pr_dest_success_paid_at_inc;

