// bank.service.js: Nghiệp vụ liên kết ngân hàng, bật/ẩn số dư và lấy số dư chi tiết cho Merchant.
const merchantBankRepository = require("./bank.repository");
const bankService = require("../../../bank/bank.service");
const { assertValidLinkedBankParams } = require("../../../bank/bank.helpers");
const { httpError } = require("../../../../utils/common/http");

const merchantBankService = {
  ...bankService,

  async enableShowBalance({ userId, linkedBankAccountId }) {
    const updated = await bankService.enableShowBalance({
      userId,
      linkedBankAccountId,
    });
    return {
      id: updated.id,
      is_show_balance: Boolean(updated.is_show_balance),
      balance: Number(updated.balance),
    };
  },

  async getLinkedAccountBalance({ userId, linkedBankAccountId }) {
    assertValidLinkedBankParams(
      userId,
      linkedBankAccountId,
      "Thiếu thông tin để lấy số dư ngân hàng",
    );

    const account = await merchantBankRepository.getLinkedAccountBalance(
      userId,
      linkedBankAccountId,
    );
    if (!account) {
      throw httpError(404, "Không tìm thấy ngân hàng liên kết");
    }

    const isShowBalance = Boolean(account.is_show_balance);
    return {
      linked_bank_account_id: account.id,
      bank_name: account.bank_name,
      is_show_balance: isShowBalance,
      balance: isShowBalance ? Number(account.balance) : null,
    };
  },
};

module.exports = merchantBankService;
