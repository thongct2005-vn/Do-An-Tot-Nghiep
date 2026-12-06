// aiSupport.controller.js: Controller HTTP cho tính năng AI Chat hỗ trợ khách hàng.
const aiSupportService = require("./aiSupport.service");
const { successResponse } = require("../../utils/common/http");

const aiSupportController = {
  async getHistory(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const { limit, before_id: beforeId } = req.query || {};
      const result = await aiSupportService.getHistory({
        userId,
        limit,
        beforeId,
      });
      return successResponse(res, 200, "Lấy lịch sử chat hỗ trợ thành công", result);
    } catch (e) {
      next(e);
    }
  },

  async sendMessage(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const { message } = req.body || {};
      const result = await aiSupportService.sendMessage({ userId, message });
      return successResponse(res, 200, "Gửi tin nhắn hỗ trợ thành công", result);
    } catch (e) {
      if (e.statusCode === 423 && e.data) {
        return res.status(423).json({
          status: "error",
          message: e.message,
          data: e.data,
        });
      }
      next(e);
    }
  },

  async clearHistory(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const result = await aiSupportService.clearHistory(userId);
      return successResponse(res, 200, "Đã xóa lịch sử trò chuyện", result);
    } catch (e) {
      next(e);
    }
  },
};

module.exports = aiSupportController;

