// reports.controller.js: Controller cho bộ 6 endpoint Báo cáo & Thống kê Admin mới.
const { successResponse } = require("../../utils/common/http");
const { sendXlsx } = require("../../utils/files/exportExcel");
const adminReportsService = require("./reports.service");
const reportExcelService = require("./reportExcel.service");

const adminReportsController = {
  async getFeeRevenue(req, res, next) {
    try {
      const data = await adminReportsService.getFeeRevenue(req.query);
      return successResponse(
        res,
        200,
        "Lấy báo cáo doanh thu phí thành công",
        data,
      );
    } catch (err) {
      next(err);
    }
  },

  async getCashflow(req, res, next) {
    try {
      const data = await adminReportsService.getCashflow(req.query);
      return successResponse(
        res,
        200,
        "Lấy báo cáo dòng tiền và giao dịch thành công",
        data,
      );
    } catch (err) {
      next(err);
    }
  },

  async getMerchants(req, res, next) {
    try {
      const data = await adminReportsService.getMerchants(req.query);
      return successResponse(
        res,
        200,
        "Lấy báo cáo đối tác Merchant thành công",
        data,
      );
    } catch (err) {
      next(err);
    }
  },

  async getGateway(req, res, next) {
    try {
      const data = await adminReportsService.getGateway(req.query);
      return successResponse(
        res,
        200,
        "Lấy báo cáo cổng thanh toán thành công",
        data,
      );
    } catch (err) {
      next(err);
    }
  },

  async getGrowthActivity(req, res, next) {
    try {
      const data = await adminReportsService.getGrowthActivity(req.query);
      return successResponse(
        res,
        200,
        "Lấy báo cáo tăng trưởng và hoạt động thành công",
        data,
      );
    } catch (err) {
      next(err);
    }
  },

  async exportExecutiveReport(req, res, next) {
    try {
      const { buffer, fileName } =
        await reportExcelService.exportExecutiveWorkbook(req.query, {
          adminUser: req.user || {},
        });
      return sendXlsx(res, { buffer, fileName });
    } catch (err) {
      next(err);
    }
  },
};

module.exports = adminReportsController;
