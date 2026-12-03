-- 20261203_unlimited_default_topup_limit.sql
-- Đặt hạn mức nạp tiền (TOPUP) mặc định cho USER (app) và MERCHANT là không giới hạn (null).
-- Khi nạp tiền, hệ thống chỉ kiểm tra số tiền tối thiểu, số dư ngân hàng và sức chứa ví (WALLET_CAPACITY).

UPDATE system_configs
   SET value = jsonb_set(
         jsonb_set(
           jsonb_set(
             jsonb_set(
               value,
               '{USER,TOPUP,max_amount}',
               'null'::jsonb,
               true
             ),
             '{USER,TOPUP,daily_limit}',
             'null'::jsonb,
             true
           ),
           '{MERCHANT,TOPUP,max_amount}',
           'null'::jsonb,
           true
         ),
         '{MERCHANT,TOPUP,daily_limit}',
         'null'::jsonb,
         true
       ),
       updated_at = NOW()
 WHERE key = 'TRANSACTION_LIMIT_CONFIG';

