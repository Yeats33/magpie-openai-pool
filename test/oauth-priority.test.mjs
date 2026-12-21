import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGuiService } from "../lib/gui-service.mjs";
import { renewAccount, rotateAccountsForTest } from "../lib/codex-pool.mjs";
import { createInMemoryStatsStore } from "../lib/pool-stats.mjs";
import {
  createDefaultSettings,
  normalizeSettings,
  readSettings,
  togglePrioritySlot,
} from "../lib/pool-settings.mjs";
import { POOL_MARKER, POOL_PROVIDER, accountSlotTag } from "../lib/pool-connection.mjs";

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

async function openGui(options = {}) {
  const service = createGuiService({ port: 0, startSweep: null, sessionFile: false, ...options });
  const address = await service.listen();
  const base = "http://127.0.0.1:" + address.port + "/";
  const html = await (await fetch(base + "ui")).text();
  const token = html.match(/meta name="gptfree-session" content="([0-9a-f]{64})"/)?.[1];
  assert.ok(token, "GUI page capability issued");
  const api = async (route, body) => {
    const headers = { Origin: "null", "X-GPTFree-Session": token };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(base + "api/" + route, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  return { service, api, close: () => service.close() };
}

test("renewAccount refreshes OAuth accounts using refreshToken without requiring password", async () => {
  const newAccess = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 7200, email: "oauth@example.com" });
  const saved = [];
  let httpLoginCalled = 0;
  const updated = await renewAccount(
    { planType: "free", subscriptionClass: "free-image", email: "oauth@example.com", password: "", totp: "", accessToken: "old", refreshToken: "rt_old", authType: "oauth" },
    {
      authenticate: async () => { httpLoginCalled++; throw new Error("should not call password login"); },
      refreshOAuth: async ({ refreshToken }) => {
        assert.equal(refreshToken, "rt_old");
        return { accessToken: newAccess, refreshToken: "rt_rotated", idToken: "id_new" };
      },
      verify: async (tok) => ({ accepted: tok === newAccess }),
      save: async (rec) => { saved.push(rec); },
    },
  );
  assert.equal(httpLoginCalled, 0);
  assert.equal(updated.accessToken, newAccess);
  assert.equal(updated.refreshToken, "rt_rotated");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].refreshToken, "rt_rotated");
});

test("prioritySlots schedules priority pool accounts ahead of normal accounts across strategies", () => {
  const accounts = [
    { planType: "free", subscriptionClass: "free-image", email: "norm1@example.com" },
    { planType: "free", subscriptionClass: "free-image", email: "prio1@example.com" },
    { planType: "free", subscriptionClass: "free-image", email: "norm2@example.com" },
    { planType: "free", subscriptionClass: "free-image", email: "prio2@example.com" },
  ];
  const prio1Tag = accountSlotTag("prio1@example.com");
  const prio2Tag = accountSlotTag("prio2@example.com");
  const stats = {
    accounts: {
      [accountSlotTag("norm1@example.com")]: { imageQuota: 50, limitedUntil: null },
      [prio1Tag]: { imageQuota: 3, limitedUntil: null },
      [accountSlotTag("norm2@example.com")]: { imageQuota: 40, limitedUntil: null },
      [prio2Tag]: { imageQuota: 10, limitedUntil: null },
    },
  };

  // quotaFirst: priority pool (prio2=10, prio1=3) leads ahead of normal pool (norm1=50, norm2=40)
  const quotaOrdered = rotateAccountsForTest(accounts, stats, {
    strategy: "quotaFirst",
    skipRateLimited: true,
    prioritySlots: [prio1Tag, prio2Tag],
  });
  assert.deepEqual(
    quotaOrdered.map((a) => a.email),
    ["prio2@example.com", "prio1@example.com", "norm1@example.com", "norm2@example.com"],
  );

  // roundRobin: priority pool rotates among itself first, normal accounts follow
  const rr1 = rotateAccountsForTest(accounts, stats, {
    strategy: "roundRobin",
    skipRateLimited: true,
    prioritySlots: [prio1Tag, prio2Tag],
  });
  const rr2 = rotateAccountsForTest(accounts, stats, {
    strategy: "roundRobin",
    skipRateLimited: true,
    prioritySlots: [prio1Tag, prio2Tag],
  });
  assert.ok(["prio1@example.com", "prio2@example.com"].includes(rr1[0].email));
  assert.ok(["prio1@example.com", "prio2@example.com"].includes(rr1[1].email));
  assert.notEqual(rr1[0].email, rr2[0].email, "priority pool rotates internally under roundRobin");

  // Rate-limited priority account falls behind available normal accounts
  const future = new Date(Date.now() + 3600_000).toISOString();
  const limitedStats = {
    accounts: {
      ...stats.accounts,
      [prio1Tag]: { imageQuota: 0, limitedUntil: future },
    },
  };
  const withLimited = rotateAccountsForTest(accounts, limitedStats, {
    strategy: "preferred",
    skipRateLimited: true,
    prioritySlots: [prio1Tag, prio2Tag],
  });
  assert.equal(withLimited[0].email, "prio2@example.com");
  assert.equal(withLimited[withLimited.length - 1].email, "prio1@example.com");
});

test("GUI priority toggle and OAuth endpoints persist state cleanly without secrets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gptfree-prio-oauth-"));
  const settingsFile = join(dir, "pool-settings.json");
  const pool = [
    { planType: "free", subscriptionClass: "free-image", email: "first@example.com", password: "p", totp: "t", accessToken: makeFakeJwt({ exp: 9999999999 }) },
    { planType: "free", subscriptionClass: "free-image", email: "second@example.com", password: "p", totp: "t", accessToken: makeFakeJwt({ exp: 9999999999 }) },
  ];
  let cacheInvalidated = 0;
  const harness = await openGui({
    poolRead: async () => pool.slice(),
    poolWrite: async (rec) => { pool.push(rec); },
    poolRemove: async (email) => {
      const i = pool.findIndex((x) => x.email === email);
      if (i >= 0) pool.splice(i, 1);
    },
    statsStore: createInMemoryStatsStore(),
    settingsFile,
    eventsFile: false,
    invalidateRotationCache: () => { cacheInvalidated++; },
  });

  try {
    // 1. Toggle priority on the second account
    const list1 = await harness.api("accounts");
    assert.equal(list1.status, 200);
    assert.equal(list1.data.priorityCount, 0);
    const secondId = list1.data.accounts[1].id;

    const prioOn = await harness.api("priority", { id: secondId, priority: true });
    assert.equal(prioOn.status, 200);
    assert.equal(prioOn.data.priority, true);
    assert.equal(prioOn.data.priorityCount, 1);
    assert.equal(cacheInvalidated, 1);

    const list2 = await harness.api("accounts");
    assert.equal(list2.data.priorityCount, 1);
    // Priority account automatically sorts to the front of the list
    assert.equal(list2.data.accounts[0].id, secondId);
    assert.equal(list2.data.accounts[0].priority, true);
    assert.equal(list2.data.accounts[1].priority, false);

    const savedRaw = await readFile(settingsFile, "utf8");
    assert.ok(!savedRaw.includes("@"), "settings must only store slot hashes");
    assert.ok(savedRaw.includes(accountSlotTag("second@example.com")));

    // 2. Removing the priority account prunes its slot tag from settings
    const rem = await harness.api("remove", { id: secondId });
    assert.equal(rem.status, 200);
    const afterRemove = await readSettings({ file: settingsFile });
    assert.deepEqual(afterRemove.rotation.prioritySlots, []);

    for (const route of ["oauth/start", "oauth/open", "oauth/callback"]) {
      assert.equal((await harness.api(route, {})).status, 410);
    }
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("togglePrioritySlot validates slot tags cleanly", () => {
  const s0 = createDefaultSettings();
  const tag = accountSlotTag("demo@example.com");
  const s1 = togglePrioritySlot(s0, tag, true);
  assert.deepEqual(s1.rotation.prioritySlots, [tag]);
  const s2 = togglePrioritySlot(s1, "not-a-slot", true);
  assert.deepEqual(s2.rotation.prioritySlots, [tag]);
  const s3 = togglePrioritySlot(s2, tag, false);
  assert.deepEqual(s3.rotation.prioritySlots, []);
  const norm = normalizeSettings({ rotation: { prioritySlots: [tag, tag, "bad@email.com"] } });
  assert.deepEqual(norm.rotation.prioritySlots, [tag]);
});
