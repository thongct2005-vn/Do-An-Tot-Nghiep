const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const mongoose = require("mongoose");
const pool = require("../src/config/database");
const { UserLoginEvent } = require("../src/models/mongo/userLoginEvent.model");
const {
  LoginStatsDailyUser,
  backfillLoginStatsDailyUsers,
} = require("../src/models/mongo/loginStatsDailyUser.model");
const {
  addDaysToDateStr,
  getCurrentMonthBoundsInVietnam,
} = require("../src/utils/common/dateRange");
const adminUserService = require("../src/admin/user/user.service");

function parseRangesArg(rawValue, defaultMin, defaultMax) {
  const parts = String(rawValue || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const ranges = [];
  for (const part of parts) {
    const [start, end, minStr, maxStr] = part.split(":").map((s) => s.trim());
    if (!start || !end) {
      throw new Error(`Khoảng ngày không hợp lệ trong --ranges: "${part}" (cần YYYY-MM-DD:YYYY-MM-DD)`);
    }
    const minPerDay = minStr ? Math.max(1, Number(minStr) || defaultMin) : defaultMin;
    const maxPerDay = maxStr ? Math.max(minPerDay, Number(maxStr) || defaultMax) : defaultMax;
    ranges.push({ start, end, minPerDay, maxPerDay });
  }
  return ranges;
}

function parseArgs(argv = []) {
  const args = {
    start: "2024-01-01",
    end: null,
    minPerDay: 35,
    maxPerDay: 70,
    reset: false,
    append: false,
    seedBatch: null,
    ranges: null,
  };

  for (const raw of argv) {
    if (raw === "--reset") {
      args.reset = true;
    } else if (raw === "--append") {
      args.append = true;
    } else if (raw.startsWith("--seed-batch=")) {
      args.seedBatch = raw.slice("--seed-batch=".length).trim() || null;
    } else if (raw.startsWith("--start=")) {
      args.start = raw.slice("--start=".length).trim();
    } else if (raw.startsWith("--end=")) {
      args.end = raw.slice("--end=".length).trim();
    } else if (raw.startsWith("--ranges=")) {
      args.ranges = raw.slice("--ranges=".length).trim();
    } else if (raw.startsWith("--min-per-day=")) {
      args.minPerDay = Math.max(1, Number(raw.slice("--min-per-day=".length)) || 35);
    } else if (raw.startsWith("--max-per-day=")) {
      args.maxPerDay = Math.max(args.minPerDay, Number(raw.slice("--max-per-day=".length)) || 70);
    }
  }

  return args;
}

function createPrng(seed = 20240101) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function validateRange(startDate, endDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    throw new Error(`Định dạng ngày không hợp lệ (cần YYYY-MM-DD): ${startDate} .. ${endDate}`);
  }
  if (startDate > endDate) {
    throw new Error(`startDate (${startDate}) phải <= endDate (${endDate})`);
  }
}

/**
 * Tìm số lượng phần tử đầu tiên trong mảng users đã sort theo created_date ASC có created_date <= currDate.
 */
function countEligibleUsersUpToDate(sortedUsers, currDate) {
  let lo = 0;
  let hi = sortedUsers.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedUsers[mid].createdDate <= currDate) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Nạp sự kiện đăng nhập Mobile App vào MongoDB (hỗ trợ chế độ mặc định, --reset và --append nối tiếp theo khoảng ngày).
 */
async function seedUserLoginEvents(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const todayVn = getCurrentMonthBoundsInVietnam(now).endDate;
  const db = options.db || pool;
  const reuseConnections = Boolean(options.reuseConnections);
  const silent = Boolean(options.silent);
  const log = (...a) => {
    if (!silent) console.log(...a);
  };

  const defaultMin = Math.max(1, Number(options.minPerDay) || 35);
  const defaultMax = Math.max(defaultMin, Number(options.maxPerDay) || 70);
  const reset = Boolean(options.reset);
  const append = Boolean(options.append);
  const seedBatch = options.seedBatch ? String(options.seedBatch).trim() : null;

  if (reset && append) {
    throw new Error("Không thể dùng đồng thời --reset và --append.");
  }

  let ranges;
  if (Array.isArray(options.ranges) && options.ranges.length > 0) {
    ranges = options.ranges.map((r) => ({
      start: r.start,
      end: r.end || todayVn,
      minPerDay: Math.max(1, Number(r.minPerDay) || defaultMin),
      maxPerDay: Math.max(
        Math.max(1, Number(r.minPerDay) || defaultMin),
        Number(r.maxPerDay) || defaultMax,
      ),
    }));
  } else if (typeof options.ranges === "string" && options.ranges.trim()) {
    ranges = parseRangesArg(options.ranges, defaultMin, defaultMax);
  } else {
    ranges = [
      {
        start: options.start || "2024-01-01",
        end: options.end || todayVn,
        minPerDay: defaultMin,
        maxPerDay: defaultMax,
      },
    ];
  }

  for (const r of ranges) {
    validateRange(r.start, r.end);
  }

  const shouldConnectMongo = mongoose.connection.readyState !== 1;
  if (shouldConnectMongo) {
    const uri = process.env.MONGODB_URI;
    if (!uri) {
      throw new Error("MONGODB_URI is required");
    }
    await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 5000,
      bufferCommands: false,
    });
  }

  try {
    if (append) {
      if (seedBatch) {
        const existingBatchCount = await UserLoginEvent.collection.countDocuments({
          seed_batch: seedBatch,
        });
        if (existingBatchCount > 0) {
          log(
            `Đã tồn tại ${existingBatchCount} bản ghi user_login_events với seed_batch="${seedBatch}". Bỏ qua để tránh trùng lặp.`,
          );
          return {
            skipped: true,
            reason: "seed_batch_exists",
            seedBatch,
            existingBatchCount,
            totalInserted: 0,
          };
        }
      }
    } else {
      const existingCount = await UserLoginEvent.collection.countDocuments({});
      if (existingCount > 0 && !reset) {
        log(
          `Đã tồn tại ${existingCount} bản ghi trong user_login_events. Bỏ qua để tránh trùng lặp (chạy lại với --reset hoặc --append).`,
        );
        return {
          skipped: true,
          reason: "collection_not_empty",
          existingCount,
          totalInserted: 0,
        };
      }
    }

    let usersRes = await db.query(
      "SELECT id, TO_CHAR(created_at, 'YYYY-MM-DD') AS created_date FROM users WHERE role = 'USER' AND status = 'ACTIVE' ORDER BY created_at ASC, id ASC",
    );
    if (usersRes.rows.length === 0) {
      usersRes = await db.query(
        "SELECT id, TO_CHAR(created_at, 'YYYY-MM-DD') AS created_date FROM users WHERE role = 'USER' ORDER BY created_at ASC, id ASC",
      );
    }
    const sortedUsers = usersRes.rows.map((r) => ({
      id: String(r.id),
      createdDate: String(r.created_date || "2022-01-01"),
    }));
    if (sortedUsers.length === 0) {
      throw new Error("Không tìm thấy tài khoản USER nào trong PostgreSQL để gán lượt đăng nhập.");
    }

    if (reset) {
      await UserLoginEvent.collection.deleteMany({});
      await LoginStatsDailyUser.collection.deleteMany({});
      log("Đã xóa dữ liệu cũ trong user_login_events và login_stats_daily_users.");
    }

    const prngSeed = Number(options.seed) || (append ? 20220101 : 20240101);
    const rand = createPrng(prngSeed);

    const BATCH_SIZE = 5000;
    let batch = [];
    let totalInserted = 0;
    let totalDays = 0;

    for (const range of ranges) {
      let currDate = range.start;
      while (currDate <= range.end) {
        totalDays += 1;
        const dayStartMs = Date.parse(`${currDate}T00:00:00.000+07:00`);
        const earliestMs = dayStartMs + 6 * 3600 * 1000; // 06:00 GMT+7
        const fullDayEndMs = dayStartMs + 23 * 3600 * 1000 + 55 * 60 * 1000; // 23:55 GMT+7

        let windowStartMs = earliestMs;
        let windowEndMs = fullDayEndMs;
        let dayCount =
          range.minPerDay + Math.floor(rand() * (range.maxPerDay - range.minPerDay + 1));

        if (currDate === todayVn) {
          const safeNowMs = now.getTime() - 60 * 1000;
          if (safeNowMs <= dayStartMs + 60 * 1000) {
            windowStartMs = dayStartMs + 1000;
            windowEndMs = Math.max(windowStartMs + 1000, now.getTime());
            dayCount = Math.max(5, Math.floor(range.minPerDay * 0.25));
          } else {
            if (safeNowMs < earliestMs) {
              windowStartMs = dayStartMs + 60 * 1000;
            }
            windowEndMs = Math.min(fullDayEndMs, safeNowMs);
            const elapsedRatio = Math.max(
              0.2,
              Math.min(1, (windowEndMs - windowStartMs) / (fullDayEndMs - earliestMs)),
            );
            dayCount = Math.max(10, Math.round(dayCount * elapsedRatio));
          }
        }

        // Chỉ chọn trong tập USER đã tồn tại tính tới currDate (fallback toàn bộ nếu DB chưa có user cũ)
        const eligibleCount = countEligibleUsersUpToDate(sortedUsers, currDate);
        const poolLen = eligibleCount > 0 ? eligibleCount : sortedUsers.length;
        const frequentSize = Math.min(
          poolLen,
          Math.max(25, Math.min(1200, Math.floor(poolLen * 0.18))),
        );

        const dayUsedUsers = [];
        for (let i = 0; i < dayCount; i += 1) {
          let chosenUserId;
          if (dayUsedUsers.length > 0 && rand() < 0.28) {
            chosenUserId = dayUsedUsers[Math.floor(rand() * dayUsedUsers.length)];
          } else if (rand() < 0.65) {
            // Ưu tiên nhóm user thường xuyên trong nhóm đầu của pool hợp lệ (tạo lặp DAU/MAU tự nhiên)
            const idx = Math.floor(rand() * frequentSize);
            chosenUserId = sortedUsers[idx].id;
          } else {
            const idx = Math.floor(rand() * poolLen);
            chosenUserId = sortedUsers[idx].id;
          }
          dayUsedUsers.push(chosenUserId);

          const tsMs = Math.floor(
            windowStartMs + rand() * Math.max(1000, windowEndMs - windowStartMs),
          );
          const doc = {
            user_id: chosenUserId,
            status: "SUCCESS",
            logged_in_at: new Date(tsMs),
          };
          if (seedBatch) {
            doc.seed_batch = seedBatch;
          }
          batch.push(doc);

          if (batch.length >= BATCH_SIZE) {
            await UserLoginEvent.collection.insertMany(batch, { ordered: false });
            totalInserted += batch.length;
            batch = [];
          }
        }

        currDate = addDaysToDateStr(currDate, 1);
      }
    }

    if (batch.length > 0) {
      await UserLoginEvent.collection.insertMany(batch, { ordered: false });
      totalInserted += batch.length;
      batch = [];
    }

    await UserLoginEvent.createIndexes();
    const backfillRes = await backfillLoginStatsDailyUsers({ now });

    const overallStart = ranges.map((r) => r.start).sort()[0];
    const overallEnd = ranges.map((r) => r.end).sort()[ranges.length - 1];
    const overallStats = await adminUserService.getLoginStats({
      start_date: overallStart,
      end_date: overallEnd,
      now,
    });
    const currentMonthBounds = getCurrentMonthBoundsInVietnam(now);
    const currentMonthStats = await adminUserService.getLoginStats({
      start_date: currentMonthBounds.startDate,
      end_date: currentMonthBounds.endDate,
      now,
    });

    const summary = {
      skipped: false,
      mode: append ? "append" : reset ? "reset" : "initial",
      seedBatch,
      ranges,
      totalDays,
      activePgUsers: sortedUsers.length,
      totalInserted,
      backfill: backfillRes,
      overallSummary: overallStats.summary,
      overallBucketsCount: overallStats.buckets.length,
      currentMonthRange: currentMonthBounds,
      currentMonthSummary: currentMonthStats.summary,
    };

    log("Seed user_login_events hoàn tất:", summary);
    return summary;
  } finally {
    if (!reuseConnections) {
      const cleanup = [];
      if (db === pool) cleanup.push(pool.end());
      if (shouldConnectMongo) cleanup.push(mongoose.disconnect());
      await Promise.allSettled(cleanup);
    }
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  seedUserLoginEvents(args).catch((err) => {
    console.error("Seed user_login_events thất bại:", err);
    process.exit(1);
  });
}

module.exports = {
  seedUserLoginEvents,
  parseArgs,
  parseRangesArg,
  countEligibleUsersUpToDate,
};
