// reports.routes.js: Router chuẩn hóa cho bộ 6 endpoint Báo cáo & Thống kê Admin mới.
const router = require("express").Router();
const auth = require("../../middlewares/auth.middleware");
const session = require("../auth/adminSession.middleware");
const controller = require("./reports.controller");

router.use(auth.verifyAccessToken, auth.requireRole("ADMIN"), session);

router.get("/fee-revenue", controller.getFeeRevenue);
router.get("/cashflow", controller.getCashflow);
router.get("/merchants", controller.getMerchants);
router.get("/gateway", controller.getGateway);
router.get("/growth-activity", controller.getGrowthActivity);
router.get("/export", controller.exportExecutiveReport);

module.exports = router;
