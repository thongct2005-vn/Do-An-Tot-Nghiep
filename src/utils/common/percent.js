// percent.js: Tiện ích tính tỷ lệ phần trăm thích ứng không làm tròn giả lên 100% hoặc về 0%.

function roundToDecimals(value, decimals) {
  return Number(value.toFixed(decimals));
}

function findAdaptiveDecimals(
  ratios,
  { minDecimals = 2, maxDecimals = 6 } = {},
) {
  const active = ratios.filter((r) => r > 0 && r < 100);
  if (active.length === 0) {
    return minDecimals;
  }

  for (let d = minDecimals; d <= maxDecimals; d += 1) {
    const allSafe = active.every((r) => {
      const rounded = roundToDecimals(r, d);
      return rounded > 0 && rounded < 100;
    });
    if (allSafe) {
      return d;
    }
  }

  return null;
}

/**
 * Tính tỷ lệ phần trăm cho một cặp tử số / mẫu số với độ chính xác thích ứng.
 * Chỉ trả 100 khi numerator >= denominator > 0 và chỉ trả 0 khi numerator <= 0 hoặc denominator <= 0.
 */
function computeAdaptivePercent(numerator, denominator, options = {}) {
  const num = Number(numerator || 0);
  const den = Number(denominator || 0);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num <= 0) {
    return 0;
  }
  if (num >= den) {
    return 100;
  }

  const raw = (num * 100) / den;
  const decimals = findAdaptiveDecimals([raw], options);
  return decimals === null ? raw : roundToDecimals(raw, decimals);
}

/**
 * Tính đồng bộ tỷ lệ phần trăm cho nhóm các số đếm trên cùng mẫu số,
 * dùng chung bậc thập phân nhỏ nhất trong [minDecimals..maxDecimals] để mọi số thuộc (0, 100) không bị ép về 0 hoặc 100.
 */
function computeAdaptivePercentGroup(counts, total, options = {}) {
  const den = Number(total || 0);
  const list = Array.isArray(counts) ? counts.map((c) => Number(c || 0)) : [];
  if (!Number.isFinite(den) || den <= 0) {
    return list.map(() => 0);
  }

  const rawList = list.map((num) => {
    if (!Number.isFinite(num) || num <= 0) return 0;
    if (num >= den) return 100;
    return (num * 100) / den;
  });

  const decimals = findAdaptiveDecimals(rawList, options);
  return rawList.map((raw, idx) => {
    const num = list[idx];
    if (!Number.isFinite(num) || num <= 0) return 0;
    if (num >= den) return 100;
    return decimals === null ? raw : roundToDecimals(raw, decimals);
  });
}

module.exports = {
  computeAdaptivePercent,
  computeAdaptivePercentGroup,
};
