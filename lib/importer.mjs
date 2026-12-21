import { readFile } from "node:fs/promises";
import { parseAccounts, safeAccountName, validateProxyUrl } from "./credentials.mjs";
import { loginHTTPAccount } from "./dsh-http-auth.mjs";
import { probeAccountImageQuota, verifyAccessToken } from "./codex-pool.mjs";
import { accountSlotTag, formatAccountSlotLabel } from "./pool-connection.mjs";
import { defaultStatsFile, recordQuotaCheck } from "./pool-stats.mjs";
import { listArchive, listRetired, upsertPool } from "./pool-vault.mjs";
import { extractIdentityFromTokens } from "./web-oauth.mjs";

/**
 * DSH-style HTTP authentication with a separate Magpie token pool.
 * No Codex CLI command, no browser launch, no DSH service dependency.
 */
export async function runBatch({
  file, consent = false, dryRun = false, proxy = "", skipInvalid = false,
  mode = "pool", onProgress = () => {}, signal,
  read = readFile, login = loginHTTPAccount,
  verifyToken = verifyAccessToken, savePool = upsertPool,
  checkQuota = probeAccountImageQuota, statsFile, statsStore, archiveRead = listArchive, retiredRead = listRetired,
} = {}) {
  if (!file || typeof file !== "string") throw new Error("请指定 TXT 文件的完整路径");
  if (mode !== "pool") throw new Error("已移除 Codex CLI 原生导入，请使用 OpenAI账号池");
  const raw = await read(file, "utf8");
  const parsed = parseAccounts(raw);
  if (dryRun) {
    return {
      total: parsed.accounts.length, duplicates: parsed.duplicates,
      invalid: parsed.errors, added: 0, failed: [], mode,
      ready: parsed.accounts.map((a) => ({
        line: a.line, email: safeAccountName(a.email),
        has2FA: !!a.totp, kind: a.kind,
        tokenState: a.kind === "access_token" ? a.tokenState : undefined,
      })),
    };
  }
  if (!consent) throw new Error("导入真实账号前必须确认账号的使用授权");
  if (!parsed.accounts.length) throw new Error("TXT 中没有有效账号");
  if (parsed.errors.length && !skipInvalid) throw new Error("账号列表存在格式错误，请先检查导入预览");
  const proxyCheck = validateProxyUrl(proxy);
  if (proxyCheck.error) throw new Error(proxyCheck.error);
  const safeProxy = proxyCheck.proxy;
  const archived = new Set((await archiveRead()).map(row => row.email.trim().toLowerCase()));
  const retired = new Set((await retiredRead()).map(row => row.user.split(" · ")[0]));
  const quotaTarget = (statsFile !== undefined || statsStore !== undefined)
    ? {
        ...(statsFile !== undefined ? { statsFile } : {}),
        ...(statsStore !== undefined ? { statsStore } : {}),
      }
    : (savePool === upsertPool ? { statsFile: defaultStatsFile() } : { statsFile: null });
  async function admit(record) {
    const identity = extractIdentityFromTokens(record);
    if (identity.email && identity.email !== record.email.toLowerCase()) throw new Error("账号身份不匹配");
    if (identity.planType && identity.planType !== "free") throw new Error("仅接收 Free 账号，请在官方 Provider 手动管理订阅");
    const quota = await checkQuota(record, {
      proxy: safeProxy, signal, statsFile: null, reauthenticate: null,
    });
    if (quota?.ok !== true || !quota.planType) throw new Error("无法确认 Free 套餐，未入池");
    if (String(quota.planType).trim().toLowerCase() !== "free")
      throw new Error("仅接收 Free 账号，请在官方 Provider 手动管理订阅");
    if (signal?.aborted) throw new Error("批量导入已取消");
    const evidence = {
      planType: "free", subscriptionClass: "free-image",
      subscriptionEvidence: "chatgpt-web-image-verified", codexAccessStatus: "not-verified",
    };
    await savePool({ ...record, ...evidence });
    await recordQuotaCheck({
      email: record.email, quota: quota.imageQuota, restoreAt: quota.restoreAt,
      hasImageLimit: quota.hasImageLimit, ...evidence,
    }, quotaTarget).catch(() => {});
  }
  const result = {
    total: parsed.accounts.length, added: 0, reused: 0,
    mode, failed: [], duplicates: parsed.duplicates,
    invalid: skipInvalid ? parsed.errors.slice(0, 100).map(({ line, reason }) => ({ line, reason })) : [],
    formats: { standard: 0, mail_link: 0, access_token: 0 },
    tokenNeedsOAuth: 0,
  };
  for (const account of parsed.accounts) {
    if (signal?.aborted) throw new Error("批量导入已取消");
    result.formats[account.kind]++;
    const safe = { email: safeAccountName(account.email), line: account.line };
    const slotMeta = { slotTag: accountSlotTag(account.email), accountLabel: formatAccountSlotLabel(account.email) };
    if (account.kind === "mail_link") {
      // Additional mailbox URL is format metadata, not fetched by the importer.
      onProgress({ state: "mail_link_ignored", ...safe });
    }
    try {
      if (retired.has(account.email.trim().toLowerCase())) throw new Error("已标记失效，跳过登录和导入");
      if (archived.has(account.email.trim().toLowerCase())) throw new Error("已归档，跳过登录和导入");
      const supplied = extractIdentityFromTokens(account);
      if (supplied.email && supplied.email !== account.email.toLowerCase()) throw new Error("账号身份不匹配");
      if (supplied.planType && supplied.planType !== "free") throw new Error("仅接收 Free 账号，请在官方 Provider 手动管理订阅");
      if (account.kind === "access_token") {
        if (account.tokenState === "unexpired_unverified") {
          const probe = await verifyToken(account.accessToken, { expectedEmail: account.email, signal });
          if (probe.accepted) {
            const savedRecord = {
              email: account.email, password: account.password,
              totp: account.totp, accessToken: account.accessToken,
              ...(account.mailUrl ? { mailUrl: account.mailUrl } : {}),
              ...(account.refreshToken ? { refreshToken: account.refreshToken } : {}),
            };
            await admit(savedRecord);
            result.added++;
            result.reused++;
            onProgress({ state: "token_reused", ...safe, ...slotMeta });
            continue;
          }
        }
        result.tokenNeedsOAuth++;
        onProgress({
          state: account.tokenState === "expired" ? "token_expired" : "token_needs_oauth",
          ...safe,
        });
      }
      onProgress({ state: "authorizing", ...safe });
      // DSH Platform HTTP OAuth login, not Codex CLI PKCE or Playwright.
      const { tokens } = await login(account, { signal, proxy: safeProxy });
      const probe = await verifyToken(tokens.access, { expectedEmail: account.email, signal });
      if (!probe.accepted) throw new Error("DSH HTTP 登录成功，但 Platform Token 未通过 Magpie 模型访问验证");
      const refreshToken = String(tokens.refresh || "").trim();
      const idToken = String(tokens.id || "").trim();
      const identity = extractIdentityFromTokens({
        accessToken: tokens.access,
        idToken,
      });
      const savedRecord = {
        email: account.email, password: account.password,
        totp: account.totp, accessToken: tokens.access,
        ...(account.mailUrl ? { mailUrl: account.mailUrl } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        ...(idToken ? { idToken } : {}),
        ...(identity.accountId ? { accountId: identity.accountId } : {}),
      };
      await admit(savedRecord);
      result.added++;
      onProgress({ state: "added", ...safe, ...slotMeta });
    } catch (err) {
      if (signal?.aborted) throw new Error("批量导入已取消");
      // Do not relay arbitrary upstream exceptions that may contain auth data.
      const message = String(err?.message || "");
      const known = /^(已标记失效，跳过登录和导入|已归档，跳过登录和导入|账号身份不匹配|仅接收 Free 账号，请在官方 Provider 手动管理订阅|无法确认 Free 套餐，未入池|DSH HTTP 登录成功，但 Platform Token 未通过 Magpie 模型访问验证)$/.test(message);
      const reason = known ? message.slice(0, 180) :
        "后台 HTTP 授权失败；请检查账号、TOTP、网络或代理。不会自动打开登录网页";
      result.failed.push({ line: account.line, email: safeAccountName(account.email), reason });
      onProgress({ state: "failed", ...safe, reason });
    }
  }
  return result;
}
