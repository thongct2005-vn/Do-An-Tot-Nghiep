-- 20261206_unlimited_default_merchant_wallet_capacity.sql
-- Đặt sức chứa ví Merchant mặc định không giới hạn (default_capacity = null, max_capacity = null).
-- Merchant vẫn có thể tự đặt mức trần sức chứa riêng (>= min_capacity) nếu muốn bảo vệ số dư.

UPDATE system_configs
   SET value = jsonb_set(
         jsonb_set(
           value,
           '{MERCHANT,default_capacity}',
           'null'::jsonb,
           true
         ),
         '{MERCHANT,max_capacity}',
         'null'::jsonb,
         true
       ),
       updated_at = NOW()
 WHERE key = 'WALLET_CAPACITY_CONFIG';
