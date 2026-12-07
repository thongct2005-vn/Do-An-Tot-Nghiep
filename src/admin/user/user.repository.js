// user.repository.js: Truy vấn thống kê/quản lý người dùng (PostgreSQL & MongoDB) và thực thi P2P/Nạp/Rút hộ Admin.
const crypto = require("node:crypto");
const { uuidv7 } = require("uuidv7");
const pool = require("../../config/database");
const { insertAdminChangeHistoryTx } = require("../shared/adminAuditRepo");
const mongoose = require("mongoose");
const {
  UserLoginEvent,
} = require("../../models/mongo/userLoginEvent.model");
const {
  LoginStatsDailyUser,
  LoginStatsRollupState,
  advanceLoginRollupCutoff,
} = require("../../models/mongo/loginStatsDailyUser.model");
const { computeHybridWindow } = require("../dashboard/dashboardRollup");
const { getCurrentMonthBoundsInVietnam } = require("../../utils/common/dateRange");
const { claimEmail } = require("../../utils/db/postgres");
const TransactionRepository = require("../../modules/transaction/transaction.repository");
const { httpError } = require("../../utils/common/http");
const { maskPhone } = require("../../utils/common/text");
const { assertDailyLimit, getDailyUsage } = require("../../utils/limits/dailyLimit");
const { buildAdminPostpaidEntryLateralJoinSql } = require("../transaction/transaction.queries");

const adminUserRepository = {
  async getUserStats() {
    const result = await pool.query(`
      SELECT
        COUNT(*)::INT AS total_count,
        COUNT(*) FILTER (WHERE status = 'ACTIVE')::INT AS active_count,
        COUNT(*) FILTER (WHERE status = 'BLOCKED')::INT AS suspended_count
      FROM users
      WHERE role = 'USER'
    `);
    return result.rows[0];
  },

  /**
   * Truy vấn sự kiện đăng nhập Mobile App thành công theo mô hình Hybrid Rollup trên MongoDB:
   * - Ngày đã khép (< rollup_until_instant) đọc từ login_stats_daily_users
   * - Phần mới (>= splitInstant) hoặc groupBy='hour' đọc từ user_login_events
   * Toàn bộ phép đếm unique_users chạy trong MongoDB ($group + $facet), không trả mảng $addToSet về Node.
   */
  async getLoginStatsRows({
    startInstant,
    nextDayInstant,
    groupBy,
    now,
    summaryOnly = false,
  }) {
    if (mongoose.connection.readyState !== 1) {
      throw httpError(503, "Dữ liệu đăng nhập tạm thời không khả dụng");
    }

    const buildTailBucketExpr = (mode) => {
      if (mode === "hour") {
        return {
          $dateToString: {
            format: "%Y-%m-%d %H",
            date: "$logged_in_at",
            timezone: "Asia/Ho_Chi_Minh",
          },
        };
      }
      if (mode === "month") {
        return {
          $dateToString: {
            format: "%Y-%m",
            date: "$logged_in_at",
            timezone: "Asia/Ho_Chi_Minh",
          },
        };
      }
      if (mode === "week") {
        return {
          $dateToString: {
            format: "%Y-%m-%d",
            date: {
              $dateTrunc: {
                date: "$logged_in_at",
                unit: "week",
                startOfWeek: "monday",
                timezone: "Asia/Ho_Chi_Minh",
              },
            },
            timezone: "Asia/Ho_Chi_Minh",
          },
        };
      }
      return {
        $dateToString: {
          format: "%Y-%m-%d",
          date: "$logged_in_at",
          timezone: "Asia/Ho_Chi_Minh",
        },
      };
    };

    const buildSummaryOnlyStages = () => [
      {
        $group: {
          _id: "$user_id",
          cnt: { $sum: "$cnt" },
        },
      },
      {
        $group: {
          _id: null,
          total_logins: { $sum: "$cnt" },
          unique_users: { $sum: 1 },
        },
      },
    ];

    const buildFacetStages = ({ alreadyUniquePerBucketUser = false } = {}) => {
      if (alreadyUniquePerBucketUser) {
        return [
          {
            $facet: {
              buckets: [
                {
                  $group: {
                    _id: "$bucket_key",
                    total_logins: { $sum: "$cnt" },
                    unique_users: { $sum: 1 },
                  },
                },
                { $sort: { _id: 1 } },
              ],
              summary: [
                {
                  $group: {
                    _id: "$user_id",
                    cnt: { $sum: "$cnt" },
                  },
                },
                {
                  $group: {
                    _id: null,
                    total_logins: { $sum: "$cnt" },
                    unique_users: { $sum: 1 },
                  },
                },
              ],
            },
          },
        ];
      }

      // Gộp trước theo (bucket_key, user_id) 1 lần để thu nhỏ mạnh đầu vào trước khi rẽ $facet
      return [
        {
          $group: {
            _id: { bucket_key: "$bucket_key", user_id: "$user_id" },
            cnt: { $sum: "$cnt" },
          },
        },
        {
          $facet: {
            buckets: [
              {
                $group: {
                  _id: "$_id.bucket_key",
                  total_logins: { $sum: "$cnt" },
                  unique_users: { $sum: 1 },
                },
              },
              { $sort: { _id: 1 } },
            ],
            summary: [
              {
                $group: {
                  _id: "$_id.user_id",
                  cnt: { $sum: "$cnt" },
                },
              },
              {
                $group: {
                  _id: null,
                  total_logins: { $sum: "$cnt" },
                  unique_users: { $sum: 1 },
                },
              },
            ],
          },
        },
      ];
    };

    const buildTailStages = (fromInstant, toInstant, mode, isSummaryOnly) => [
      {
        $match: {
          status: "SUCCESS",
          logged_in_at: {
            $gte: fromInstant,
            $lt: toInstant,
          },
        },
      },
      isSummaryOnly
        ? {
            $group: {
              _id: "$user_id",
              cnt: { $sum: 1 },
            },
          }
        : {
            $group: {
              _id: {
                bucket_key: buildTailBucketExpr(mode),
                user_id: "$user_id",
              },
              cnt: { $sum: 1 },
            },
          },
      isSummaryOnly
        ? {
            $project: {
              _id: 0,
              user_id: "$_id",
              cnt: 1,
            },
          }
        : {
            $project: {
              _id: 0,
              bucket_key: "$_id.bucket_key",
              user_id: "$_id.user_id",
              cnt: 1,
            },
          },
    ];

    try {
      let facetResult;

      if (groupBy === "hour") {
        const tailPipeline = buildTailStages(
          startInstant,
          nextDayInstant,
          "hour",
          summaryOnly,
        );
        if (summaryOnly) {
          const rows = await UserLoginEvent.collection
            .aggregate([...tailPipeline, ...buildSummaryOnlyStages()], {
              allowDiskUse: true,
            })
            .toArray();
          facetResult = { buckets: [], summary: rows };
        } else {
          const rows = await UserLoginEvent.collection
            .aggregate(
              [
                ...tailPipeline,
                ...buildFacetStages({ alreadyUniquePerBucketUser: true }),
              ],
              { allowDiskUse: true },
            )
            .toArray();
          facetResult = rows[0] || {};
        }
      } else {
        const advanceRes = await advanceLoginRollupCutoff({ now });
        const rollupUntilInstant = advanceRes?.rollupUntilInstant
          ? new Date(advanceRes.rollupUntilInstant)
          : null;

        const { useRollup, useTail, splitInstant } = computeHybridWindow(
          startInstant,
          nextDayInstant,
          rollupUntilInstant,
        );

        const rollupBucketField =
          groupBy === "week"
            ? "$week_vn"
            : groupBy === "month"
              ? "$month_vn"
              : "$date_vn";

        if (useRollup) {
          const startDateVn =
            getCurrentMonthBoundsInVietnam(startInstant).endDate;
          const splitDateVn =
            getCurrentMonthBoundsInVietnam(splitInstant).endDate;

          const pipeline = [
            {
              $match: {
                date_vn: {
                  $gte: startDateVn,
                  $lt: splitDateVn,
                },
              },
            },
            {
              $project: summaryOnly
                ? {
                    _id: 0,
                    user_id: "$user_id",
                    cnt: "$login_count",
                  }
                : {
                    _id: 0,
                    bucket_key: rollupBucketField,
                    user_id: "$user_id",
                    cnt: "$login_count",
                  },
            },
          ];

          if (useTail) {
            pipeline.push({
              $unionWith: {
                coll: UserLoginEvent.collection.collectionName,
                pipeline: buildTailStages(
                  splitInstant,
                  nextDayInstant,
                  groupBy,
                  summaryOnly,
                ),
              },
            });
          }

          if (summaryOnly) {
            pipeline.push(...buildSummaryOnlyStages());
            const rows = await LoginStatsDailyUser.collection
              .aggregate(pipeline, { allowDiskUse: true })
              .toArray();
            facetResult = { buckets: [], summary: rows };
          } else {
            pipeline.push(
              ...buildFacetStages({
                alreadyUniquePerBucketUser: !useTail && groupBy === "day",
              }),
            );
            const rows = await LoginStatsDailyUser.collection
              .aggregate(pipeline, { allowDiskUse: true })
              .toArray();
            facetResult = rows[0] || {};
          }
        } else if (useTail) {
          const tailPipeline = buildTailStages(
            splitInstant,
            nextDayInstant,
            groupBy,
            summaryOnly,
          );
          if (summaryOnly) {
            const rows = await UserLoginEvent.collection
              .aggregate([...tailPipeline, ...buildSummaryOnlyStages()], {
                allowDiskUse: true,
              })
              .toArray();
            facetResult = { buckets: [], summary: rows };
          } else {
            const rows = await UserLoginEvent.collection
              .aggregate(
                [
                  ...tailPipeline,
                  ...buildFacetStages({ alreadyUniquePerBucketUser: true }),
                ],
                { allowDiskUse: true },
              )
              .toArray();
            facetResult = rows[0] || {};
          }
        } else {
          facetResult = {};
        }
      }

      const rawSummary = facetResult.summary?.[0];
      return {
        buckets: (facetResult.buckets || []).map((b) => ({
          _id: String(b._id || ""),
          total_logins: Number(b.total_logins || 0),
          unique_users: Number(b.unique_users || 0),
        })),
        summary: {
          total_logins: Number(rawSummary?.total_logins || 0),
          unique_users: Number(rawSummary?.unique_users || 0),
        },
      };
    } catch (err) {
      if (
        mongoose.connection.readyState !== 1 ||
        /Mongo(Network|ServerSelection|Timeout)|MongooseServerSelection/.test(
          err?.name || "",
        )
      ) {
        throw httpError(503, "Dữ liệu đăng nhập tạm thời không khả dụng");
      }
      throw err;
    }
  },

  async getUsers({
    search,
    status,
    sortBy = "created_at",
    sortDir = "DESC",
    limit = 10,
    offset = 0,
  }) {
    const conditions = ["u.role = 'USER'"];
    const params = [];

    if (status && status !== "ALL") {
      params.push(status);
      conditions.push(`u.status = $${params.length}`);
    }

    if (search && search.trim() !== "") {
      params.push(`%${search.trim()}%`);
      conditions.push(
        `(u.full_name ILIKE $${params.length} OR u.phone LIKE $${params.length} OR u.email ILIKE $${params.length} OR u.id::TEXT LIKE $${params.length})`
      );
    }

    const whereClause = conditions.join(" AND ");
    const safeDir =
      String(sortDir || "DESC").trim().toUpperCase() === "ASC" ? "ASC" : "DESC";
    const orderByMap = {
      created_at: `u.created_at ${safeDir}, u.id ${safeDir}`,
    };
    const orderByClause =
      orderByMap[sortBy] || `u.created_at ${safeDir}, u.id ${safeDir}`;

    const countResult = await pool.query(
      `
      SELECT COUNT(*)::INT AS total
      FROM users u
      WHERE ${whereClause}
      `,
      params
    );
    const total = countResult.rows[0]?.total || 0;

    const queryParams = [...params];
    queryParams.push(limit);
    const limitIndex = queryParams.length;
    queryParams.push(offset);
    const offsetIndex = queryParams.length;

    const itemsResult = await pool.query(
      `
      WITH paged_users AS (
        SELECT
          u.id,
          u.full_name,
          u.email,
          u.phone,
          u.balance,
          u.status,
          u.created_at,
          u.updated_at
        FROM users u
        WHERE ${whereClause}
        ORDER BY ${orderByClause}
        LIMIT $${limitIndex} OFFSET $${offsetIndex}
      )
      SELECT 
        u.id,
        u.full_name,
        u.email,
        u.phone,
        u.balance,
        u.status,
        u.created_at,
        u.updated_at,
        k.status AS kyc_status,
        lba_bank.name AS default_bank_name,
        lba_bank.account_number AS default_bank_account
      FROM paged_users u
      LEFT JOIN LATERAL (
        SELECT uk.status
        FROM user_kyc uk
        WHERE uk.user_id = u.id
        ORDER BY uk.updated_at DESC NULLS LAST, uk.created_at DESC NULLS LAST
        LIMIT 1
      ) k ON true
      LEFT JOIN LATERAL (
        SELECT lba.account_number, b.name
        FROM linked_bank_accounts lba
        JOIN banks b ON lba.bank_id = b.id
        WHERE lba.user_id = u.id AND lba.status = 'ACTIVE'
        ORDER BY lba.is_default DESC, lba.created_at DESC
        LIMIT 1
      ) lba_bank ON true
      ORDER BY ${orderByClause}
      `,
      queryParams
    );

    return {
      total,
      items: itemsResult.rows,
    };
  },

  async getUserDetail(userId) {
    const userResult = await pool.query(
      `
      SELECT 
        u.id,
        u.role,
        u.full_name,
        u.email,
        u.phone,
        u.status,
        u.balance,
        u.created_at,
        u.updated_at,
        u.failed_login_attempts,
        u.locked_until
      FROM users u
      WHERE u.id = $1 AND u.role IN ('USER', 'MERCHANT')
      `,
      [userId]
    );

    if (!userResult.rows[0]) return null;
    const user = userResult.rows[0];

    const kycResult = await pool.query(
      `
      SELECT 
        id AS cccd_number,
        dob,
        gender,
        address,
        front_image_url,
        back_image_url,
        face_image_url,
        face_match_score,
        status,
        created_at,
        updated_at
      FROM user_kyc
      WHERE user_id = $1
      `,
      [userId]
    );
    user.kyc = kycResult.rows[0] || null;

    const banksResult = await pool.query(
      `
      SELECT 
        l.id,
        b.name AS bank_name,
        b.code AS bank_code,
        b.logo_url,
        l.account_number,
        l.account_holder_name,
        l.is_default,
        l.status,
        l.created_at
      FROM linked_bank_accounts l
      JOIN banks b ON l.bank_id = b.id
      WHERE l.user_id = $1
      ORDER BY l.is_default DESC, l.created_at DESC
      `,
      [userId]
    );
    user.linked_banks = banksResult.rows;

    user.daily_limits = await getDailyUsage(pool, userId, user.role);

    return user;
  },

  async updateUserStatus({ userId, status }) {
    const result = await pool.query(
      `
      UPDATE users
      SET status = $1, updated_at = NOW()
      WHERE id = $2 AND role = 'USER'
      RETURNING id, full_name, email, phone, status
      `,
      [status, userId]
    );
    return result.rows[0];
  },

  async getUserTransactions({ userId, startDate, endDate, keyword, limit = 10, offset = 0 }) {
    const baseConditions = [];
    const params = [userId];

    if (startDate) {
      params.push(startDate);
      baseConditions.push(`t.created_at >= $${params.length}`);
    }

    if (endDate) {
      params.push(endDate);
      baseConditions.push(`t.created_at <= $${params.length}`);
    }

    const cleanKeyword = keyword ? keyword.trim() : "";
    const hasKeyword = cleanKeyword !== "";
    let keywordFilterClause = "";
    let keywordJoins = "";

    if (hasKeyword) {
      params.push(`%${cleanKeyword}%`);
      const kwIdx = params.length;
      keywordJoins = `
        LEFT JOIN users su ON t.source_user_id = su.id
        LEFT JOIN users du ON t.destination_user_id = du.id
        LEFT JOIN linked_bank_accounts lba ON t.linked_bank_account_id = lba.id
        LEFT JOIN banks b ON lba.bank_id = b.id
        LEFT JOIN payment_requests pr ON pr.transaction_id = t.id
      `;
      keywordFilterClause = `AND (t.id::TEXT LIKE $${kwIdx}
        OR su.full_name ILIKE $${kwIdx}
        OR du.full_name ILIKE $${kwIdx}
        OR su.phone LIKE $${kwIdx}
        OR du.phone LIKE $${kwIdx}
        OR t.description ILIKE $${kwIdx}
        OR b.name ILIKE $${kwIdx}
        OR pr.reference_code ILIKE $${kwIdx}
        OR EXISTS (
          SELECT 1
          FROM postpaid_entries pe_kw
          JOIN users pbu ON pbu.id = pe_kw.user_id
          WHERE pe_kw.tx_id = t.id
            AND pe_kw.action IN ('PURCHASE', 'REFUND')
            AND (pbu.full_name ILIKE $${kwIdx} OR pbu.phone LIKE $${kwIdx})
        ))`;
    }

    const commonSuffix = baseConditions.length > 0 ? `AND ${baseConditions.join(" AND ")}` : "";
    const unionCte = `
      WITH matched_tx AS (
        SELECT t.id, t.created_at
        FROM transactions t
        ${keywordJoins}
        WHERE t.source_user_id = $1 ${commonSuffix} ${keywordFilterClause}
        UNION
        SELECT t.id, t.created_at
        FROM transactions t
        ${keywordJoins}
        WHERE t.destination_user_id = $1 ${commonSuffix} ${keywordFilterClause}
        UNION
        SELECT t.id, t.created_at
        FROM postpaid_entries pe
        JOIN transactions t ON t.id = pe.tx_id
        ${keywordJoins}
        WHERE pe.user_id = $1
          AND pe.tx_id IS NOT NULL
          AND pe.action IN ('PURCHASE', 'REFUND')
          ${commonSuffix} ${keywordFilterClause}
      )
    `;

    const countResult = await pool.query(
      `
      ${unionCte}
      SELECT COUNT(*)::INT AS total
      FROM matched_tx
      `,
      params
    );
    const total = countResult.rows[0]?.total || 0;

    const queryParams = [...params];
    queryParams.push(limit);
    const limitIdx = queryParams.length;
    queryParams.push(offset);
    const offsetIdx = queryParams.length;

    const itemsResult = await pool.query(
      `
      ${unionCte},
      paged_tx AS (
        SELECT id
        FROM matched_tx
        ORDER BY created_at DESC, id DESC
        LIMIT $${limitIdx} OFFSET $${offsetIdx}
      )
      SELECT
        t.id,
        t.transaction_type,
        t.amount,
        t.user_fee AS fee,
        t.merchant_fee,
        t.fee_rate_snapshot,
        t.linked_bank_account_id,
        t.status,
        t.description,
        t.created_at,
        t.source_user_id,
        su.full_name AS source_name,
        su.phone AS source_phone,
        t.source_balance_before,
        t.source_balance_after,
        t.destination_user_id,
        du.full_name AS dest_name,
        du.phone AS dest_phone,
        t.dest_balance_before,
        t.dest_balance_after,
        b.name AS bank_name,
        lba.account_number AS bank_account,
        pr.reference_code,
        pp.action AS postpaid_entry_action,
        pp.user_id AS postpaid_buyer_id,
        pp.full_name AS postpaid_buyer_name,
        pp.phone AS postpaid_buyer_phone
      FROM paged_tx p
      JOIN transactions t ON t.id = p.id
      LEFT JOIN users su ON t.source_user_id = su.id
      LEFT JOIN users du ON t.destination_user_id = du.id
      LEFT JOIN linked_bank_accounts lba ON t.linked_bank_account_id = lba.id
      LEFT JOIN banks b ON lba.bank_id = b.id
      LEFT JOIN payment_requests pr ON pr.transaction_id = t.id
      ${buildAdminPostpaidEntryLateralJoinSql("t")}
      ORDER BY t.created_at DESC, t.id DESC
      `,
      queryParams
    );

    return {
      total,
      items: itemsResult.rows,
    };
  },

  async checkPhoneConflict(userId, phone) {
    const result = await pool.query(
      `SELECT id FROM users WHERE phone = $1 AND id <> $2 LIMIT 1`,
      [phone, userId]
    );
    return result.rows.length > 0;
  },

  async checkEmailConflict(userId, email) {
    const result = await pool.query(
      `SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id <> $2 LIMIT 1`,
      [email, userId]
    );
    return result.rows.length > 0;
  },

  async updateUserProfile({
    userId,
    fullName,
    email,
    phone,
    phoneHash,
    revokeSession = false,
  }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      email = await claimEmail(client, email, userId);
      const updateFields = [];
      const updateValues = [];

      if (fullName !== undefined) {
        updateValues.push(fullName);
        updateFields.push(`full_name = $${updateValues.length}`);
      }

      if (phone !== undefined) {
        updateValues.push(phone);
        updateFields.push(`phone = $${updateValues.length}`);
        if (phoneHash) {
          updateValues.push(phoneHash);
          updateFields.push(`phone_hash = $${updateValues.length}`);
        }
      }

      if (email !== undefined) {
        updateValues.push(email);
        updateFields.push(`email = $${updateValues.length}`);
      }

      if (revokeSession) {
        updateFields.push(`refresh_token = NULL`);
        updateFields.push(`fcm_token = NULL`);
      }

      updateFields.push(`updated_at = NOW()`);
      updateValues.push(userId);
      const userIdIdx = updateValues.length;

      await client.query(
        `UPDATE users SET ${updateFields.join(", ")} WHERE id = $${userIdIdx} AND role = 'USER'`,
        updateValues
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return this.getUserDetail(userId);
  },

  async updateUserStatusWithHistory({
    userId,
    status,
    adminId,
    reason,
    oldValues,
    newValues,
  }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const updateFields = ["status = $1", "updated_at = NOW()"];
      const updateParams = [status, userId];

      if (status === "BLOCKED") {
        updateFields.push("refresh_token = NULL");
        updateFields.push("fcm_token = NULL");
      } else if (status === "ACTIVE") {
        updateFields.push("failed_login_attempts = 0");
        updateFields.push("locked_until = NULL");
        updateFields.push("pin_failed_attempts = 0");
        updateFields.push("pin_locked_until = NULL");
        updateFields.push("totp_failed_attempts = 0");
        updateFields.push("totp_locked_until = NULL");
      }

      const updateQuery = `
        UPDATE users
        SET ${updateFields.join(", ")}
        WHERE id = $2 AND role IN ('USER', 'MERCHANT')
        RETURNING id, full_name, email, phone, status
      `;
      const userRes = await client.query(updateQuery, updateParams);
      const updatedUser = userRes.rows[0];

      if (!updatedUser) {
        await client.query("ROLLBACK");
        return null;
      }

      const action = status === "BLOCKED" ? "USER_BLOCKED" : "USER_UNBLOCKED";
      await insertAdminChangeHistoryTx(client, {
        adminId,
        userId,
        action,
        reason,
        oldValues: oldValues || {},
        newValues: newValues || {},
      });

      await client.query("COMMIT");
      return updatedUser;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  },

  async updateUserProfileWithHistory({
    userId,
    fullName,
    email,
    phone,
    phoneHash,
    revokeSession = false,
    adminId,
    reason,
    oldValues,
    newValues,
  }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      email = await claimEmail(client, email, userId);

      const updateFields = [];
      const updateValues = [];

      if (fullName !== undefined) {
        updateValues.push(fullName);
        updateFields.push(`full_name = $${updateValues.length}`);
      }

      if (phone !== undefined) {
        updateValues.push(phone);
        updateFields.push(`phone = $${updateValues.length}`);
        if (phoneHash) {
          updateValues.push(phoneHash);
          updateFields.push(`phone_hash = $${updateValues.length}`);
        }
      }

      if (email !== undefined) {
        updateValues.push(email);
        updateFields.push(`email = $${updateValues.length}`);
      }

      if (revokeSession) {
        updateFields.push(`refresh_token = NULL`);
        updateFields.push(`fcm_token = NULL`);
      }

      updateFields.push(`updated_at = NOW()`);
      updateValues.push(userId);
      const userIdIdx = updateValues.length;

      const updateQuery = `
        UPDATE users
        SET ${updateFields.join(", ")}
        WHERE id = $${userIdIdx} AND role = 'USER'
        RETURNING id
      `;
      const updateRes = await client.query(updateQuery, updateValues);
      if (!updateRes.rows[0]) {
        await client.query("ROLLBACK");
        return null;
      }

      await insertAdminChangeHistoryTx(client, {
        adminId,
        userId,
        action: "USER_PROFILE_UPDATED",
        reason,
        oldValues: oldValues || {},
        newValues: newValues || {},
      });

      await client.query("COMMIT");

      return this.getUserDetail(userId);
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  },

  async getUserChangeHistory({ userId, limit = 10, offset = 0 }) {
    const countResult = await pool.query(
      `
      SELECT COUNT(*)::INT AS total
      FROM admin_user_change_history h
      WHERE h.user_id = $1
         OR (h.action IN ('ADMIN_OP_P2P', 'ADMIN_OP_REVERSAL') AND (h.new_values->>'destination_user_id') = $1::text)
      `,
      [userId]
    );
    const total = countResult.rows[0]?.total || 0;

    const itemsResult = await pool.query(
      `
      SELECT 
        h.id,
        h.user_id,
        h.action,
        h.reason,
        h.old_values,
        h.new_values,
        h.created_at,
        CASE
          WHEN h.user_id = $1 THEN 'SOURCE'
          ELSE 'DESTINATION'
        END AS role_in_operation,
        a.id AS admin_id,
        a.full_name AS admin_name,
        a.email AS admin_email
      FROM admin_user_change_history h
      JOIN users a ON h.admin_id = a.id
      WHERE h.user_id = $1
         OR (h.action IN ('ADMIN_OP_P2P', 'ADMIN_OP_REVERSAL') AND (h.new_values->>'destination_user_id') = $1::text)
      ORDER BY h.created_at DESC
      LIMIT $2 OFFSET $3
      `,
      [userId, limit, offset]
    );

    return {
      total,
      items: itemsResult.rows,
    };
  },

  async findAdminAuthById(adminId) {
    const result = await pool.query(
      `
      SELECT u.id, u.email, u.full_name, u.password_hash, u.status, u.role,
             u.failed_login_attempts, u.locked_until, (u.locked_until > NOW()) AS is_locked
      FROM users u
      WHERE u.id = $1
      `,
      [adminId]
    );
    return result.rows[0] || null;
  },

  async resetAdminFailedLogin(adminId) {
    await pool.query(
      `
      UPDATE users
      SET failed_login_attempts = 0, locked_until = NULL
      WHERE id = $1
      `,
      [adminId]
    );
  },

  async registerAdminFailedLogin({ adminId, maxAttempts = 5, lockMinutes = 30 }) {
    const result = await pool.query(
      `
      UPDATE users
      SET failed_login_attempts = COALESCE(failed_login_attempts, 0) + 1,
          locked_until = CASE
            WHEN COALESCE(failed_login_attempts, 0) + 1 >= $2::INT
            THEN NOW() + ($3::TEXT || ' minutes')::INTERVAL
            ELSE locked_until
          END
      WHERE id = $1
      RETURNING failed_login_attempts
      `,
      [adminId, maxAttempts, lockMinutes]
    );
    return result.rows[0] || null;
  },

  async getIdempotencyKey(idempotencyKey) {
    const result = await pool.query(
      `
      SELECT idempotency_key, actor_id, actor_type, request_path, status,
             response_body, request_hash, response_status_code, created_at
      FROM idempotency_keys
      WHERE idempotency_key = $1
      `,
      [idempotencyKey]
    );
    return result.rows[0] || null;
  },

  async tryInsertIdempotencyKey({
    idempotencyKey,
    actorId,
    actorType = "ADMIN",
    requestPath,
    requestHash,
  }) {
    const result = await pool.query(
      `
      INSERT INTO idempotency_keys (
        idempotency_key, actor_id, actor_type, request_path, request_hash, status
      )
      VALUES ($1, $2, $3, $4, $5, 'PENDING')
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING idempotency_key
      `,
      [idempotencyKey, actorId, actorType, requestPath, requestHash]
    );
    return result.rowCount === 1;
  },

  async reclaimIdempotencyKey({
    idempotencyKey,
    actorId,
    requestPath,
    requestHash,
    staleSeconds = 60,
  }) {
    const result = await pool.query(
      `
      UPDATE idempotency_keys
      SET status = 'PENDING',
          created_at = NOW(),
          response_body = NULL,
          response_status_code = NULL
      WHERE idempotency_key = $1
        AND actor_id = $2
        AND request_path = $3
        AND request_hash = $4
        AND (
          status = 'FAILED'
          OR (status = 'PENDING' AND created_at < NOW() - ($5::int * INTERVAL '1 second'))
        )
      RETURNING idempotency_key
      `,
      [idempotencyKey, actorId, requestPath, requestHash, staleSeconds]
    );
    return result.rowCount === 1;
  },

  async markIdempotencyKeyFailed(idempotencyKey) {
    await pool.query(
      `
      UPDATE idempotency_keys
      SET status = 'FAILED'
      WHERE idempotency_key = $1 AND status = 'PENDING'
      `,
      [idempotencyKey]
    );
  },

  async executeAdminP2PWithHistory({
    adminId,
    sourceUserId,
    destinationUserId,
    amount,
    fee = 0,
    description,
    reason,
    authorizationReference,
    idempotencyKey,
    requestHash,
    requestPath = "POST /api/v2/admin/user/:id/operations/p2p",
  }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const idemResult = await client.query(
        `
        SELECT idempotency_key, status, actor_id, request_path, request_hash,
               response_body, response_status_code
        FROM idempotency_keys
        WHERE idempotency_key = $1
        FOR UPDATE
        `,
        [idempotencyKey]
      );

      const idemRow = idemResult.rows[0];
      if (!idemRow) {
        throw httpError(400, "Không tìm thấy khóa Idempotency-Key hợp lệ");
      }

      if (
        (idemRow.actor_id && String(idemRow.actor_id) !== String(adminId)) ||
        (idemRow.request_path && idemRow.request_path !== requestPath) ||
        (requestHash && idemRow.request_hash && idemRow.request_hash !== requestHash)
      ) {
        throw httpError(
          422,
          "Mã Idempotency-Key đã được sử dụng với dữ liệu giao dịch khác"
        );
      }

      if (idemRow.status === "SUCCESS" && idemRow.response_body) {
        await client.query("ROLLBACK");
        return {
          replayed: true,
          responseBody: idemRow.response_body,
          notificationContext: null,
        };
      }

      const transferResult = await TransactionRepository.executeTransfer(
        client,
        {
          sourceUserId,
          destinationUserId,
          amount,
          fee,
          description,
          idempotencyKey,
          transactionType: "TRANSFER",
          status: "SUCCESS",
        }
      );

      const oldValues = {
        balance_before: Number(transferResult.sourceBalanceBefore),
      };

      const newValues = {
        balance_after: Number(transferResult.sourceBalanceAfter),
        transaction_id: String(transferResult.transactionId),
        transaction_type: "TRANSFER",
        amount: Number(transferResult.amount),
        fee: Number(transferResult.fee || 0),
        destination_user_id: String(destinationUserId),
        authorization_reference: authorizationReference || null,
        execution_mode: "SIMULATED_ADMIN_P2P",
      };

      const historyRow = await insertAdminChangeHistoryTx(client, {
        adminId,
        userId: sourceUserId,
        action: "ADMIN_OP_P2P",
        reason,
        oldValues,
        newValues,
        inlineAction: true,
      });

      const responseBody = {
        transaction_id: String(transferResult.transactionId),
        transaction_type: "TRANSFER",
        execution_mode: "SIMULATED_ADMIN_P2P",
        status: transferResult.status || "SUCCESS",
        amount: Number(transferResult.amount),
        fee: Number(transferResult.fee || 0),
        description: transferResult.description,
        reason,
        authorization_reference: authorizationReference || null,
        source_user_id: String(sourceUserId),
        source_user_name: transferResult.sourceUserName,
        source_balance_before: Number(transferResult.sourceBalanceBefore),
        source_balance_after: Number(transferResult.sourceBalanceAfter),
        destination_user_id: String(destinationUserId),
        destination_user_name: transferResult.destinationUserName,
        destination_phone_masked: maskPhone(transferResult.destinationPhone),
        audit_log_id: historyRow?.id || null,
        created_at: transferResult.createdAt,
      };

      await client.query(
        `
        UPDATE idempotency_keys
        SET status = 'SUCCESS',
            response_status_code = 200,
            response_body = $1
        WHERE idempotency_key = $2
        `,
        [JSON.stringify(responseBody), idempotencyKey]
      );

      await client.query("COMMIT");

      return {
        replayed: false,
        responseBody,
        notificationContext: {
          transactionId: String(transferResult.transactionId),
          amount: Number(transferResult.amount),
          description: transferResult.description,
          sourceUserId: String(sourceUserId),
          sourceUserName: transferResult.sourceUserName,
          sourceBalanceAfter: Number(transferResult.sourceBalanceAfter),
          destinationUserId: String(destinationUserId),
          destinationUserName: transferResult.destinationUserName,
          destBalanceAfter: Number(transferResult.destBalanceAfter),
        },
      };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  },

  async executeAdminBankOperationWithHistory({
    operationType, // 'TOPUP' | 'WITHDRAW'
    adminId,
    userId,
    linkedBankAccountId,
    amount,
    fee = 0,
    description,
    reason,
    authorizationReference,
    idempotencyKey,
    requestHash,
    requestPath,
  }) {
    const isTopup = operationType === "TOPUP";
    const action = isTopup ? "ADMIN_OP_TOPUP" : "ADMIN_OP_WITHDRAW";
    const executionMode = isTopup
      ? "SIMULATED_ADMIN_TOPUP"
      : "SIMULATED_ADMIN_WITHDRAW";

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // 1. Khóa và kiểm tra Idempotency-Key
      const idemResult = await client.query(
        `
        SELECT idempotency_key, status, actor_id, request_path, request_hash,
               response_body, response_status_code
        FROM idempotency_keys
        WHERE idempotency_key = $1
        FOR UPDATE
        `,
        [idempotencyKey]
      );

      const idemRow = idemResult.rows[0];
      if (!idemRow) {
        throw httpError(400, "Không tìm thấy khóa Idempotency-Key hợp lệ");
      }

      if (
        (idemRow.actor_id && String(idemRow.actor_id) !== String(adminId)) ||
        (idemRow.request_path && idemRow.request_path !== requestPath) ||
        (requestHash &&
          idemRow.request_hash &&
          idemRow.request_hash !== requestHash)
      ) {
        throw httpError(
          422,
          "Mã Idempotency-Key đã được sử dụng với dữ liệu giao dịch khác"
        );
      }

      if (idemRow.status === "SUCCESS" && idemRow.response_body) {
        await client.query("ROLLBACK");
        return {
          replayed: true,
          responseBody: idemRow.response_body,
          notificationContext: null,
        };
      }

      // 2. Khóa dòng User để bảo vệ số dư và kiểm tra trạng thái
      const userResult = await client.query(
        `SELECT id, role, full_name, phone, balance, status FROM users WHERE id = $1 FOR UPDATE`,
        [userId]
      );
      const userRow = userResult.rows[0];
      if (!userRow) {
        throw httpError(404, "Không tìm thấy thông tin người dùng");
      }
      if (userRow.status !== "ACTIVE") {
        throw httpError(
          403,
          "Tài khoản người dùng đang bị khóa hoặc không khả dụng"
        );
      }

      // 3. Khóa và kiểm tra tài khoản ngân hàng liên kết (Phương án A: không tác động số dư ngân hàng)
      const bankResult = await client.query(
        `
        SELECT lba.id, lba.account_number, b.name AS bank_name
        FROM linked_bank_accounts lba
        JOIN banks b ON lba.bank_id = b.id
        WHERE lba.id = $1 AND lba.user_id = $2 AND lba.status = 'ACTIVE'
        FOR UPDATE OF lba
        `,
        [linkedBankAccountId, userId]
      );
      const bankRow = bankResult.rows[0];
      if (!bankRow) {
        throw httpError(
          404,
          "Không tìm thấy tài khoản ngân hàng liên kết hợp lệ của người dùng"
        );
      }

      // 4. Tính toán số dư và kiểm tra hạn mức
      const amountNum = Number(amount);
      const feeNum = Number(fee || 0);
      const sourceBalanceBefore = Number(userRow.balance);
      let sourceBalanceAfter;

      if (isTopup) {
        sourceBalanceAfter = sourceBalanceBefore + amountNum;
      } else {
        if (sourceBalanceBefore < amountNum + feeNum) {
          throw httpError(
            422,
            "Số dư ví người dùng không đủ để thực hiện rút tiền"
          );
        }

        await assertDailyLimit(client, {
          userId,
          role: userRow.role,
          type: "WITHDRAW",
          amount: amountNum,
          fee: feeNum,
        });

        sourceBalanceAfter = sourceBalanceBefore - (amountNum + feeNum);
      }

      // 5. Cập nhật số dư ví
      await client.query(
        `UPDATE users SET balance = $1, updated_at = NOW() WHERE id = $2`,
        [sourceBalanceAfter, userId]
      );

      const cleanDescription =
        typeof description === "string" && description.trim().length > 0
          ? description.trim().slice(0, 255)
          : isTopup
            ? `Admin hỗ trợ nạp tiền (${authorizationReference})`
            : `Admin hỗ trợ rút tiền (${authorizationReference})`;

      // 6. Ghi bản ghi transactions
      const txResult = await client.query(
        `
        INSERT INTO transactions (
          transaction_type, source_user_id, source_balance_before, source_balance_after,
          amount, user_fee, idempotency_key, status, description, linked_bank_account_id, created_at, completed_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'SUCCESS', $8, $9, NOW(), NOW())
        RETURNING id, status, created_at
        `,
        [
          operationType,
          userId,
          sourceBalanceBefore,
          sourceBalanceAfter,
          amountNum,
          feeNum,
          idempotencyKey,
          cleanDescription,
          linkedBankAccountId,
        ]
      );
      const txRow = txResult.rows[0];
      const transactionId = String(txRow.id);

      // 7. Ghi nhận sự kiện vào audit_outbox
      await TransactionRepository.recordAudit(client, {
        eventType: isTopup
          ? "ADMIN_TOPUP_COMPLETED"
          : "ADMIN_WITHDRAW_COMPLETED",
        payload: {
          transaction_id: transactionId,
          transaction_type: operationType,
          status: "SUCCESS",
          admin_id: String(adminId),
          user_id: String(userId),
          linked_bank_account_id: String(linkedBankAccountId),
          bank_name: bankRow.bank_name,
          amount: amountNum,
          fee: feeNum,
          balance_before: sourceBalanceBefore,
          balance_after: sourceBalanceAfter,
          reason,
          authorization_reference: authorizationReference || null,
          idempotency_key: idempotencyKey,
        },
      });

      // 8. Ghi nhận kiểm toán vào admin_user_change_history
      const oldValues = {
        balance_before: sourceBalanceBefore,
      };
      const newValues = {
        balance_after: sourceBalanceAfter,
        transaction_id: transactionId,
        transaction_type: operationType,
        amount: amountNum,
        fee: feeNum,
        linked_bank_account_id: String(linkedBankAccountId),
        bank_name: bankRow.bank_name,
        bank_account: bankRow.account_number,
        authorization_reference: authorizationReference || null,
        execution_mode: executionMode,
      };

      const historyRow = await insertAdminChangeHistoryTx(client, {
        adminId,
        userId,
        action,
        reason,
        oldValues,
        newValues,
      });

      // 9. Cập nhật idempotency_keys
      const responseBody = {
        transaction_id: transactionId,
        transaction_type: operationType,
        execution_mode: executionMode,
        status: "SUCCESS",
        amount: amountNum,
        fee: feeNum,
        description: cleanDescription,
        reason,
        authorization_reference: authorizationReference || null,
        user_id: String(userId),
        user_name: userRow.full_name,
        user_phone: userRow.phone,
        balance_before: sourceBalanceBefore,
        balance_after: sourceBalanceAfter,
        linked_bank_account_id: String(linkedBankAccountId),
        bank_name: bankRow.bank_name,
        bank_account: bankRow.account_number,
        audit_log_id: historyRow?.id || null,
        created_at: txRow.created_at,
      };

      await client.query(
        `
        UPDATE idempotency_keys
        SET status = 'SUCCESS',
            response_status_code = 200,
            response_body = $1
        WHERE idempotency_key = $2
        `,
        [JSON.stringify(responseBody), idempotencyKey]
      );

      await client.query("COMMIT");

      return {
        replayed: false,
        responseBody,
        notificationContext: {
          operationType,
          transactionId,
          amount: amountNum,
          description: cleanDescription,
          userId: String(userId),
          userName: userRow.full_name,
          balanceAfter: sourceBalanceAfter,
          bankName: bankRow.bank_name,
          bankAccount: bankRow.account_number,
        },
      };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  },

  async createUserWithHistory({ adminId, values, reason, passwordHash }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");

      const normalizedEmail = await claimEmail(client, values.email, null);
      const phoneLockKey = crypto
        .createHash("sha256")
        .update(`users.phone:${values.phone}`)
        .digest()
        .readBigInt64BE(0)
        .toString();
      await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [
        phoneLockKey,
      ]);

      const phoneConflict = await client.query(
        "SELECT id FROM users WHERE phone = $1 LIMIT 1",
        [values.phone],
      );
      if (phoneConflict.rowCount) {
        throw httpError(
          409,
          "Số điện thoại đã được đăng ký bởi tài khoản khác",
        );
      }

      const userId = uuidv7();
      const phoneHash = crypto
        .createHash("sha256")
        .update(values.phone)
        .digest("hex");

      const insertedUser = await client.query(
        `INSERT INTO users (
          id, role, status, full_name, phone, phone_hash, email,
          password_hash, pin_hash, must_change_password, balance,
          created_at, updated_at
        )
        VALUES (
          $1, 'USER', 'ACTIVE', $2, $3, $4, $5,
          $6, NULL, true, 0,
          NOW(), NOW()
        )
        RETURNING id, role, status, full_name, phone, email,
                  must_change_password, balance, created_at, updated_at`,
        [
          userId,
          values.full_name,
          values.phone,
          phoneHash,
          normalizedEmail,
          passwordHash,
        ],
      );

      const userRow = insertedUser.rows[0];
      const auditNewValues = {
        full_name: userRow.full_name,
        phone: userRow.phone,
        email: userRow.email,
        role: userRow.role,
        status: userRow.status,
        must_change_password: Boolean(userRow.must_change_password),
      };

      const audit = await insertAdminChangeHistoryTx(client, {
        adminId,
        userId,
        action: "USER_CREATED",
        reason,
        oldValues: null,
        newValues: auditNewValues,
      });

      await client.query("COMMIT");

      return {
        user: {
          id: userRow.id,
          role: userRow.role,
          status: userRow.status,
          full_name: userRow.full_name,
          phone: userRow.phone,
          email: userRow.email,
          balance: Number(userRow.balance || 0),
          must_change_password: Boolean(userRow.must_change_password),
          kyc_status: null,
          default_bank_name: null,
          default_bank_account: null,
          created_at: userRow.created_at,
          updated_at: userRow.updated_at,
        },
        audit,
      };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}
      if (error.code === "23505" && error.table === "users") {
        if (/phone/.test(error.constraint || "")) {
          throw httpError(
            409,
            "Số điện thoại đã được đăng ký bởi tài khoản khác",
          );
        }
        if (/email/.test(error.constraint || "")) {
          throw httpError(
            409,
            "Địa chỉ email đã được liên kết với tài khoản khác",
          );
        }
        throw httpError(
          409,
          "Số điện thoại hoặc email đã được đăng ký bởi tài khoản khác",
        );
      }
      throw error;
    } finally {
      client.release();
    }
  },

  async getUserKycImages(userId) {
    const result = await pool.query(
      `
      SELECT
        u.id,
        k.front_image_url,
        k.back_image_url,
        k.face_image_url
      FROM users u
      LEFT JOIN LATERAL (
        SELECT front_image_url, back_image_url, face_image_url
        FROM user_kyc
        WHERE user_id = u.id
        ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
        LIMIT 1
      ) k ON true
      WHERE u.id = $1 AND u.role IN ('USER', 'MERCHANT')
      `,
      [userId],
    );
    return result.rows[0] || null;
  },
};

module.exports = adminUserRepository;
