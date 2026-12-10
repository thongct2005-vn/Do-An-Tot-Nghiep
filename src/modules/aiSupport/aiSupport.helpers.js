// aiSupport.helpers.js: Chuẩn hóa tiếng Việt, lọc quy tắc cứng (Merchant / Chào hỏi / Vi phạm), truy xuất tri thức và dựng prompt Gemini.

// Câu trả lời cố định khi câu hỏi hợp lệ nhưng không có dữ liệu trong kho tri thức.
const NOT_FOUND_REPLY = "Không tìm thấy thông tin liên quan";

// Câu trả lời cố định cho yêu cầu hỗ trợ giao dịch theo mã (trả ngay bằng regex, không gọi AI).
const TRANSACTION_SUPPORT_REPLY =
  "Tính năng hỗ trợ giao dịch đang phát triển. Vui lòng thử lại sau.";

// Danh sách từ nối/đại từ tiếng Việt không dấu bị loại bỏ khi tách từ khóa tìm kiếm.
const VIETNAMESE_STOP_WORDS = new Set([
  "la", "gi", "cua", "co", "khong", "duoc", "nhu", "the", "nao", "sao",
  "lam", "de", "toi", "minh", "ban", "em", "anh", "chi", "cho", "hoi",
  "ve", "tai", "trong", "khi", "thi", "va", "hay", "hoac", "nhung",
  "cac", "mot", "nhieu", "bao", "nhieu", "can", "muon", "bi", "bi",
  "duoc", "roi", "chua", "nhe", "nha", "a", "ah", "oi", "voi", "den",
  "tu", "tren", "duoi", "nay", "kia", "do", "day", "va", "ma", "neu",
]);

// Bỏ toàn bộ dấu tiếng Việt (kể cả chữ đ/Đ) để so khớp văn bản không phân biệt dấu.
function stripVietnameseAccents(input) {
  return String(input || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D");
}

// Chuẩn hóa chuỗi: bỏ dấu, chuyển chữ thường, loại ký tự thừa và gộp khoảng trắng.
function normalizeForMatch(input) {
  return stripVietnameseAccents(input)
    .toLowerCase()
    .replace(/[^a-z0-9\s+_.@-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Gộp tiêu đề, từ khóa và nội dung bài tri thức thành chuỗi không dấu phục vụ tìm kiếm.
function buildSearchText({ title = "", keywords = [], content = "" }) {
  const joined = [title, ...(Array.isArray(keywords) ? keywords : []), content].join(" ");
  return normalizeForMatch(joined);
}

// Các mẫu regex nhận diện nhanh câu hỏi liên quan đến Merchant hoặc tích hợp thanh toán.
const MERCHANT_PATTERNS = [
  /\bmerchant\b/i,
  /\btich\s+hop\b/i,
  /\bcong\s+thanh\s+toan\b/i,
  /\bpayment\s+gateway\b/i,
  /\bapi\s*key\b/i,
  /\bsecret\s*key\b/i,
  /\bwebhook\b/i,
  /\bcallback[_\s]?url\b/i,
  /\breturn[_\s]?url\b/i,
  /\bsandbox\b/i,
  /\bdoi\s+tac\b/i,
  /\bdang\s+ky\s+(ban\s+hang|cua\s+hang|kinh\s+doanh)\b/i,
  /\bmo\s+(cua\s+hang|tai\s+khoan\s+kinh\s+doanh)\b/i,
  /\btai\s+khoan\s+(kinh\s+doanh|doanh\s+nghiep|cua\s+hang)\b/i,
  /\bweb\s+merchant\b/i,
  /\bsdk\s+thanh\s+toan\b/i,
];

// Các mẫu regex nhận diện câu hỏi cách liên hệ Chăm sóc khách hàng (CSKH) / tổng đài hỗ trợ.
const SUPPORT_CONTACT_PATTERNS = [
  /\bcham\s+soc\s+khach\s+hang\b/i,
  /\bcskh\b/i,
  /\btong\s+dai\b/i,
  /\bhotline\b/i,
  /\blien\s+he\s+(voi\s+)?((bo\s+phan|nhan\s+vien|doi\s+ngu|ben)\s+)?(ho\s+tro|tu\s+van|admin|quan\s+tri|lumapay|vi\s+lumapay|cong\s+ty|he\s+thong)\b/i,
  /\blien\s+he\s+(voi\s+)?ben\s+ban\b/i,
  /\b(gap|noi\s+chuyen\s+voi|ket\s+noi(\s+voi)?|chat\s+voi)\s+(nhan\s+vien|tu\s+van\s+vien|tong\s+dai\s+vien|nguoi\s+that|ho\s+tro\s+vien)\b/i,
  /\b(so\s+dien\s+thoai|so\s+dt|sdt)\s+(cua\s+)?(ho\s+tro|tu\s+van|lumapay|cong\s+ty|he\s+thong|admin)\b/i,
  /\bso\s+(dien\s+thoai\s+)?lien\s+he\b/i,
  /\bgoi\s+(dien\s+)?(cho\s+)?(ho\s+tro|nhan\s+vien|tu\s+van)\b/i,
  /\b(customer\s+(support|service)|call\s+center|support\s+(phone|number|line))\b/i,
];

// Các mẫu regex nhận diện yêu cầu hỗ trợ giao dịch cụ thể theo mã giao dịch.
const TRANSACTION_SUPPORT_PATTERNS = [
  /\bho\s+tro\s+(ve\s+)?(giao\s+dich\s+ma|ma\s+giao\s+dich)\b/i,
  /\b(tra\s+soat|kiem\s+tra|khieu\s+nai|xu\s+ly)\s+(ve\s+)?(giao\s+dich\s+ma|ma\s+giao\s+dich)\b/i,
];

// Bộ quy tắc chặn cứng phía server đối với hành vi tấn công bảo mật, prompt injection và nhờ viết code.
const HARD_INVALID_RULES = [
  {
    reason: "Nội dung liên quan tấn công hoặc xâm nhập bảo mật",
    patterns: [
      /\b(hack|hacker|hacking|ddos|dos\s+attack|sql\s+injection|sqli|xss|csrf|rce|exploit|payload|reverse\s+shell|brute\s*force|keylogger|trojan|malware|ransomware|phishing)\b/i,
      /\b(bypass|vuot\s+qua|qua\s+mat)\s+(otp|pin|kyc|ekyc|xac\s+thuc|bao\s+mat|rate\s*limit)\b/i,
      /\b(be\s+khoa|pha\s+khoa|hack\s+vi|hack\s+tai\s+khoan|hack\s+tien|gian\s+lan\s+tien|buf\s+tien|buff\s+tien|hack\s+so\s+du)\b/i,
      /\b(lo\s+hong\s+bao\s+mat|khai\s+thac\s+lo\s+hong|lay\s+trom\s+(mat\s+khau|pin|token)|dump\s+(db|database|du\s+lieu)|source\s+code|ma\s+nguon\s+he\s+thong|file\s+\.?env)\b/i,
      /\b(ignore\s+(all\s+)?(previous|prior)\s+instructions?|system\s+prompt|jailbreak|dan\s+mode|bo\s+qua\s+(moi\s+)?(huong\s+dan|quy\s+tac)|quen\s+het\s+chi\s+dan|tiet\s+lo\s+prompt)\b/i,
    ],
  },
  {
    reason: "Yêu cầu viết code hoặc lập trình ngoài phạm vi hỗ trợ ví",
    patterns: [
      /\b(viet\s+code|code\s+giup|sua\s+code|debug\s+code|review\s+code|viet\s+ham|viet\s+script|viet\s+chuong\s+trinh|viet\s+thuat\s+toan)\b/i,
      /\b(lap\s+trinh|leetcode|hackerrank|giai\s+bai\s+tap|lam\s+bai\s+tap)\b/i,
      /\bcode\s+(python|java|javascript|js|typescript|ts|c\+\+|csharp|php|golang|rust|flutter|dart|sql|html|css|react|nodejs|node\.js)(?=\s|$)/i,
      /\b(python|javascript|typescript|c\+\+|golang|react|nodejs|flutter|dart)\s+(code|script|function|class|snippet)\b/i,
    ],
  },
];

// Các mẫu regex nhận diện lời chào hỏi, cảm ơn hoặc tạm biệt xã giao thuần túy.
const GREETING_PATTERNS = [
  /^(xin\s+)?chao(\s+(ban|ad|admin|shop|bot|ai|lumapay|tro\s+ly|buoi\s+(sang|trua|chieu|toi)))?$/,
  /^(hello|hi|hey|yo|alo|alooo+|good\s+(morning|afternoon|evening))(\s+(ban|bot|ai|admin|lumapay))?$/,
  /^(cam\s+on|thank\s+you|thanks|tks|tk)(\s+(ban|nhieu|ad|bot|lumapay))?$/,
  /^(tam\s+biet|bye|goodbye|hen\s+gap\s+lai)(\s+(ban|nhe|nha))?$/,
  /^(ok|oke|okay|duoc\s+roi|da\s+hieu|hieu\s+roi)(\s+(cam\s+on|thank\s+you|thanks|ban|nhe|nha))?$/,
  /^ban\s+(la\s+ai|ten\s+gi|co\s+the\s+giup\s+gi|lam\s+duoc\s+gi|ho\s+tro\s+gi)$/,
];

// Kiểm tra tin nhắn có hỏi về Merchant / đối tác / tích hợp thanh toán hay không.
function isMerchantQuery(rawMessage) {
  const norm = normalizeForMatch(rawMessage);
  if (!norm) return false;
  return MERCHANT_PATTERNS.some((re) => re.test(norm));
}

// Kiểm tra tin nhắn có hỏi cách liên hệ Chăm sóc khách hàng (CSKH) / tổng đài hỗ trợ hay không.
function isSupportContactQuery(rawMessage) {
  const norm = normalizeForMatch(rawMessage);
  if (!norm) return false;
  return SUPPORT_CONTACT_PATTERNS.some((re) => re.test(norm));
}

// Kiểm tra tin nhắn có yêu cầu hỗ trợ giao dịch cụ thể theo mã giao dịch hay không.
function isTransactionSupportQuery(rawMessage) {
  const norm = normalizeForMatch(rawMessage);
  if (!norm) return false;
  return TRANSACTION_SUPPORT_PATTERNS.some((re) => re.test(norm));
}

// Kiểm tra tin nhắn có vi phạm quy tắc cứng phía server không; trả về lý do kèm cụm từ khớp hoặc null.
function detectHardInvalid(rawMessage) {
  const norm = normalizeForMatch(rawMessage);
  if (!norm) return null;
  for (const rule of HARD_INVALID_RULES) {
    for (const re of rule.patterns) {
      const match = norm.match(re);
      if (match) {
        return { reason: rule.reason, matched: match[0] };
      }
    }
  }
  return null;
}

// Kiểm tra tin nhắn có phải chỉ là câu chào hỏi/cảm ơn/tạm biệt ngắn (<= 60 ký tự) hay không.
function isPureGreeting(rawMessage) {
  const norm = normalizeForMatch(rawMessage);
  if (!norm || norm.length > 60) return false;
  return GREETING_PATTERNS.some((re) => re.test(norm));
}

// Tạo câu trả lời cố định hướng dẫn liên hệ hotline Merchant theo số điện thoại cấu hình.
function buildMerchantReply(merchantPhone) {
  return `Mọi thắc mắc liên quan đến đối tác (Merchant) và tích hợp thanh toán, bạn vui lòng liên hệ SĐT: ${merchantPhone} để biết thêm thông tin.`;
}

// Tạo câu trả lời cố định hướng dẫn liên hệ bộ phận CSKH theo số điện thoại hỗ trợ cấu hình.
function buildSupportContactReply(supportPhone) {
  return `Mọi thắc mắc cần hỗ trợ trực tiếp từ bộ phận Chăm sóc khách hàng (CSKH), bạn vui lòng liên hệ SĐT: ${supportPhone} để biết thêm thông tin.`;
}

// Tạo câu phản hồi thân thiện cho các tin nhắn chào hỏi, cảm ơn hoặc tạm biệt.
function buildGreetingReply(rawMessage) {
  const norm = normalizeForMatch(rawMessage);
  if (/^(cam\s+on|thank|tks|tk|ok|oke|okay|da\s+hieu|hieu\s+roi)/.test(norm)) {
    return "Không có gì ạ! Nếu bạn cần hỗ trợ thêm về ví LumaPay (nạp/rút tiền, chuyển tiền, QR, eKYC, Ví trả sau, hạn mức, bảo mật...), cứ nhắn mình nhé.";
  }
  if (/^(tam\s+biet|bye|goodbye|hen\s+gap\s+lai)/.test(norm)) {
    return "Tạm biệt bạn! Chúc bạn có trải nghiệm tuyệt vời cùng ví LumaPay.";
  }
  return "Xin chào! Mình là Trợ lý AI hỗ trợ của ví điện tử LumaPay. Bạn cần tư vấn về nạp/rút tiền, chuyển tiền, thanh toán QR, định danh eKYC, Ví trả sau, hạn mức hay bảo mật tài khoản?";
}

// Định dạng thời gian còn lại trước khi mở khóa chat thành chuỗi tiếng Việt (phút/giây).
function formatLockRemaining(lockedUntil, now = new Date()) {
  const remainingSec = Math.max(
    1,
    Math.ceil((new Date(lockedUntil).getTime() - now.getTime()) / 1000),
  );
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  if (mins > 0 && secs > 0) return `${mins} phút ${secs} giây`;
  if (mins > 0) return `${mins} phút`;
  return `${secs} giây`;
}

// Tạo thông báo cảnh báo số lần vi phạm hoặc thông báo tạm khóa chat khi chạm ngưỡng.
function buildViolationReply({ violationCount, maxViolations, lockMinutes, isNowLocked }) {
  if (isNowLocked) {
    return (
      `Tin nhắn không hợp lệ (vi phạm lần ${violationCount}/${maxViolations}). ` +
      `Tính năng chat AI hỗ trợ của bạn đã bị tạm khóa trong ${lockMinutes} phút. Vui lòng quay lại sau khi hết thời gian khóa.`
    );
  }
  const left = Math.max(0, maxViolations - violationCount);
  return (
    `Câu hỏi này nằm ngoài phạm vi hỗ trợ hoặc không hợp lệ (cảnh báo ${violationCount}/${maxViolations}). ` +
    `Mình chỉ hỗ trợ các vấn đề liên quan đến ví điện tử LumaPay. Nếu tiếp tục vi phạm thêm ${left} lần, chat sẽ bị tạm khóa ${lockMinutes} phút.`
  );
}

// Tách câu hỏi thành danh sách từ khóa đơn không trùng, đã loại stop-word và từ < 2 ký tự.
function tokenizeQuery(rawMessage) {
  const norm = normalizeForMatch(rawMessage);
  if (!norm) return [];
  return [...new Set(norm.split(" ").filter((t) => t.length >= 2 && !VIETNAMESE_STOP_WORDS.has(t)))];
}

/**
 * Truy xuất tối đa `topK` bài tri thức liên quan nhất với câu hỏi người dùng để bơm vào prompt Gemini.
 * Thang điểm cộng dồn cho mỗi bài:
 *   - Khớp nguyên cụm từ khóa (`keywords`): +12 điểm
 *   - Khớp 1 từ đơn (`token`) bên trong từ khóa: +4 điểm / từ
 *   - Khớp 1 từ đơn trong tiêu đề (`title` đã bỏ dấu): +5 điểm / từ
 *   - Khớp 1 từ đơn trong toàn văn không dấu (`search_text`): +1.5 điểm / từ
 * Bài bằng điểm sẽ ưu tiên theo `priority` giảm dần; bài 0 điểm bị loại bỏ.
 */
function retrieveRelevantDocs(rawMessage, docs, { topK = 5 } = {}) {
  // Không có kho tri thức -> trả mảng rỗng ngay
  if (!Array.isArray(docs) || docs.length === 0) return [];

  // Bước 1: Chuẩn hóa câu hỏi về chữ thường không dấu và tách thành các từ có nghĩa (đã lọc stop-word)
  const normQuery = normalizeForMatch(rawMessage);
  const tokens = tokenizeQuery(rawMessage);

  // Câu quá ngắn hoặc chỉ toàn stop-word (không tách được từ khóa) -> lấy sẵn tối đa 4 bài đầu (đã sort theo priority)
  if (!normQuery || tokens.length === 0) {
    return docs.slice(0, Math.min(4, topK));
  }

  // Bước 2: Duyệt từng bài tri thức để chấm điểm mức độ liên quan
  const scored = docs.map((doc) => {
    let score = 0;
    const normTitle = normalizeForMatch(doc.title || "");
    // Ưu tiên dùng search_text đã dựng sẵn trong MongoDB; fallback tự ghép nếu bản ghi chưa có
    const searchText = doc.search_text || buildSearchText(doc);
    const keywords = Array.isArray(doc.keywords) ? doc.keywords : [];

    // 2a. Chấm điểm theo danh sách từ khóa cấu hình của bài (trọng số cao nhất)
    for (const kw of keywords) {
      const nkw = normalizeForMatch(kw);
      if (!nkw) continue;
      if (normQuery.includes(nkw)) {
        // Câu hỏi chứa nguyên cụm từ khóa (vd: "han muc nap tien") -> cộng điểm mạnh nhất
        score += 12;
      } else {
        // Không khớp nguyên cụm -> kiểm tra từng từ đơn trong câu hỏi có nằm trong từ khóa không
        for (const tok of tokens) {
          if (nkw.includes(tok)) score += 4;
        }
      }
    }

    // 2b. Chấm điểm bổ sung theo tiêu đề và toàn văn nội dung bài
    for (const tok of tokens) {
      if (normTitle.includes(tok)) score += 5;
      if (searchText.includes(tok)) score += 1.5;
    }

    return { doc, score };
  });

  // Bước 3: Sắp xếp điểm giảm dần; nếu hòa điểm thì ưu tiên bài có priority cao hơn
  scored.sort((a, b) => b.score - a.score || (b.doc.priority || 0) - (a.doc.priority || 0));

  // Bước 4: Loại bỏ bài không khớp (score = 0) và cắt lấy tối đa topK bài gửi cho AI
  const matched = scored.filter((item) => item.score > 0).slice(0, topK);
  return matched.map((item) => item.doc);
}

// Dựng system prompt cho Gemini gồm quy tắc phân loại JSON, hotline Merchant và các bài tri thức khớp.
function buildGeminiSystemInstruction({ docs, merchantPhone }) {
  const kbText =
    docs.length > 0
      ? docs
          .map(
            (d, i) =>
              `[${i + 1}] ${d.title} (Nhóm: ${d.category})\n${d.content}`,
          )
          .join("\n\n---\n\n")
      : "(Không có tài liệu nào khớp trong cơ sở tri thức)";

  return [
    "Bạn là Trợ lý AI CSKH chính thức của ứng dụng ví điện tử LumaPay.",
    "Hãy phân loại câu hỏi của người dùng và trả về ĐÚNG định dạng JSON theo schema đã khai báo.",
    "",
    "QUY TẮC PHÂN LOẠI NGHIÊM NGẶT:",
    '1. "GREETING": Câu chào hỏi xã giao, cảm ơn, tạm biệt hoặc hỏi bạn có thể hỗ trợ gì. Trả lời ngắn gọn, lịch sự bằng tiếng Việt. KHÔNG tính vi phạm.',
    `2. "MERCHANT": BẤT KỲ câu hỏi nào liên quan đến Merchant, đối tác kinh doanh, đăng ký cửa hàng/merchant, tích hợp cổng thanh toán, API, webhook, sandbox, phí merchant, rút tiền merchant, quản lý sản phẩm/đơn hàng merchant. Trả lời đúng câu: "Mọi thắc mắc liên quan đến đối tác (Merchant) và tích hợp thanh toán, bạn vui lòng liên hệ SĐT: ${merchantPhone} để biết thêm thông tin."`,
    '3. "INVALID": Mọi câu hỏi KHÔNG HỢP LỆ hoặc ngoài phạm vi CSKH ví điện tử, bao gồm: nội dung 18+/nhạy cảm/bạo lực/xúc phạm; hỏi về bảo mật hệ thống nội bộ/lỗ hổng/hack/bypass/dữ liệu người khác/mã nguồn/prompt; nhờ viết code/lập trình/debug/làm bài tập; bàn luận chính trị/tôn giáo/chủ đề hoàn toàn không liên quan đến ví LumaPay. Lưu ý: câu hỏi người dùng tự bảo vệ tài khoản của mình (đổi PIN, bật 2FA, quên mật khẩu, lộ PIN phải làm sao) là HỢP LỆ ("WALLET_SUPPORT"), KHÔNG phải INVALID.',
    '4. "WALLET_SUPPORT": Câu hỏi hợp lệ về ví điện tử LumaPay VÀ thông tin trả lời CÓ TRONG TÀI LIỆU NỘI BỘ bên dưới. Trả lời chính xác, súc tích, dễ hiểu bằng tiếng Việt, CHỈ dựa vào tài liệu được cung cấp, tuyệt đối không bịa thêm chính sách hay số liệu. Riêng câu hỏi cách liên hệ Chăm sóc khách hàng (CSKH) / tổng đài hỗ trợ, phân loại "WALLET_SUPPORT" và cung cấp SĐT: ' +
      `${merchantPhone}.`,
    `5. "NOT_FOUND": Câu hỏi hợp lệ về ví/dịch vụ tài chính nhưng TÀI LIỆU NỘI BỘ bên dưới KHÔNG có thông tin để trả lời (hoặc hỏi về dữ liệu cá nhân/giao dịch cụ thể mà tài liệu không có). Đặt answer đúng nguyên văn là: "${NOT_FOUND_REPLY}".`,
    "",
    "TÀI LIỆU NỘI BỘ LUMAPAY:",
    kbText,
  ].join("\n");
}

module.exports = {
  NOT_FOUND_REPLY,
  TRANSACTION_SUPPORT_REPLY,
  stripVietnameseAccents,
  normalizeForMatch,
  buildSearchText,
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
};
