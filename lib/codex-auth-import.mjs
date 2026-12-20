import { accessTokenState } from "./credentials.mjs";
import { tokenAccountId } from "./account-classification.mjs";
import { refreshCodexToken, extractIdentityFromTokens } from "./web-oauth.mjs";
import { verifyAccessToken } from "./codex-pool.mjs";
import { upsertPool } from "./pool-vault.mjs";

const MAX_DOCUMENT_BYTES = 1024 * 1024;
const MAX_DOCUMENTS = 8;

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function decodeEmail(token) {
  const parts = text(token).split(".");
  if (parts.length !== 3 || !parts[1] || parts[1].length > 65536) return "";
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const profile = claims?.["https://api.openai.com/profile"] || {};
    return text(claims.email || profile.email).toLowerCase();
  } catch {
    return "";
  }
}

function pick(source, keys) {
  for (const key of keys) {
    const value = text(source?.[key]);
    if (value) return value;
  }
  return "";
}

function candidateObjects(value, output = [], depth = 0) {
  if (!value || typeof value !== "object" || depth > 6 || output.length > 2000) return output;
  if (!Array.isArray(value)) output.push(value);
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    if (child && typeof child === "object") candidateObjects(child, output, depth + 1);
  }
  return output;
}

export function normalizeCodexAuthObjects(value) {
  const records = [];
  const seen = new Set();
  for (const object of candidateObjects(value)) {
    const nested = [object, object.tokens, object.token, object.auth, object.credentials]
      .filter((item) => item && typeof item === "object");
    for (const source of nested) {
      const accessToken = pick(source, ["access_token", "accessToken", "access"]);
      const refreshToken = pick(source, ["refresh_token", "refreshToken", "refresh"]);
      const idToken = pick(source, ["id_token", "idToken", "id"]);
      if (!accessToken && !refreshToken && !idToken) continue;
      const identity = extractIdentityFromTokens({ accessToken, idToken });
      const email = pick(object, ["email", "user_email", "account_email"]) ||
        pick(source, ["email", "user_email", "account_email"]) || identity.email ||
        decodeEmail(idToken) || decodeEmail(accessToken);
      const accountId = pick(source, ["account_id", "accountId", "chatgpt_account_id"]) ||
        pick(object, ["account_id", "accountId", "chatgpt_account_id"]) ||
        identity.accountId || tokenAccountId(accessToken) || tokenAccountId(idToken);
      const key = [email.toLowerCase(), accountId, accessToken].join("\u0000");
      if (!email.includes("@") || seen.has(key)) continue;
      seen.add(key);
      records.push({
        email: email.toLowerCase(),
        accessToken,
        refreshToken,
        idToken,
        accountId,
        planType: pick(source, ["plan_type", "planType", "chatgpt_plan_type"]) ||
          pick(object, ["plan_type", "planType", "chatgpt_plan_type"]) ||
          identity.planType,
      });
    }
  }
  return records;
}

export function parseCodexAuthDocuments(documents) {
  if (!Array.isArray(documents) || documents.length < 1 || documents.length > MAX_DOCUMENTS)
    throw new Error("请提供 1 到 8 个 JSON 认证文件");
  const records = [];
  const errors = [];
  for (const [index, document] of documents.entries()) {
    const raw = String(document || "");
    if (!raw.trim() || Buffer.byteLength(raw, "utf8") > MAX_DOCUMENT_BYTES) {
      errors.push({ index, reason: "文件为空或超过 1 MiB" });
      continue;
    }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch {
      errors.push({ index, reason: "不是有效 JSON 文件" });
      continue;
    }
    const found = normalizeCodexAuthObjects(parsed);
    if (!found.length) errors.push({ index, reason: "没有发现带邮箱的 Codex 认证令牌" });
    records.push(...found);
  }
  const unique = [];
  const seen = new Set();
  for (const record of records) {
    const key = record.email + "\u0000" + (record.accountId || record.accessToken);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(record);
  }
  return { records: unique, errors };
}

export async function importCodexAuthDocuments({
  documents,
  poolWrite = upsertPool,
  verifyToken = verifyAccessToken,
  refreshOAuth = refreshCodexToken,
  proxy = "",
} = {}) {
  const parsed = parseCodexAuthDocuments(documents);
  const result = {
    files: documents.length,
    total: parsed.records.length,
    added: 0,
    refreshed: 0,
    failed: parsed.errors.map((error) => ({ ...error, status: "failed" })),
    results: [],
  };
  for (const item of parsed.records) {
    let accessToken = item.accessToken;
    let refreshToken = item.refreshToken;
    let idToken = item.idToken;
    let accountId = item.accountId;
    let refreshed = false;
    if (refreshToken) {
      try {
        const renewed = await refreshOAuth({ refreshToken, proxy });
        accessToken = renewed.accessToken || accessToken;
        refreshToken = renewed.refreshToken || refreshToken;
        idToken = renewed.idToken || idToken;
        accountId = accountId || tokenAccountId(idToken) || tokenAccountId(accessToken);
        refreshed = true;
      } catch {
        if (accessTokenState(accessToken).state !== "unexpired_unverified") {
          result.failed.push({ email: item.email, status: "failed", reason: "refresh-token-invalid" });
          continue;
        }
      }
    }
    const verified = await verifyToken(accessToken, { expectedEmail: item.email });
    if (!verified?.accepted) {
      result.failed.push({ email: item.email, status: "failed", reason: "codex-token-rejected" });
      continue;
    }
    const record = {
      email: item.email,
      password: "",
      totp: "",
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(idToken ? { idToken } : {}),
      ...(accountId ? { accountId } : {}),
      ...(item.planType ? { planType: item.planType } : {}),
      authType: "oauth",
      kind: "oauth",
      subscriptionClass: accountId ? "subscription" : "unknown",
      subscriptionEvidence: accountId ? "imported-codex-auth" : "imported-codex-token",
      codexAccessStatus: "verified",
    };
    await poolWrite(record);
    result.added++;
    if (refreshed) result.refreshed++;
    result.results.push({
      email: item.email,
      status: "added",
      refreshed,
      hasRefreshToken: Boolean(refreshToken),
      hasAccountId: Boolean(accountId),
    });
  }
  return result;
}
