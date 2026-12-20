import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCodexAuth,
  syncSubscriptionAccounts,
} from "../lib/codex-official-sync.mjs";
import { isPoolRecord } from "../lib/pool-connection.mjs";

const subscription = {
  email: "pro@example.com",
  password: "",
  totp: "",
  accessToken: "access.token.value",
  refreshToken: "refresh.token.value",
  idToken: "id.token.value",
  accountId: "acct_pro",
  subscriptionClass: "subscription",
  codexAccessStatus: "verified",
};

test("buildCodexAuth creates the native ChatGPT auth.json shape", () => {
  const auth = buildCodexAuth(subscription);
  assert.deepEqual(auth, {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: "id.token.value",
      access_token: "access.token.value",
      refresh_token: "refresh.token.value",
      account_id: "acct_pro",
    },
    last_refresh: auth.last_refresh,
  });
  assert.match(auth.last_refresh, /^\d{4}-\d\d-\d\dT/);
});

test("official sync skips free-image accounts and keeps them local", async () => {
  const free = {
    ...subscription,
    email: "image@example.com",
    subscriptionClass: "free-image",
  };
  let called = false;
  const result = await syncSubscriptionAccounts({
    poolRead: async () => [free],
    poolWrite: async () => { throw new Error("must not write"); },
    runImporter: async () => { called = true; return { ok: true }; },
    root: await mkdtemp(join(tmpdir(), "openai-pool-sync-")),
  });
  assert.equal(called, false);
  assert.equal(result.synced, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.results[0].reason, "free-image-or-unknown");
  assert.equal(isPoolRecord(free), true);
});

test("official sync treats Plus accounts as official candidates", async () => {
  const plus = {
    ...subscription,
    email: "plus@example.com",
    subscriptionClass: "plus-image",
  };
  let called = false;
  const writes = [];
  const result = await syncSubscriptionAccounts({
    poolRead: async () => [plus],
    poolWrite: async (record) => writes.push(record),
    runImporter: async () => { called = true; return { ok: true }; },
    root: await mkdtemp(join(tmpdir(), "openai-pool-sync-")),
  });
  assert.equal(called, true);
  assert.equal(result.candidates, 1);
  assert.equal(result.synced, 1);
  assert.equal(writes[0].codexAccessStatus, "official-synced");
});

test("Plus without Codex OAuth waits for official credentials", async () => {
  const plus = {
    ...subscription,
    email: "plus-no-oauth@example.com",
    subscriptionClass: "plus-image",
    refreshToken: "",
    idToken: "",
    accountId: "",
  };
  const result = await syncSubscriptionAccounts({
    poolRead: async () => [plus],
    poolWrite: async () => { throw new Error("must not write"); },
    runImporter: async () => { throw new Error("must not import"); },
    root: await mkdtemp(join(tmpdir(), "openai-pool-sync-")),
  });
  assert.equal(result.candidates, 1);
  assert.equal(result.plusImage, 1);
  assert.equal(result.results[0].reason, "plus-missing-codex-oauth");
});

test("official sync rejects incomplete OAuth and preserves the pool record", async () => {
  const incomplete = { ...subscription, refreshToken: "" };
  let called = false;
  const result = await syncSubscriptionAccounts({
    poolRead: async () => [incomplete],
    poolWrite: async () => { throw new Error("must not write"); },
    runImporter: async () => { called = true; return { ok: true }; },
    root: await mkdtemp(join(tmpdir(), "openai-pool-sync-")),
  });
  assert.equal(called, false);
  assert.equal(result.synced, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.results[0].reason, "missing-oauth-credentials");
});

test("failed official import leaves the encrypted-pool record and temp directory clean", async () => {
  const root = await mkdtemp(join(tmpdir(), "openai-pool-sync-"));
  const writes = [];
  const result = await syncSubscriptionAccounts({
    poolRead: async () => [subscription],
    poolWrite: async (record) => writes.push(record),
    runImporter: async (file) => {
      assert.match(file, /\.codex-import-[0-9a-f]+\.json$/);
      return { ok: false, error: "Magpie 官方 Codex 导入失败（EACCES）" };
    },
    root,
  });
  assert.equal(result.failed, 1);
  assert.equal(result.synced, 0);
  assert.equal(writes.length, 0);
  assert.deepEqual(await readdir(root), []);
  await rm(root, { recursive: true, force: true });
});

test("successful official import marks the record and removes its temp file", async () => {
  const root = await mkdtemp(join(tmpdir(), "openai-pool-sync-"));
  const writes = [];
  const result = await syncSubscriptionAccounts({
    poolRead: async () => [subscription],
    poolWrite: async (record) => writes.push(record),
    runImporter: async (file, options) => {
      assert.equal(options.accessOnly, false);
      assert.match(file, /\.codex-import-[0-9a-f]+\.json$/);
      return { ok: true };
    },
    root,
    now: () => "2026-12-20T12:00:00.000Z",
  });
  assert.equal(result.synced, 1);
  assert.equal(writes[0].codexAccessStatus, "official-synced");
  assert.equal(writes[0].subscriptionEvidence, "official-codex-import");
  assert.deepEqual(await readdir(root), []);
  await rm(root, { recursive: true, force: true });
});
