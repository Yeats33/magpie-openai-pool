import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upsertPool, listPool, removePool, archivePoolAccounts, listArchive } from "../lib/pool-vault.mjs";
import {
  verifyAccessToken, poolFetch, prepareCodexBody, CODEX_BASE,
  renewAccount, discoverPoolModels, refreshPoolAccount,
} from "../lib/codex-pool.mjs";
import { accountSlotTag, buildSlotAuthBody } from "../lib/pool-connection.mjs";
import { runBatch as runImport } from "../lib/importer.mjs";
import { GPTFreePoolPlugin } from "../index.mjs";

const runBatch = options => runImport({
  archiveRead: async () => [],
  checkQuota: async () => ({ ok: true, planType: "free" }),
  ...options,
});
const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
function jwt(delta, email = "a@example.com") {
  return [
    Buffer.from('{"alg":"RS256","typ":"JWT"}').toString("base64url"),
    Buffer.from(JSON.stringify({
      exp: Math.floor(Date.now() / 1000) + delta, email,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct123" },
    })).toString("base64url"),
    "signature",
  ].join(".");
}

function okModels() {
  return new Response(JSON.stringify({
    models: [
      { slug: "gpt-6", display_name: "GPT 6", visibility: "list", context_window: 123456 },
      { slug: "not-listed", visibility: "hide" },
    ],
  }), { status: 200, headers: { "content-type": "application/json" } });
}

test("archive retains only four encrypted fields and prevents stale writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "archive-test-"));
  try {
    const fields = { email: "one@example.test", password: "example-secret", totp: seed, mailUrl: "https://example.test/mail" };
    const record = { ...fields, accessToken: "sample", refreshToken: "sample", idToken: "sample" };
    await upsertPool(record, { root });
    const second = "two@example.test";
    await upsertPool({ ...record, email: second, mailUrl: "" }, { root });
    await assert.rejects(archivePoolAccounts([fields.email, second], { root }));
    assert.equal((await listPool({ root })).length, 2);
    assert.deepEqual(await listArchive({ root }), []);
    assert.deepEqual(await archivePoolAccounts([fields.email], { root }), { archived: 1, active: 1 });
    assert.deepEqual(await listArchive({ root }), [fields]);
    assert.deepEqual((await listPool({ root })).map(row => row.email), [second]);
    assert(!(await readFile(join(root, "archive.enc.json"), "utf8")).includes(fields.password));
    await assert.rejects(upsertPool(record, { root }), /禁止重新入池/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("vault keeps sensitive fields encrypted, updates and removes records", async () => {
  const root = await mkdtemp(join(tmpdir(), "gptfree-test-"));
  try {
    const record = { email: "a@example.com", password: "super-secret-password",
      totp: seed, mailUrl: "https://mail.example.test/inbox", accessToken: jwt(3600),
      subscriptionClass: "subscription" };
    await upsertPool(record, { root });
    const rows = await listPool({ root });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].password, "super-secret-password");
    assert.equal(rows[0].totp, seed);
    assert.equal(rows[0].mailUrl, "https://mail.example.test/inbox");
    const encrypted = await readFile(join(root, "pool.enc.json"), "utf8");
    assert.equal(encrypted.includes("super-secret-password"), false);
    assert.equal(encrypted.includes(seed), false);
    assert.equal(encrypted.includes(rows[0].accessToken), false);
    await upsertPool({ ...record, password: "second-secret" }, { root });
    assert.equal((await listPool({ root })).length, 1);
    assert.equal((await listPool({ root }))[0].password, "second-secret");
    await upsertPool({
      email: "a@example.com",
      password: "",
      totp: "",
      accessToken: jwt(3600), subscriptionClass: "subscription",
      refreshToken: "refresh",
      idToken: "id",
      authType: "oauth",
    }, { root });
    const merged = (await listPool({ root }))[0];
    assert.equal(merged.password, "second-secret");
    assert.equal(merged.totp, seed);
    assert.equal(merged.mailUrl, "https://mail.example.test/inbox");
    assert.equal(merged.refreshToken, "refresh");
    assert.equal((await removePool("a@example.com", { root })).removed, 1);
    assert.equal((await listPool({ root })).length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("unexpired JWT is only admitted after real Codex model probe", async () => {
  let requested = "";
  const token = jwt(3600);
  const success = await verifyAccessToken(token, {
    expectedEmail: "a@example.com",
    fetcher: async (url, opts) => {
      requested = url;
      assert.equal(opts.headers.get("authorization"), "Bearer " + token);
      assert.equal(opts.headers.get("chatgpt-account-id"), "acct123");
      assert.equal(opts.redirect, "error");
      return okModels();
    },
  });
  assert(success.accepted);
  assert(requested.endsWith("/models?client_version=0.164.0"));
  assert.deepEqual(Object.keys(success.models), ["gpt-6"]);
  assert.equal(success.models["gpt-6"].limit.context, 123456);
  assert.equal((await verifyAccessToken(jwt(-100), { fetcher: () => {
    throw new Error("Should not contact server for expired token");
  } })).accepted, false);
  assert.equal((await verifyAccessToken(token, { expectedEmail: "someone-else@example.com",
    fetcher: () => { throw new Error("should not contact server"); } })).reason, "identity_mismatch");
  assert.equal((await verifyAccessToken(token, { fetcher: async () =>
    new Response("{}", { status: 401 }) })).accepted, false);
});

test("pool mode reuses live token without browser, falls back on rejected/expired", async () => {
  const reusable = jwt(3600, "a@example.com");
  const expired = jwt(-3600, "b@example.com");
  const content = [
    `a@example.com----p1----${seed}----${reusable}`,
    `b@example.com----p2----${seed}----${expired}`,
  ].join("\n");
  const saved = [], states = [];
  let logins = 0;
  const r = await runBatch({
    file: "virtual.txt", consent: true, mode: "pool",
    read: async () => content,
    verifyToken: async (token) => ({ accepted: token === reusable || token === "fresh-after-login" }),
    login: async () => { logins++; return { tokens: { access: "fresh-after-login", id: "id", refresh: "refresh" } }; },
    savePool: async (item) => { saved.push(item); },
    onProgress: (event) => { states.push(event); },
  });
  assert.equal(r.mode, "pool");
  assert.equal(r.reused, 1);
  assert.equal(r.added, 2);
  assert.equal(r.tokenNeedsOAuth, 1);
  assert.equal(logins, 1);
  assert.equal(saved.length, 2);
  assert.equal(saved[0].accessToken, reusable);
  assert.equal(saved[1].accessToken, "fresh-after-login");
  assert(states.some((event) => event.state === "token_reused"));
  const log = JSON.stringify(states);
  assert(!log.includes(reusable) && !log.includes(expired) && !log.includes(seed) && !log.includes("p1"));
});

test("removed native Codex CLI import mode is rejected", async () => {
  await assert.rejects(runBatch({
    file: "virtual.txt", consent: true, mode: "native",
    read: async () => `a@example.com----pw----${seed}`,
  }), /Codex CLI/);
});

test("Responses payload is adapted for Codex backend and preserves tool input", () => {
  const raw = { model: "gpt-6", input: [{ type: "message", role: "system", id: "some-id",
    content: [{ type: "input_text", text: "hello" }] }],
    stream: false, store: true, temperature: 0.8, max_output_tokens: 4000 };
  const b = JSON.parse(prepareCodexBody(raw));
  assert.equal(b.store, false);
  assert.equal(b.stream, true);
  assert.equal(b.temperature, undefined);
  assert.equal(b.max_output_tokens, undefined);
  assert.equal(b.input[0].role, "developer");
  assert.equal(b.input[0].id, undefined);
  assert(b.include.includes("reasoning.encrypted_content"));
});

test("local pool never routes Codex text or probes a subscription", async () => {
  const accounts = [{ email: "private@example.test", planType: "plus", subscriptionClass: "subscription" }];
  const read = async () => accounts;
  const unexpected = () => assert.fail("unexpected request");
  assert.deepEqual(await discoverPoolModels({ read, fetcher: unexpected }), {});
  const response = await poolFetch(CODEX_BASE + "/responses", {
    method: "POST", body: JSON.stringify({ model: "example" }),
  }, { read, fetcher: unexpected, reauthenticate: unexpected });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error.message, /官方 Codex/);
  await assert.rejects(renewAccount(accounts[0], { authenticate: unexpected }), /仅允许/);
});

test("refreshPoolAccount checks valid tokens and renews expired ones without leaking secrets", async () => {
  const validAcc = { planType: "free", subscriptionClass: "free-image", email: "live@example.com", password: "secret", totp: seed, accessToken: jwt(3600, "live@example.com") };
  const liveRes = await refreshPoolAccount(validAcc, {
    verify: async () => ({ accepted: true, models: { "gpt-6": {} } }),
    reauthenticate: async () => { throw Error("should not reauthenticate valid account"); },
  });
  assert.deepEqual(liveRes, {
    ok: true, status: "valid", renewed: false, tokenState: "unexpired_unverified", modelCount: 1,
  });

  const expiredAcc = { planType: "free", subscriptionClass: "free-image", email: "old@example.com", password: "secret", totp: seed, accessToken: jwt(-300, "old@example.com") };
  let passedProxy = "";
  const renewRes = await refreshPoolAccount(expiredAcc, {
    proxy: "http://127.0.0.1:7890",
    reauthenticate: async (acc, opts) => {
      passedProxy = opts.proxy;
      return { ...acc, accessToken: jwt(3600, acc.email) };
    },
  });
  assert.equal(passedProxy, "http://127.0.0.1:7890");
  assert.equal(renewRes.ok, true);
  assert.equal(renewRes.status, "renewed");
  assert.equal(renewRes.renewed, true);

  const failRes = await refreshPoolAccount(expiredAcc, {
    reauthenticate: async () => { throw new Error("raw-secret-token=abc"); },
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.status, "failed");
  assert(!failRes.reason.includes("raw-secret-token"));
});

test("pool rejects exfiltration URLs before sending credentials", async () => {
  await assert.rejects(poolFetch("https://attacker.invalid/v1/responses",
    { body: '{}' }, { read: async () => [] }), /only forwards/);
});

test("pool plugin exposes provider and local import sign-in", async () => {
  const hooks = await GPTFreePoolPlugin();
  const config = { provider: {} };
  await hooks.config(config);
  assert.equal(config.provider["openai-pool"].api, CODEX_BASE);
  assert.equal(config.provider["openai-pool"].npm, "@ai-sdk/openai");
  assert.equal(hooks.auth.methods.length, 1); assert.equal(hooks.auth.methods[0].type, "oauth");
});

test("expired-token reauthentication uses the same DSH HTTP path, with no browser", async () => {
  const old = { planType: "free", subscriptionClass: "free-image", email: "renewed@example.com", password: "p", totp: seed, accessToken: jwt(-100) };
  const saved = [];
  let logins = 0;
  const renewed = await renewAccount(old, {
    authenticate: async (account) => {
      logins++;
      assert.equal(account.email, "renewed@example.com");
      return { tokens: { access: "new-platform-token" } };
    },
    verify: async (token, opts) => {
      assert.equal(token, "new-platform-token");
      assert.equal(opts.expectedEmail, "renewed@example.com");
      return { accepted: true };
    },
    save: async (record) => saved.push(record),
  });
  assert.equal(logins, 1);
  assert.equal(saved.length, 1);
  assert.equal(renewed.accessToken, "new-platform-token");
});

test("expired-token reauthentication refuses unverified Platform OAuth tokens", async () => {
  const account = { planType: "free", subscriptionClass: "free-image", email: "reject@example.com", password: "p", totp: seed, accessToken: jwt(-100) };
  await assert.rejects(renewAccount(account, {
    authenticate: async () => ({ tokens: { access: "platform-only" } }),
    verify: async () => ({ accepted: false }),
    save: async () => { throw Error("must not save rejected token"); },
  }), /不能用于当前 Magpie 模型接口/);
});
