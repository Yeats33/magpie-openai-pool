import assert from "node:assert/strict";
import { test } from "node:test";
import { ACCOUNT_CLASSES, classifyAccount } from "../lib/account-classification.mjs";
import { createInMemoryStatsStore, recordQuotaCheck, summarizePoolStats } from "../lib/pool-stats.mjs";
import { accountSlotTag } from "../lib/pool-connection.mjs";

const jwt = (claims) => [
  Buffer.from("{}").toString("base64url"),
  Buffer.from(JSON.stringify(claims)).toString("base64url"),
  "sig",
].join(".");

test("classification separates Codex subscription and web image accounts", () => {
  const codex = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_1" } });
  const web = jwt({ client_id: "app_2SKx67EdpoN0G6j64rFvigXD" });
  assert.equal(classifyAccount({ token: codex, codexVerified: true }).subscriptionClass, ACCOUNT_CLASSES.UNKNOWN);
  assert.equal(classifyAccount({ token: web, imageVerified: true }).subscriptionClass, ACCOUNT_CLASSES.UNKNOWN);
  assert.equal(classifyAccount({ token: web, imageVerified: true, planType: "plus" }).subscriptionClass, ACCOUNT_CLASSES.SUBSCRIPTION);
  assert.equal(classifyAccount({ token: "", imageVerified: false }).subscriptionClass, ACCOUNT_CLASSES.UNKNOWN);
});

test("Plus web image accounts remain distinct from free image accounts", async () => {
  const store = createInMemoryStatsStore();
  await recordQuotaCheck({
    email: "plus@example.com",
    quota: 120,
    planType: "plus",
  }, { statsStore: store });
  const web = jwt({ client_id: "app_2SKx67EdpoN0G6j64rFvigXD" });
  const summary = summarizePoolStats([{
    email: "plus@example.com",
    password: "p",
    totp: "",
    accessToken: web,
  }], store.state);
  assert.equal(summary.accounts[0].subscriptionClass, ACCOUNT_CLASSES.SUBSCRIPTION);
  assert.equal(summary.quotaStats.subscription, 1);
});

test("image quota is stored independently from unavailable text usage", async () => {
  const store = createInMemoryStatsStore();
  await recordQuotaCheck({
    email: "free@example.com",
    quota: 4, planType: "free",
    subscriptionClass: ACCOUNT_CLASSES.FREE_IMAGE,
    subscriptionEvidence: "chatgpt-web-image-verified",
    codexAccessStatus: "not-verified",
  }, { statsStore: store });
  const web = jwt({ client_id: "app_2SKx67EdpoN0G6j64rFvigXD" });
  const summary = summarizePoolStats([{
    email: "free@example.com",
    password: "",
    totp: "",
    accessToken: web,
  }], store.state, { resolveId: () => "free" });
  assert.equal(summary.accounts[0].imageQuota, 4);
  assert.equal(summary.accounts[0].subscriptionClass, ACCOUNT_CLASSES.FREE_IMAGE);
  assert.equal(summary.accounts[0].usageStatus, "unavailable");
  assert.equal(summary.accounts[0].codexAccessStatus, "not-verified");
  assert.equal(summary.accounts[0].slotTag, accountSlotTag("free@example.com"));
});
