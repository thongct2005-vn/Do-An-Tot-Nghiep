const mongoose = require("mongoose");

const aiKnowledgeDocSchema = new mongoose.Schema(
  {
    slug: { type: String, required: true },
    category: { type: String, required: true },
    title: { type: String, required: true },
    keywords: { type: [String], default: [] },
    content: { type: String, required: true },
    search_text: { type: String, required: true },
    priority: { type: Number, default: 0 },
    is_active: { type: Boolean, default: true },
    updated_at: { type: Date, default: Date.now, required: true },
  },
  {
    collection: "ai_knowledge_docs",
    versionKey: false,
    bufferCommands: false,
  },
);

aiKnowledgeDocSchema.index({ slug: 1 }, { unique: true });
aiKnowledgeDocSchema.index({ is_active: 1, category: 1, priority: -1 });
aiKnowledgeDocSchema.index(
  {
    title: "text",
    keywords: "text",
    content: "text",
    search_text: "text",
  },
  { default_language: "none", name: "idx_ai_knowledge_text" },
);

const AiKnowledgeDoc =
  mongoose.models.AiKnowledgeDoc ||
  mongoose.model("AiKnowledgeDoc", aiKnowledgeDocSchema);

module.exports = { AiKnowledgeDoc };

