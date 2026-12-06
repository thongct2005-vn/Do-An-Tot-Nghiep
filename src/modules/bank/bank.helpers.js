// bank.helpers.js: Hàm kiểm tra tham số dùng chung cho module ngân hàng liên kết.
const { httpError } = require("../../utils/common/http");
const { isValidUuid } = require("../../utils/common/validators");

function assertValidLinkedBankParams(
  userId,
  linkedBankAccountId,
  missingMessage = "Thiếu thông tin tài khoản ngân hàng liên kết",
) {
  if (!userId || !linkedBankAccountId) {
    throw httpError(400, missingMessage);
  }
  if (!isValidUuid(linkedBankAccountId)) {
    throw httpError(400, "Mã ngân hàng liên kết không hợp lệ");
  }
}

module.exports = {
  assertValidLinkedBankParams,
};
