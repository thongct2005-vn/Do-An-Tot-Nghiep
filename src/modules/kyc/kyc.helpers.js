// kyc.helpers.js: Hàm phân tích bộ ảnh định danh eKYC, đối chiếu khuôn mặt đã duyệt và dọn tệp ảnh tạm.
const fs = require("fs");
const viettelAIService = require("../../services/viettelAI.service");
const { httpError } = require("../../utils/common/http");

async function analyzeDocuments({ frontPath, backPath, facePath }) {
  if (!frontPath || !backPath || !facePath) {
    throw httpError(400, "Thiếu ảnh mặt trước, mặt sau hoặc ảnh khuôn mặt");
  }
  const startedAt = Date.now();
  console.log("[KYC] Bước 1/4: Kiểm tra giả mạo giấy tờ (checkPackSpoof)");
  await viettelAIService.checkPackSpoof({
    fontImagePath: frontPath,
    backImagePath: backPath,
  });

  console.log("[KYC] Bước 2/4: Trích xuất thông tin CCCD (extractOcr)");
  const { data: ocrInfo } = await viettelAIService.extractOcr({
    fontImagePath: frontPath,
  });
  if (!ocrInfo?.id) {
    console.warn("[KYC] Bước 2/4 thất bại: không đọc được số CCCD");
    throw httpError(422, "Không đọc được số căn cước, vui lòng chụp lại");
  }

  console.log("[KYC] Bước 3/4: Kiểm tra khuôn mặt thật (checkLiveness)");
  const livenessResult = await viettelAIService.checkLiveness(facePath);
  if (!livenessResult.isLive) {
    console.warn("[KYC] Bước 3/4 thất bại (liveness):", {
      isLive: livenessResult.isLive,
      score: livenessResult.score,
    });
    throw httpError(422, "Không xác thực được khuôn mặt thật");
  }

  console.log("[KYC] Bước 4/4: Đối chiếu khuôn mặt với CCCD (verifyFaceMatch)");
  const matchResult = await viettelAIService.verifyFaceMatch(
    frontPath,
    facePath,
  );
  if (!matchResult.isMatch) {
    console.warn("[KYC] Bước 4/4 thất bại (faceMatch):", {
      isMatch: matchResult.isMatch,
      score: matchResult.score,
    });
    throw httpError(422, "Khuôn mặt không khớp với ảnh trên giấy tờ");
  }

  console.log(`[KYC] Hoàn tất 4 bước ViettelAI (${Date.now() - startedAt}ms):`, {
    livenessScore: livenessResult.score,
    faceMatchScore: matchResult.score,
  });
  return { ocrInfo, matchResult };
}

async function assertFaceMatchesApprovedKyc({ approved, facePath }) {
  const referencePath = [
    approved.face_image_url,
    approved.front_image_url,
  ].find((p) => p && fs.existsSync(p));
  if (!referencePath) {
    throw httpError(
      409,
      "Không tìm thấy dữ liệu khuôn mặt đã đăng ký, vui lòng liên hệ hỗ trợ",
    );
  }
  console.log("[KYC] Đối chiếu khuôn mặt mới với hồ sơ KYC đã duyệt");
  const sameFace = await viettelAIService.verifyFaceMatch(
    referencePath,
    facePath,
  );
  console.log("[KYC] Kết quả đối chiếu hồ sơ đã duyệt:", {
    isMatch: sameFace.isMatch,
    score: sameFace.score,
  });
  if (!sameFace.isMatch) {
    throw httpError(403, "Khuôn mặt không khớp với dữ liệu đã đăng ký");
  }
}

async function verifyFaceAgainstApprovedKyc({ approved, facePath }) {
  if (!facePath) {
    throw httpError(400, "Thiếu ảnh khuôn mặt");
  }
  const livenessResult = await viettelAIService.checkLiveness(facePath);
  if (!livenessResult.isLive) {
    throw httpError(422, "Không xác thực được khuôn mặt thật");
  }
  await assertFaceMatchesApprovedKyc({ approved, facePath });
}

function safeUnlinkFiles(paths) {
  for (const p of paths) {
    if (p && fs.existsSync(p)) {
      try {
        fs.unlinkSync(p);
      } catch (_) {}
    }
  }
}

module.exports = {
  analyzeDocuments,
  assertFaceMatchesApprovedKyc,
  verifyFaceAgainstApprovedKyc,
  safeUnlinkFiles,
};
