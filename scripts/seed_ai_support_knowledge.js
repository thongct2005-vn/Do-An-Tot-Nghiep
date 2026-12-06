/**
 * Script nạp bộ dữ liệu tri thức CSKH LumaPay + cấu hình hỗ trợ vào MongoDB
 * và đồng bộ toàn bộ index cho các collection AI Support.
 *
 * Cách chạy:
 *   node scripts/seed_ai_support_knowledge.js
 *   node scripts/seed_ai_support_knowledge.js --merchant-phone=0909123456
 */

require("dotenv").config();
const mongoose = require("mongoose");
const connectMongo = require("../src/config/mongo");
const { AiKnowledgeDoc } = require("../src/models/mongo/aiKnowledgeDoc.model");
const { AiSupportConfig } = require("../src/models/mongo/aiSupportConfig.model");
const { AiSupportMessage } = require("../src/models/mongo/aiSupportMessage.model");
const { AiSupportGuard } = require("../src/models/mongo/aiSupportGuard.model");
const { buildSearchText } = require("../src/modules/aiSupport/aiSupport.helpers");

const KNOWLEDGE_DOCS = [
  {
    slug: "gioi-thieu-lumapay",
    category: "GENERAL",
    priority: 10,
    title: "Giới thiệu chung về ví điện tử LumaPay",
    keywords: ["lumapay", "vi dien tu", "tinh nang", "dung de lam gi", "ho tro gi"],
    content:
      "LumaPay là ứng dụng ví điện tử giúp người dùng nạp tiền từ ngân hàng liên kết, rút tiền về ngân hàng, chuyển tiền nhanh tới người dùng LumaPay khác, quét mã QR thanh toán, tạo mã QR nhận tiền, sử dụng Ví trả sau (mua trước trả sau khi quét mã QR cửa hàng), quản lý hạn mức giao dịch, sức chứa ví và xem/xuất lịch sử giao dịch.",
  },
  {
    slug: "dang-ky-dang-nhap-otp",
    category: "ACCOUNT",
    priority: 9,
    title: "Đăng ký, đăng nhập tài khoản và xác thực OTP",
    keywords: [
      "dang ky", "dang nhap", "tao tai khoan", "otp", "ma otp", "email",
      "khoa dang nhap", "nhap sai mat khau", "quen mat khau",
    ],
    content:
      "- Đăng ký: Sử dụng số điện thoại Việt Nam hợp lệ (10 chữ số, đầu 03/05/07/08/09), xác thực email qua mã OTP gửi về hộp thư và tạo mật khẩu 6 chữ số.\n" +
      "- Đăng nhập: Nhập số điện thoại và mật khẩu 6 chữ số. Khi đăng nhập trên thiết bị mới hoặc có cảnh báo rủi ro, hệ thống sẽ yêu cầu xác thực OTP Email hoặc mã Google Authenticator (TOTP) nếu bạn đã bật 2FA.\n" +
      "- Bảo vệ chống dò mật khẩu: Nhập sai mật khẩu nhiều lần liên tiếp sẽ bị tạm khóa đăng nhập trong vài phút để bảo vệ tài khoản. Nếu không nhận được OTP, kiểm tra thư mục Spam/Quảng cáo và chờ hết thời gian đếm ngược để bấm gửi lại.",
  },
  {
    slug: "ekyc-dinh-danh-tai-khoan",
    category: "KYC",
    priority: 9,
    title: "Xác thực danh tính eKYC (CCCD và khuôn mặt)",
    keywords: [
      "kyc", "ekyc", "dinh danh", "cccd", "can cuoc", "xac thuc khuon mat",
      "cap nhat kyc", "chup cccd", "khong xac thuc duoc",
    ],
    content:
      "- Để thực hiện các giao dịch tiền tệ (nạp tiền, rút tiền, chuyển tiền, mở Ví trả sau), tài khoản cần hoàn tất định danh eKYC.\n" +
      "- Quy trình eKYC gồm 3 bước: chụp ảnh CCCD mặt trước, chụp ảnh CCCD mặt sau và chụp khuôn mặt trực diện nơi đủ ánh sáng (không đeo kính râm/khẩu trang, không chói lóa, không che góc CCCD).\n" +
      "- Mỗi số CCCD chỉ được định danh cho một tài khoản LumaPay duy nhất.\n" +
      "- Nếu đã định danh trước đó và muốn cập nhật giấy tờ mới (cùng số CCCD), vào mục Tài khoản (Tôi) -> Định danh tài khoản để thực hiện cập nhật eKYC.",
  },
  {
    slug: "lien-ket-ngan-hang",
    category: "BANK",
    priority: 8,
    title: "Liên kết ngân hàng, xem/ẩn số dư ngân hàng và hủy liên kết",
    keywords: [
      "lien ket ngan hang", "them ngan hang", "huy lien ket", "xoa ngan hang",
      "so du ngan hang", "an so du ngan hang", "hien so du ngan hang",
    ],
    content:
      "- Để nạp tiền, rút tiền hoặc thanh toán trực tiếp từ nguồn tiền ngân hàng, bạn cần liên kết ít nhất 1 tài khoản ngân hàng hỗ trợ trong mục Ngân hàng liên kết.\n" +
      "- Khi liên kết hoặc hủy liên kết ngân hàng, hệ thống yêu cầu xác thực mã PIN giao dịch 6 số.\n" +
      "- Bật/Ẩn số dư ngân hàng liên kết: Bạn có thể bật hiển thị số dư ngân hàng (cần xác thực mã PIN) để kiểm tra nhanh số dư trước khi giao dịch, hoặc tắt ẩn số dư bất cứ lúc nào.",
  },
  {
    slug: "nap-tien-vao-vi",
    category: "TOPUP",
    priority: 9,
    title: "Hướng dẫn nạp tiền vào ví LumaPay",
    keywords: [
      "nap tien", "nap vi", "topup", "han muc nap", "phi nap tien",
      "nap toi thieu", "nap toi da", "khong nap duoc",
    ],
    content:
      "- Điều kiện: Tài khoản đã định danh eKYC, đã thiết lập mã PIN 6 số và đã liên kết tài khoản ngân hàng.\n" +
      "- Thao tác: Tại Trang chủ chọn Nạp tiền -> nhập số tiền -> chọn ngân hàng liên kết -> xác nhận bằng mã PIN (hoặc sinh trắc học).\n" +
      "- Mức tối thiểu mỗi lần nạp là 10.000đ. Phí nạp tiền: miễn phí (0đ).\n" +
      "- Hạn mức nạp mặc định là không giới hạn theo lần/ngày, chỉ kiểm tra số dư ngân hàng liên kết và sức chứa ví còn trống (bạn vẫn có thể tự đặt hạn mức nạp riêng trong mục Hạn mức giao dịch nếu muốn).",
  },
  {
    slug: "rut-tien-ve-ngan-hang",
    category: "WITHDRAW",
    priority: 9,
    title: "Hướng dẫn rút tiền từ ví về tài khoản ngân hàng",
    keywords: [
      "rut tien", "withdraw", "rut ve ngan hang", "han muc rut", "phi rut tien",
      "rut toi thieu", "rut toi da",
    ],
    content:
      "- Điều kiện: Tài khoản đã định danh eKYC, có mã PIN 6 số và đã liên kết ngân hàng.\n" +
      "- Thao tác: Tại Trang chủ chọn Rút tiền -> nhập số tiền muốn rút -> chọn tài khoản ngân hàng nhận -> xác thực mã PIN.\n" +
      "- Mức rút tối thiểu là 10.000đ. Hạn mức rút mặc định của người dùng cá nhân là tối đa 30.000.000đ/lần và 30.000.000đ/ngày (có thể tự hạ thấp hơn trong mục Hạn mức giao dịch).\n" +
      "- Phí rút tiền cho người dùng cá nhân hiện tại là 0đ (miễn phí). Tiền được cộng ngay vào tài khoản ngân hàng liên kết sau khi giao dịch thành công.",
  },
  {
    slug: "chuyen-tien-p2p",
    category: "TRANSFER",
    priority: 9,
    title: "Chuyển tiền giữa các tài khoản ví LumaPay",
    keywords: [
      "chuyen tien", "chuyen khoan", "p2p", "gui tien", "phi chuyen tien",
      "nguon tien ngan hang", "han muc chuyen", "danh ba",
    ],
    content:
      "- Bạn có thể chuyển tiền đến người dùng LumaPay khác qua số điện thoại, chọn từ danh bạ hoặc quét mã QR nhận tiền.\n" +
      "- Cả người gửi và người nhận đều cần hoàn tất định danh eKYC.\n" +
      "- Số tiền chuyển tối thiểu là 1.000đ (nếu chuyển bằng nguồn tiền từ ngân hàng liên kết thì tối thiểu 10.000đ). Hạn mức mặc định tối đa 50.000.000đ/lần và 50.000.000đ/ngày.\n" +
      "- Phí chuyển tiền giữa các tài khoản người dùng hiện là 0đ. Không thể chuyển tiền cho chính mình và tổng số dư ví người nhận không được vượt quá sức chứa ví của họ.",
  },
  {
    slug: "thanh-toan-ma-qr",
    category: "QR",
    priority: 8,
    title: "Quét mã QR thanh toán và tạo mã QR nhận tiền",
    keywords: [
      "qr", "quet ma qr", "ma qr", "tao ma qr", "nhan tien qr", "thanh toan qr",
      "camera", "qr dong", "qr tinh",
    ],
    content:
      "- Quét mã QR: Bấm nút QR ở giữa thanh điều hướng dưới cùng (cần cấp quyền Camera) để quét mã QR chuyển tiền cho bạn bè hoặc thanh toán hóa đơn tại điểm chấp nhận thanh toán.\n" +
      "- Nguồn tiền khi quét QR thanh toán: có thể chọn Ví chính LumaPay, Ngân hàng liên kết (tối thiểu 10.000đ) hoặc Ví trả sau (áp dụng khi thanh toán mã QR của điểm bán/cửa hàng).\n" +
      "- Tạo mã QR nhận tiền: Bạn có thể dùng mã QR tĩnh (không cố định số tiền) hoặc thêm số tiền và lời nhắn cụ thể để tạo mã QR động rồi lưu ảnh về máy.",
  },
  {
    slug: "han-muc-va-suc-chua-vi",
    category: "LIMITS",
    priority: 9,
    title: "Hạn mức giao dịch và Sức chứa ví LumaPay",
    keywords: [
      "han muc", "suc chua vi", "gioi han giao dich", "nang suc chua",
      "dieu chinh han muc", "lam moi han muc", "vuot han muc", "toi da",
    ],
    content:
      "- Sức chứa ví LumaPay là tổng số dư tối đa được phép giữ trong ví. Mặc định của người dùng cá nhân là 100.000.000đ, có thể tự điều chỉnh trong khoảng từ 10.000.000đ đến tối đa 200.000.000đ.\n" +
      "- Trong mục Tôi -> Hạn mức giao dịch, bạn có thể tự điều chỉnh sức chứa ví và đặt giới hạn mỗi lần/mỗi ngày cho Chuyển tiền & Thanh toán, Rút tiền và Nạp tiền (cần xác thực mã PIN).\n" +
      "- Hạn mức ngày tự động làm mới vào lúc 00:00 mỗi ngày theo giờ Việt Nam (GMT+7). Bạn cũng có thể bấm nút Mặc định để khôi phục về mức hệ thống.",
  },
  {
    slug: "vi-tra-sau-tong-quan",
    category: "POSTPAID",
    priority: 10,
    title: "Ví trả sau LumaPay: Điều kiện kích hoạt và cách sử dụng",
    keywords: [
      "vi tra sau", "postpaid", "kich hoat vi tra sau", "mo vi tra sau",
      "dieu kien vi tra sau", "han muc vi tra sau", "mua truoc tra sau",
    ],
    content:
      "- Ví trả sau là hạn mức tín dụng tiêu dùng cho phép chi tiêu trước và thanh toán lại vào kỳ sao kê.\n" +
      "- Điều kiện kích hoạt: Tài khoản đã định danh eKYC, đã liên kết ít nhất 1 ngân hàng, đạt số ngày hoạt động tối thiểu theo cấu hình hệ thống (mặc định từ 1 ngày) và đã có mã PIN giao dịch.\n" +
      "- Hạn mức mặc định khi kích hoạt ban đầu là 2.000.000đ (có thể được điều chỉnh theo chính sách hệ thống).\n" +
      "- Phạm vi sử dụng: Ví trả sau CHỈ dùng để thanh toán mã QR đơn hàng mua sắm, KHÔNG dùng để chuyển tiền P2P cho cá nhân hoặc rút tiền mặt về ngân hàng.",
  },
  {
    slug: "vi-tra-sau-sao-ke-phi",
    category: "POSTPAID",
    priority: 10,
    title: "Kỳ sao kê, phí dịch vụ và phí trễ hạn Ví trả sau",
    keywords: [
      "sao ke", "chot sao ke", "han thanh toan", "phi dich vu", "phi tre han",
      "qua han", "tra no vi tra sau", "thanh toan du no", "ngay 26", "ngay 5",
    ],
    content:
      "- Lịch sao kê: Hệ thống chốt sao kê vào ngày 26 hàng tháng và hạn thanh toán là ngày 5 tháng tiếp theo.\n" +
      "- Phí dịch vụ hàng tháng: 20.000đ/tháng khi có phát sinh chi tiêu trong kỳ (có chính sách miễn phí cho số giao dịch ban đầu theo cấu hình hệ thống).\n" +
      "- Phí trễ hạn (nếu thanh toán sau ngày đến hạn) chia 4 bậc lũy tiến theo số ngày quá hạn:\n" +
      "  + Bậc 1 (1–4 ngày): 5% dư nợ quá hạn.\n" +
      "  + Bậc 2 (5–9 ngày): 10% và giảm 25% hạn mức.\n" +
      "  + Bậc 3 (10–13 ngày): 15% và giảm 40% hạn mức.\n" +
      "  + Bậc 4 (từ 14 ngày trở lên): 20% và giảm 50% hạn mức.\n" +
      "- Bạn có thể thanh toán một phần hoặc toàn bộ dư nợ bất kỳ lúc nào ngay trong màn hình Ví trả sau bằng Ví chính hoặc Ngân hàng liên kết.",
  },
  {
    slug: "vi-tra-sau-khoa-mo-huy",
    category: "POSTPAID",
    priority: 9,
    title: "Tạm khóa, mở khóa (chứng minh thu nhập) và hủy Ví trả sau",
    keywords: [
      "khoa vi tra sau", "tam khoa vi tra sau", "mo khoa vi tra sau",
      "huy vi tra sau", "chung minh thu nhap", "qua han lap lai",
    ],
    content:
      "- Tạm khóa chủ động: Vào Ví trả sau -> Quản lý Ví trả sau -> Tạm khóa chi tiêu. Khi tạm khóa bạn không thể thanh toán QR bằng Ví trả sau nhưng vẫn trả được dư nợ và tự mở khóa lại bất cứ lúc nào.\n" +
      "- Khóa do quá hạn lặp lại (từ lần thứ 2 trở lên): Bạn cần thanh toán hết toàn bộ dư nợ kỳ quá hạn, sau đó gửi 1–3 ảnh chứng minh thu nhập (bảng lương, sao kê ngân hàng...) ngay trong mục Ví trả sau để Quản trị viên xét duyệt mở lại.\n" +
      "- Hủy Ví trả sau: Chỉ thực hiện được khi tổng dư nợ hiện tại bằng 0đ và xác thực bằng mã PIN.",
  },
  {
    slug: "bao-mat-pin-mat-khau-2fa",
    category: "SECURITY",
    priority: 9,
    title: "Bảo mật tài khoản: Mã PIN, Mật khẩu, Quên PIN/MK, Sinh trắc học và 2FA",
    keywords: [
      "bao mat", "ma pin", "doi pin", "quen pin", "doi mat khau", "quen mat khau",
      "van tay", "sinh trac hoc", "2fa", "google authenticator", "totp", "lo pin",
    ],
    content:
      "- Mã PIN giao dịch gồm 6 chữ số (không được trùng với mật khẩu đăng nhập), dùng để xác nhận mọi giao dịch tiền tệ và thay đổi cấu hình quan trọng.\n" +
      "- Nếu quên mật khẩu hoặc quên mã PIN: Chọn Quên mật khẩu / Quên mã PIN -> xác thực OTP Email và định danh khuôn mặt/CCCD (eKYC) để đặt lại an toàn.\n" +
      "- Trong mục Tôi -> Bảo mật tài khoản, bạn có thể đổi mật khẩu, đổi mã PIN, bật xác thực vân tay/Face ID hoặc bật bảo mật 2 lớp bằng Google Authenticator (TOTP).\n" +
      "- Nếu nghi ngờ bị lộ mật khẩu hoặc mã PIN, hãy đổi ngay trong mục Bảo mật tài khoản.",
  },
  {
    slug: "lich-su-giao-dich-tra-soat",
    category: "HISTORY",
    priority: 8,
    title: "Xem lịch sử giao dịch, xuất sao kê Excel và xử lý giao dịch lỗi",
    keywords: [
      "lich su giao dich", "sao ke excel", "xuat sao ke", "gui email sao ke",
      "giao dich that bai", "giao dich loi", "tra soat", "khieu nai", "hoan tien",
    ],
    content:
      "- Trong tab Giao dịch, bạn có thể xem và lọc lịch sử giao dịch trong 12 tháng gần nhất theo loại giao dịch (Nạp, Rút, Chuyển, Thanh toán, Hoàn tiền), trạng thái, nguồn tiền và khoảng số tiền.\n" +
      "- Bạn có thể bấm xuất sao kê file Excel gửi trực tiếp về địa chỉ email đã đăng ký (tối đa 5 lần mỗi 10 phút).\n" +
      "- Đối với Ví trả sau, cũng hỗ trợ xem/lọc lịch sử biến động hạn mức và xuất sao kê qua email.\n" +
      "- Khi giao dịch ở trạng thái Thất bại, tiền không bị trừ khỏi ví (hoặc được hoàn lại theo quy định). Nếu có chênh lệch số dư, hãy giữ lại Mã giao dịch để đối soát.",
  },
];

function parseMerchantPhoneArg(argv) {
  for (const arg of argv.slice(2)) {
    if (arg.startsWith("--merchant-phone=")) {
      return arg.slice("--merchant-phone=".length).trim();
    }
  }
  return "";
}

async function seedAiSupport() {
  const connected = await connectMongo();
  if (!connected) {
    throw new Error("Không kết nối được MongoDB. Kiểm tra lại MONGODB_URI trong .env");
  }

  const cliPhone = parseMerchantPhoneArg(process.argv);
  const merchantPhone =
    cliPhone || process.env.MERCHANT_SUPPORT_PHONE || "1900 1234";

  await AiSupportConfig.updateOne(
    { key: "DEFAULT" },
    {
      $set: {
        merchant_support_phone: merchantPhone,
        max_violations: 3,
        lock_minutes: 15,
        violation_window_hours: 24,
        updated_at: new Date(),
      },
      $setOnInsert: { key: "DEFAULT" },
    },
    { upsert: true },
  );

  const now = new Date();
  const ops = KNOWLEDGE_DOCS.map((doc) => ({
    updateOne: {
      filter: { slug: doc.slug },
      update: {
        $set: {
          ...doc,
          search_text: buildSearchText(doc),
          is_active: true,
          updated_at: now,
        },
      },
      upsert: true,
    },
  }));
  const bulkRes = await AiKnowledgeDoc.bulkWrite(ops);

  // Đảm bảo toàn bộ index (bao gồm compound index lịch sử chat) được tạo đầy đủ trên MongoDB
  await Promise.all([
    AiSupportMessage.syncIndexes(),
    AiSupportGuard.syncIndexes(),
    AiKnowledgeDoc.syncIndexes(),
    AiSupportConfig.syncIndexes(),
  ]);

  console.log("✅ Seed AI Support MongoDB thành công:", {
    merchant_support_phone: merchantPhone,
    knowledge_docs_total: KNOWLEDGE_DOCS.length,
    upserted: bulkRes.upsertedCount,
    modified: bulkRes.modifiedCount,
    matched: bulkRes.matchedCount,
  });
}

module.exports = { KNOWLEDGE_DOCS, seedAiSupport };

if (require.main === module) {
  seedAiSupport()
    .catch((err) => {
      console.error("❌ Lỗi seed AI Support:", err.message);
      process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect().catch(() => {}));
}

