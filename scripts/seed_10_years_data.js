/**
 * Script tự quét DB (USER & MERCHANT) và tạo dữ liệu kiểm thử 10 năm theo từng chunk:
 * - transactions: mỗi ngày đủ 6 loại (TOPUP, WITHDRAW, TRANSFER, PAYMENT, REFUND, REVERSAL)
 * - payment_requests + payment_request_items (1-3 sản phẩm/đơn, tổng tiền khớp 100%)
 * - postpaid_wallets + postpaid_entries (PURCHASE, STATEMENT_CLOSE, SERVICE_FEE, LATE_FEE, REPAY_*)
 * - merchant_monthly_usage (cộng dồn theo từng tháng)
 *
 * Mọi bản ghi seed đều gắn prefix "seed10y:" trong idempotency_key / reference_code / note
 * nên có thể chạy tiếp khi gián đoạn (tự bỏ qua chunk đã seed) và dọn sạch an toàn bằng --clean.
 *
 * Cách chạy nhanh:
 *   node scripts/seed_10_years_data.js --dry-run --max-chunks=1
 *   node scripts/seed_10_years_data.js
 *   node scripts/seed_10_years_data.js --user-chunk=200 --daily-cycles=1
 *   node scripts/seed_10_years_data.js --clean
 */

const fs = require("fs");
const path = require("path");
const { uuidv7 } = require("uuidv7");

const SEED_TAG = "seed10y";
const INSERT_BATCH_SIZE = 2000;

const PRODUCT_CATALOG = [
  { id: "SP001", name: "Cà phê sữa đá", price: 29000 },
  { id: "SP002", name: "Trà đào cam sả", price: 45000 },
  { id: "SP003", name: "Bánh mì thịt nướng", price: 35000 },
  { id: "SP004", name: "Phở bò đặc biệt", price: 65000 },
  { id: "SP005", name: "Cơm tấm sườn bì chả", price: 58000 },
  { id: "SP006", name: "Trà sữa trân châu đường đen", price: 52000 },
  { id: "SP007", name: "Bún bò Huế", price: 60000 },
  { id: "SP008", name: "Nước ép cam tươi", price: 38000 },
  { id: "SP009", name: "Gà rán giòn cay", price: 89000 },
  { id: "SP010", name: "Pizza hải sản cỡ vừa", price: 185000 },
  { id: "SP011", name: "Tai nghe không dây Mini", price: 390000 },
  { id: "SP012", name: "Sạc dự phòng 10000mAh", price: 280000 },
];

// PRNG xác định (Mulberry32) để dữ liệu lên xuống tự nhiên và tái lập được theo từng chunk.
function createRng(seed = 20261201) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parsePositiveInt(raw, flagName, { min = 1, max = 1_000_000 } = {}) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${flagName} không hợp lệ (${min}..${max}): ${raw}`);
  }
  return n;
}

function parseCliArgs(argv) {
  const opts = {
    userPhone: "",
    merchantPhone: "",
    userChunk: 200,
    merchantChunk: 0, // 0 = tự chia đều toàn bộ merchant vào các chunk
    dailyCycles: 1, // số vòng 6-loại-GD mỗi ngày trong 1 chunk
    startChunk: 1,
    maxChunks: 0, // 0 = chạy hết tất cả chunk
    limitUsers: 0, // 0 = quét hết toàn bộ USER trong DB
    limitMerchants: 0, // 0 = quét hết toàn bộ MERCHANT trong DB
    years: 10,
    from: null,
    to: null,
    envFile: ".env",
    dryRun: false,
    clean: false,
    help: false,
  };

  for (const arg of argv.slice(2)) {
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--clean") {
      opts.clean = true;
    } else if (arg.startsWith("--user-phone=")) {
      opts.userPhone = arg.slice("--user-phone=".length).trim();
    } else if (arg.startsWith("--merchant-phone=")) {
      opts.merchantPhone = arg.slice("--merchant-phone=".length).trim();
    } else if (arg.startsWith("--user-chunk=")) {
      opts.userChunk = parsePositiveInt(arg.slice("--user-chunk=".length).trim(), "--user-chunk", { min: 1, max: 50000 });
    } else if (arg.startsWith("--merchant-chunk=")) {
      opts.merchantChunk = parsePositiveInt(arg.slice("--merchant-chunk=".length).trim(), "--merchant-chunk", { min: 0, max: 50000 });
    } else if (arg.startsWith("--daily-cycles=")) {
      opts.dailyCycles = parsePositiveInt(arg.slice("--daily-cycles=".length).trim(), "--daily-cycles", { min: 1, max: 50 });
    } else if (arg.startsWith("--start-chunk=")) {
      opts.startChunk = parsePositiveInt(arg.slice("--start-chunk=".length).trim(), "--start-chunk", { min: 1, max: 100000 });
    } else if (arg.startsWith("--max-chunks=")) {
      opts.maxChunks = parsePositiveInt(arg.slice("--max-chunks=".length).trim(), "--max-chunks", { min: 0, max: 100000 });
    } else if (arg.startsWith("--limit-users=")) {
      opts.limitUsers = parsePositiveInt(arg.slice("--limit-users=".length).trim(), "--limit-users", { min: 0, max: 1000000 });
    } else if (arg.startsWith("--limit-merchants=")) {
      opts.limitMerchants = parsePositiveInt(arg.slice("--limit-merchants=".length).trim(), "--limit-merchants", { min: 0, max: 1000000 });
    } else if (arg.startsWith("--years=")) {
      opts.years = parsePositiveInt(arg.slice("--years=".length).trim(), "--years", { min: 1, max: 30 });
    } else if (arg.startsWith("--from=")) {
      opts.from = arg.slice("--from=".length).trim();
    } else if (arg.startsWith("--to=")) {
      opts.to = arg.slice("--to=".length).trim();
    } else if (arg.startsWith("--env=")) {
      opts.envFile = arg.slice("--env=".length).trim() || ".env";
    } else {
      throw new Error(`Tham số không hỗ trợ: ${arg}`);
    }
  }

  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (opts.from && !dateRe.test(opts.from)) {
    throw new Error(`--from phải có định dạng YYYY-MM-DD: ${opts.from}`);
  }
  if (opts.to && !dateRe.test(opts.to)) {
    throw new Error(`--to phải có định dạng YYYY-MM-DD: ${opts.to}`);
  }
  return opts;
}

function resolveDateRange({ years, from, to }) {
  const vnTodayStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
  }).format(new Date());

  const endDate = to ? new Date(`${to}T00:00:00Z`) : new Date(`${vnTodayStr}T00:00:00Z`);
  if (!to) {
    // Mặc định kết thúc ở ngày hôm qua để không trộn với giao dịch test hôm nay.
    endDate.setUTCDate(endDate.getUTCDate() - 1);
  }

  let startDate;
  if (from) {
    startDate = new Date(`${from}T00:00:00Z`);
  } else {
    startDate = new Date(endDate.getTime());
    startDate.setUTCFullYear(startDate.getUTCFullYear() - years);
    startDate.setUTCDate(startDate.getUTCDate() + 1);
  }

  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || startDate > endDate) {
    throw new Error("Khoảng ngày không hợp lệ (startDate phải <= endDate).");
  }
  return { startDate, endDate };
}

function formatYmd(date) {
  return date.toISOString().slice(0, 10);
}

function vnTimestamp(ymd, hour, minute, second) {
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  const ss = String(second).padStart(2, "0");
  return `${ymd}T${hh}:${mm}:${ss}+07:00`;
}

// Bậc phí QR Merchant khớp theo tier của hệ thống (1% -> 0.8% -> 0.5%, tối thiểu 200đ).
function calcMerchantQrFee(amount, currentMonthlyQrGross) {
  const projected = currentMonthlyQrGross + amount;
  let rate = 0.01;
  if (projected > 300_000_000) rate = 0.005;
  else if (projected > 100_000_000) rate = 0.008;
  const raw = Math.round(amount * rate);
  return { fee: Math.max(200, raw), rate };
}

function pickItems(rng, seasonalFactor) {
  const count = 1 + Math.floor(rng() * 3); // 1..3 sản phẩm
  const usedIdx = new Set();
  const items = [];
  let total = 0;

  for (let i = 0; i < count; i += 1) {
    let idx = Math.floor(rng() * PRODUCT_CATALOG.length);
    while (usedIdx.has(idx)) {
      idx = (idx + 1) % PRODUCT_CATALOG.length;
    }
    usedIdx.add(idx);
    const prod = PRODUCT_CATALOG[idx];
    const qty = Math.max(1, Math.min(5, Math.round((1 + rng() * 2.2) * seasonalFactor)));
    items.push({
      product_id: prod.id,
      name: prod.name,
      quantity: qty,
      unit_price: prod.price,
      description: `Sản phẩm ${prod.name}`,
    });
    total += qty * prod.price;
  }
  return { items, total };
}

/**
 * Chia danh sách users và merchants thành các chunk cân đối để mỗi tài khoản đều được phủ.
 */
function buildAccountChunks(users, merchants, userChunk, merchantChunk = 0) {
  if (!users.length) throw new Error("Không có tài khoản USER nào trong DB.");
  if (!merchants.length) throw new Error("Không có tài khoản MERCHANT nào trong DB.");

  const userChunksCount = Math.ceil(users.length / userChunk);
  const merchantChunksCount = merchantChunk > 0 ? Math.ceil(merchants.length / merchantChunk) : 0;
  const totalChunks = Math.max(1, userChunksCount, merchantChunksCount);

  const chunks = [];
  for (let i = 0; i < totalChunks; i += 1) {
    // Slice users (nếu tổng chunk nhiều hơn userChunksCount thì xoay vòng)
    const uStart = (i % userChunksCount) * userChunk;
    const chunkUsers = users.slice(uStart, uStart + userChunk);

    let chunkMerchants;
    if (merchantChunk > 0) {
      const mStart = (i % merchantChunksCount) * merchantChunk;
      chunkMerchants = merchants.slice(mStart, mStart + merchantChunk);
    } else if (merchants.length >= totalChunks) {
      const mFrom = Math.floor((i * merchants.length) / totalChunks);
      const mTo = Math.floor(((i + 1) * merchants.length) / totalChunks);
      chunkMerchants = merchants.slice(mFrom, Math.max(mFrom + 1, mTo));
    } else {
      chunkMerchants = [merchants[i % merchants.length]];
    }

    chunks.push({
      chunkNo: i + 1,
      users: chunkUsers,
      merchants: chunkMerchants,
    });
  }
  return chunks;
}

/**
 * Đảm bảo toàn bộ tài khoản trong chunk đều có 1 linked_bank_accounts ACTIVE (bulk query).
 */
async function ensureLinkedBanksBulk(client, accounts, defaultBankId) {
  const ids = [...new Set(accounts.map((a) => a.id))];
  const existing = await client.query(
    `SELECT DISTINCT ON (user_id) user_id, id
       FROM linked_bank_accounts
      WHERE user_id = ANY($1::uuid[]) AND status = 'ACTIVE'
      ORDER BY user_id, is_default DESC, created_at ASC`,
    [ids],
  );

  const map = new Map();
  for (const row of existing.rows) {
    map.set(row.user_id, row.id);
  }

  const missing = accounts.filter((a) => !map.has(a.id));
  if (missing.length > 0) {
    const newIds = [];
    const userIds = [];
    const accNums = [];
    const holderNames = [];
    for (const acc of missing) {
      if (map.has(acc.id)) continue;
      const bankAccId = uuidv7();
      const digits = String(acc.phone || acc.id).replace(/\D/g, "").slice(-8).padStart(8, "0");
      map.set(acc.id, bankAccId);
      newIds.push(bankAccId);
      userIds.push(acc.id);
      accNums.push(`9704${digits}`);
      holderNames.push((acc.full_name || acc.phone || "USER").toUpperCase());
    }

    if (newIds.length > 0) {
      await client.query(
        `INSERT INTO linked_bank_accounts
           (id, user_id, bank_id, account_number, account_holder_name, balance, is_default, status, is_show_balance)
         SELECT t.id, t.user_id, $1::uuid, t.acc_num, t.holder_name, 500000000, true, 'ACTIVE', true
         FROM UNNEST($2::uuid[], $3::uuid[], $4::text[], $5::text[])
           AS t(id, user_id, acc_num, holder_name)`,
        [defaultBankId, newIds, userIds, accNums, holderNames],
      );
    }
  }
  return map;
}

/**
 * Đảm bảo toàn bộ USER trong chunk đều có postpaid_wallets ACTIVE (bulk query).
 */
async function ensurePostpaidWalletsBulk(client, users, activatedAtIso) {
  const userIds = users.map((u) => u.id);
  await client.query(
    `INSERT INTO postpaid_wallets
       (user_id, status, credit_limit, used_amount, billed_amount, service_fee_amount, late_fee_amount, activated_at, updated_at)
     SELECT u_id, 'ACTIVE', 20000000, 0, 0, 0, 0, $2::timestamptz, NOW()
     FROM UNNEST($1::uuid[]) AS u_id
     ON CONFLICT (user_id) DO NOTHING`,
    [userIds, activatedAtIso],
  );

  const res = await client.query(
    `SELECT user_id, credit_limit, used_amount
       FROM postpaid_wallets
      WHERE user_id = ANY($1::uuid[])`,
    [userIds],
  );
  const map = new Map();
  for (const row of res.rows) {
    map.set(row.user_id, {
      credit_limit: Number(row.credit_limit || 20_000_000),
      used_amount: Number(row.used_amount || 0),
    });
  }
  return map;
}

/**
 * Lấy danh sách các kỳ (user_id, cycle_month, action) đã tồn tại sẵn trong postpaid_entries
 * để tránh đụng các partial unique index (uk_postpaid_statement_cycle / service_fee / late_fee).
 */
async function loadExistingPostpaidCycleLocks(client, users) {
  const userIds = users.map((u) => u.id);
  const res = await client.query(
    `SELECT user_id, cycle_month, action, late_fee_tier
       FROM postpaid_entries
      WHERE user_id = ANY($1::uuid[])
        AND action IN ('STATEMENT_CLOSE', 'SERVICE_FEE', 'LATE_FEE')`,
    [userIds],
  );
  const locks = new Set();
  for (const r of res.rows) {
    if (!r.cycle_month) continue;
    locks.add(`${r.user_id}|${r.cycle_month}|${r.action}`);
    if (r.action === "LATE_FEE" && r.late_fee_tier != null) {
      locks.add(`${r.user_id}|${r.cycle_month}|LATE_FEE|${r.late_fee_tier}`);
    }
  }
  return locks;
}

/**
 * Sinh toàn bộ dữ liệu 10 năm cho 1 chunk (users + merchants):
 * - Mỗi ngày chạy `dailyCycles` vòng, mỗi vòng đủ 6 loại giao dịch (TOPUP, PAYMENT, TRANSFER, REFUND, REVERSAL, WITHDRAW).
 * - Xoay vòng qua tất cả users & merchants trong chunk để mọi tài khoản đều có lịch sử rải đều 10 năm.
 */
function buildChunkDataset({
  chunkUsers,
  chunkMerchants,
  fallbackPeer,
  bankMap,
  postpaidMap,
  existingCycleLocks = new Set(),
  startDate,
  endDate,
  scopePrefix,
  dailyCycles = 1,
  rngSeed = 20261201,
}) {
  const rng = createRng(rngSeed);
  const transactions = [];
  const paymentRequests = [];
  const paymentRequestItems = [];
  const postpaidEntries = [];
  const monthlyUsage = new Map(); // `${merchantId}|${monthKey}` -> { merchantId, monthKey, qrGross, withdrawn }

  // Trạng thái số dư & ví trả sau trong bộ nhớ cho từng tài khoản của chunk
  const userStates = new Map();
  for (const u of chunkUsers) {
    const pw = postpaidMap.get(u.id) || { used_amount: 0 };
    userStates.set(u.id, {
      user: u,
      balance: Math.max(Number(u.balance || 0), 50_000_000),
      postpaidUsed: Math.max(0, Number(pw.used_amount || 0)),
      payCount: 0,
    });
  }

  const merchantStates = new Map();
  for (const m of chunkMerchants) {
    merchantStates.set(m.id, {
      merchant: m,
      balance: Math.max(Number(m.balance || 0), 50_000_000),
    });
  }

  let fallbackPeerBalance = Math.max(Number(fallbackPeer?.balance || 0), 50_000_000);
  let dayIndex = 0;
  let cycleSeq = 0;
  const cur = new Date(startDate.getTime());

  while (cur <= endDate) {
    const ymd = formatYmd(cur);
    const monthKey = ymd.slice(0, 7);
    const monthNum = cur.getUTCMonth() + 1;
    const dow = cur.getUTCDay();

    const seasonal =
      1 +
      0.22 * Math.sin((monthNum / 12) * Math.PI * 2) +
      (dow === 0 || dow === 6 ? 0.18 : 0);

    for (let r = 0; r < dailyCycles; r += 1) {
      const uIdx = cycleSeq % chunkUsers.length;
      const mIdx = cycleSeq % chunkMerchants.length;
      const user = chunkUsers[uIdx];
      const merchant = chunkMerchants[mIdx];
      const uState = userStates.get(user.id);
      const mState = merchantStates.get(merchant.id);

      const hasChunkPeer = chunkUsers.length >= 2;
      const peer = hasChunkPeer ? chunkUsers[(uIdx + 1) % chunkUsers.length] : fallbackPeer;
      const peerState = hasChunkPeer ? userStates.get(peer.id) : null;

      const userBankId = bankMap.get(user.id);
      const merchantBankId = bankMap.get(merchant.id);

      const mUsageKey = `${merchant.id}|${monthKey}`;
      if (!monthlyUsage.has(mUsageKey)) {
        monthlyUsage.set(mUsageKey, { merchantId: merchant.id, monthKey, qrGross: 0, withdrawn: 0 });
      }
      const mStat = monthlyUsage.get(mUsageKey);

      const cycleTag = dailyCycles === 1 ? "" : `:r${r}`;

      // 1. TOPUP (User nạp tiền từ ngân hàng liên kết)
      const topupAmount = (2 + Math.floor(rng() * 9)) * 100_000;
      const topupBefore = uState.balance;
      uState.balance += topupAmount;
      transactions.push({
        key: `${scopePrefix}:${ymd}${cycleTag}:topup`,
        transaction_type: "TOPUP",
        source_user_id: null,
        source_balance_before: null,
        source_balance_after: null,
        destination_user_id: user.id,
        dest_balance_before: topupBefore,
        dest_balance_after: uState.balance,
        amount: topupAmount,
        user_fee: 0,
        merchant_fee: 0,
        status: "SUCCESS",
        description: `Nạp tiền vào ví từ ngân hàng liên kết (${ymd})`,
        linked_bank_account_id: userBankId,
        fee_rate_snapshot: null,
        created_at: vnTimestamp(ymd, 8, Math.floor(rng() * 59), Math.floor(rng() * 59)),
      });

      // 2. PAYMENT (User thanh toán QR cho Merchant + payment_requests + payment_request_items)
      // Luân phiên theo payCount từng user (chẵn -> Ví trả sau, lẻ -> Ví chính) để mọi user đều có lịch sử trả sau
      const usePostpaid = uState.payCount % 2 === 0;
      uState.payCount += 1;

      const { items, total: payAmount } = pickItems(rng, seasonal);
      const payTs = vnTimestamp(ymd, 10 + Math.floor(rng() * 4), Math.floor(rng() * 59), Math.floor(rng() * 59));
      const { fee: qrFee, rate: qrRate } = calcMerchantQrFee(payAmount, mStat.qrGross);
      const merchNet = payAmount - qrFee;
      mStat.qrGross += payAmount;

      const payKey = `${scopePrefix}:${ymd}${cycleTag}:payment`;
      let paySrcBefore = null;
      let paySrcAfter = null;
      if (!usePostpaid) {
        if (uState.balance < payAmount) uState.balance += payAmount + 500_000;
        paySrcBefore = uState.balance;
        uState.balance -= payAmount;
        paySrcAfter = uState.balance;
      }
      const payDestBefore = mState.balance;
      mState.balance += merchNet;

      transactions.push({
        key: payKey,
        transaction_type: "PAYMENT",
        source_user_id: user.id,
        source_balance_before: paySrcBefore,
        source_balance_after: paySrcAfter,
        destination_user_id: merchant.id,
        dest_balance_before: payDestBefore,
        dest_balance_after: mState.balance,
        amount: payAmount,
        user_fee: 0,
        merchant_fee: qrFee,
        status: "SUCCESS",
        description: usePostpaid
          ? `Thanh toán đơn hàng tại ${merchant.full_name || merchant.phone} bằng Ví trả sau (${ymd})`
          : `Thanh toán QR tại ${merchant.full_name || merchant.phone} (${ymd})`,
        linked_bank_account_id: null,
        fee_rate_snapshot: {
          qr_fee_rate: qrRate,
          funding_source: usePostpaid ? "POSTPAID" : "WALLET",
          operation_type: "QR_PAYMENT",
        },
        created_at: payTs,
      });

      const prId = uuidv7();
      paymentRequests.push({
        id: prId,
        txKey: payKey,
        reference_code: `${scopePrefix}:${ymd}${cycleTag}:pr`,
        destination_user_id: merchant.id,
        amount: payAmount,
        description: `Đơn hàng ngày ${ymd} (${items.length} sản phẩm)`,
        status: "PAID",
        paid_at: payTs,
        created_at: payTs,
        order_id: `${scopePrefix}:${ymd.replace(/-/g, "")}:${cycleSeq}`,
      });

      for (const item of items) {
        paymentRequestItems.push({
          payment_request_id: prId,
          product_id: item.product_id,
          name: item.name,
          quantity: item.quantity,
          unit_price: item.unit_price,
          description: item.description,
        });
      }

      if (usePostpaid) {
        const usedBefore = uState.postpaidUsed;
        uState.postpaidUsed += payAmount;
        postpaidEntries.push({
          user_id: user.id,
          txKey: payKey,
          refTxKey: null,
          action: "PURCHASE",
          amount: payAmount,
          delta_used: payAmount,
          used_before: usedBefore,
          used_after: uState.postpaidUsed,
          cycle_month: monthKey,
          note: `[${scopePrefix}] Mua hàng trả sau ngày ${ymd}`,
          created_at: payTs,
          late_fee_tier: null,
        });
      }

      // 3. TRANSFER (User chuyển khoản P2P sang peerUser)
      const transferAmount = (1 + Math.floor(rng() * 6)) * 50_000;
      if (uState.balance < transferAmount) uState.balance += transferAmount + 500_000;
      const trSrcBefore = uState.balance;
      uState.balance -= transferAmount;

      const peerBeforeTr = peerState ? peerState.balance : fallbackPeerBalance;
      const peerAfterTr = peerBeforeTr + transferAmount;
      if (peerState) peerState.balance = peerAfterTr;
      else fallbackPeerBalance = peerAfterTr;

      transactions.push({
        key: `${scopePrefix}:${ymd}${cycleTag}:transfer`,
        transaction_type: "TRANSFER",
        source_user_id: user.id,
        source_balance_before: trSrcBefore,
        source_balance_after: uState.balance,
        destination_user_id: peer.id,
        dest_balance_before: peerBeforeTr,
        dest_balance_after: peerAfterTr,
        amount: transferAmount,
        user_fee: 0,
        merchant_fee: 0,
        status: "SUCCESS",
        description: `Chuyển tiền tới ${peer.full_name || peer.phone} (${ymd})`,
        linked_bank_account_id: null,
        fee_rate_snapshot: null,
        created_at: vnTimestamp(ymd, 14, Math.floor(rng() * 59), Math.floor(rng() * 59)),
      });

      // 4. REFUND (Merchant hoàn một phần đơn thanh toán cho User)
      const refundAmount = Math.max(10_000, Math.round((payAmount * 0.25) / 1000) * 1000);
      if (mState.balance < refundAmount) mState.balance += refundAmount + 1_000_000;
      const refSrcBefore = mState.balance;
      mState.balance -= refundAmount;
      const refDestBefore = uState.balance;
      uState.balance += refundAmount;

      transactions.push({
        key: `${scopePrefix}:${ymd}${cycleTag}:refund`,
        transaction_type: "REFUND",
        source_user_id: merchant.id,
        source_balance_before: refSrcBefore,
        source_balance_after: mState.balance,
        destination_user_id: user.id,
        dest_balance_before: refDestBefore,
        dest_balance_after: uState.balance,
        amount: refundAmount,
        user_fee: 0,
        merchant_fee: 0,
        status: "SUCCESS",
        description: `Hoàn tiền đơn hàng ngày ${ymd}`,
        linked_bank_account_id: null,
        fee_rate_snapshot: {
          exempt_reason: "SEED_REFUND",
          operation_type: "REFUND",
        },
        created_at: vnTimestamp(ymd, 16, Math.floor(rng() * 59), Math.floor(rng() * 59)),
      });

      // 5. REVERSAL (Hoàn đảo giao dịch P2P từ peerUser về User)
      const reversalAmount = Math.max(10_000, Math.round((transferAmount * 0.5) / 1000) * 1000);
      if (peerState) {
        if (peerState.balance < reversalAmount) peerState.balance += reversalAmount + 500_000;
      } else if (fallbackPeerBalance < reversalAmount) {
        fallbackPeerBalance += reversalAmount + 500_000;
      }
      const revSrcBefore = peerState ? peerState.balance : fallbackPeerBalance;
      const revSrcAfter = revSrcBefore - reversalAmount;
      if (peerState) peerState.balance = revSrcAfter;
      else fallbackPeerBalance = revSrcAfter;

      const revDestBefore = uState.balance;
      uState.balance += reversalAmount;

      transactions.push({
        key: `${scopePrefix}:${ymd}${cycleTag}:reversal`,
        transaction_type: "REVERSAL",
        source_user_id: peer.id,
        source_balance_before: revSrcBefore,
        source_balance_after: revSrcAfter,
        destination_user_id: user.id,
        dest_balance_before: revDestBefore,
        dest_balance_after: uState.balance,
        amount: reversalAmount,
        user_fee: 0,
        merchant_fee: 0,
        status: "SUCCESS",
        description: `Hoàn đảo giao dịch P2P ngày ${ymd}`,
        linked_bank_account_id: null,
        fee_rate_snapshot: {
          exempt_reason: "SEED_REVERSAL",
          operation_type: "REVERSAL",
        },
        created_at: vnTimestamp(ymd, 17, Math.floor(rng() * 59), Math.floor(rng() * 59)),
      });

      // 6. WITHDRAW (Merchant rút doanh thu về ngân hàng liên kết)
      const withdrawAmount = Math.max(50_000, Math.round((payAmount * 0.65) / 10_000) * 10_000);
      if (mState.balance < withdrawAmount) mState.balance += withdrawAmount + 1_000_000;
      const wdBefore = mState.balance;
      mState.balance -= withdrawAmount;
      mStat.withdrawn += withdrawAmount;

      transactions.push({
        key: `${scopePrefix}:${ymd}${cycleTag}:withdraw`,
        transaction_type: "WITHDRAW",
        source_user_id: merchant.id,
        source_balance_before: wdBefore,
        source_balance_after: mState.balance,
        destination_user_id: null,
        dest_balance_before: null,
        dest_balance_after: null,
        amount: withdrawAmount,
        user_fee: 0,
        merchant_fee: 0,
        status: "SUCCESS",
        description: `Merchant rút doanh thu ngày ${ymd}`,
        linked_bank_account_id: merchantBankId,
        fee_rate_snapshot: null,
        created_at: vnTimestamp(ymd, 19, Math.floor(rng() * 59), Math.floor(rng() * 59)),
      });

      cycleSeq += 1;
    }

    // Cuối mỗi tháng: chốt sao kê + tính phí + thanh toán dư nợ cho mọi user trong chunk có dư nợ > 0
    const nextDay = new Date(cur.getTime());
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const isMonthEnd = nextDay.getUTCMonth() !== cur.getUTCMonth() || nextDay > endDate;

    if (isMonthEnd) {
      for (let uIdx = 0; uIdx < chunkUsers.length; uIdx += 1) {
        const user = chunkUsers[uIdx];
        const uState = userStates.get(user.id);
        if (uState.postpaidUsed <= 0) continue;

        const billedPrincipal = uState.postpaidUsed;
        const stmtLockKey = `${user.id}|${monthKey}|STATEMENT_CLOSE`;
        if (!existingCycleLocks.has(stmtLockKey)) {
          existingCycleLocks.add(stmtLockKey);
          postpaidEntries.push({
            user_id: user.id,
            txKey: null,
            refTxKey: null,
            action: "STATEMENT_CLOSE",
            amount: billedPrincipal,
            delta_used: 0,
            used_before: uState.postpaidUsed,
            used_after: uState.postpaidUsed,
            cycle_month: monthKey,
            note: `[${scopePrefix}] Chốt sao kê kỳ ${monthKey}`,
            created_at: vnTimestamp(ymd, 21, 0, 0),
            late_fee_tier: null,
          });
        }

        const svcLockKey = `${user.id}|${monthKey}|SERVICE_FEE`;
        const canAddServiceFee = !existingCycleLocks.has(svcLockKey);
        const serviceFee = canAddServiceFee ? 20_000 : 0;
        if (canAddServiceFee) {
          existingCycleLocks.add(svcLockKey);
          const beforeSvc = uState.postpaidUsed;
          uState.postpaidUsed += serviceFee;
          postpaidEntries.push({
            user_id: user.id,
            txKey: null,
            refTxKey: null,
            action: "SERVICE_FEE",
            amount: serviceFee,
            delta_used: serviceFee,
            used_before: beforeSvc,
            used_after: uState.postpaidUsed,
            cycle_month: monthKey,
            note: `[${scopePrefix}] Phí dịch vụ ví trả sau kỳ ${monthKey}`,
            created_at: vnTimestamp(ymd, 21, 1, 0),
            late_fee_tier: null,
          });
        }

        const lateLockKey = `${user.id}|${monthKey}|LATE_FEE|1`;
        const hasLateFee = (monthNum + uIdx) % 6 === 0 && !existingCycleLocks.has(lateLockKey);
        const lateFee = hasLateFee ? 30_000 : 0;
        if (hasLateFee) {
          existingCycleLocks.add(lateLockKey);
          const beforeLate = uState.postpaidUsed;
          uState.postpaidUsed += lateFee;
          postpaidEntries.push({
            user_id: user.id,
            txKey: null,
            refTxKey: null,
            action: "LATE_FEE",
            amount: lateFee,
            delta_used: lateFee,
            used_before: beforeLate,
            used_after: uState.postpaidUsed,
            cycle_month: monthKey,
            note: `[${scopePrefix}] Phí chậm thanh toán kỳ ${monthKey}`,
            created_at: vnTimestamp(ymd, 21, 5, 0),
            late_fee_tier: 1,
          });
        }

        const totalRepay = billedPrincipal + serviceFee + lateFee;
        if (uState.balance < totalRepay) uState.balance += totalRepay + 500_000;
        const repBalBefore = uState.balance;
        uState.balance -= totalRepay;
        const repayTxKey = `${scopePrefix}:${monthKey}:u${uIdx}:postpaid_repay`;
        const repayTs = vnTimestamp(ymd, 22, 0, 0);

        transactions.push({
          key: repayTxKey,
          transaction_type: "TRANSFER",
          source_user_id: user.id,
          source_balance_before: repBalBefore,
          source_balance_after: uState.balance,
          destination_user_id: null,
          dest_balance_before: null,
          dest_balance_after: null,
          amount: totalRepay,
          user_fee: 0,
          merchant_fee: 0,
          status: "SUCCESS",
          description: `Thanh toán dư nợ Ví trả sau kỳ ${monthKey}`,
          linked_bank_account_id: null,
          fee_rate_snapshot: { operation_type: "POSTPAID_REPAY", cycle_month: monthKey },
          created_at: repayTs,
        });

        if (lateFee > 0) {
          const b = uState.postpaidUsed;
          uState.postpaidUsed -= lateFee;
          postpaidEntries.push({
            user_id: user.id,
            txKey: repayTxKey,
            refTxKey: null,
            action: "REPAY_LATE_FEE",
            amount: lateFee,
            delta_used: -lateFee,
            used_before: b,
            used_after: uState.postpaidUsed,
            cycle_month: monthKey,
            note: `[${scopePrefix}] Trả phí chậm kỳ ${monthKey}`,
            created_at: vnTimestamp(ymd, 22, 0, 1),
            late_fee_tier: 1,
          });
        }

        if (serviceFee > 0) {
          const b = uState.postpaidUsed;
          uState.postpaidUsed -= serviceFee;
          postpaidEntries.push({
            user_id: user.id,
            txKey: repayTxKey,
            refTxKey: null,
            action: "REPAY_SERVICE_FEE",
            amount: serviceFee,
            delta_used: -serviceFee,
            used_before: b,
            used_after: uState.postpaidUsed,
            cycle_month: monthKey,
            note: `[${scopePrefix}] Trả phí dịch vụ kỳ ${monthKey}`,
            created_at: vnTimestamp(ymd, 22, 0, 2),
            late_fee_tier: null,
          });
        }

        {
          const b = uState.postpaidUsed;
          uState.postpaidUsed -= billedPrincipal;
          postpaidEntries.push({
            user_id: user.id,
            txKey: repayTxKey,
            refTxKey: null,
            action: "REPAY_PRINCIPAL",
            amount: billedPrincipal,
            delta_used: -billedPrincipal,
            used_before: b,
            used_after: uState.postpaidUsed,
            cycle_month: monthKey,
            note: `[${scopePrefix}] Trả gốc kỳ ${monthKey}`,
            created_at: vnTimestamp(ymd, 22, 0, 3),
            late_fee_tier: null,
          });
        }
      }
    }

    cur.setUTCDate(cur.getUTCDate() + 1);
    dayIndex += 1;
  }

  return {
    days: dayIndex,
    transactions,
    paymentRequests,
    paymentRequestItems,
    postpaidEntries,
    monthlyUsage,
    userBalances: [...userStates.entries()].map(([id, s]) => ({ id, balance: s.balance, postpaidUsed: s.postpaidUsed })),
    merchantBalances: [...merchantStates.entries()].map(([id, s]) => ({ id, balance: s.balance })),
  };
}

async function batchInsertTransactions(client, rows) {
  const keyToId = new Map();
  for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
    const chunk = rows.slice(i, i + INSERT_BATCH_SIZE);
    const res = await client.query(
      `INSERT INTO transactions (
         transaction_type, source_user_id, source_balance_before, source_balance_after,
         destination_user_id, dest_balance_before, dest_balance_after,
         amount, user_fee, merchant_fee, status, description,
         idempotency_key, created_at, completed_at, linked_bank_account_id, fee_rate_snapshot
       )
       SELECT
         t.transaction_type::transaction_type_enum,
         t.source_user_id, t.source_balance_before, t.source_balance_after,
         t.destination_user_id, t.dest_balance_before, t.dest_balance_after,
         t.amount, t.user_fee, t.merchant_fee, t.status, t.description,
         t.idempotency_key, t.created_at, t.created_at, t.linked_bank_account_id, t.fee_rate_snapshot
       FROM UNNEST(
         $1::text[], $2::uuid[], $3::bigint[], $4::bigint[],
         $5::uuid[], $6::bigint[], $7::bigint[],
         $8::bigint[], $9::bigint[], $10::bigint[], $11::text[], $12::text[],
         $13::text[], $14::timestamptz[], $15::uuid[], $16::jsonb[]
       ) AS t(
         transaction_type, source_user_id, source_balance_before, source_balance_after,
         destination_user_id, dest_balance_before, dest_balance_after,
         amount, user_fee, merchant_fee, status, description,
         idempotency_key, created_at, linked_bank_account_id, fee_rate_snapshot
       )
       RETURNING id, idempotency_key`,
      [
        chunk.map((r) => r.transaction_type),
        chunk.map((r) => r.source_user_id),
        chunk.map((r) => r.source_balance_before),
        chunk.map((r) => r.source_balance_after),
        chunk.map((r) => r.destination_user_id),
        chunk.map((r) => r.dest_balance_before),
        chunk.map((r) => r.dest_balance_after),
        chunk.map((r) => r.amount),
        chunk.map((r) => r.user_fee),
        chunk.map((r) => r.merchant_fee),
        chunk.map((r) => r.status),
        chunk.map((r) => r.description),
        chunk.map((r) => r.key),
        chunk.map((r) => r.created_at),
        chunk.map((r) => r.linked_bank_account_id),
        chunk.map((r) => (r.fee_rate_snapshot ? JSON.stringify(r.fee_rate_snapshot) : null)),
      ],
    );
    for (const row of res.rows) {
      keyToId.set(row.idempotency_key, row.id);
    }
  }
  return keyToId;
}

async function batchInsertPaymentRequests(client, rows, keyToId) {
  for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
    const chunk = rows.slice(i, i + INSERT_BATCH_SIZE);
    await client.query(
      `INSERT INTO payment_requests (
         id, reference_code, destination_user_id, transaction_id,
         amount, description, status, expires_at, paid_at, created_at, updated_at, order_id
       )
       SELECT
         t.id, t.reference_code, t.destination_user_id, t.transaction_id,
         t.amount, t.description, t.status, t.paid_at + INTERVAL '15 minutes',
         t.paid_at, t.created_at, t.paid_at, t.order_id
       FROM UNNEST(
         $1::uuid[], $2::text[], $3::uuid[], $4::text[],
         $5::bigint[], $6::text[], $7::text[], $8::timestamptz[], $9::timestamptz[], $10::text[]
       ) AS t(
         id, reference_code, destination_user_id, transaction_id,
         amount, description, status, paid_at, created_at, order_id
       )`,
      [
        chunk.map((r) => r.id),
        chunk.map((r) => r.reference_code),
        chunk.map((r) => r.destination_user_id),
        chunk.map((r) => keyToId.get(r.txKey)),
        chunk.map((r) => r.amount),
        chunk.map((r) => r.description),
        chunk.map((r) => r.status),
        chunk.map((r) => r.paid_at),
        chunk.map((r) => r.created_at),
        chunk.map((r) => r.order_id),
      ],
    );
  }
}

async function batchInsertPaymentRequestItems(client, rows) {
  for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
    const chunk = rows.slice(i, i + INSERT_BATCH_SIZE);
    await client.query(
      `INSERT INTO payment_request_items (
         payment_request_id, product_id, name, quantity, unit_price, description
       )
       SELECT *
       FROM UNNEST(
         $1::uuid[], $2::text[], $3::text[], $4::int[], $5::bigint[], $6::text[]
       )`,
      [
        chunk.map((r) => r.payment_request_id),
        chunk.map((r) => r.product_id),
        chunk.map((r) => r.name),
        chunk.map((r) => r.quantity),
        chunk.map((r) => r.unit_price),
        chunk.map((r) => r.description),
      ],
    );
  }
}

async function batchInsertPostpaidEntries(client, rows, keyToId) {
  for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
    const chunk = rows.slice(i, i + INSERT_BATCH_SIZE);
    await client.query(
      `INSERT INTO postpaid_entries (
         user_id, tx_id, ref_tx_id, action, amount, delta_used,
         used_before, used_after, cycle_month, note, created_at, late_fee_tier
       )
       SELECT *
       FROM UNNEST(
         $1::uuid[], $2::text[], $3::text[], $4::text[], $5::bigint[], $6::bigint[],
         $7::bigint[], $8::bigint[], $9::text[], $10::text[], $11::timestamptz[], $12::smallint[]
       )`,
      [
        chunk.map((r) => r.user_id),
        chunk.map((r) => (r.txKey ? keyToId.get(r.txKey) : null)),
        chunk.map((r) => (r.refTxKey ? keyToId.get(r.refTxKey) : null)),
        chunk.map((r) => r.action),
        chunk.map((r) => r.amount),
        chunk.map((r) => r.delta_used),
        chunk.map((r) => r.used_before),
        chunk.map((r) => r.used_after),
        chunk.map((r) => r.cycle_month),
        chunk.map((r) => r.note),
        chunk.map((r) => r.created_at),
        chunk.map((r) => r.late_fee_tier),
      ],
    );
  }
}

async function upsertMonthlyUsageBulk(client, monthlyUsage) {
  const values = [...monthlyUsage.values()];
  for (let i = 0; i < values.length; i += INSERT_BATCH_SIZE) {
    const chunk = values.slice(i, i + INSERT_BATCH_SIZE);
    await client.query(
      `INSERT INTO merchant_monthly_usage (user_id, month_key, withdrawn_amount, qr_gross_amount, updated_at)
       SELECT t.user_id, t.month_key, t.withdrawn, t.qr_gross, NOW()
       FROM UNNEST($1::uuid[], $2::text[], $3::bigint[], $4::bigint[])
         AS t(user_id, month_key, withdrawn, qr_gross)
       ON CONFLICT (user_id, month_key) DO UPDATE SET
         withdrawn_amount = merchant_monthly_usage.withdrawn_amount + EXCLUDED.withdrawn_amount,
         qr_gross_amount = merchant_monthly_usage.qr_gross_amount + EXCLUDED.qr_gross_amount,
         updated_at = NOW()`,
      [
        chunk.map((v) => v.merchantId),
        chunk.map((v) => v.monthKey),
        chunk.map((v) => v.withdrawn),
        chunk.map((v) => v.qrGross),
      ],
    );
  }
}

async function cleanSeededData(client, scopeLikePrefix, noteLikePattern) {
  // Xóa theo thứ tự FK: postpaid_entries -> payment_requests (CASCADE payment_request_items) -> transactions
  const peDel = await client.query(
    `WITH del AS (
       DELETE FROM postpaid_entries
        WHERE note LIKE $1
        RETURNING user_id
     )
     SELECT COUNT(*)::int AS deleted_count,
            COALESCE(ARRAY_AGG(DISTINCT user_id), ARRAY[]::uuid[]) AS affected_users
     FROM del`,
    [noteLikePattern],
  );

  const prDel = await client.query(
    `DELETE FROM payment_requests WHERE reference_code LIKE $1`,
    [`${scopeLikePrefix}%`],
  );

  const txDel = await client.query(
    `DELETE FROM transactions WHERE idempotency_key LIKE $1`,
    [`${scopeLikePrefix}%`],
  );

  const affectedUsers = peDel.rows[0]?.affected_users || [];
  if (affectedUsers.length > 0) {
    await client.query(
      `WITH latest AS (
         SELECT DISTINCT ON (user_id) user_id, used_after
           FROM postpaid_entries
          WHERE user_id = ANY($1::uuid[])
          ORDER BY user_id, created_at DESC, id DESC
       )
       UPDATE postpaid_wallets pw
          SET used_amount = COALESCE(l.used_after, 0),
              billed_amount = LEAST(pw.billed_amount, COALESCE(l.used_after, 0)),
              service_fee_amount = 0,
              late_fee_amount = 0,
              updated_at = NOW()
         FROM UNNEST($1::uuid[]) AS u(user_id)
         LEFT JOIN latest l ON l.user_id = u.user_id
        WHERE pw.user_id = u.user_id`,
      [affectedUsers],
    );
  }

  return {
    postpaidEntriesDeleted: peDel.rows[0]?.deleted_count || 0,
    paymentRequestsDeleted: prDel.rowCount,
    transactionsDeleted: txDel.rowCount,
    postpaidWalletsSynced: affectedUsers.length,
  };
}

function printHelp() {
  console.log(`
HƯỚNG DẪN CHẠY SCRIPT SEED 10 NĂM TỰ QUÉT DB THEO CHUNK (scripts/seed_10_years_data.js)

Cú pháp:
  node scripts/seed_10_years_data.js [tùy_chọn]

Tùy chọn:
  --user-chunk=200         Số USER xử lý mỗi chunk/transaction (mặc định: 200)
  --merchant-chunk=0       Số MERCHANT mỗi chunk (mặc định: 0 = tự chia đều mọi merchant vào các chunk)
  --daily-cycles=1         Số vòng 6-loại-GD mỗi ngày trong 1 chunk (mặc định: 1)
  --start-chunk=1          Bắt đầu từ chunk số mấy (mặc định: 1)
  --max-chunks=0           Giới hạn số chunk chạy (mặc định: 0 = chạy hết; dùng 1 để test nhanh)
  --limit-users=0          Giới hạn số USER quét từ DB (mặc định: 0 = toàn bộ DB)
  --limit-merchants=0      Giới hạn số MERCHANT quét từ DB (mặc định: 0 = toàn bộ DB)
  --user-phone=<SĐT>       Lọc riêng 1 USER (tùy chọn)
  --merchant-phone=<SĐT>   Lọc riêng 1 MERCHANT (tùy chọn)
  --years=10               Số năm ngược từ hôm qua (mặc định: 10)
  --from=YYYY-MM-DD        Ngày bắt đầu tùy chỉnh (ghi đè --years)
  --to=YYYY-MM-DD          Ngày kết thúc tùy chỉnh (mặc định: hôm qua theo GMT+7)
  --dry-run                Chạy trong transaction rồi ROLLBACK từng chunk (không ghi DB)
  --clean                  Xóa sạch toàn bộ dữ liệu seed10y trước đó (không thêm mới)
  --env=.env               File biến môi trường (mặc định: .env)
  --help, -h               Hiển thị hướng dẫn
`);
}

async function scanAccounts(pool, opts) {
  const userParams = [];
  let userSql = `SELECT id, phone, full_name, balance FROM users WHERE role = 'USER'`;
  if (opts.userPhone) {
    userParams.push(opts.userPhone);
    userSql += ` AND phone = $${userParams.length}`;
  }
  userSql += ` ORDER BY created_at ASC, id ASC`;
  if (opts.limitUsers > 0) {
    userParams.push(opts.limitUsers);
    userSql += ` LIMIT $${userParams.length}`;
  }

  const merchParams = [];
  let merchSql = `SELECT id, phone, full_name, balance FROM users WHERE role = 'MERCHANT'`;
  if (opts.merchantPhone) {
    merchParams.push(opts.merchantPhone);
    merchSql += ` AND phone = $${merchParams.length}`;
  }
  merchSql += ` ORDER BY created_at ASC, id ASC`;
  if (opts.limitMerchants > 0) {
    merchParams.push(opts.limitMerchants);
    merchSql += ` LIMIT $${merchParams.length}`;
  }

  const [uRes, mRes] = await Promise.all([
    pool.query(userSql, userParams),
    pool.query(merchSql, merchParams),
  ]);
  return { users: uRes.rows, merchants: mRes.rows };
}

async function main() {
  const opts = parseCliArgs(process.argv);
  if (opts.help) {
    printHelp();
    return;
  }

  const envPath = path.resolve(__dirname, "..", opts.envFile);
  if (!fs.existsSync(envPath)) {
    throw new Error(`Không tìm thấy file môi trường: ${envPath}`);
  }
  require("dotenv").config({ path: envPath, override: true });

  const pool = require("../src/config/database");
  const t0 = Date.now();

  try {
    if (opts.clean) {
      const isPair = Boolean(opts.userPhone && opts.merchantPhone);
      const scopeLike = isPair
        ? `${SEED_TAG}:${opts.userPhone}:${opts.merchantPhone}:`
        : `${SEED_TAG}:`;
      const noteLike = isPair
        ? `[${SEED_TAG}:${opts.userPhone}:${opts.merchantPhone}]%`
        : `[${SEED_TAG}:%`;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const cleaned = await cleanSeededData(client, scopeLike, noteLike);
        if (opts.dryRun) {
          await client.query("ROLLBACK");
          console.log("🧪 [DRY-RUN CLEAN] Sẽ xóa:", cleaned);
        } else {
          await client.query("COMMIT");
          console.log("✅ Đã xóa sạch dữ liệu seed10y:", cleaned);
        }
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      return;
    }

    const { users, merchants } = await scanAccounts(pool, opts);
    if (users.length === 0) throw new Error("Không tìm thấy tài khoản USER phù hợp trong DB.");
    if (merchants.length === 0) throw new Error("Không tìm thấy tài khoản MERCHANT phù hợp trong DB.");

    const bankRes = await pool.query(
      `SELECT id FROM banks WHERE is_active = true ORDER BY created_at ASC LIMIT 1`,
    );
    if (bankRes.rowCount === 0) {
      throw new Error("Bảng banks chưa có ngân hàng active nào để liên kết.");
    }
    const defaultBankId = bankRes.rows[0].id;

    // Fallback peer cho trường hợp chunk chỉ có 1 USER
    const fallbackPeer = users.length >= 2 ? users[1] : merchants[0];

    const { startDate, endDate } = resolveDateRange(opts);
    const startIso = `${formatYmd(startDate)}T00:00:00+07:00`;
    const endMonthKey = formatYmd(endDate).slice(0, 7);

    const allChunks = buildAccountChunks(users, merchants, opts.userChunk, opts.merchantChunk);
    const startIdx = opts.startChunk - 1;
    if (startIdx >= allChunks.length) {
      throw new Error(`--start-chunk=${opts.startChunk} vượt quá tổng số chunk (${allChunks.length}).`);
    }
    const endIdx = opts.maxChunks > 0 ? Math.min(allChunks.length, startIdx + opts.maxChunks) : allChunks.length;
    const selectedChunks = allChunks.slice(startIdx, endIdx);

    console.log(
      `🔎 Quét DB: ${users.length} USER, ${merchants.length} MERCHANT -> ${allChunks.length} chunk ` +
        `(chạy chunk ${opts.startChunk}..${endIdx}, khoảng ${formatYmd(startDate)} -> ${formatYmd(endDate)}, ` +
        `daily-cycles=${opts.dailyCycles}${opts.dryRun ? ", DRY-RUN" : ""})`,
    );

    const isSinglePairFilter = Boolean(opts.userPhone && opts.merchantPhone && allChunks.length === 1);
    const totals = {
      chunksProcessed: 0,
      chunksSkipped: 0,
      transactions: 0,
      payment_requests: 0,
      payment_request_items: 0,
      postpaid_entries: 0,
    };

    for (const chunk of selectedChunks) {
      const cStart = Date.now();
      const scopePrefix = isSinglePairFilter
        ? `${SEED_TAG}:${opts.userPhone}:${opts.merchantPhone}`
        : `${SEED_TAG}:c${String(chunk.chunkNo).padStart(4, "0")}`;

      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        const dupCheck = await client.query(
          `SELECT 1 FROM transactions WHERE idempotency_key LIKE $1 LIMIT 1`,
          [`${scopePrefix}:%`],
        );
        if (dupCheck.rowCount > 0) {
          await client.query("ROLLBACK");
          totals.chunksSkipped += 1;
          console.log(
            `⏭️ [Chunk ${chunk.chunkNo}/${allChunks.length}] Đã tồn tại (${scopePrefix}), bỏ qua.`,
          );
          continue;
        }

        // Lấy số dư mới nhất từ DB cho các tài khoản thuộc chunk này
        const chunkAccIds = [...new Set([...chunk.users.map((u) => u.id), ...chunk.merchants.map((m) => m.id)])];
        const freshBalRes = await client.query(
          `SELECT id, balance FROM users WHERE id = ANY($1::uuid[])`,
          [chunkAccIds],
        );
        const balById = new Map(freshBalRes.rows.map((r) => [r.id, Number(r.balance || 0)]));
        const chunkUsers = chunk.users.map((u) => ({ ...u, balance: balById.get(u.id) ?? Number(u.balance || 0) }));
        const chunkMerchants = chunk.merchants.map((m) => ({ ...m, balance: balById.get(m.id) ?? Number(m.balance || 0) }));

        const bankMap = await ensureLinkedBanksBulk(client, [...chunkUsers, ...chunkMerchants], defaultBankId);
        const postpaidMap = await ensurePostpaidWalletsBulk(client, chunkUsers, startIso);
        const existingCycleLocks = await loadExistingPostpaidCycleLocks(client, chunkUsers);

        const ds = buildChunkDataset({
          chunkUsers,
          chunkMerchants,
          fallbackPeer,
          bankMap,
          postpaidMap,
          existingCycleLocks,
          startDate,
          endDate,
          scopePrefix,
          dailyCycles: opts.dailyCycles,
          rngSeed: 20261201 + chunk.chunkNo * 7919,
        });

        const keyToId = await batchInsertTransactions(client, ds.transactions);
        await batchInsertPaymentRequests(client, ds.paymentRequests, keyToId);
        await batchInsertPaymentRequestItems(client, ds.paymentRequestItems);
        await batchInsertPostpaidEntries(client, ds.postpaidEntries, keyToId);
        await upsertMonthlyUsageBulk(client, ds.monthlyUsage);

        // Cập nhật số dư cuối cùng theo batch
        const balUpdates = [...ds.userBalances, ...ds.merchantBalances];
        await client.query(
          `UPDATE users u
              SET balance = v.balance, updated_at = NOW()
             FROM UNNEST($1::uuid[], $2::bigint[]) AS v(id, balance)
            WHERE u.id = v.id`,
          [balUpdates.map((x) => x.id), balUpdates.map((x) => x.balance)],
        );

        await client.query(
          `UPDATE postpaid_wallets pw
              SET used_amount = v.used_amount,
                  billed_amount = 0,
                  service_fee_amount = 0,
                  late_fee_amount = 0,
                  current_cycle_month = $3,
                  updated_at = NOW()
             FROM UNNEST($1::uuid[], $2::bigint[]) AS v(user_id, used_amount)
            WHERE pw.user_id = v.user_id`,
          [
            ds.userBalances.map((x) => x.id),
            ds.userBalances.map((x) => x.postpaidUsed),
            endMonthKey,
          ],
        );

        if (opts.dryRun) {
          await client.query("ROLLBACK");
        } else {
          await client.query("COMMIT");
        }

        totals.chunksProcessed += 1;
        totals.transactions += ds.transactions.length;
        totals.payment_requests += ds.paymentRequests.length;
        totals.payment_request_items += ds.paymentRequestItems.length;
        totals.postpaid_entries += ds.postpaidEntries.length;

        const sec = ((Date.now() - cStart) / 1000).toFixed(2);
        console.log(
          `${opts.dryRun ? "🧪" : "✅"} [Chunk ${chunk.chunkNo}/${allChunks.length}] ` +
            `users=${chunkUsers.length}, merchants=${chunkMerchants.length}, ` +
            `tx=${ds.transactions.length}, items=${ds.paymentRequestItems.length}, ` +
            `postpaid=${ds.postpaidEntries.length} (${sec}s${opts.dryRun ? ", ROLLBACK" : ""})`,
        );
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }

    const totalSec = ((Date.now() - t0) / 1000).toFixed(2);
    console.log(
      opts.dryRun ? "🧪 [DRY-RUN] Hoàn tất kiểm tra (không ghi DB):" : "🎉 Hoàn tất seed 10 năm:",
      { ...totals, elapsed: `${totalSec}s` },
    );
  } finally {
    await pool.end();
  }
}

module.exports = {
  parseCliArgs,
  resolveDateRange,
  buildAccountChunks,
  buildChunkDataset,
  calcMerchantQrFee,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(`❌ Lỗi: ${err.message}`);
    process.exit(1);
  });
}
