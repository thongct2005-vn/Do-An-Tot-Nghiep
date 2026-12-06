const mongoose = require("mongoose");

const aiSupportGuardSchema = new mongoose.Schema(
  {
    user_id: { type: String, required: true },
    violation_count: { type: Number, default: 0, min: 0 },
    window_started_at: { type: Date, default: null },
    locked_until: { type: Date, default: null },
    last_violation_at: { type: Date, default: null },
    last_violation_reason: { type: String, default: null },
    total_violations: { type: Number, default: 0, min: 0 },
    updated_at: { type: Date, default: Date.now, required: true },
  },
  {
    collection: "ai_support_guards",
    versionKey: false,
    bufferCommands: false,
  },
);

aiSupportGuardSchema.index({ user_id: 1 }, { unique: true });
aiSupportGuardSchema.index({ locked_until: 1 });

const AiSupportGuard =
  mongoose.models.AiSupportGuard ||
  mongoose.model("AiSupportGuard", aiSupportGuardSchema);

module.exports = { AiSupportGuard };

