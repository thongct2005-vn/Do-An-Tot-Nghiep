// auth.controller.js: Controller xử lý HTTP xác thực, OTP đăng nhập/đăng ký và Google Authenticator cho App User.
const { successResponse, runWithRiskFailure } = require("../../utils/common/http");
const authService = require("./auth.service");
const { clearFailure, recordFailure } = require("../../utils/security/risk");

const authController = {
  async isPhoneExist(req, res, next) {
    try {
      const { phone } = req.body;
      const result = await authService.isPhoneExist(phone);
      return successResponse(
        res,
        200,
        "Kiểm tra số điện thoại thành công",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async isEmailExist(req, res, next) {
    try {
      const { email } = req.body;
      const result = await authService.isEmailExist(email);
      return successResponse(res, 200, "Kiểm tra email thành công", result);
    } catch (e) {
      next(e);
    }
  },

  async login(req, res, next) {
    try {
      const { phone, password } = req.body;
      const result = await runWithRiskFailure(req.body?.phone, () =>
        authService.login({
          phone,
          password,
          riskChallenge: Boolean(req.risk?.challenge),
        }),
      );
      return successResponse(
        res,
        200,
        "Vui lòng nhập mã OTP để hoàn tất đăng nhập",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async resendLoginOtp(req, res, next) {
    try {
      const { user_id: userId, phone } = req.otpUser;
      const result = await authService.resendLoginOtp({ userId, phone });
      return successResponse(res, 200, "Đã gửi lại mã OTP", result);
    } catch (e) {
      next(e);
    }
  },

  async verifyLoginOtp(req, res, next) {
    try {
      const { otp, cccd_last4: cccdLast4 } = req.body;
      const {
        user_id: userId,
        phone,
        require_cccd_last4: requireCccdLast4,
      } = req.otpUser;
      const result = await authService.verifyLoginOtp({
        userId,
        phone,
        otp,
        cccdLast4,
        requireCccdLast4: Boolean(requireCccdLast4),
      });
      clearFailure(phone);
      if (result.must_change_password) {
        return successResponse(
          res,
          200,
          "Vui lòng đổi mật khẩu trong lần đăng nhập đầu tiên",
          result,
        );
      }
      return successResponse(res, 200, "Đăng nhập thành công", result);
    } catch (e) {
      if (e.statusCode && e.statusCode < 500) {
        recordFailure(req.otpUser?.phone);
      }
      next(e);
    }
  },

  async firstLoginChangePassword(req, res, next) {
    try {
      const {
        new_password: newPassword,
        password,
        confirm_password: confirmPassword,
      } = req.body || {};
      const { user_id: userId, pv: version } = req.firstLoginUser || {};
      const result = await authService.firstLoginChangePassword({
        userId,
        version,
        password: newPassword ?? password,
        confirmPassword,
      });
      return successResponse(
        res,
        200,
        "Đổi mật khẩu thành công. Vui lòng đăng nhập lại bằng mật khẩu mới",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async logout(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      await authService.logout(userId);
      return successResponse(res, 200, "Đăng xuất thành công");
    } catch (e) {
      next(e);
    }
  },

  async refreshToken(req, res, next) {
    try {
      const { refresh_token: refreshToken } = req.body;
      const result = await authService.refreshToken(refreshToken);
      return successResponse(res, 200, "Làm mới phiên đăng nhập thành công", result);
    } catch (e) {
      next(e);
    }
  },

  async getMe(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const result = await authService.getMe(userId);
      return successResponse(
        res,
        200,
        "Lấy thông tin người dùng thành công",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async register(req, res, next) {
    try {
      const { phone, email } = req.body;
      const result = await authService.register({ phone, email });
      return successResponse(
        res,
        200,
        "Vui lòng nhập mã OTP để hoàn tất đăng ký",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async verifyRegister(req, res, next) {
    try {
      const { otp, password } = req.body;
      const { user_id: userId, phone, email } = req.otpUser;
      const result = await authService.verifyAndCompleteRegister({
        userId,
        phone,
        email,
        otp,
        password,
      });
      clearFailure(phone);
      return successResponse(res, 200, "Đăng ký tài khoản thành công", result);
    } catch (e) {
      if (e.statusCode && e.statusCode < 500) {
        recordFailure(req.otpUser?.phone);
      }
      next(e);
    }
  },

  // ===== Google Authenticator =====
  async setupTotp(req, res, next) {
    try {
      const { phone, password } = req.body;
      const result = await authService.setupTotp({ phone, password });
      clearFailure(phone);
      return successResponse(res, 200, "Tạo mã QR thành công", result);
    } catch (e) {
      if (e.statusCode && e.statusCode < 500) {
        recordFailure(req.body?.phone);
      }
      next(e);
    }
  },

  async requestTotpRecover(req, res, next) {
    try {
      const { phone, password } = req.body;
      const result = await authService.requestTotpRecover({ phone, password });
      clearFailure(phone);
      return successResponse(
        res,
        200,
        "Đã gửi mã OTP khôi phục Google Authenticator về email của bạn",
        result,
      );
    } catch (e) {
      if (e.statusCode && e.statusCode < 500) {
        recordFailure(req.body?.phone);
      }
      next(e);
    }
  },

  async resendTotpRecoverOtp(req, res, next) {
    try {
      const { user_id: userId, phone } = req.otpUser;
      const result = await authService.resendTotpRecoverOtp({ userId, phone });
      return successResponse(res, 200, "Đã gửi lại mã OTP", result);
    } catch (e) {
      next(e);
    }
  },

  async verifyTotpRecoverOtp(req, res, next) {
    try {
      const { otp } = req.body;
      const { user_id: userId, phone, tv: version } = req.otpUser;
      const result = await authService.verifyTotpRecoverOtp({
        userId,
        phone,
        version,
        otp,
      });
      clearFailure(phone);
      return successResponse(
        res,
        200,
        result.disabled
          ? "Đã tắt Google Authenticator và chuyển sang nhận OTP qua email"
          : "Xác thực OTP thành công, vui lòng xác thực khuôn mặt để hoàn tất",
        result,
      );
    } catch (e) {
      if (e.statusCode && e.statusCode < 500) {
        recordFailure(req.otpUser?.phone);
      }
      next(e);
    }
  },

  async verifyTotpRecoverFace(req, res, next) {
    try {
      const { user_id: userId, phone, tv: version } = req.otpUser;
      const result = await authService.verifyTotpRecoverFace({
        userId,
        phone,
        version,
        frontPath: req.files?.front_id?.[0]?.path,
        backPath: req.files?.back_id?.[0]?.path,
        facePath: req.files?.face?.[0]?.path,
      });
      return successResponse(
        res,
        200,
        "Đã tắt Google Authenticator và chuyển sang nhận OTP qua email",
        result,
      );
    } catch (e) {
      next(e);
    }
  },

  async enableTotp(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      const { code } = req.body;
      await authService.enableTotp({ userId, code });
      return successResponse(res, 200, "Đã bật Google Authenticator");
    } catch (e) {
      next(e);
    }
  },

  async disableTotp(req, res, next) {
    try {
      const { user_id: userId } = req.user;
      await authService.disableTotp(userId);
      return successResponse(res, 200, "Đã chuyển sang nhận OTP qua email");
    } catch (e) {
      next(e);
    }
  },
};

module.exports = authController;
