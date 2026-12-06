// aiSupport.service.js: Nghiệp vụ AI Chat CSKH dùng Gemini Flash-Lite (kèm fallback model), kiểm soát vi phạm 3 lần khóa 15 phút và lưu MongoDB.
const axios = require("axios");
const { httpError } = require("../../utils/common/http");
const aiSupportRepository = require("./aiSupport.repository");
const {
  NOT_FOUND_REPLY,
  isMerchantQuery,
  detectHardInvalid,
  isPureGreeting,
  buildMerchantReply,
  buildGreetingReply,
  formatLockRemaining,
  buildViolationReply,
  retrieveRelevantDocs,
  buildGeminiSystemInstruction,
} = require("./aiSupport.helpers");

// Giới hạn độ dài tối đa cho 1 câu hỏi của người dùng (ký tự).
const MAX_MESSAGE_LENGTH = 1000;
// Thời gian chờ tối đa (ms) cho mỗi lần gọi HTTP tới 1 model Gemini trước khi chuyển model dự phòng.
const GEMINI_TIMEOUT_MS = 12_000;
// Danh sách model Gemini dự phòng theo thứ tự ưu tiên khi model chính gặp lỗi tạm thời (503/429/404/timeout).
const FALLBACK_GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash",
];

// Schema JSON bắt buộc để ép Gemini luôn trả phản hồi có cấu trúc gồm phân loại, lý do vi phạm và câu trả lời.
const GEMINI_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    category: {
      type: "STRING",
      enum: ["GREETING", "WALLET_SUPPORT", "MERCHANT", "INVALID", "NOT_FOUND"],
    },
    violation_reason: {
      type: "STRING",
      nullable: true,
    },
    answer: {
      type: "STRING",
    },
  },
  required: ["category", "answer"],
};

// Tính trạng thái khóa & bộ đếm vi phạm hiện tại của user dựa trên thời điểm `now`; đánh dấu `needsReset` khi hết khóa hoặc hết cửa sổ 24h.
function computeGuardState(guardDoc, config, now = new Date()) {
  const maxViolations = config.max_violations;
  const lockMinutes = config.lock_minutes;
  const windowMs = config.violation_window_hours * 60 * 60 * 1000;

  if (!guardDoc) {
    return {
      is_locked: false,
      locked_until: null,
      remaining_seconds: 0,
      violation_count: 0,
      max_violations: maxViolations,
      lock_minutes: lockMinutes,
      needsReset: false,
    };
  }

  const lockedUntil = guardDoc.locked_until ? new Date(guardDoc.locked_until) : null;
  if (lockedUntil && lockedUntil.getTime() > now.getTime()) {
    const remainingSeconds = Math.max(
      1,
      Math.ceil((lockedUntil.getTime() - now.getTime()) / 1000),
    );
    return {
      is_locked: true,
      locked_until: lockedUntil.toISOString(),
      remaining_seconds: remainingSeconds,
      violation_count: guardDoc.violation_count || maxViolations,
      max_violations: maxViolations,
      lock_minutes: lockMinutes,
      needsReset: false,
    };
  }

  // Đã hết thời gian khóa 15 phút hoặc vượt cửa sổ 24 giờ -> làm mới bộ đếm về 0
  const lockExpired = Boolean(lockedUntil && lockedUntil.getTime() <= now.getTime());
  const windowStart = guardDoc.window_started_at ? new Date(guardDoc.window_started_at) : null;
  const windowExpired = Boolean(
    windowStart && now.getTime() - windowStart.getTime() >= windowMs,
  );

  if (lockExpired || windowExpired) {
    return {
      is_locked: false,
      locked_until: null,
      remaining_seconds: 0,
      violation_count: 0,
      max_violations: maxViolations,
      lock_minutes: lockMinutes,
      needsReset: true,
    };
  }

  return {
    is_locked: false,
    locked_until: null,
    remaining_seconds: 0,
    violation_count: Number(guardDoc.violation_count || 0),
    max_violations: maxViolations,
    lock_minutes: lockMinutes,
    needsReset: false,
  };
}

// Lọc các trường trạng thái khóa an toàn để trả về cho client (bỏ cờ nội bộ `needsReset`).
function publicGuardPayload(state) {
  return {
    is_locked: state.is_locked,
    locked_until: state.locked_until,
    remaining_seconds: state.remaining_seconds,
    violation_count: state.violation_count,
    max_violations: state.max_violations,
    lock_minutes: state.lock_minutes,
  };
}

// Giải mã chuỗi JSON do Gemini trả về (tự bóc markdown ```json ... ``` nếu có); trả null nếu lỗi cú pháp.
function parseGeminiJsonOutput(rawText) {
  if (!rawText || typeof rawText !== "string") return null;
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    const obj = JSON.parse(candidate);
    if (!obj || typeof obj !== "object") return null;
    return obj;
  } catch (_) {
    return null;
  }
}

/**
 * Gọi Google Gemini REST API (generateContent) kèm ngữ cảnh hội thoại, tài liệu tri thức,
 * bộ lọc an toàn chặt và tự động chuyển qua các model dự phòng khi gặp 503/429/404/timeout.
 */
async function callGeminiSupport({
  message,
  recentMessages,
  docs,
  merchantPhone,
  _httpPost = axios.post,
}) {
  const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    throw httpError(
      503,
      "Trợ lý AI chưa được cấu hình trên máy chủ",
    );
  }
  const primaryModel = String(process.env.GEMINI_MODEL || FALLBACK_GEMINI_MODELS[0]).trim();
  const candidateModels = [...new Set([primaryModel, ...FALLBACK_GEMINI_MODELS])];

  // Lắp lịch sử hội thoại gần nhất (cắt tối đa 800 ký tự/tin để tiết kiệm token) rồi nối câu hỏi mới nhất
  const contents = [];
  for (const m of recentMessages || []) {
    if (!m?.content) continue;
    contents.push({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content).slice(0, 800) }],
    });
  }
  contents.push({ role: "user", parts: [{ text: message }] });

  const systemInstruction = buildGeminiSystemInstruction({ docs, merchantPhone });
  const payload = {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents,
    safetySettings: [
      { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_LOW_AND_ABOVE" },
      { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
      { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
      { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
    ],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 700,
      responseMimeType: "application/json",
      responseSchema: GEMINI_RESPONSE_SCHEMA,
    },
  };
  const requestOpts = {
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    timeout: GEMINI_TIMEOUT_MS,
  };

  // Thử lần lượt từng model trong danh sách; chỉ fallback với lỗi tạm thời (503/429/404/mạng), lỗi 400/401/403 dừng ngay
  let response = null;
  let lastErr = null;
  for (let i = 0; i < candidateModels.length; i++) {
    const model = candidateModels[i];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    try {
      response = await _httpPost(url, payload, requestOpts);
      break;
    } catch (err) {
      lastErr = err;
      const status = err.response?.status;
      const retryable = status === 503 || status === 429 || status === 404 || !status;
      const hasNext = i < candidateModels.length - 1;
      console.error(
        `[AiSupport][Gemini][${model}] Lỗi gọi API:`,
        status || err.code,
        err.response?.data?.error?.message || err.message,
      );
      if (!retryable || !hasNext) break;
    }
  }

  if (!response) {
    const status = lastErr?.response?.status;
    if (status === 429) {
      throw httpError(429, "Trợ lý AI đang quá tải, vui lòng thử lại sau ít phút");
    }
    throw httpError(502, "Không thể kết nối Trợ lý AI lúc này, vui lòng thử lại sau");
  }

  const body = response.data || {};
  const blockReason = body.promptFeedback?.blockReason;
  const candidate = Array.isArray(body.candidates) ? body.candidates[0] : null;
  const finishReason = candidate?.finishReason;

  // Nếu bộ lọc an toàn của Gemini chặn nội dung 18+/nguy hiểm -> coi như câu hỏi không hợp lệ
  if (
    blockReason &&
    ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SEXUALLY_EXPLICIT"].includes(
      String(blockReason).toUpperCase(),
    )
  ) {
    return {
      category: "INVALID",
      violation_reason: `Bộ lọc an toàn AI (${blockReason})`,
      answer: "",
    };
  }
  if (
    finishReason &&
    ["SAFETY", "PROHIBITED_CONTENT", "SPII"].includes(String(finishReason).toUpperCase())
  ) {
    return {
      category: "INVALID",
      violation_reason: `Bộ lọc an toàn AI (${finishReason})`,
      answer: "",
    };
  }

  const rawText = (candidate?.content?.parts || [])
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .join("")
    .trim();

  const parsed = parseGeminiJsonOutput(rawText);
  if (!parsed || !parsed.category) {
    console.warn("[AiSupport][Gemini] Phản hồi không đúng JSON schema:", rawText.slice(0, 200));
    return {
      category: "NOT_FOUND",
      violation_reason: null,
      answer: NOT_FOUND_REPLY,
    };
  }

  return {
    category: String(parsed.category).trim().toUpperCase(),
    violation_reason: parsed.violation_reason ? String(parsed.violation_reason).trim() : null,
    answer: typeof parsed.answer === "string" ? parsed.answer.trim() : "",
  };
}

// Tăng số lần vi phạm của user, tự động đặt mốc khóa 15 phút khi chạm ngưỡng max_violations và trả câu cảnh báo.
async function applyViolation({ userId, guardDoc, guardState, config, reason, now }) {
  const nextCount = guardState.violation_count + 1;
  const isNowLocked = nextCount >= config.max_violations;
  // Giữ nguyên mốc bắt đầu cửa sổ 24h nếu user đã vi phạm trước đó trong cùng chu kỳ
  const windowStartedAt =
    guardState.violation_count === 0 || !guardDoc?.window_started_at
      ? now
      : new Date(guardDoc.window_started_at);
  const lockedUntil = isNowLocked
    ? new Date(now.getTime() + config.lock_minutes * 60 * 1000)
    : null;

  const savedGuard = await aiSupportRepository.saveGuardViolation({
    userId,
    violationCount: nextCount,
    windowStartedAt,
    lockedUntil,
    reason,
    now,
  });

  const nextGuardState = computeGuardState(savedGuard, config, now);
  const reply = buildViolationReply({
    violationCount: nextCount,
    maxViolations: config.max_violations,
    lockMinutes: config.lock_minutes,
    isNowLocked,
  });

  return { reply, guard: publicGuardPayload(nextGuardState) };
}

// Service điều phối toàn bộ luồng nghiệp vụ cho các endpoint AI Support.
const aiSupportService = {
  computeGuardState,
  callGeminiSupport,

  // Tải lịch sử chat phân trang cursor kèm trạng thái khóa hiện tại và SĐT hỗ trợ Merchant.
  async getHistory({ userId, limit = 25, beforeId = null }) {
    if (!userId) {
      throw httpError(400, "Thiếu thông tin người dùng");
    }
    const [config, guardDoc, history] = await Promise.all([
      aiSupportRepository.getSupportConfig(),
      aiSupportRepository.getGuard(userId),
      aiSupportRepository.getMessages({ userId, limit, beforeId }),
    ]);

    const now = new Date();
    const guardState = computeGuardState(guardDoc, config, now);
    // Tự động dọn trạng thái khóa/đếm cũ trong DB nếu đã hết hạn
    if (guardState.needsReset) {
      await aiSupportRepository.resetGuardWindow(userId, now);
    }

    return {
      ...history,
      guard: publicGuardPayload(guardState),
      merchant_support_phone: config.merchant_support_phone,
    };
  },

  // Xử lý 1 lượt gửi câu hỏi: kiểm tra khóa -> lọc quy tắc cứng Tầng 1 -> RAG + Gemini Tầng 2 -> lưu MongoDB.
  async sendMessage({ userId, message, _geminiCaller = callGeminiSupport }) {
    if (!userId) {
      throw httpError(400, "Thiếu thông tin người dùng");
    }
    const cleanMessage = typeof message === "string" ? message.trim() : "";
    if (!cleanMessage) {
      throw httpError(400, "Vui lòng nhập nội dung câu hỏi");
    }
    if (cleanMessage.length > MAX_MESSAGE_LENGTH) {
      throw httpError(
        400,
        `Nội dung câu hỏi tối đa ${MAX_MESSAGE_LENGTH} ký tự`,
      );
    }

    const now = new Date();
    const [config, guardDoc] = await Promise.all([
      aiSupportRepository.getSupportConfig(),
      aiSupportRepository.getGuard(userId),
    ]);

    const guardState = computeGuardState(guardDoc, config, now);
    if (guardState.is_locked) {
      const err = httpError(
        423,
        `Tính năng chat AI đang tạm khóa do vi phạm ${config.max_violations} lần. Vui lòng thử lại sau ${formatLockRemaining(guardState.locked_until, now)}.`,
      );
      err.data = { guard: publicGuardPayload(guardState) };
      throw err;
    }

    if (guardState.needsReset) {
      await aiSupportRepository.resetGuardWindow(userId, now);
    }

    // Tầng 1a: Câu hỏi liên quan đến Merchant / tích hợp -> trả ngay SĐT hotline (không tính vi phạm)
    if (isMerchantQuery(cleanMessage)) {
      const reply = buildMerchantReply(config.merchant_support_phone);
      const saved = await aiSupportRepository.saveExchange({
        userId,
        userText: cleanMessage,
        assistantText: reply,
        category: "MERCHANT",
        violation: false,
        meta: { source: "rule", merchant_support_phone: config.merchant_support_phone },
      });
      return { ...saved, guard: publicGuardPayload(guardState) };
    }

    // Tầng 1b: Lọc nhanh các vi phạm rõ ràng phía server (hack/xâm nhập, nhờ code, prompt injection; nội dung 18+ do Gemini Safety Filter xử lý ở Tầng 2)
    const hardInvalid = detectHardInvalid(cleanMessage);
    if (hardInvalid) {
      const { reply, guard } = await applyViolation({
        userId,
        guardDoc,
        guardState,
        config,
        reason: hardInvalid.reason,
        now,
      });
      const saved = await aiSupportRepository.saveExchange({
        userId,
        userText: cleanMessage,
        assistantText: reply,
        category: "INVALID",
        violation: true,
        meta: { source: "rule", violation_reason: hardInvalid.reason },
      });
      return { ...saved, guard };
    }

    // Tầng 1c: Chào hỏi xã giao thuần -> trả lời thân thiện ngay, không tốn token AI
    if (isPureGreeting(cleanMessage)) {
      const reply = buildGreetingReply(cleanMessage);
      const saved = await aiSupportRepository.saveExchange({
        userId,
        userText: cleanMessage,
        assistantText: reply,
        category: "GREETING",
        violation: false,
        meta: { source: "rule" },
      });
      return { ...saved, guard: publicGuardPayload(guardState) };
    }

    // Tầng 2: Truy xuất tri thức từ MongoDB + gọi Gemini phân loại & trả lời
    const [allDocs, recentMessages] = await Promise.all([
      aiSupportRepository.getActiveKnowledgeDocs(),
      aiSupportRepository.getRecentConversationContext(userId, 6),
    ]);
    const matchedDocs = retrieveRelevantDocs(cleanMessage, allDocs, { topK: 6 });

    const aiRes = await _geminiCaller({
      message: cleanMessage,
      recentMessages,
      docs: matchedDocs,
      merchantPhone: config.merchant_support_phone,
    });

    if (aiRes.category === "MERCHANT") {
      const reply = buildMerchantReply(config.merchant_support_phone);
      const saved = await aiSupportRepository.saveExchange({
        userId,
        userText: cleanMessage,
        assistantText: reply,
        category: "MERCHANT",
        violation: false,
        meta: { source: "gemini", merchant_support_phone: config.merchant_support_phone },
      });
      return { ...saved, guard: publicGuardPayload(guardState) };
    }

    if (aiRes.category === "INVALID") {
      const { reply, guard } = await applyViolation({
        userId,
        guardDoc,
        guardState,
        config,
        reason: aiRes.violation_reason || "Câu hỏi không hợp lệ ngoài phạm vi hỗ trợ ví",
        now,
      });
      const saved = await aiSupportRepository.saveExchange({
        userId,
        userText: cleanMessage,
        assistantText: reply,
        category: "INVALID",
        violation: true,
        meta: { source: "gemini", violation_reason: aiRes.violation_reason },
      });
      return { ...saved, guard };
    }

    if (aiRes.category === "GREETING") {
      const reply = aiRes.answer || buildGreetingReply(cleanMessage);
      const saved = await aiSupportRepository.saveExchange({
        userId,
        userText: cleanMessage,
        assistantText: reply,
        category: "GREETING",
        violation: false,
        meta: { source: "gemini" },
      });
      return { ...saved, guard: publicGuardPayload(guardState) };
    }

    // Nếu không có tài liệu khớp hoặc AI báo NOT_FOUND -> ép trả đúng câu quy định, không bịa thông tin
    if (
      aiRes.category === "NOT_FOUND" ||
      matchedDocs.length === 0 ||
      !aiRes.answer
    ) {
      const saved = await aiSupportRepository.saveExchange({
        userId,
        userText: cleanMessage,
        assistantText: NOT_FOUND_REPLY,
        category: "NOT_FOUND",
        violation: false,
        meta: { source: "gemini", matched_slugs: matchedDocs.map((d) => d.slug) },
      });
      return { ...saved, guard: publicGuardPayload(guardState) };
    }

    const saved = await aiSupportRepository.saveExchange({
      userId,
      userText: cleanMessage,
      assistantText: aiRes.answer,
      category: "WALLET_SUPPORT",
      violation: false,
      meta: { source: "gemini", matched_slugs: matchedDocs.map((d) => d.slug) },
    });
    return { ...saved, guard: publicGuardPayload(guardState) };
  },

  // Xóa mềm lịch sử hội thoại của user (không ảnh hưởng trạng thái khóa/vi phạm).
  async clearHistory(userId) {
    if (!userId) {
      throw httpError(400, "Thiếu thông tin người dùng");
    }
    return aiSupportRepository.clearHistory(userId);
  },
};

module.exports = aiSupportService;

