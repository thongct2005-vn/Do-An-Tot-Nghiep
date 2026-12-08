const fs = require("node:fs");
const path = require("node:path");
const PDFDocument = require("pdfkit");
const { httpError } = require("../../utils/common/http");
const { maskAccountNumber } = require("./transaction.export");
const { POSTPAID_REPAY_ACTIONS } = require("./transaction.helpers");

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const FONTS_DIR = path.resolve(__dirname, "../../../assets/fonts");
const REGULAR_FONT_PATH = path.join(FONTS_DIR, "Roboto-Regular.ttf");
const BOLD_FONT_PATH = path.join(FONTS_DIR, "Roboto-Bold.ttf");

const TYPE_LABEL = {
  TRANSFER: "Chuyển tiền P2P",
  TOPUP: "Nạp tiền vào ví",
  WITHDRAW: "Rút tiền về ngân hàng",
  PAYMENT: "Thanh toán QR Merchant",
  REFUND: "Hoàn tiền thanh toán Merchant",
};

const STATUS_LABEL = {
  SUCCESS: "Thành công",
  PENDING: "Đang xử lý",
  FAILED: "Thất bại",
};

const ADMIN_INTERVENTION_ACTION_LABEL = {
  ADMIN_OP_REVERSAL: "Hoàn tiền thanh toán Merchant",
  ADMIN_OP_TOPUP: "Nạp tiền quản trị",
  ADMIN_OP_WITHDRAW: "Rút tiền quản trị",
  ADMIN_OP_P2P: "Chuyển tiền quản trị",
};

function resolveAdminInterventionLabel(action) {
  const normalized = String(action || "").trim().toUpperCase();
  return ADMIN_INTERVENTION_ACTION_LABEL[normalized] || "Thao tác quản trị";
}

function resolveIntegrityStatusLabel(isBalanceConsistent) {
  if (isBalanceConsistent === true) {
    return "Khớp toàn vẹn 100% với biến động số dư";
  }
  if (isBalanceConsistent === false) {
    return "Cảnh báo: Phát hiện sai lệch số dư";
  }
  return "Chưa đủ ảnh chụp số dư để đối soát";
}

function buildReceiptGeneralRows(detail) {
  return [
    {
      label: "Loại giao dịch",
      value: resolveReceiptTypeLabel(detail),
      boldValue: true,
    },
    {
      label: "Trạng thái",
      value: STATUS_LABEL[detail?.status] || detail?.status || "—",
      boldValue: true,
    },
    {
      label: "Thời gian phát sinh",
      value: formatVnDateTime(detail?.created_at),
    },
    {
      label: "Nội dung giao dịch",
      value: detail?.description || "Không có mô tả",
    },
    {
      label: "Mã chống trùng lặp",
      value: detail?.idempotency_key || "—",
    },
  ];
}

function resolveReceiptTypeLabel(detail) {
  const txType = String(detail?.transaction_type || "").toUpperCase();
  const isPostpaid =
    String(detail?.funding_source || "").toUpperCase() === "POSTPAID" ||
    detail?.postpaid_refund?.is_postpaid_payment === true;
  const postpaidAction = String(
    detail?.postpaid_action || detail?.fee_rate_snapshot?.postpaid_action || "",
  ).toUpperCase();
  const isReversal =
    txType === "REFUND" ||
    String(detail?.fee_rate_snapshot?.operation_type || "").toUpperCase() ===
      "REVERSAL" ||
    detail?.admin_intervention?.action === "ADMIN_OP_REVERSAL" ||
    postpaidAction === "REFUND";

  if (isReversal) {
    return isPostpaid
      ? "Hoàn tiền thanh toán Merchant (Ví trả sau)"
      : TYPE_LABEL.REFUND;
  }
  if (isPostpaid && POSTPAID_REPAY_ACTIONS.has(postpaidAction)) {
    return "Trả nợ Ví trả sau";
  }
  if (isPostpaid && txType === "PAYMENT") {
    return "Thanh toán QR Merchant (Ví trả sau)";
  }
  return TYPE_LABEL[txType] || detail?.transaction_type || "—";
}

function buildPaymentReceiptPayerRows(detail) {
  if (detail?.postpaid_refund?.is_postpaid_payment) {
    const buyerName =
      detail.postpaid_refund.buyer_name || detail.payer?.full_name || "—";
    const buyerPhone = String(detail.postpaid_refund.buyer_phone || "").trim();
    const buyerText = buyerPhone
      ? `${buyerName} (${buyerPhone}) — Ví trả sau`
      : `${buyerName} — Ví trả sau`;
    const poolName = detail.payer?.full_name || "SYSTEM_POSTPAID_WALLET";
    const poolPhone = detail.payer?.phone || "SYS_BNPL_1";
    return [
      { label: "Người thanh toán", value: buyerText },
      { label: "Ví hạch toán nguồn", value: `${poolName} (${poolPhone})` },
    ];
  }
  return [
    {
      label: "Người thanh toán",
      value: `${detail?.payer?.full_name || "—"} (${detail?.payer?.phone || "—"})`,
    },
  ];
}

function buildRefundReceiptReceiverRows(detail) {
  const txType = String(detail?.transaction_type || "").toUpperCase();
  const isRefund =
    txType === "REFUND" ||
    String(detail?.postpaid_action || "").toUpperCase() === "REFUND";
  const isPostpaid =
    String(detail?.funding_source || "").toUpperCase() === "POSTPAID";
  const postpaidLeg = String(
    detail?.postpaid_leg || detail?.fee_rate_snapshot?.postpaid_leg || "",
  ).toUpperCase();
  const isDebtRestoration =
    isRefund &&
    isPostpaid &&
    (postpaidLeg === "DEBT_RESTORATION" ||
      detail?.receiver?.full_name === "SYSTEM_POSTPAID_WALLET" ||
      detail?.receiver?.phone === "SYS_BNPL_1");

  if (isDebtRestoration && detail?.postpaid_buyer?.full_name) {
    const buyerName = detail.postpaid_buyer.full_name;
    const buyerPhone = String(detail.postpaid_buyer.phone || "").trim();
    const buyerText = buyerPhone
      ? `${buyerName} (${buyerPhone}) — Hoàn giảm nợ Ví trả sau`
      : `${buyerName} — Hoàn giảm nợ Ví trả sau`;
    const poolName = detail.receiver?.full_name || "SYSTEM_POSTPAID_WALLET";
    const poolPhone = detail.receiver?.phone || "SYS_BNPL_1";
    return [
      { label: "Người nhận hoàn tiền", value: buyerText },
      { label: "Ví hạch toán đích", value: `${poolName} (${poolPhone})` },
    ];
  }

  return [
    {
      label: txType === "REFUND" ? "Người nhận hoàn tiền" : "Người nhận",
      value: `${detail?.receiver?.full_name || "—"} (${detail?.receiver?.phone || "—"})`,
    },
  ];
}

function assertUnicodeFontsAvailable() {
  if (!fs.existsSync(REGULAR_FONT_PATH) || !fs.existsSync(BOLD_FONT_PATH)) {
    throw httpError(
      500,
      "Thiếu bộ font Unicode tiếng Việt để xuất biên nhận PDF",
    );
  }
}

function formatVnd(value) {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return "0 ₫";
  return `${Math.round(num).toLocaleString("vi-VN")} ₫`;
}

function formatVnDateTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const shifted = new Date(date.getTime() + VN_OFFSET_MS).toISOString();
  const y = shifted.slice(0, 4);
  const m = shifted.slice(5, 7);
  const d = shifted.slice(8, 10);
  const hms = shifted.slice(11, 19);
  return `${d}/${m}/${y} ${hms} (UTC+7)`;
}

function drawKeyValueRow(doc, label, value, { boldValue = false } = {}) {
  const leftX = 48;
  const labelWidth = 175;
  const valueX = leftX + labelWidth + 8;
  const valueWidth = doc.page.width - 48 - valueX;
  const startY = doc.y;

  doc
    .font("Regular")
    .fontSize(10)
    .fillColor("#475569")
    .text(label, leftX, startY, { width: labelWidth });
  const labelEndY = doc.y;

  doc
    .font(boldValue ? "Bold" : "Regular")
    .fontSize(10)
    .fillColor("#0F172A")
    .text(String(value ?? "—"), valueX, startY, {
      width: valueWidth,
      align: "right",
    });
  const valueEndY = doc.y;

  doc.y = Math.max(labelEndY, valueEndY) + 5;
  doc
    .moveTo(leftX, doc.y)
    .lineTo(doc.page.width - 48, doc.y)
    .lineWidth(0.5)
    .strokeColor("#E2E8F0")
    .stroke();
  doc.y += 6;
}

function drawSectionHeading(doc, title) {
  if (doc.y > doc.page.height - 130) {
    doc.addPage();
  }
  doc.moveDown(0.35);
  doc
    .font("Bold")
    .fontSize(11)
    .fillColor("#0052CC")
    .text(title, 48, doc.y);
  doc.moveDown(0.35);
}

/**
 * Tạo Buffer biên nhận đối soát giao dịch chuẩn A4 định dạng PDF hỗ trợ Unicode tiếng Việt.
 */
async function buildTransactionReceiptPdf({
  detail,
  adminName = "Quản trị viên",
  printedAt = new Date(),
}) {
  if (!detail) {
    throw httpError(404, "Không tìm thấy thông tin giao dịch để in biên nhận");
  }
  assertUnicodeFontsAvailable();

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 48,
      info: {
        Title: `Biên nhận giao dịch ${detail.id}`,
        Author: "LumaPay E-Wallet Admin",
        Subject: "Biên nhận đối soát giao dịch ví điện tử",
      },
    });

    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.registerFont("Regular", REGULAR_FONT_PATH);
    doc.registerFont("Bold", BOLD_FONT_PATH);

    // Header banner
    doc
      .rect(48, 44, doc.page.width - 96, 68)
      .fillAndStroke("#EFF6FF", "#BFDBFE");

    doc
      .font("Bold")
      .fontSize(15)
      .fillColor("#0052CC")
      .text("LUMAPAY E-WALLET — BIÊN NHẬN ĐỐI SOÁT GIAO DỊCH", 64, 58);

    doc
      .font("Regular")
      .fontSize(9.5)
      .fillColor("#334155")
      .text(`Mã giao dịch: ${detail.id}`, 64, 80)
      .text(`Thời điểm xuất: ${formatVnDateTime(printedAt)}`, 64, 94);

    doc.y = 128;

    // 1. Tổng quan giao dịch
    drawSectionHeading(doc, "1. THÔNG TIN GIAO DỊCH");
    for (const row of buildReceiptGeneralRows(detail)) {
      drawKeyValueRow(doc, row.label, row.value, {
        boldValue: Boolean(row.boldValue),
      });
    }

    // 2. Chi tiết tài chính
    drawSectionHeading(doc, "2. CHI TIẾT TÀI CHÍNH");
    drawKeyValueRow(doc, "Giá trị giao dịch gốc", formatVnd(detail.amount), {
      boldValue: true,
    });
    drawKeyValueRow(doc, "Phí dịch vụ ví nguồn", formatVnd(detail.fee));
    if (Number(detail.merchant_fee || 0) > 0 || detail.transaction_type === "PAYMENT") {
      drawKeyValueRow(
        doc,
        "Phí chiết khấu sàn (Merchant)",
        formatVnd(detail.merchant_fee),
      );
    }
    drawKeyValueRow(
      doc,
      "Thực nhận ví đích",
      formatVnd(detail.net_amount ?? detail.amount),
      { boldValue: true },
    );

    // 3. Các bên tham gia
    drawSectionHeading(doc, "3. CÁC BÊN THAM GIA & KÊNH LIÊN KẾT");
    if (detail.transaction_type === "TRANSFER" || detail.transaction_type === "REFUND") {
      drawKeyValueRow(
        doc,
        detail.transaction_type === "REFUND" ? "Bên hoàn tiền (Merchant)" : "Người gửi",
        `${detail.sender?.full_name || "—"} (${detail.sender?.phone || "—"})`,
      );
      for (const row of buildRefundReceiptReceiverRows(detail)) {
        drawKeyValueRow(doc, row.label, row.value);
      }
    } else if (detail.transaction_type === "PAYMENT") {
      for (const row of buildPaymentReceiptPayerRows(detail)) {
        drawKeyValueRow(doc, row.label, row.value);
      }
      const postpaidAction = String(
        detail.postpaid_action || detail.fee_rate_snapshot?.postpaid_action || "",
      ).toUpperCase();
      const isRepay = POSTPAID_REPAY_ACTIONS.has(postpaidAction);
      drawKeyValueRow(
        doc,
        isRepay ? "Đích thụ hưởng (Ví trả sau)" : "Merchant thụ hưởng",
        detail.merchant
          ? `${detail.merchant.full_name || "—"} (${detail.merchant.phone || "—"})`
          : isRepay
            ? "SYSTEM_POSTPAID_WALLET (SYS_BNPL_1)"
            : "— (—)",
      );
      if (detail.payment_request?.order_id) {
        drawKeyValueRow(doc, "Mã đơn hàng", detail.payment_request.order_id);
      }
      if (detail.payment_request?.reference_code) {
        drawKeyValueRow(doc, "Mã đối soát QR", detail.payment_request.reference_code);
      }
    } else if (detail.transaction_type === "TOPUP" || detail.transaction_type === "WITHDRAW") {
      drawKeyValueRow(
        doc,
        "Chủ ví",
        `${detail.user?.full_name || "—"} (${detail.user?.phone || "—"})`,
      );
      drawKeyValueRow(
        doc,
        "Ngân hàng liên kết",
        `${detail.bank?.bank_name || "—"} (${maskAccountNumber(detail.bank?.account_number) || "—"})`,
      );
    }

    // 4. Đối soát & Can thiệp
    drawSectionHeading(doc, "4. ĐỐI SOÁT TOÀN VẸN & KIỂM TOÁN");
    drawKeyValueRow(
      doc,
      "Trạng thái đối soát",
      resolveIntegrityStatusLabel(detail.is_balance_consistent),
    );

    if (detail.admin_intervention?.is_admin_operation) {
      drawKeyValueRow(
        doc,
        "Can thiệp quản trị",
        `${resolveAdminInterventionLabel(detail.admin_intervention.action)} — ${detail.admin_intervention.admin?.full_name || "Quản trị viên"}`,
      );
      drawKeyValueRow(
        doc,
        "Lý do can thiệp",
        detail.admin_intervention.reason || "—",
      );
    }

    if (detail.reversal_info) {
      drawKeyValueRow(
        doc,
        "Liên kết hoàn tiền Merchant",
        detail.reversal_info.direction === "IS_REVERSAL"
          ? `Giao dịch bù trừ cho GD gốc ${detail.reversal_info.original_transaction_id}`
          : `Đã hoàn toàn bộ qua GD ${detail.reversal_info.reversal_transaction_id}`,
      );
    }

    if (detail.postpaid_refund?.is_postpaid_payment) {
      drawKeyValueRow(
        doc,
        "Trạng thái Ví trả sau",
        `Đã hoàn ${formatVnd(detail.postpaid_refund.refunded_amount)} / ${formatVnd(detail.postpaid_refund.original_amount)} (Còn có thể hoàn: ${formatVnd(detail.postpaid_refund.remaining_refundable)})`,
      );
    }

    drawKeyValueRow(doc, "Quản trị viên xuất biên nhận", adminName);

    doc.moveDown(0.8);
    doc
      .font("Regular")
      .fontSize(8.5)
      .fillColor("#64748B")
      .text(
        "Tài liệu được trích xuất từ hệ thống quản trị LumaPay E-Wallet để phục vụ đối soát nội bộ.",
        48,
        doc.y,
        { align: "center", width: doc.page.width - 96 },
      );

    doc.end();
  });
}

function sendReceiptPdfResponse(res, { buffer, txId }) {
  const safeTxId = String(txId || "giao-dich").replace(/[^a-zA-Z0-9_-]/g, "");
  const fileName = `bien-nhan-${safeTxId}.pdf`;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
  res.setHeader("Content-Length", buffer.length);
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).send(buffer);
}

module.exports = {
  ADMIN_INTERVENTION_ACTION_LABEL,
  buildTransactionReceiptPdf,
  sendReceiptPdfResponse,
  resolveReceiptTypeLabel,
  resolveAdminInterventionLabel,
  resolveIntegrityStatusLabel,
  buildReceiptGeneralRows,
  buildPaymentReceiptPayerRows,
  buildRefundReceiptReceiverRows,
  REGULAR_FONT_PATH,
  BOLD_FONT_PATH,
};
