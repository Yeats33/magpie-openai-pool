import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOfficialProvider } from "../lib/official-provider-status.mjs";
import { listPool, pauseNonFree, upsertPool } from "../lib/pool-vault.mjs";
import { traceExit } from "../lib/trace-exit.mjs";

async function fixture(context) {
  const root = await mkdtemp(join(tmpdir(), "official-codex-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "providers.json");
  const email = "sampleperson@example.org";
  const rows = [
    { kind: "account", provider: "codex", user: email, on: false, plan: "plus", pin: "hidden-pin" },
    { kind: "account", provider: "codex", user: `${email} · Team`, on: true, plan: "team", pin: "team-pin" },
  ];
  const provider = { id: "codex", proxy: "direct", accountProxies: { [email]: "@test" } };
  const config = { providers: [provider, { id: "untouched" }], other: "untouched" };
  const settings = { proxy: "@test", proxies: [{ id: "test", name: "Example", url: "http://internal.test", pass: "hidden-password" }],
    modelProxies: { "codex/model": "direct" } };
  const write = async () => {
    await writeFile(file, JSON.stringify(config));
    await writeFile(join(root, "settings.json"), JSON.stringify(settings));
  };
  await write();
  const calls = [], traces = [];
  const options = {
    root, vault: root,
    query: async path => {
      calls.push(path);
      if (path === "accounts?provider=codex") return rows;
      if (path === "quotas?kept=1&holds=0") return [
        { provider: "codex", pin: "team-pin", windows: [{ remaining: 45, ignored: "private" }] },
      ];
      throw new Error("unexpected query");
    },
    trace: async address => { traces.push(address); return { ip: "192.0.2.1" }; },
  };
  return { ...createOfficialProvider(options), root, file, rows, calls, traces, provider, email, config, write, options };
}

test("reads cached quotas only, redacts secrets and tests saved exits explicitly", async context => {
  const host = await fixture(context);
  const view = await host.read();
  assert.deepEqual(host.calls, ["accounts?provider=codex", "quotas?kept=1&holds=0"]);
  assert.equal(view.modelOverrides, 1);
  assert.equal(view.accounts[1].windows[0].remaining, 45);
  assert.notEqual(view.accounts[0].email, view.accounts[1].email);
  assert.doesNotMatch(JSON.stringify(view), /sampleperson|hidden-|team-pin|internal\.test|private/);
  assert.equal(view.accounts[1].source, "Provider");
  assert.deepEqual(host.traces, []);
  await host.manage("test", view.accounts[0]);
  assert.deepEqual(host.traces, ["@test"]);
  await assert.rejects(traceExit("@missing"), /失效引用/);
  await assert.rejects(traceExit("@group", { members: ["demo"] }), /代理组/);
});

test("exit writes preserve workspace identities and reject arbitrary proxies, stale and ambiguous rows", async context => {
  const host = await fixture(context);
  const account = async () => (await host.read()).accounts[1];
  const initial = await account();
  await assert.rejects(host.manage("save", { ...initial, choice: "http://outside.test" }), /已保存代理/);
  const key = `${host.email} · team`;
  for (const choice of ["@test", "direct", ""]) {
    await host.manage("save", { ...await account(), choice });
    const expected = structuredClone(host.config);
    if (choice) expected.providers[0].accountProxies[key] = choice;
    assert.deepEqual(JSON.parse(await readFile(host.file)), expected);
    if (choice) await assert.rejects(host.manage("save", initial), /变化/);
  }
  delete host.provider.proxy;
  await host.write();
  assert.equal((await account()).source, "全局");
  const previous = await account();
  host.rows.push({ ...host.rows[1], pin: "second" });
  assert.equal((await account()).editable, false);
  await assert.rejects(host.manage("retire", previous), /变化/);
});

test("retirement is explicit, encrypted, reversible offline and independent of official removal", async context => {
  const host = await fixture(context);
  const original = await readFile(host.file);
  const initial = await host.read();
  assert.deepEqual(initial.graveyard, []);
  assert.equal(initial.accounts[0].enabled, false);
  const account = initial.accounts[0];
  host.rows[0].on = true;
  await assert.rejects(host.manage("retire", account), /变化/);
  host.rows[0].on = false;
  await host.manage("retire", account);
  const view = await createOfficialProvider(host.options).read();
  assert.equal(view.accounts[0].retired, true);
  assert.equal(view.accounts[1].retired, false);
  assert.equal(view.graveyard.length, 1);
  assert.equal(view.graveyard[0].enabled, false);
  const file = join(host.root, "graveyard.enc.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(file, "utf8"), /example\.org|plus/);
  for (const action of ["test", "save", "retire"]) {
    await assert.rejects(host.manage(action, view.accounts[0]), /变化/);
  }
  assert.deepEqual(host.traces, []);
  host.rows.shift();
  assert.equal((await host.read()).graveyard[0].enabled, null);
  const offline = createOfficialProvider({ ...host.options, query: async () => { throw new Error("offline"); } });
  const record = (await offline.read()).graveyard[0];
  await offline.manage("restore", record);
  await assert.rejects(offline.manage("restore", record), /变化/);
  assert.deepEqual((await host.read()).graveyard, []);
  assert.deepEqual(await readFile(host.file), original);
});

test("marked addresses cannot reenter the local pool by changing workspace", async context => {
  const host = await fixture(context);
  const record = { email: host.email, password: "", totp: "", accessToken: "fake" };
  await upsertPool(record, host);
  await host.manage("retire", (await host.read()).accounts[1]);
  assert.deepEqual(await listPool(host), []);
  await assert.rejects(upsertPool(record, host), /禁止入池/);
});

test("a plan change pauses the matching free record without marking it dead", async context => {
  const host = await fixture(context);
  const record = { email: host.email, password: "", totp: "", accessToken: "fake", planType: "free", subscriptionClass: "free-image" };
  await upsertPool(record, host);
  await pauseNonFree({ ...record, accessToken: "old" }, "plus", host);
  assert.equal((await listPool(host))[0].planType, "free");
  await pauseNonFree(record, "plus", host);
  assert.equal((await listPool(host))[0].planType, "plus");
  assert.deepEqual((await host.read()).graveyard, []);
});
