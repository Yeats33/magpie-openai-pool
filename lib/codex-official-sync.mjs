import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { listPool, poolDir, upsertPool } from "./pool-vault.mjs";
import { ACCOUNT_CLASSES } from "./account-classification.mjs";
import { tokenAccountId } from "./account-classification.mjs";

const execFileAsync = promisify(execFile);

function safeEmail(email) {
  const value = String(email || "").trim().toLowerCase();
  const at = value.indexOf("@");
  if (at <= 1) return "账号";
  return value[0] + "***" + value.slice(at - 1);
}

function accountIdFor(record) {
  return String(
    record?.accountId ||
    tokenAccountId(record?.idToken) ||
    tokenAccountId(record?.accessToken) ||
    "",
  ).trim();
}

export function isOfficialCodexCandidate(record) {
  return record?.subscriptionClass === ACCOUNT_CLASSES.SUBSCRIPTION;
}

export function buildCodexAuth(record) {
  const accessToken = String(record?.accessToken || "").trim();
  const refreshToken = String(record?.refreshToken || "").trim();
  const idToken = String(record?.idToken || "").trim();
  const accountId = accountIdFor(record);
  if (!accessToken || !refreshToken || !idToken || !accountId)
    return null;
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: idToken,
      access_token: accessToken,
      refresh_token: refreshToken,
      account_id: accountId,
    },
    last_refresh: new Date().toISOString(),
  };
}

function importError(error) {
  const code = error?.code ? `（${String(error.code).slice(0, 32)}）` : "";
  return `Magpie 官方 Codex 导入失败${code}`;
}

async function defaultRunImporter(file, { accessOnly = false, cli = "magpie" } = {}) {
  const args = ["accounts", "import", "codex", file, "--yes"];
  if (accessOnly) args.push("--access-only");
  try {
    await execFileAsync(cli, args, {
      cwd: homedir(),
      env: process.env,
      timeout: 120_000,
      maxBuffer: 128 * 1024,
      windowsHide: true,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: importError(error) };
  }
}

export async function syncSubscriptionAccounts({
  poolRead = listPool,
  poolWrite = upsertPool,
  runImporter = defaultRunImporter,
  root = poolDir(),
  accessOnly = false,
  cli = process.env.MAGPIE_CLI || "magpie",
  now = () => new Date().toISOString(),
} = {}) {
  const rows = await poolRead();
  const result = {
    total: rows.length,
    candidates: 0,
    synced: 0,
    skipped: 0,
    failed: 0,
    results: [],
  };
  const candidates = rows.filter(isOfficialCodexCandidate);
  result.candidates = candidates.length;

  for (const record of rows) {
    const email = safeEmail(record?.email);
    if (!isOfficialCodexCandidate(record)) {
      result.skipped++;
      result.results.push({ email, status: "skipped", reason: "free-image-or-unknown" });
      continue;
    }
    if (record.codexAccessStatus === "official-synced") {
      result.skipped++;
      result.results.push({ email, status: "already-synced", reason: "official-codex" });
      continue;
    }
    const auth = buildCodexAuth(record);
    if (!auth) {
      result.skipped++;
      result.results.push({
        email,
        status: "skipped",
        reason: "missing-oauth-credentials",
      });
      continue;
    }

    await mkdir(root, { recursive: true, mode: 0o700 });
    const file = join(root, `.codex-import-${randomBytes(12).toString("hex")}.json`);
    try {
      await writeFile(file, JSON.stringify(auth), { mode: 0o600, flag: "wx" });
      const imported = await runImporter(file, { accessOnly, cli });
      if (!imported?.ok) {
        result.failed++;
        result.results.push({
          email,
          status: "failed",
          reason: imported?.error || "official-codex-import-failed",
        });
        continue;
      }
      await poolWrite({
        ...record,
        accountId: accountIdFor(record),
        codexAccessStatus: "official-synced",
        subscriptionEvidence: "official-codex-import",
        updatedAt: now(),
      });
      result.synced++;
      result.results.push({
        email,
        status: "synced",
        provider: "codex",
        accessOnly: Boolean(accessOnly),
      });
    } catch {
      result.failed++;
      result.results.push({
        email,
        status: "failed",
        reason: "official-codex-import-failed",
      });
    } finally {
      await rm(file, { force: true }).catch(() => {});
    }
  }
  return result;
}
