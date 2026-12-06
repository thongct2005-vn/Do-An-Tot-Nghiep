// transaction.controller.js: Controller xử lý HTTP thực hiện giao dịch, lịch sử, xuất Excel và hạn mức cho App User.
const { successResponse } = require("../../utils/common/http");
const transactionService = require("./transaction.service");
const { emitToUser } = require("../../utils/notifications/socket");
const { sendPushNotification } = require("../../utils/notifications/firebaseNotification");

const transactionController = {
  async transferMoney(req, res, next) {
    try {
      const idempotencyKey = req.idempotencyKey;
      const { user_id: sourceUserId, role, type } = req.user;
      const {
        destination_user_id: destinationUserId,
        amount,
        description,
        linked_bank_account_id: linkedBankAccountId = null,
        funding_source: fundingSource = null,
      } = req.body;
      const result = await transactionService.transferMoney({
        sourceUserId,
        role: role || type,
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
        transactionService.toTransferReceiptResponse(result),
      );
    } catch (e) {
      next(e);
    }
  },
  async topupMoney(req, res, next) {
    try {
      const { user_id: sourceUserId, role, type } = req.user;
      const idempotencyKey = req.idempotencyKey;
      const { linked_bank_account_id: linkedBankAccountId, amount } = req.body;
      const result = await transactionService.topupMoney({
        sourceUserId,
        role: role || type,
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
      const { user_id: sourceUserId, role, type } = req.user;
      const idempotencyKey = req.idempotencyKey;
      const { linked_bank_account_id: linkedBankAccountId, amount } = req.body;
      const result = await transactionService.withdrawMoney({
        sourceUserId,
        role: role || type,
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

  async processQRPayment(req, res, next) {
    try {
      const idempotencyKey = req.idempotencyKey;
      const { user_id: sourceUserId } = req.user;
      const {
        reference_code: referenceCode,
        description = null,
        funding_source: fundingSource = "MAIN_WALLET",
        linked_bank_account_id: linkedBankAccountId = null,
      } = req.body;

      const result = await transactionService.processQRPayment({
        sourceUserId,
        idempotencyKey,
        referenceCode,
        description,
        fundingSource,
        linkedBankAccountId,
      });

      const isTransferQr = result.transactionType === "TRANSFER";

      if (result.fundingSource === "POSTPAID") {
        emitToUser(sourceUserId, "postpaid_wallet_updated", {
          usedAmount: result.postpaidUsedAfter,
          availableLimit: result.postpaidAvailableAfter,
          transactionId: result.transactionId,
          type: "POSTPAID_PAYMENT",
        });
      } else {
        emitToUser(sourceUserId, "wallet_balance_updated", {
          balance: result.sourceBalanceAfter,
          transactionId: result.transactionId,
          type: "SEND",
        });
      }

      emitToUser(result.destinationId, "wallet_balance_updated", {
        balance: result.destBalanceAfter,
        transactionId: result.transactionId,
        type: "RECEIVE",
        fromUserName: result.sourceUserName,
      });

      sendPushNotification(sourceUserId, {
        title: isTransferQr
          ? "Chuyển tiền thành công"
          : "Thanh toán QR thành công",
        body: isTransferQr
          ? `Bạn vừa chuyển -${Number(result.amount).toLocaleString("vi-VN")}đ cho ${result.destinationUserName}`
          : result.fundingSource === "POSTPAID"
            ? `Bạn vừa thanh toán -${Number(result.amount).toLocaleString("vi-VN")}đ cho ${result.destinationUserName} bằng Ví trả sau`
            : `Bạn vừa thanh toán -${Number(result.amount).toLocaleString("vi-VN")}đ cho ${result.destinationUserName}`,
        data: {
          type:
            result.fundingSource === "POSTPAID"
              ? "POSTPAID_PAYMENT"
              : "SEND_MONEY",
          transactionId: result.transactionId,
          balance: result.sourceBalanceAfter,
        },
      });

      sendPushNotification(result.destinationId, {
        title: "Nhận tiền thành công",
        body: isTransferQr
          ? transactionService.formatTransferReceiveNotificationBody({
              amount: result.amount,
              sourceUserName: result.sourceUserName,
              description: result.description,
            })
          : transactionService.formatReceiveNotificationBody(result),
        data: {
          type: "RECEIVE_MONEY",
          transactionId: result.transactionId,
          balance: result.destBalanceAfter,
        },
      });

      return successResponse(
        res,
        200,
        isTransferQr ? "Chuyển tiền thành công" : "Thanh toán QR thành công",
        transactionService.toTransferReceiptResponse(result),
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
        transaction_type: transactionType,
        type,
        direction,
        start_date: startDate,
        end_date: endDate,
        status,
        min_amount: minAmount,
        max_amount: maxAmount,
        funding_source: fundingSource,
      } = req.query;

      const result = await transactionService.getTransferHistory(userId, {
        cursorId,
        limit,
        keyword,
        type: transactionType || type,
        direction,
        startDate,
        endDate,
        status,
        minAmount,
        maxAmount,
        fundingSource,
      });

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

  async exportHistoryToEmail(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const {
        keyword,
        start_date: startDate,
        end_date: endDate,
      } = req.body;

      const result = await transactionService.exportHistoryToEmail(userId, {
        keyword,
        startDate,
        endDate,
      });

      return successResponse(
        res,
        200,
        "Đã gửi file Excel đến email của bạn",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async getCurrentMonthSummary(req, res, next) {
    try {
      const { user_id: userId } = req.user;

      const result = await transactionService.getCurrentMonthSummary(userId);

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

  async previewFee(req, res, next) {
    try {
      const { user_id: userId, role, type } = req.user;
      const {
        transaction_type: transactionType,
        amount,
        merchant_user_id: merchantUserId,
        reference_code: referenceCode,
      } = req.body || {};

      const result = await transactionService.previewTransactionFee({
        userId,
        role: role || type || "USER",
        transactionType,
        amount,
        merchantUserId,
        referenceCode,
      });

      return successResponse(
        res,
        200,
        "Tính trước phí giao dịch thành công",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async getTransactionLimits(req, res, next) {
    try {
      const { user_id: userId, role, type } = req.user;
      const result = await transactionService.getTransactionLimits(userId, {
        role: role || type || "USER",
      });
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
};

module.exports = transactionController;