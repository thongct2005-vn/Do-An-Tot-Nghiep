const mongoose = require("mongoose");

const aiSupportConfigSchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    merchant_support_phone: { type: String, required: true },
    max_violations: { type: Number, default: 3, min: 1 },
    lock_minutes: { type: Number, default: 15, min: 1 },
    violation_window_hours: { type: Number, default: 24, min: 1 },
    updated_at: { type: Date, default: Date.now, required: true },
  },
  {
    collection: "ai_support_configs",
    versionKey: false,
    bufferCommands: false,
  },
);

aiSupportConfigSchema.index({ key: 1 }, { unique: true });

const AiSupportConfig =
  mongoose.models.AiSupportConfig ||
  mongoose.model("AiSupportConfig", aiSupportConfigSchema);

module.exports = { AiSupportConfig };

