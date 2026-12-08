// aiSupport.repository.js: Truy vấn MongoDB cho lịch sử chat AI, trạng thái khóa vi phạm, tri thức và cấu hình.
const mongoose = require("mongoose");
const connectMongo = require("../../config/mongo");
const { httpError } = require("../../utils/common/http");
const { AiSupportMessage } = require("../../models/mongo/aiSupportMessage.model");
const { AiSupportGuard } = require("../../models/mongo/aiSupportGuard.model");
const { AiKnowledgeDoc } = require("../../models/mongo/aiKnowledgeDoc.model");
const { AiSupportConfig } = require("../../models/mongo/aiSupportConfig.model");

// Thời gian giữ cache RAM cho kho tri thức và cấu hình (60 giây) nhằm giảm số lần query MongoDB.
const CACHE_TTL_MS = 60_000;
// Bộ nhớ đệm danh sách bài tri thức đang bật (ai_knowledge_docs).
let docsCache = { data: null, expiresAt: 0 };
// Bộ nhớ đệm cấu hình hỗ trợ mặc định (ai_support_configs).
let configCache = { data: null, expiresAt: 0 };

// Xóa toàn bộ cache RAM để lần truy vấn tiếp theo đọc dữ liệu mới nhất từ MongoDB.
function invalidateAiSupportCache() {
  docsCache = { data: null, expiresAt: 0 };
  configCache = { data: null, expiresAt: 0 };
}

// Đảm bảo kết nối MongoDB đang sẵn sàng (readyState === 1); tự kết nối lại hoặc báo lỗi 503.
async function ensureMongoReady() {
  if (mongoose.connection.readyState === 1) return;
  const ok = await connectMongo();
  if (!ok || mongoose.connection.readyState !== 1) {
    throw httpError(503, "Trợ lý AI tạm thời không khả dụng, vui lòng thử lại sau");
  }
}

// Chuyển đổi document Mongoose của tin nhắn sang JSON gọn trả về cho client (App Flutter).
function serializeMessage(doc) {
  return {
    id: String(doc._id),
    role: doc.role,
    content: doc.content,
    category: doc.category || "WALLET_SUPPORT",
    violation: Boolean(doc.violation),
    created_at: doc.created_at instanceof Date ? doc.created_at.toISOString() : doc.created_at,
  };
}

// Tập hợp các hàm thao tác dữ liệu MongoDB cho module AI Support.
const aiSupportRepository = {
  invalidateCache: invalidateAiSupportCache,

  // Đọc cấu hình AI Support (có cache 60s); ưu tiên MERCHANT_SUPPORT_PHONE từ .env nếu được đặt.
  async getSupportConfig() {
    await ensureMongoReady();
    const now = Date.now();
    if (configCache.data && now < configCache.expiresAt) {
      return configCache.data;
    }

    const row = await AiSupportConfig.findOne({ key: "DEFAULT" }).lean();
    const envPhone = String(process.env.MERCHANT_SUPPORT_PHONE || "").trim();
    const cfg = {
      merchant_support_phone:
        envPhone || String(row?.merchant_support_phone || "").trim() || "1900 1234",
      max_violations: Number(row?.max_violations) > 0 ? Number(row.max_violations) : 3,
      lock_minutes: Number(row?.lock_minutes) > 0 ? Number(row.lock_minutes) : 15,
      violation_window_hours:
        Number(row?.violation_window_hours) > 0 ? Number(row.violation_window_hours) : 24,
    };
    configCache = { data: cfg, expiresAt: now + CACHE_TTL_MS };
    return cfg;
  },

  // Lấy toàn bộ bài tri thức đang bật (is_active = true), sắp xếp theo priority giảm dần (có cache 60s).
  async getActiveKnowledgeDocs() {
    await ensureMongoReady();
    const now = Date.now();
    if (docsCache.data && now < docsCache.expiresAt) {
      return docsCache.data;
    }
    const docs = await AiKnowledgeDoc.find({ is_active: true })
      .sort({ priority: -1, slug: 1 })
      .lean();
    docsCache = { data: docs, expiresAt: now + CACHE_TTL_MS };
    return docs;
  },

  // Lấy bản ghi theo dõi vi phạm & trạng thái khóa chat hiện tại của 1 user.
  async getGuard(userId) {
    await ensureMongoReady();
    return AiSupportGuard.findOne({ user_id: String(userId) }).lean();
  },

  // Đặt lại bộ đếm vi phạm và mốc khóa về 0 khi đã hết thời gian khóa 15 phút hoặc hết cửa sổ 24 giờ.
  async resetGuardWindow(userId, now = new Date()) {
    await ensureMongoReady();
    return AiSupportGuard.findOneAndUpdate(
      { user_id: String(userId) },
      {
        $set: {
          violation_count: 0,
          window_started_at: null,
          locked_until: null,
          updated_at: now,
        },
      },
      { returnDocument: "after", lean: true },
    );
  },

  // Ghi nhận 1 lần vi phạm mới (upsert nếu user chưa có bản ghi), đồng thời tăng tổng tích lũy total_violations.
  async saveGuardViolation({
    userId,
    violationCount,
    windowStartedAt,
    lockedUntil,
    reason,
    now = new Date(),
  }) {
    await ensureMongoReady();
    return AiSupportGuard.findOneAndUpdate(
      { user_id: String(userId) },
      {
        $set: {
          violation_count: violationCount,
          window_started_at: windowStartedAt,
          locked_until: lockedUntil,
          last_violation_at: now,
          last_violation_reason: reason || null,
          updated_at: now,
        },
        $inc: { total_violations: 1 },
        $setOnInsert: { user_id: String(userId) },
      },
      { upsert: true, returnDocument: "after", lean: true },
    );
  },

  /**
   * Phân trang cursor theo compound index { user_id: 1, is_deleted: 1, created_at: -1, _id: -1 }.
   * Trả về danh sách tin nhắn chưa bị xóa mềm theo thứ tự thời gian tăng dần để hiển thị trên khung chat.
   */
  async getMessages({ userId, limit = 25, beforeId = null }) {
    await ensureMongoReady();
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 25));
    const filter = { user_id: String(userId), is_deleted: false };

    // Nếu có con trỏ beforeId, lấy các tin nhắn cũ hơn mốc created_at (và _id nếu trùng mili-giây)
    if (beforeId) {
      if (!mongoose.Types.ObjectId.isValid(beforeId)) {
        throw httpError(400, "Con trỏ phân trang lịch sử không hợp lệ");
      }
      const cursorObjId = new mongoose.Types.ObjectId(beforeId);
      const anchor = await AiSupportMessage.findOne(
        { _id: cursorObjId, user_id: String(userId), is_deleted: false },
        { created_at: 1 },
      ).lean();
      if (anchor) {
        filter.$or = [
          { created_at: { $lt: anchor.created_at } },
          { created_at: anchor.created_at, _id: { $lt: cursorObjId } },
        ];
      } else {
        filter._id = { $lt: cursorObjId };
      }
    }

    // Lấy dư 1 bản ghi (safeLimit + 1) để xác định chính xác còn trang cũ hơn hay không
    const rows = await AiSupportMessage.find(filter)
      .sort({ created_at: -1, _id: -1 })
      .limit(safeLimit + 1)
      .lean();

    const hasMore = rows.length > safeLimit;
    const pageDesc = hasMore ? rows.slice(0, safeLimit) : rows;
    const oldest = pageDesc.length > 0 ? pageDesc[pageDesc.length - 1] : null;

    return {
      // Đảo ngược từ mới->cũ sang cũ->mới để hiển thị tự nhiên từ trên xuống dưới trong khung chat
      messages: pageDesc.reverse().map(serializeMessage),
      has_more: hasMore,
      next_before_id: hasMore && oldest ? String(oldest._id) : null,
    };
  },

  // Lấy vài tin nhắn hợp lệ gần nhất chưa xóa làm ngữ cảnh hội thoại gửi kèm cho Gemini (loại bỏ tin INVALID/MERCHANT).
  async getRecentConversationContext(userId, limit = 6) {
    await ensureMongoReady();
    const rows = await AiSupportMessage.find({
      user_id: String(userId),
      is_deleted: false,
      category: { $in: ["GREETING", "WALLET_SUPPORT", "NOT_FOUND"] },
    })
      .sort({ created_at: -1, _id: -1 })
      .limit(limit)
      .lean();
    return rows.reverse();
  },

  // Lưu cặp tin nhắn (câu hỏi của user + câu trả lời của AI); cộng +1ms cho tin AI để luôn xếp sau tin user.
  async saveExchange({
    userId,
    userText,
    assistantText,
    category,
    violation = false,
    meta = null,
  }) {
    await ensureMongoReady();
    const tUser = new Date();
    const tBot = new Date(tUser.getTime() + 1);
    const docs = await AiSupportMessage.insertMany([
      {
        user_id: String(userId),
        role: "user",
        content: userText,
        category,
        violation,
        is_deleted: false,
        deleted_at: null,
        meta: null,
        created_at: tUser,
      },
      {
        user_id: String(userId),
        role: "assistant",
        content: assistantText,
        category,
        violation,
        is_deleted: false,
        deleted_at: null,
        meta,
        created_at: tBot,
      },
    ]);
    return {
      user_message: serializeMessage(docs[0]),
      assistant_message: serializeMessage(docs[1]),
    };
  },

  // Xóa mềm toàn bộ lịch sử chat của user (đổi is_deleted = true, giữ nguyên log trong MongoDB và không reset guard).
  async clearHistory(userId) {
    await ensureMongoReady();
    const res = await AiSupportMessage.updateMany(
      { user_id: String(userId), is_deleted: false },
      { $set: { is_deleted: true, deleted_at: new Date() } },
    );
    return { deleted_count: res.modifiedCount || 0 };
  },
};

module.exports = aiSupportRepository;

