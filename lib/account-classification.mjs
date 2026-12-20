import { accessTokenState } from "./credentials.mjs";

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

export function classifyAccount({
  token = "",
  codexVerified = false,
  imageVerified = false,
  planType = "",
  priorClass = "",
} = {}) {
  if (codexVerified) {
    return {
      subscriptionClass: ACCOUNT_CLASSES.SUBSCRIPTION,
      evidence: "codex-models-verified",
      codexAccessStatus: "verified",
    };
  }
  if (isWebOnlyAccountToken(token) && imageVerified) {
    return {
      subscriptionClass: String(planType).toLowerCase() === "plus"
        ? ACCOUNT_CLASSES.PLUS_IMAGE : ACCOUNT_CLASSES.FREE_IMAGE,
      evidence: String(planType).toLowerCase() === "plus"
        ? "chatgpt-plus-web-image-verified" : "chatgpt-web-image-verified",
      codexAccessStatus: "not-verified",
    };
  }
  if ([ACCOUNT_CLASSES.SUBSCRIPTION, ACCOUNT_CLASSES.PLUS_IMAGE, ACCOUNT_CLASSES.FREE_IMAGE]
    .includes(priorClass)) {
    return {
      subscriptionClass: priorClass,
      evidence: "previous-verification",
      codexAccessStatus: priorClass === ACCOUNT_CLASSES.SUBSCRIPTION ? "verified" : "not-verified",
    };
  }
  if (accessTokenState(token).state !== "unexpired_unverified") {
    return {
      subscriptionClass: ACCOUNT_CLASSES.UNKNOWN,
      evidence: "token-unavailable",
      codexAccessStatus: "unknown",
    };
  }
  return {
    subscriptionClass: isWebOnlyAccountToken(token)
      ? (String(planType).toLowerCase() === "plus"
        ? ACCOUNT_CLASSES.PLUS_IMAGE : ACCOUNT_CLASSES.FREE_IMAGE)
      : ACCOUNT_CLASSES.UNKNOWN,
    evidence: isWebOnlyAccountToken(token)
      ? (String(planType).toLowerCase() === "plus" ? "web-plus-token-claim" : "web-token-claim")
      : "awaiting-codex-probe",
    codexAccessStatus: isWebOnlyAccountToken(token) ? "not-verified" : "unknown",
  };
}
