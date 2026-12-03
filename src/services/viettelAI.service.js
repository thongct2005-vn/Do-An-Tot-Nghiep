// viettelAI.service.js: Tích hợp API ViettelAI eKYC (kiểm tra giả mạo, OCR CCCD, liveness và đối chiếu khuôn mặt).
require("dotenv").config();
const { postViettelForm } = require("./viettelAI.helpers");

const viettelAIService = {
  async checkPackSpoof({ fontImagePath, backImagePath }) {
    console.log("[ViettelAI][checkPackSpoof] Bắt đầu kiểm tra giả mạo giấy tờ");
    const { data, elapsedMs } = await postViettelForm({
      url: "https://viettelai.vn/ekyc/id_pack_spoof_check",
      files: { image: fontImagePath, image_other: backImagePath },
      methodName: "checkPackSpoof",
      invalidMessage: "Giấy tờ không hợp lệ, vui lòng chụp lại",
      fallbackLogLabel: "kiểm tra giấy tờ giả mạo",
      fallbackErrorMessage: "Không kiểm tra được giấy tờ, vui lòng thử lại sau",
    });
    console.log(`[ViettelAI][checkPackSpoof] Kết quả (${elapsedMs}ms):`, {
      code: data.code,
      score: data.score ?? null,
      verify_result: data.verify_result ?? null,
      result: data.result ?? data.data ?? null,
      vi_message: data.vi_message ?? null,
    });
    return data;
  },

  async extractOcr({ fontImagePath }) {
    console.log("[ViettelAI][extractOcr] Bắt đầu trích xuất OCR giấy tờ");
    const { data, elapsedMs } = await postViettelForm({
      url: "https://viettelai.vn/ekyc/id_card",
      files: { image_front: fontImagePath },
      methodName: "extractOcr",
      invalidMessage: "Không đọc được thông tin trên giấy tờ, vui lòng chụp lại",
      fallbackLogLabel: "đọc thông tin giấy tờ (OCR)",
      fallbackErrorMessage: "Không đọc được thông tin giấy tờ, vui lòng thử lại sau",
    });
    const info =
      typeof data.information === "string"
        ? JSON.parse(data.information)
        : data.information;
    console.log(`[ViettelAI][extractOcr] Kết quả (${elapsedMs}ms):`, {
      code: data.code,
      has_id: Boolean(info?.id),
      has_name: Boolean(info?.name),
      score: data.score ?? info?.overall_score ?? null,
      id_prob: info?.id_prob ?? null,
      name_prob: info?.name_prob ?? null,
      birth_day_prob: info?.birth_day_prob ?? null,
    });
    return { data: info };
  },

  async checkLiveness(faceImagePath) {
    console.log("[ViettelAI][checkLiveness] Bắt đầu kiểm tra khuôn mặt thật");
    const { data, elapsedMs } = await postViettelForm({
      url: "https://viettelai.vn/ekyc/face_liveness",
      fields: { label_pose: "Portrait" },
      files: { file: faceImagePath },
      methodName: "checkLiveness",
      invalidMessage: "Không xác thực được khuôn mặt thật, vui lòng chụp lại",
      fallbackLogLabel: "kiểm tra khuôn mặt thật",
      fallbackErrorMessage: "Không kiểm tra được khuôn mặt thật, vui lòng thử lại sau",
    });
    const result = {
      isLive: String(data.verify_result).toLowerCase() === "true",
      score: parseFloat(data.score),
    };
    console.log(`[ViettelAI][checkLiveness] Kết quả (${elapsedMs}ms):`, {
      code: data.code,
      verify_result: data.verify_result,
      isLive: result.isLive,
      raw_score: data.score,
      score: result.score,
    });
    return result;
  },

  async verifyFaceMatch(frontImagePath, faceImagePath) {
    console.log("[ViettelAI][verifyFaceMatch] Bắt đầu đối chiếu khuôn mặt");
    const { data, elapsedMs } = await postViettelForm({
      url: "https://viettelai.vn/ekyc/face_matching",
      fields: { ref_score: "0.8" },
      files: { image_cmt: frontImagePath, image_live: faceImagePath },
      methodName: "verifyFaceMatch",
      invalidMessage:
        "Không đối chiếu được khuôn mặt với giấy tờ, vui lòng chụp lại",
      fallbackLogLabel: "đối chiếu khuôn mặt",
      fallbackErrorMessage:
        "Không đối chiếu được khuôn mặt với giấy tờ, vui lòng thử lại sau",
    });
    const rawScore = parseFloat(data.score);
    const normalizedScore = rawScore <= 1 ? rawScore * 100 : rawScore;
    const result = {
      faceFound: true,
      isMatch: data.verify_result === true || normalizedScore > 80,
      score: parseFloat(normalizedScore.toFixed(2)),
    };
    console.log(`[ViettelAI][verifyFaceMatch] Kết quả (${elapsedMs}ms):`, {
      code: data.code,
      verify_result: data.verify_result,
      isMatch: result.isMatch,
      raw_score: data.score,
      score: result.score,
      ref_score: 0.8,
    });
    return result;
  },
};

module.exports = viettelAIService;
