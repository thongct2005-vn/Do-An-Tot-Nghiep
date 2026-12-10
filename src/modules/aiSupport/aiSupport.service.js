// aiSupport.service.js: Nghiệp vụ AI Chat CSKH dùng Groq -> Gemini -> SambaNova (kèm cooldown/fallback model), kiểm soát vi phạm 3 lần khóa 15 phút và lưu MongoDB.
const axios = require("axios");
const { httpError } = require("../../utils/common/http");
const aiSupportRepository = require("./aiSupport.repository");
const {
  NOT_FOUND_REPLY,
  TRANSACTION_SUPPORT_REPLY,
  isMerchantQuery,
  isSupportContactQuery,
  isTransactionSupportQuery,
  detectHardInvalid,
  isPureGreeting,
  buildMerchantReply,
  buildSupportContactReply,
  buildGreetingReply,
  formatLockRemaining,
  buildViolationReply,
  retrieveRelevantDocs,
  buildGeminiSystemInstruction,
} = require("./aiSupport.helpers");

// Giới hạn độ dài tối đa cho 1 câu hỏi của người dùng (ký tự).
const MAX_MESSAGE_LENGTH = 1000;
// Thời gian chờ tối đa (ms) cho mỗi lần gọi HTTP tới 1 model Gemini trước khi chuyển model dự phòng.
const GEMINI_TIMEOUT_MS = 6_000;
// Thời gian chờ tối đa (ms) cho mỗi lần gọi HTTP tới 1 model Groq chính.
const GROQ_TIMEOUT_MS = 10_000;
// Thời gian chờ tối đa (ms) cho mỗi lần gọi HTTP tới 1 model SambaNova dự phòng cuối.
const SAMBANOVA_TIMEOUT_MS = 10_000;
// Thời gian tạm bỏ qua (cooldown) 1 model vừa gặp lỗi 503/429/404/timeout để tin nhắn tiếp theo không lặp lại lỗi.
const MODEL_COOLDOWN_MS = 60_000;
// Lưu mốc hết cooldown trong RAM theo khóa "<provider>:<model>".
const modelCooldownUntil = new Map();

// Kiểm tra model có đang trong thời gian tạm nghỉ (cooldown) hay không.
function isModelInCooldown(provider, model, nowMs = Date.now()) {
  const key = `${provider}:${model}`;
  const until = modelCooldownUntil.get(key);
  if (!until) return false;
  if (nowMs >= until) {
    modelCooldownUntil.delete(key);
    return false;
  }
  return true;
}

// Đánh dấu model vừa gặp lỗi tạm thời để tạm bỏ qua trong MODEL_COOLDOWN_MS.
function markModelCooldown(provider, model, nowMs = Date.now()) {
  modelCooldownUntil.set(`${provider}:${model}`, nowMs + MODEL_COOLDOWN_MS);
}

// Xóa toàn bộ trạng thái cooldown model (phục vụ test hoặc reset thủ công).
function clearModelCooldowns() {
  modelCooldownUntil.clear();
}

// Kiểm tra 1 nhà cung cấp còn ít nhất 1 model không nằm trong cooldown hay không.
function hasReadyModels(provider, models) {
  return models.some((m) => !isModelInCooldown(provider, m));
}
// Danh sách model Gemini dự phòng theo thứ tự ưu tiên khi model chính gặp lỗi tạm thời (503/429/404/timeout).
const FALLBACK_GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash",
];
// Endpoint và danh sách model Groq ưu tiên hàng đầu (chuẩn OpenAI API).
const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const FALLBACK_GROQ_MODELS = [
  "openai/gpt-oss-120b",
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-20b",
];
// Endpoint và danh sách model SambaNova dự phòng cuối (chuẩn OpenAI API) khi Groq và Gemini đều thất bại.
const SAMBANOVA_API_URL = "https://api.sambanova.ai/v1/chat/completions";
const FALLBACK_SAMBANOVA_MODELS = [
  "gemma-4-31B-it",
  "gpt-oss-120b",
  "GLM-5.3",
];
// Tập giá trị category hợp lệ do mô hình AI trả về.
const VALID_AI_CATEGORIES = new Set([
  "GREETING",
  "WALLET_SUPPORT",
  "MERCHANT",
  "INVALID",
  "NOT_FOUND",
]);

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
 * Hàm dùng chung gọi các nhà cung cấp chuẩn OpenAI Chat Completions (Groq, SambaNova) ở chế độ JSON mode.
 * Tự động xoay qua danh sách model dự phòng và đưa model lỗi 503/429/404/402/timeout vào cooldown 60s.
 */
async function callOpenAiCompatibleSupport({
  provider,
  label,
  apiUrl,
  apiKey,
  primaryModel,
  fallbackModels,
  timeoutMs,
  message,
  recentMessages,
  docs,
  merchantPhone,
  allowCooldownFallback = true,
  logFallbackSuccess = false,
  _httpPost = axios.post,
}) {
  if (!apiKey) return null;

  const allModels = [...new Set([primaryModel, ...fallbackModels])];
  const readyModels = allModels.filter((m) => !isModelInCooldown(provider, m));
  const candidateModels =
    readyModels.length > 0 ? readyModels : allowCooldownFallback ? allModels : [];
  if (candidateModels.length === 0) return null;

  // Bổ sung chỉ dẫn JSON schema rõ ràng vì chuẩn OpenAI dùng json_object mode thay vì responseSchema của Gemini
  const systemInstruction =
    buildGeminiSystemInstruction({ docs, merchantPhone }) +
    '\n\nĐỊNH DẠNG JSON BẮT BUỘC (chỉ trả về duy nhất 1 JSON object hợp lệ, không kèm chữ bên ngoài):\n{"category": "GREETING" | "WALLET_SUPPORT" | "MERCHANT" | "INVALID" | "NOT_FOUND", "violation_reason": string | null, "answer": string}';

  const messages = [{ role: "system", content: systemInstruction }];
  for (const m of recentMessages || []) {
    if (!m?.content) continue;
    messages.push({
      role: m.role === "assistant" ? "assistant" : "user",
      content: String(m.content).slice(0, 800),
    });
  }
  messages.push({ role: "user", content: message });

  const requestOpts = {
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    timeout: timeoutMs,
  };

  let response = null;
  let usedModel = null;
  let lastErr = null;
  for (let i = 0; i < candidateModels.length; i++) {
    const model = candidateModels[i];
    // Tắt/giảm chuỗi suy luận ẩn (reasoning) để model không tốn nhiều giây suy nghĩ trước khi xuất JSON
    const reasoningEffort = model.startsWith("qwen/")
      ? "none"
      : model.startsWith("openai/gpt-oss") || model.startsWith("gpt-oss")
        ? "low"
        : undefined;
    try {
      response = await _httpPost(
        apiUrl,
        {
          model,
          messages,
          temperature: 0.1,
          max_tokens: 700,
          response_format: { type: "json_object" },
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        },
        requestOpts,
      );
      usedModel = model;
      break;
    } catch (err) {
      lastErr = err;
      const status = err.response?.status;
      const retryable =
        status === 503 || status === 429 || status === 404 || status === 402 || !status;
      if (retryable) {
        markModelCooldown(provider, model);
      }
      const hasNext = i < candidateModels.length - 1;
      console.error(
        `[AiSupport][${label}][${model}] Lỗi gọi API:`,
        status || err.code,
        err.response?.data?.error?.message || err.message,
      );
      if (!retryable || !hasNext) break;
    }
  }

  if (!response) {
    return { _error: lastErr };
  }

  if (logFallbackSuccess && usedModel) {
    console.info(`[AiSupport][${label}][${usedModel}] Fallback thành công`);
  }

  const rawText = String(response.data?.choices?.[0]?.message?.content || "").trim();
  const parsed = parseGeminiJsonOutput(rawText);
  const category = parsed?.category ? String(parsed.category).trim().toUpperCase() : "";
  if (!parsed || !VALID_AI_CATEGORIES.has(category)) {
    console.warn(`[AiSupport][${label}] Phản hồi không đúng JSON schema:`, rawText.slice(0, 200));
    return {
      category: "NOT_FOUND",
      violation_reason: null,
      answer: NOT_FOUND_REPLY,
    };
  }

  return {
    category,
    violation_reason: parsed.violation_reason ? String(parsed.violation_reason).trim() : null,
    answer: typeof parsed.answer === "string" ? parsed.answer.trim() : "",
    provider: label,
    model: usedModel,
  };
}

/**
 * Gọi Groq Chat Completions API — nhà cung cấp AI chính.
 */
async function callGroqSupport({
  message,
  recentMessages,
  docs,
  merchantPhone,
  allowCooldownFallback = true,
  _httpPost = axios.post,
}) {
  return callOpenAiCompatibleSupport({
    provider: "groq",
    label: "Groq",
    apiUrl: GROQ_API_URL,
    apiKey: String(process.env.GROQ_API_KEY || "").trim(),
    primaryModel: String(process.env.GROQ_MODEL || FALLBACK_GROQ_MODELS[0]).trim(),
    fallbackModels: FALLBACK_GROQ_MODELS,
    timeoutMs: GROQ_TIMEOUT_MS,
    message,
    recentMessages,
    docs,
    merchantPhone,
    allowCooldownFallback,
    _httpPost,
  });
}

/**
 * Gọi SambaNova Chat Completions API — nhà cung cấp dự phòng cuối khi Groq và Gemini đều thất bại.
 */
async function callSambaNovaSupport({
  message,
  recentMessages,
  docs,
  merchantPhone,
  allowCooldownFallback = true,
  logFallbackSuccess = false,
  _httpPost = axios.post,
}) {
  return callOpenAiCompatibleSupport({
    provider: "sambanova",
    label: "SambaNova",
    apiUrl: SAMBANOVA_API_URL,
    apiKey: String(process.env.SAMBANOVA_API_KEY || "").trim(),
    primaryModel: String(process.env.SAMBANOVA_MODEL || FALLBACK_SAMBANOVA_MODELS[0]).trim(),
    fallbackModels: FALLBACK_SAMBANOVA_MODELS,
    timeoutMs: SAMBANOVA_TIMEOUT_MS,
    message,
    recentMessages,
    docs,
    merchantPhone,
    allowCooldownFallback,
    logFallbackSuccess,
    _httpPost,
  });
}

/**
 * Gọi AI tư vấn theo thứ tự ưu tiên:
 *   1. Groq (chính — nhanh, ổn định)
 *   2. Google Gemini (dự phòng 1)
 *   3. SambaNova (dự phòng cuối)
 */
async function callGeminiSupport({
  message,
  recentMessages,
  docs,
  merchantPhone,
  _httpPost = axios.post,
}) {
  const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
  const groqKey = String(process.env.GROQ_API_KEY || "").trim();
  const sambaNovaKey = String(process.env.SAMBANOVA_API_KEY || "").trim();
  if (!apiKey && !groqKey && !sambaNovaKey) {
    throw httpError(
      503,
      "Trợ lý AI chưa được cấu hình trên máy chủ",
    );
  }

  let lastErr = null;

  // 1. Ưu tiên gọi Groq trước khi có GROQ_API_KEY
  if (groqKey) {
    const groqRes = await callGroqSupport({
      message,
      recentMessages,
      docs,
      merchantPhone,
      allowCooldownFallback: !apiKey && !sambaNovaKey,
      _httpPost,
    });
    if (groqRes && !groqRes._error) {
      return groqRes;
    }
    if (groqRes?._error) {
      lastErr = groqRes._error;
    }
  }

  // 2. Dự phòng 1: gọi cụm Google Gemini nếu Groq thất bại hoặc không cấu hình GROQ_API_KEY
  let response = null;
  let usedGeminiModel = null;
  if (apiKey) {
    const primaryModel = String(process.env.GEMINI_MODEL || FALLBACK_GEMINI_MODELS[0]).trim();
    const allGeminiModels = [...new Set([primaryModel, ...FALLBACK_GEMINI_MODELS])];
    const readyGeminiModels = allGeminiModels.filter((m) => !isModelInCooldown("gemini", m));
    // Chỉ bỏ qua toàn bộ Gemini đang cooldown khi dự phòng cuối SambaNova còn model sẵn sàng
    const sambaPrimary = String(process.env.SAMBANOVA_MODEL || FALLBACK_SAMBANOVA_MODELS[0]).trim();
    const sambaHasReady =
      Boolean(sambaNovaKey) &&
      hasReadyModels("sambanova", [...new Set([sambaPrimary, ...FALLBACK_SAMBANOVA_MODELS])]);
    const candidateModels =
      readyGeminiModels.length > 0 ? readyGeminiModels : sambaHasReady ? [] : allGeminiModels;

    if (candidateModels.length > 0) {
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

      // Thử lần lượt từng model Gemini; lỗi tạm thời (503/429/404/mạng) được đưa vào cooldown 60s
      for (let i = 0; i < candidateModels.length; i++) {
        const model = candidateModels[i];
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
        try {
          response = await _httpPost(url, payload, requestOpts);
          usedGeminiModel = model;
          break;
        } catch (err) {
          lastErr = err;
          const status = err.response?.status;
          const retryable = status === 503 || status === 429 || status === 404 || !status;
          if (retryable) {
            markModelCooldown("gemini", model);
          }
          const hasNext = i < candidateModels.length - 1;
          console.error(
            `[AiSupport][Gemini][${model}] Lỗi gọi API:`,
            status || err.code,
            err.response?.data?.error?.message || err.message,
          );
          if (!retryable || !hasNext) break;
        }
      }
    }
  }

  // 3. Dự phòng cuối: gọi SambaNova nếu cả Groq và Gemini đều thất bại
  if (!response && sambaNovaKey) {
    const sambaRes = await callSambaNovaSupport({
      message,
      recentMessages,
      docs,
      merchantPhone,
      allowCooldownFallback: true,
      logFallbackSuccess: Boolean(groqKey || apiKey),
      _httpPost,
    });
    if (sambaRes && !sambaRes._error) {
      return sambaRes;
    }
    if (sambaRes?._error) {
      lastErr = sambaRes._error;
    }
  }

  if (!response) {
    const status = lastErr?.response?.status;
    if (status === 429) {
      throw httpError(429, "Trợ lý AI đang quá tải, vui lòng thử lại sau ít phút");
    }
    throw httpError(502, "Không thể kết nối Trợ lý AI lúc này, vui lòng thử lại sau");
  }

  if (groqKey && usedGeminiModel) {
    console.info(`[AiSupport][Gemini][${usedGeminiModel}] Fallback thành công`);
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
      provider: "Gemini",
      model: usedGeminiModel,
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
      provider: "Gemini",
      model: usedGeminiModel,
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
    provider: "Gemini",
    model: usedGeminiModel,
  };
}

// Tăng số lần vi phạm của user, ghi log lý do vi phạm, đặt mốc khóa 15 phút khi chạm ngưỡng max_violations và trả câu cảnh báo.
async function applyViolation({
  userId,
  guardDoc,
  guardState,
  config,
  reason,
  source,
  matched,
  message,
  now,
}) {
  const nextCount = guardState.violation_count + 1;
  const isNowLocked = nextCount >= config.max_violations;
  const preview = String(message || "").replace(/\s+/g, " ").slice(0, 120);
  console.warn(
    `[AiSupport][INVALID] user=${userId} source=${source || "unknown"} vi_pham=${nextCount}/${config.max_violations}${isNowLocked ? ` (LOCKED ${config.lock_minutes}p)` : ""} ly_do="${reason}"${matched ? ` khop="${matched}"` : ""} tin_nhan="${preview}"`,
  );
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
  callGroqSupport,
  callSambaNovaSupport,
  clearModelCooldowns,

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

    // Tầng 1b: Lọc nhanh các vi phạm rõ ràng phía server (hack/xâm nhập, nhờ code, prompt injection)
    const hardInvalid = detectHardInvalid(cleanMessage);
    if (hardInvalid) {
      const { reply, guard } = await applyViolation({
        userId,
        guardDoc,
        guardState,
        config,
        reason: hardInvalid.reason,
        source: "rule",
        matched: hardInvalid.matched,
        message: cleanMessage,
        now,
      });
      const saved = await aiSupportRepository.saveExchange({
        userId,
        userText: cleanMessage,
        assistantText: reply,
        category: "INVALID",
        violation: true,
        meta: {
          source: "rule",
          violation_reason: hardInvalid.reason,
          matched: hardInvalid.matched,
        },
      });
      return { ...saved, guard };
    }

    // Tầng 1c: Yêu cầu hỗ trợ giao dịch theo mã -> trả cố định ngay, không gọi AI
    if (isTransactionSupportQuery(cleanMessage)) {
      const saved = await aiSupportRepository.saveExchange({
        userId,
        userText: cleanMessage,
        assistantText: TRANSACTION_SUPPORT_REPLY,
        category: "WALLET_SUPPORT",
        violation: false,
        meta: { source: "rule", rule: "transaction_support" },
      });
      return { ...saved, guard: publicGuardPayload(guardState) };
    }

    // Tầng 1d: Câu hỏi cách liên hệ CSKH / tổng đài hỗ trợ -> trả ngay SĐT hỗ trợ (không tính vi phạm)
    if (isSupportContactQuery(cleanMessage)) {
      const reply = buildSupportContactReply(config.merchant_support_phone);
      const saved = await aiSupportRepository.saveExchange({
        userId,
        userText: cleanMessage,
        assistantText: reply,
        category: "WALLET_SUPPORT",
        violation: false,
        meta: { source: "rule", support_phone: config.merchant_support_phone },
      });
      return { ...saved, guard: publicGuardPayload(guardState) };
    }

    // Tầng 1d: Chào hỏi xã giao thuần -> trả lời thân thiện ngay, không tốn token AI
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
    const matchedDocs = retrieveRelevantDocs(cleanMessage, allDocs, { topK: 5 });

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
      const aiSource = aiRes.provider
        ? `${aiRes.provider}${aiRes.model ? `:${aiRes.model}` : ""}`
        : "ai";
      const { reply, guard } = await applyViolation({
        userId,
        guardDoc,
        guardState,
        config,
        reason: aiRes.violation_reason || "Câu hỏi không hợp lệ ngoài phạm vi hỗ trợ ví",
        source: aiSource,
        message: cleanMessage,
        now,
      });
      const saved = await aiSupportRepository.saveExchange({
        userId,
        userText: cleanMessage,
        assistantText: reply,
        category: "INVALID",
        violation: true,
        meta: { source: aiSource, violation_reason: aiRes.violation_reason },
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

