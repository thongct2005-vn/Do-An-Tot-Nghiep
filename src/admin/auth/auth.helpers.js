// auth.helpers.js: Hàm kiểm tra thông tin đăng nhập quản trị viên tách khỏi tầng adminAuthService.
const bcrypt = require("bcrypt");
const adminAuthRepository = require("./auth.repository");
const { httpError } = require("../../utils/common/http");
const { isValidEmail } = require("../../utils/common/validators");

async function checkAdminCredentials(email, password) {
  if (!email || typeof password !== "string" || password.length === 0) {
    throw httpError(400, "Thiếu email hoặc mật khẩu");
  }

  if (!isValidEmail(email)) {
    throw httpError(400, "Định dạng email không hợp lệ");
  }

  const user = await adminAuthRepository.findAdminByEmail(email);
  if (!user) {
    throw httpError(404, "Tài khoản không tồn tại");
  }

  if (user.status !== "ACTIVE") {
    throw httpError(403, "Tài khoản bị khóa");
  }

  if (user.role !== "ADMIN") {
    throw httpError(403, "Tài khoản không có quyền Quản trị viên");
  }

  const isCorrectPassword = await bcrypt.compare(
    password,
    user.password_hash || "",
  );
  if (!isCorrectPassword) {
    throw httpError(400, "Mật khẩu không chính xác");
  }

  return user;
}

module.exports = {
  checkAdminCredentials,
};

