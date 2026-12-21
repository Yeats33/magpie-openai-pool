export const ACCOUNT_CLASSES = Object.freeze({
  SUBSCRIPTION: "subscription",
  PLUS_IMAGE: "plus-image",
  FREE_IMAGE: "free-image",
  UNKNOWN: "unknown",
});

function accessClaims(token) {
  try {
    const payload = String(token || "").split(".")[1];
    if (!payload || payload.length > 65536) return {};
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

export function tokenAccountId(token) {
  const claims = accessClaims(token);
  return claims?.["https://api.openai.com/auth"]?.chatgpt_account_id ||
    claims?.chatgpt_account_id || "";
}

export function isWebOnlyAccountToken(token) {
  const claims = accessClaims(token);
  if (tokenAccountId(token)) return false;
  return String(claims.client_id || "") === "app_2SKx67EdpoN0G6j64rFvigXD" ||
    Boolean(claims["https://api.openai.com/auth"] || claims["https://api.openai.com/profile"]);
}

export function isPaidPlan(planType) {
  return ["plus", "team", "pro", "prolite"].includes(
    String(planType || "").trim().toLowerCase(),
  );
}

export function isFreeImage(record) {
  return record?.subscriptionClass === ACCOUNT_CLASSES.FREE_IMAGE &&
    String(record.planType || "").trim().toLowerCase() === "free";
}

export function classifyAccount({ imageVerified = false, planType = "", priorClass = "" } = {}) {
  if (isPaidPlan(planType) || [ACCOUNT_CLASSES.SUBSCRIPTION, ACCOUNT_CLASSES.PLUS_IMAGE].includes(priorClass)) {
    return { subscriptionClass: ACCOUNT_CLASSES.SUBSCRIPTION, evidence: "paid-plan-detected", codexAccessStatus: "official" };
  }
  if (String(planType).trim().toLowerCase() === "free" && (imageVerified || priorClass === ACCOUNT_CLASSES.FREE_IMAGE)) {
    return { subscriptionClass: ACCOUNT_CLASSES.FREE_IMAGE, evidence: "chatgpt-web-image-verified", codexAccessStatus: "not-verified" };
  }
  return { subscriptionClass: ACCOUNT_CLASSES.UNKNOWN, evidence: "plan-unconfirmed", codexAccessStatus: "unknown" };
}
