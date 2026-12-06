// bank.controller.js: Controller xử lý HTTP cho liên kết và số dư ngân hàng của Merchant.
const merchantBankService = require("./bank.service");
const bankController = require("../../../bank/bank.controller");
const { successResponse } = require("../../../../utils/common/http");

const merchantBankController = {
  ...bankController,

  async enableShowBalance(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const { linked_bank_account_id: linkedBankAccountId } = req.body || {};
      const result = await merchantBankService.enableShowBalance({
        userId,
        linkedBankAccountId,
      });
      return successResponse(
        res,
        200,
        "Đã bật hiển thị số dư ngân hàng",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async getLinkedAccountBalance(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const { linkedBankAccountId } = req.params;
      const result = await merchantBankService.getLinkedAccountBalance({
        userId,
        linkedBankAccountId,
      });
      return successResponse(res, 200, "Lấy số dư ngân hàng thành công", result);
    } catch (e) {
      next(e);
    }
  },
};

module.exports = merchantBankController;
