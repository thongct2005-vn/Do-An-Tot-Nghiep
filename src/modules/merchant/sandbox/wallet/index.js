const createWalletModule = require("../../shared/wallet");
const authMiddleware = require("../../../../middlewares/auth.middleware");
const userRepository = require("../../../../modules/user/user.repository");
const { httpError, successResponse } = require("../../../../utils/common/http");
const { isValidPhone } = require("../../../../utils/common/validators");
const { parseAmountInRange } = require("../../../../utils/common/amount");
const { getTransactionPolicy } = require("../../../../utils/limits/limitsDb");
const pool = require("../../../../config/database");

module.exports = () => {
  const { repository, service, controller, router } = createWalletModule();

  repository.updateWalletBalance = async ({ phone, amount }) => {
    await pool.query(`UPDATE users SET balance = $1 WHERE phone = $2`, [
      amount,
      phone,
    ]);
  };

  service.updateWalletBalance = async ({ phone, amount }) => {
    if (!phone || amount === undefined || amount === null || amount === "") {
      throw httpError(400, "Thiếu số điện thoại hoặc số tiền");
    }
    if (!isValidPhone(phone)) {
      throw httpError(400, "Số điện thoại không hợp lệ");
    }

    const sandboxRule = await getTransactionPolicy("USER", "SANDBOX_TOPUP");
    const numAmount = parseAmountInRange(
      amount,
      sandboxRule,
      "cập nhật",
    );

    const user = await userRepository.findUserByPhone(phone);
    if (!user) {
      throw httpError(404, "Không tìm thấy tài khoản này");
    }

    await repository.updateWalletBalance({ phone, amount: numAmount });
  };

  controller.updateWalletBalance = async (req, res, next) => {
    try {
      const { phone, amount } = req.body;
  
      await service.updateWalletBalance({ phone, amount });
      return successResponse(res, 200, "Cập nhật số dư thành công");
    } catch (e) {
      next(e);
    }
  };

  controller.getWalletLimits = async (req, res, next) => {
    try {
      const [sandboxRule, qrRule] = await Promise.all([
        getTransactionPolicy("USER", "SANDBOX_TOPUP"),
        getTransactionPolicy("MERCHANT", "QR_PAYMENT"),
      ]);
      return successResponse(res, 200, "Lấy hạn mức sandbox thành công", {
        SANDBOX_TOPUP: {
          min_amount: Number(sandboxRule.min),
          max_amount: sandboxRule.max == null ? null : Number(sandboxRule.max),
          daily_limit:
            sandboxRule.dailyLimit == null ? null : Number(sandboxRule.dailyLimit),
        },
        QR_PAYMENT: {
          min_amount: Number(qrRule.min),
          max_amount: qrRule.max == null ? null : Number(qrRule.max),
          daily_limit:
            qrRule.dailyLimit == null ? null : Number(qrRule.dailyLimit),
        },
      });
    } catch (e) {
      next(e);
    }
  };

  router.get(
    "/limits",
    authMiddleware.verifyAccessToken,
    authMiddleware.requireRole("MERCHANT"),
    controller.getWalletLimits,
  );

  router.patch(
    "/balance",
    authMiddleware.verifyAccessToken,
    authMiddleware.requireRole("MERCHANT"),
    controller.updateWalletBalance,
  );

  return router;
};