// transaction.controller.js: Controller xử lý HTTP giao dịch, OTP, lịch sử, thống kê và hạn mức cho Merchant Production.
const { successResponse } = require("../../../../utils/common/http");
const { sendXlsx } = require("../../../../utils/files/exportExcel");
const merchantTransactionService = require("./transaction.service");
const transactionService = require("../../../../modules/transaction/transaction.service");
const { emitToUser } = require("../../../../utils/notifications/socket");
const {
  sendPushNotification,
} = require("../../../../utils/notifications/firebaseNotification");
const { recordFailure, clearFailure } = require("../../../../utils/security/risk");
const merchantTransactionController = {
  async transferMoney(req, res, next) {
    try {
      const idempotencyKey = req.idempotencyKey;
      const { user_id: sourceUserId } = req.user;
      const {
        destination_user_id: destinationUserId,
        amount,
        description,
        linked_bank_account_id: linkedBankAccountId = null,
        funding_source: fundingSource = null,
      } = req.body;
      const result = await merchantTransactionService.transferMoney({
        sourceUserId,
        destinationUserId,
        amount,
        description,
        idempotencyKey,
        linkedBankAccountId,
        fundingSource,
      });
      emitToUser(sourceUserId, "wallet_balance_updated", {
        balance: result.sourceBalanceAfter,
        transactionId: result.transactionId,
        type: "SEND",
      });

      emitToUser(destinationUserId, "wallet_balance_updated", {
        balance: result.destBalanceAfter,
        transactionId: result.transactionId,
        type: "RECEIVE",
        fromUserName: result.sourceUserName,
      });
      sendPushNotification(sourceUserId, {
        title: "Chuyển tiền thành công",
        body: `Bạn vừa chuyển -${Number(result.amount).toLocaleString("vi-VN")}đ cho ${result.destinationUserName}`,
        data: {
          type: "SEND_MONEY",
          transactionId: result.transactionId,
          balance: result.sourceBalanceAfter,
        },
      });

      sendPushNotification(destinationUserId, {
        title: "Nhận tiền thành công",
        body: transactionService.formatTransferReceiveNotificationBody({
          amount: result.amount,
          sourceUserName: result.sourceUserName,
          description: result.description ?? description,
        }),
        data: {
          type: "RECEIVE_MONEY",
          transactionId: result.transactionId,
          balance: result.destBalanceAfter,
        },
      });
      return successResponse(
        res,
        200,
        "Chuyển tiền thành công",
        transactionService.toTransferResponse(result),
      );
    } catch (e) {
      next(e);
    }
  },
  async topupMoney(req, res, next) {
    try {
      const { user_id: sourceUserId } = req.user;
      const idempotencyKey = req.idempotencyKey;
      const { linked_bank_account_id: linkedBankAccountId, amount } = req.body;
      const result = await merchantTransactionService.topupMoney({
        sourceUserId,
        amount,
        idempotencyKey,
        linkedBankAccountId,
      });

      emitToUser(sourceUserId, "wallet_balance_updated", {
        balance: result.sourceBalanceAfter,
        transactionId: result.transactionId,
        type: "TOPUP",
      });

      sendPushNotification(sourceUserId, {
        title: `Nạp tiền thành công từ ${result.bankName}`,
        body: `Bạn đã nạp +${Number(result.amount).toLocaleString("vi-VN")}đ vào tài khoản`,
        data: {
          type: "TOPUP_MONEY",
          transactionId: result.transactionId,
          balance: result.sourceBalanceAfter,
        },
      });

      return successResponse(
        res,
        200,
        "Nạp tiền thành công",
        transactionService.toBankTransactionResponse(result),
      );
    } catch (e) {
      next(e);
    }
  },

  async withdrawMoney(req, res, next) {
    try {
      const { user_id: sourceUserId } = req.user;
      const idempotencyKey = req.idempotencyKey;
      const { linked_bank_account_id: linkedBankAccountId, amount } = req.body;
      const result = await merchantTransactionService.withdrawMoney({
        sourceUserId,
        amount,
        idempotencyKey,
        linkedBankAccountId,
      });

      emitToUser(sourceUserId, "wallet_balance_updated", {
        balance: result.sourceBalanceAfter,
        transactionId: result.transactionId,
        type: "WITHDRAW",
      });

      sendPushNotification(sourceUserId, {
        title: `Rút tiền thành công`,
        body: `Bạn đã rút -${Number(result.amount).toLocaleString("vi-VN")}đ về ngân hàng ${result.bankName}`,
        data: {
          type: "WITHDRAW_MONEY",
          transactionId: result.transactionId,
          balance: result.sourceBalanceAfter,
        },
      });

      return successResponse(
        res,
        200,
        "Rút tiền thành công",
        transactionService.toBankTransactionResponse(result),
      );
    } catch (e) {
      next(e);
    }
  },

  async getTransferHistory(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const {
        cursor_id: cursorId,
        limit,
        keyword,
        type,
        direction,
        start_date: startDate,
        end_date: endDate,
        sort,
        sort_by: sortBy,
        product_id: productId,
        status,
        min_amount: minAmount,
        max_amount: maxAmount,
        funding_source: fundingSource,
      } = req.query;

      const result = await merchantTransactionService.getTransferHistory(
        userId,
        {
          cursorId,
          limit,
          keyword,
          type,
          direction,
          startDate,
          endDate,
          sort,
          sortBy,
          productId,
          status,
          minAmount,
          maxAmount,
          fundingSource,
        },
      );

      return successResponse(
        res,
        200,
        "Lấy danh sách lịch sử thành công",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async exportHistory(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const {
        keyword,
        type,
        direction,
        start_date: startDate,
        end_date: endDate,
        product_id: productId,
        status,
        min_amount: minAmount,
        max_amount: maxAmount,
        funding_source: fundingSource,
      } = req.query;

      const file = await merchantTransactionService.exportHistory(userId, {
        keyword,
        type,
        direction,
        startDate,
        endDate,
        productId,
        status,
        minAmount,
        maxAmount,
        fundingSource,
      });

      return sendXlsx(res, file);
    } catch (e) {
      next(e);
    }
  },

  async getTransactionDetail(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const { transactionId } = req.params;

      const result = await merchantTransactionService.getTransactionDetail(
        userId,
        transactionId,
      );

      return successResponse(
        res,
        200,
        "Lấy chi tiết giao dịch thành công",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async getCurrentMonthSummary(req, res, next) {
    try {
      const { user_id: userId } = req.user;

      const result =
        await merchantTransactionService.getCurrentMonthSummary(userId);
      return successResponse(
        res,
        200,
        "Lấy tổng quan giao dịch thành công",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async sendTransactionOtp(req, res, next) {
    try {
      const { user_id: userId, phone } = req.user;
      const riskChallenge = Boolean(req.risk?.challenge);
      const result = await merchantTransactionService.sendTransactionOtp({
        userId,
        phone,
        riskChallenge,
      });
      return successResponse(
        res,
        200,
        "Đã gửi mã OTP xác thực giao dịch",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async resendTransactionOtp(req, res, next) {
    try {
      const { user_id: userId, phone } = req.user;
      const riskChallenge = Boolean(req.risk?.challenge);
      const result = await merchantTransactionService.resendTransactionOtp({
        userId,
        phone,
        riskChallenge,
      });
      return successResponse(res, 200, "Đã gửi lại mã OTP", result);
    } catch (e) {
      next(e);
    }
  },

  async verifyTransactionOtp(req, res, next) {
    try {
      const { user_id: userId, phone } = req.user;
      const {
        otp,
        idempotency_key: idempotencyKey,
        action,
        params,
        tax_code_last4: taxCodeLast4,
        cccd_last4: cccdLast4,
      } = req.body;
      const riskChallenge = Boolean(req.risk?.challenge);
      const result = await merchantTransactionService.verifyTransactionOtp({
        userId,
        phone,
        otp,
        idempotencyKey,
        action,
        params,
        taxCodeLast4: taxCodeLast4 ?? cccdLast4,
        riskChallenge,
      });
      clearFailure(phone);
      return successResponse(res, 200, "Xác thực OTP thành công", result);
    } catch (e) {
      if (e.statusCode && e.statusCode < 500) {
        recordFailure(req.user?.phone);
      }
      next(e);
    }
  },

  async getReceiver(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const { phone } = req.query;
      const result = await merchantTransactionService.getReceiverByPhone(
        userId,
        phone,
      );
      return successResponse(
        res,
        200,
        "Lấy thông tin người nhận thành công",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async getMerchantStats(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const {
        start_date: startDate,
        end_date: endDate,
        limit,
        offset,
        cursor,
        cursor_date: cursorDate,
        cursor_value: cursorValue,
        sort_by: sortBy,
        sort,
      } = req.query;

      const result = await merchantTransactionService.getMerchantStats(userId, {
        startDate,
        endDate,
        limit,
        offset,
        cursor,
        cursorDate,
        cursorValue,
        sortBy,
        sort,
      });
      return successResponse(
        res,
        200,
        "Lấy số liệu thống kê thành công",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async getRevenueChart(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const {
        period,
        month,
        year,
        start_year: startYear,
        end_year: endYear,
      } = req.query;

      const result = await merchantTransactionService.getRevenueChart(userId, {
        period,
        month,
        year,
        startYear,
        endYear,
      });
      return successResponse(
        res,
        200,
        "Lấy dữ liệu biểu đồ doanh thu thành công",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async exportMerchantStats(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const {
        start_date: startDate,
        end_date: endDate,
        sort_by: sortBy,
        sort,
      } = req.query;

      const file = await merchantTransactionService.exportMerchantStats(
        userId,
        { startDate, endDate, sortBy, sort },
      );

      return sendXlsx(res, file);
    } catch (e) {
      next(e);
    }
  },

  async getTransactionLimits(req, res, next) {
    try {
      const { user_id: userId, type, role } = req.user;
      const result = await merchantTransactionService.getTransactionLimits(
        userId,
        { role: role || type || "MERCHANT" },
      );
      return successResponse(
        res,
        200,
        "Lấy hạn mức giao dịch thành công",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async updateTransactionLimit(req, res, next) {
    try {
      const { user_id: userId, type, role } = req.user;
      const {
        transaction_type: transactionType,
        max_amount: maxAmount,
        daily_limit: dailyLimit,
      } = req.body;
      const result = await merchantTransactionService.updateTransactionLimit({
        userId,
        transactionType,
        maxAmount,
        dailyLimit,
        role: role || type || "MERCHANT",
      });
      return successResponse(
        res,
        200,
        "Cập nhật hạn mức giao dịch thành công",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async resetTransactionLimit(req, res, next) {
    try {
      const { user_id: userId, type, role } = req.user;
      const { transaction_type: transactionType } = req.body;
      const result = await merchantTransactionService.resetTransactionLimit({
        userId,
        transactionType,
        role: role || type || "MERCHANT",
      });
      return successResponse(
        res,
        200,
        "Đã khôi phục cấu hình mặc định của hệ thống",
        result,
      );
    } catch (e) {
      next(e);
    }
  },
};

module.exports = merchantTransactionController;