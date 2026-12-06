const express = require("express");
const router = express.Router();
const aiSupportController = require("./aiSupport.controller");
const authMiddleware = require("../../middlewares/auth.middleware");
const { aiChatLimiter } = require("../../middlewares/ratelimit.middleware");

router.get(
  "/history",
  authMiddleware.verifyAccessToken,
  aiSupportController.getHistory,
);

router.post(
  "/messages",
  authMiddleware.verifyAccessToken,
  aiChatLimiter,
  aiSupportController.sendMessage,
);

router.delete(
  "/history",
  authMiddleware.verifyAccessToken,
  aiSupportController.clearHistory,
);

module.exports = router;

