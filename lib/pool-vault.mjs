/**
 * Owner-local, encrypted token pool. The key stays in the owner's home
 * directory; it is NOT a hardware-backed OS keychain. A compromise of the
 * same OS user can read both files, so we never claim otherwise.
 *
 * The vault also retains owner-provided email/password/TOTP and the optional
 * mailbox URL so an account can remain usable by the local pool after an
 * official Codex import. The official provider receives a separate auth file.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";

const NAME = "pool.enc.json";
const ARCHIVE = "archive.enc.json";
const GRAVEYARD = "graveyard.enc.json";
const KEYFILE = "master.key";
const FORMAT = 1;
const MAX_RECORDS = 1000;

export function poolDir() {
  return resolve(
    process.env.MAGPIE_OPENAI_POOL_HOME ||
    process.env.MAGPIE_GPTFREE_HOME ||
    join(homedir(), ".magpie-openai-pool"),
  );
}

async function machineKey(root) {
  const file = join(root, KEYFILE);
  try {
    await writeFile(file, randomBytes(32), { mode: 0o600, flag: "wx" });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
  const key = await readFile(file);
  if (key.length !== 32) throw new Error("本地号池加密密钥无效；拒绝读取凭证");
  try { await chmod(file, 0o600); } catch {}
  return key;
}

async function readUnlocked(root, key, name = NAME) {
  let file;
  try { file = await readFile(join(root, name), "utf8"); }
  catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  let blob;
  try { blob = JSON.parse(file); }
  catch { throw new Error("本地号池数据文件无法解析"); }
  if (blob?.version !== FORMAT || typeof blob?.iv !== "string" ||
      typeof blob?.tag !== "string" || typeof blob?.data !== "string")
    throw new Error("本地号池数据文件格式无效");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "base64"));
    decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(blob.data, "base64")), decipher.final(),
    ]);
    const records = JSON.parse(plaintext.toString("utf8"));
    if (!Array.isArray(records) || records.length > MAX_RECORDS)
      throw new Error("invalid size");
    return records;
  } catch {
    throw new Error("本地号池解密失败；检查当前系统用户/密钥及文件完整性");
  }
}

async function storeUnlocked(root, key, rows, name = NAME) {
  if (rows.length > MAX_RECORDS) throw new Error("号池账号数量超过 1000");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([
    cipher.update(JSON.stringify(rows), "utf8"), cipher.final(),
  ]);
  const blob = JSON.stringify({
    version: FORMAT, iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"), data: ct.toString("base64"),
  });
  const tmp = join(root, "." + name + "-" + randomBytes(8).toString("hex") + ".tmp");
  try {
    await writeFile(tmp, blob, { mode: 0o600, flag: "wx" });
    await rename(tmp, join(root, name));
    try { await chmod(join(root, name), 0o600); } catch {}
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

// The lock is advisory for this process; importing in more than one CLI
// simultaneously is not supported, and the README warns against it.
let pending = Promise.resolve();
async function exclusive(work) {
  const run = pending.then(work, work);
  pending = run.catch(() => {});
  return run;
}

export async function listPool({ root = poolDir() } = {}) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const key = await machineKey(root);
  const retired = new Set((await readUnlocked(root, key, GRAVEYARD)).map(row => row.user.split(" · ")[0]));
  return (await readUnlocked(root, key)).filter(row => !retired.has(row.email));
}

export async function listRetired({ root = poolDir() } = {}) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  return readUnlocked(root, await machineKey(root), GRAVEYARD);
}

export async function saveRetiredUsage(updates, { root = poolDir() } = {}) {
  return exclusive(async () => {
    const key = await machineKey(root);
    const rows = await readUnlocked(root, key, GRAVEYARD);
    let changed = false;
    for (const row of rows) {
      const next = updates.get(row.id);
      if (!next || row.usage?.calls > next.calls || row.usage?.total > next.total) continue;
      if (JSON.stringify(row.usage) === JSON.stringify(next)) continue;
      row.usage = next;
      row.usageAt = new Date().toISOString();
      changed = true;
    }
    if (changed) await storeUnlocked(root, key, rows, GRAVEYARD);
    return rows;
  });
}

export async function updateRetired({ user, plan, restoreId, usage }, { root = poolDir() } = {}) {
  return exclusive(async () => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const key = await machineKey(root);
    const rows = await readUnlocked(root, key, GRAVEYARD);
    if (restoreId) {
      const index = rows.findIndex(row => row.id === restoreId);
      if (index < 0) throw new Error("墓场记录已变化，请重新读取");
      rows.splice(index, 1);
    } else {
      if (!user || rows.some(row => row.user === user)) throw new Error("墓场记录已变化，请重新读取");
      const at = new Date().toISOString();
      rows.unshift({ id: randomBytes(16).toString("hex"), user, plan, at, usage, usageAt: usage && at });
    }
    await storeUnlocked(root, key, rows, GRAVEYARD);
    return { saved: true };
  });
}

export async function listArchive({ root = poolDir() } = {}) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  return readUnlocked(root, await machineKey(root), ARCHIVE);
}

export async function archivePoolAccounts(emails, { root = poolDir() } = {}) {
  return exclusive(async () => {
    const targets = new Set(emails);
    if (!targets.size || targets.size !== emails.length) throw new Error("归档账号列表无效");
    const key = await machineKey(root);
    const rows = await readUnlocked(root, key);
    const records = rows.filter(row => targets.has(row.email))
      .map(({ email, password, totp, mailUrl }) => ({ email, password, totp, mailUrl }));
    if (new Set(records.map(row => row.email)).size !== targets.size ||
        records.length !== targets.size ||
        records.some(row => Object.values(row).some(value => typeof value !== "string" || !value.trim())))
      throw new Error("账号缺失、重复或四要素不全，未归档");
    const archive = await readUnlocked(root, key, ARCHIVE);
    for (const record of records) {
      const prior = archive.find(row => row.email === record.email);
      if (!prior) archive.push(record);
      else if (JSON.stringify(prior) !== JSON.stringify(record)) throw new Error("已有归档内容不一致");
    }
    await storeUnlocked(root, key, archive, ARCHIVE);
    if (JSON.stringify(await readUnlocked(root, key, ARCHIVE)) !== JSON.stringify(archive))
      throw new Error("归档校验失败，保留原记录");
    const active = rows.filter(row => !targets.has(row.email));
    await storeUnlocked(root, key, active);
    return { archived: records.length, active: active.length };
  });
}

export async function upsertPool(record, { root = poolDir() } = {}) {
  return exclusive(async () => {
    if (!record || typeof record.email !== "string" ||
        typeof record.password !== "string" || typeof record.totp !== "string" ||
        typeof record.accessToken !== "string" || !record.accessToken)
      throw new Error("号池记录缺少账号凭证");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const key = await machineKey(root);
    const rows = await readUnlocked(root, key);
    const email = record.email.trim().toLowerCase();
    if ((await readUnlocked(root, key, GRAVEYARD)).some(row => row.user.split(" · ")[0] === email))
      throw new Error("账号已标记失效，禁止入池");
    if ((await readUnlocked(root, key, ARCHIVE)).some(row => row.email === email))
      throw new Error("此账号仅保留本地资料，已禁止重新入池");
    const existing = rows.find((r) => r.email === email) || {};
    const nonEmpty = (value, fallback = "") =>
      typeof value === "string" && value ? value : fallback;
    const item = {
      email,
      password: nonEmpty(record.password, existing.password),
      totp: nonEmpty(record.totp, existing.totp),
      accessToken: record.accessToken,
      ...(nonEmpty(record.refreshToken, existing.refreshToken)
        ? { refreshToken: nonEmpty(record.refreshToken, existing.refreshToken) } : {}),
      ...(nonEmpty(record.idToken, existing.idToken)
        ? { idToken: nonEmpty(record.idToken, existing.idToken) } : {}),
      ...(nonEmpty(record.mailUrl, existing.mailUrl)
        ? { mailUrl: nonEmpty(record.mailUrl, existing.mailUrl) } : {}),
      ...(nonEmpty(record.authType, existing.authType)
        ? { authType: nonEmpty(record.authType, existing.authType) } : {}),
      ...(nonEmpty(record.accountId, existing.accountId)
        ? { accountId: nonEmpty(record.accountId, existing.accountId) } : {}),
      ...(nonEmpty(record.planType, existing.planType)
        ? { planType: nonEmpty(record.planType, existing.planType) } : {}),
      ...(nonEmpty(record.subscriptionClass, existing.subscriptionClass)
        ? { subscriptionClass: nonEmpty(record.subscriptionClass, existing.subscriptionClass) } : {}),
      ...(nonEmpty(record.subscriptionEvidence, existing.subscriptionEvidence)
        ? { subscriptionEvidence: nonEmpty(record.subscriptionEvidence, existing.subscriptionEvidence) } : {}),
      ...(nonEmpty(record.codexAccessStatus, existing.codexAccessStatus)
        ? { codexAccessStatus: nonEmpty(record.codexAccessStatus, existing.codexAccessStatus) } : {}),
      updatedAt: new Date().toISOString(),
    };
    const i = rows.findIndex((r) => r.email === email);
    if (i < 0) rows.push(item);
    else rows[i] = item;
    await storeUnlocked(root, key, rows);
    return { updated: i >= 0, total: rows.length };
  });
}

export async function pauseNonFree(account, planType, { root = poolDir() } = {}) {
  return exclusive(async () => {
    const key = await machineKey(root);
    const rows = await readUnlocked(root, key);
    const row = rows.find(item => item.email === account.email && item.accessToken === account.accessToken);
    if (!row || row.subscriptionClass !== "free-image" || !planType || planType === "free") return;
    row.planType = planType;
    row.subscriptionClass = "unknown";
    row.subscriptionEvidence = "non-free-plan";
    await storeUnlocked(root, key, rows);
  });
}

export async function removePool(email, { root = poolDir() } = {}) {
  return exclusive(async () => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const key = await machineKey(root), rows = await readUnlocked(root, key);
    const kept = rows.filter((r) => r.email !== String(email).trim().toLowerCase());
    if (kept.length !== rows.length) await storeUnlocked(root, key, kept);
    return { removed: rows.length - kept.length, total: kept.length };
  });
}
