const mongoose = require("mongoose");

const AI_MESSAGE_CATEGORIES = Object.freeze([
  "GREETING",
  "WALLET_SUPPORT",
  "MERCHANT",
  "INVALID",
  "NOT_FOUND",
  "SYSTEM",
]);

const aiSupportMessageSchema = new mongoose.Schema(
  {
    user_id: { type: String, required: true },
    role: { type: String, enum: ["user", "assistant"], required: true },
    content: { type: String, required: true, maxlength: 4000 },
    category: {
      type: String,
      enum: AI_MESSAGE_CATEGORIES,
      default: "WALLET_SUPPORT",
    },
    violation: { type: Boolean, default: false },
    is_deleted: { type: Boolean, default: false },
    deleted_at: { type: Date, default: null },
    meta: { type: mongoose.Schema.Types.Mixed, default: null },
    created_at: { type: Date, default: Date.now, required: true },
  },
  {
    collection: "ai_support_messages",
    versionKey: false,
    bufferCommands: false,
  },
);

// Compound index tối ưu truy vấn phân trang cursor lịch sử chat chưa xóa của từng user (mới nhất -> cũ hơn)
aiSupportMessageSchema.index({ user_id: 1, is_deleted: 1, created_at: -1, _id: -1 });

const AiSupportMessage =
  mongoose.models.AiSupportMessage ||
  mongoose.model("AiSupportMessage", aiSupportMessageSchema);

module.exports = { AiSupportMessage, AI_MESSAGE_CATEGORIES };

