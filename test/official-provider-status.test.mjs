import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOfficialProvider, DEFAULT_NEW_ACCOUNT_WEIGHT, normalizeNewAccountWeight } from "../lib/official-provider-status.mjs";
import { codexProvider, routings } from "../lib/official-provider-order.mjs";
import { listPool, pauseNonFree, upsertPool } from "../lib/pool-vault.mjs";
import { traceExit } from "../lib/trace-exit.mjs";
import { mihomoExitsPath, readMihomo } from "../lib/mihomo.mjs";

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
    web: async () => null,
    root, vault: root, catalog: () => readMihomo(join(root, "exits.json")),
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

test("Mihomo exit status path is explicit and has a user-scoped safe default", () => {
  assert.equal(
    mihomoExitsPath({ MAGPIE_MIHOMO_EXITS_FILE: " /tmp/example-exits.json " }, "/home/example"),
    "/tmp/example-exits.json",
  );
  assert.equal(
    mihomoExitsPath({ XDG_STATE_HOME: "/state" }, "/home/example"),
    "/state/magpie/mihomo/exits.json",
  );
  assert.equal(
    mihomoExitsPath({}, "/home/example"),
    "/home/example/.local/state/magpie/mihomo/exits.json",
  );
});

test("only a missing default Mihomo catalog can use the legacy service file", async context => {
  const { root } = await fixture(context);
  const env = { XDG_STATE_HOME: root };
  const legacy = join(root, "legacy.json");
  const at = Date.now();
  await writeFile(legacy, JSON.stringify({ nodes: [], at }));
  assert.equal((await readMihomo(undefined, env, legacy)).at, at);
  const missing = join(root, "missing.json");
  assert.equal((await readMihomo(missing, env, legacy)).at, null);
  assert.equal((await readMihomo(undefined, { ...env, MAGPIE_MIHOMO_EXITS_FILE: missing }, legacy)).at, null);
  const file = mihomoExitsPath(env);
  await mkdir(join(root, "magpie", "mihomo"), { recursive: true });
  await writeFile(file, "{}");
  assert.equal((await readMihomo(undefined, env, legacy)).at, null);
  await writeFile(file, JSON.stringify({ nodes: [], at: at - 200000 }));
  assert.equal((await readMihomo(undefined, env, legacy)).stale, true);
});

async function routingFixture(context, providerOptions = {}) {
  const host = await fixture(context);
  const [disabled, team] = host.rows;
  const lite = { ...team, user: "Lite@example.org", pin: "pro-pin", plan: "Pro Lite" };
  const plus = { ...team, user: "plus@example.org", pin: "plus-pin", plan: "plus" };
  const last = { ...disabled, user: "off@example.org", pin: "off-pin" };
  const more = { ...team, user: "other@example.org", pin: "other-pin" };
  host.rows.push(plus, lite, last, more);
  const logins = [team, lite, disabled, plus, more, last].map(({ user, plan, on }, index) =>
    ({ user, plan, on, active: index === 0 }));
  const current = { id: "codex", routing: "pace", account: { agent: "codex", logins } };
  const requests = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = text && JSON.parse(text);
    response.setHeader("Content-Type", "application/json");
    if (request.headers.cookie !== `magpie_web_${server.address().port}=fixture-web-key-1234`) {
      response.writeHead(403).end();
      return;
    }
    if (request.method === "POST") {
      requests.push([request.url, body]);
      if (current.refuse) {
        response.writeHead(409).end("private-provider-error");
        return;
      }
      if (request.url === "/api/provider/route") {
        current.routing = body.routing;
        if (body.accountWeights && !current.ignoreWeights) current.accountWeights = body.accountWeights;
      }
      if (request.url === "/api/provider/arrange" && !current.ignore)
        current.account.logins = body.accountOrder.map(user => logins.find(login => login.user === user));
      if (current.switchLogin) current.account.logins[0].active = false;
    } else if (request.url !== "/api/providers") {
      response.writeHead(404).end();
      return;
    }
    response.end(JSON.stringify({ providers: [{ id: "other" }, current] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const env = { MAGPIE_WEB_KEY: "fixture-web-key-1234", MAGPIE_WEB_ADDR: `127.0.0.1:${server.address().port}` };
  const web = (action, fields) => codexProvider(action, fields, env);
  return { ...host, ...createOfficialProvider({ ...host.options, web, ...providerOptions }), current, requests, env, logins };
}

test("official route and arrange preserve disabled slots, exact workspace names, credentials and exits", async context => {
  const host = await routingFixture(context);
  const file = join(host.root, "logins.json");
  await writeFile(file, "opaque OAuth data");
  const original = await readFile(host.file);
  const initial = await host.read();
  assert.equal(initial.provider.routing, "pace");
  assert.equal(initial.canOrder, true);
  assert.deepEqual(initial.accounts.map(row => row.order), [1, 2, 3, 4, 5, 6]);
  assert.doesNotMatch(JSON.stringify(initial), /sampleperson|Lite@|pro-pin|fixture-web-key/);
  await host.manage("routing", { routing: "order", revision: initial.routingRevision });
  const view = await host.read();
  assert.equal(view.provider.routing, "order");
  const target = view.accounts[1];
  assert.equal(target.proLite, true);
  await host.manage("order", { id: target.id, revision: view.routingRevision, accountOrder: ["ignored"] });
  const after = await host.read();
  assert.deepEqual(after.accounts.map(row => row.id), [0, 3, 2, 4, 1, 5].map(index => view.accounts[index].id));
  await host.manage("order", { id: target.id, revision: after.routingRevision });
  await host.manage("routing", { routing: "smart", revision: after.routingRevision });
  assert.equal((await host.read()).provider.routing, "smart");
  assert.deepEqual(host.requests, [
    ["/api/provider/route", { id: "codex", routing: "order" }],
    ["/api/provider/arrange", { id: "codex", accountOrder: [
      `${host.email} · Team`, "plus@example.org", host.email, "other@example.org", "Lite@example.org", "off@example.org",
    ] }],
    ["/api/provider/route", { id: "codex", routing: "" }],
  ]);
  assert.deepEqual(await readFile(host.file), original);
  assert.equal(await readFile(file, "utf8"), "opaque OAuth data");
  assert.equal(host.calls.every(path => ["accounts?provider=codex", "quotas?kept=1&holds=0"].includes(path)), true);
});

test("new accounts default to 99, existing weights stay unchanged, and saves are idempotent", async context => {
  const host = await routingFixture(context);
  host.provider.accountWeights = { [host.rows[0].user]: 7 };
  host.current.accountWeights = { [host.rows[0].user]: 7 };
  host.provider.routing = "weight";
  host.current.routing = "weight";
  await host.write();
  const original = await readFile(host.file);
  const initial = await host.read();
  assert.equal(initial.accounts.some(account => account.weight === 7), true);
  assert.equal(initial.accounts.filter(account => account.weight === 99).length, initial.accounts.length - 1);
  const weights = Object.fromEntries(initial.accounts.map(account => [account.id, account.weight]));
  await host.manage("weights", { revision: initial.routingRevision, weights });
  const request = host.requests.at(-1);
  assert.equal(request[0], "/api/provider/route");
  assert.equal(request[1].routing, "weight");
  assert.deepEqual(request[1].accountWeights, Object.fromEntries(host.rows.map(row => [
    row.user.toLowerCase(), row.user === host.rows[0].user ? 7 : 99,
  ])));
  const saved = await host.read();
  assert.deepEqual(saved.accounts.map(account => account.weight), initial.accounts.map(account => account.weight));
  const requestCount = host.requests.length;
  await host.manage("weights", {
    revision: saved.routingRevision,
    weights: Object.fromEntries(saved.accounts.map(account => [account.id, account.weight])),
  });
  assert.equal(host.requests.length, requestCount);
  const manualOne = await host.read();
  await host.manage("weights", {
    revision: manualOne.routingRevision,
    weights: Object.fromEntries(manualOne.accounts.map((account, index) => [account.id, index === 2 ? 1 : account.weight])),
  });
  assert.equal((await host.read()).accounts[2].weight, 1);
  assert.deepEqual(await readFile(host.file), original);
});

test("new account default weight is configurable, bounded, and survives save and reread", async context => {
  assert.equal(DEFAULT_NEW_ACCOUNT_WEIGHT, 99);
  assert.equal(normalizeNewAccountWeight(1), 1);
  assert.equal(normalizeNewAccountWeight(1000), 1000);
  assert.equal(normalizeNewAccountWeight(0), 99);
  assert.equal(normalizeNewAccountWeight(1001), 99);
  assert.equal(normalizeNewAccountWeight(1.5), 99);

  for (const defaultWeight of [1, 37, 1000]) {
    const host = await routingFixture(context, { newAccountWeight: defaultWeight });
    host.provider.accountWeights = { [host.rows[0].user]: 7 };
    host.current.accountWeights = { [host.rows[0].user]: 7 };
    host.provider.routing = "weight";
    host.current.routing = "weight";
    await host.write();
    const initial = await host.read();
    assert.equal(initial.newAccountWeight, defaultWeight);
    assert.equal(initial.accounts.filter(account => account.weight === defaultWeight).length,
      initial.accounts.length - 1);
    assert.equal(initial.accounts.some(account => account.weight === 7), true);
    const weights = Object.fromEntries(initial.accounts.map(account => [account.id, account.weight]));
    await host.manage("weights", { revision: initial.routingRevision, weights });
    const saved = await host.read();
    assert.equal(saved.newAccountWeight, defaultWeight);
    assert.deepEqual(saved.accounts.map(account => account.weight), initial.accounts.map(account => account.weight));
    assert.equal(saved.accounts.find(account => account.weight === 7)?.weight, 7);
  }
});

test("account weights keep defaults, bounds, unknown fields, and disabled or retired account state", async context => {
  const host = await routingFixture(context);
  host.provider.accountWeights = { [host.rows[0].user]: 7, futureWeightField: 42 };
  host.current.accountWeights = { [host.rows[0].user]: 7, futureWeightField: 42 };
  host.provider.routing = "weight";
  host.current.routing = "weight";
  await host.write();
  const initial = await host.read();
  assert.equal(initial.accounts.every(account => Number.isInteger(account.weight) && account.weight >= 1 && account.weight <= 1000), true);
  assert.equal(initial.accounts.filter(account => account.weight === 99).length, initial.accounts.length - 1);
  await host.manage("retire", initial.accounts[0]);
  const withRetired = await host.read();
  const defaults = Object.fromEntries(withRetired.accounts.map(account => [account.id,
    account.id === initial.accounts[0].id ? 1 : account.weight]));
  await host.manage("weights", { revision: withRetired.routingRevision, weights: defaults });
  const request = host.requests.at(-1);
  assert.deepEqual(request[1].accountWeights, {
    futureWeightField: 42,
    ...Object.fromEntries(host.rows.filter(row => row.user !== host.rows[1].user)
      .map(row => [row.user.toLowerCase(), row.user === host.rows[0].user ? 7 : 99])),
  });
  assert.equal(host.rows[0].on, false);
  assert.equal(host.rows[1].on, true);
  const after = await host.read();
  assert.deepEqual(after.accounts.map((account, index) => index === 2 ? account.weight : 99),
    after.accounts.map((account, index) => index === 2 ? 7 : 99));
  assert.deepEqual(after.accounts.map(account => account.order), initial.accounts.map(account => account.order));
  for (const value of [0, 1001, 1.5, NaN, "2"]) {
    await assert.rejects(host.manage("weights", {
      revision: after.routingRevision,
      weights: { ...defaults, [after.accounts[0].id]: value },
    }), /1 到 1000 的整数/);
  }
  assert.equal(host.requests.length, 1);
});

test("weight saves reject a stale account or strategy snapshot before sending an overwrite", async context => {
  const host = await routingFixture(context);
  host.provider.accountWeights = { [host.rows[0].user]: 7 };
  host.current.accountWeights = { [host.rows[0].user]: 7 };
  host.provider.routing = "weight";
  host.current.routing = "weight";
  await host.write();
  const initial = await host.read();
  const weights = Object.fromEntries(initial.accounts.map(account => [account.id, 99]));
  host.current.accountWeights = { [host.rows[0].user]: 13 };
  await assert.rejects(host.manage("weights", { revision: initial.routingRevision, weights }), /配置已变化/);
  assert.equal(host.requests.length, 0);
  const fresh = await host.read();
  host.current.routing = "pace";
  await assert.rejects(host.manage("weights", {
    revision: fresh.routingRevision,
    weights: Object.fromEntries(fresh.accounts.map(account => [account.id, 99])),
  }), /配置已变化|请先将/);
  assert.equal(host.requests.length, 0);
});

test("unconfirmed weight saves fail with a visible error and leave the remote values unchanged", async context => {
  const host = await routingFixture(context);
  host.provider.accountWeights = { [host.rows[0].user]: 7 };
  host.current.accountWeights = { [host.rows[0].user]: 7 };
  host.provider.routing = "weight";
  host.current.routing = "weight";
  await host.write();
  const initial = await host.read();
  host.current.ignoreWeights = true;
  await assert.rejects(host.manage("weights", {
    revision: initial.routingRevision,
    weights: Object.fromEntries(initial.accounts.map(account => [account.id, 99])),
  }), /官方账号权重未确认/);
  assert.deepEqual(host.current.accountWeights, { [host.rows[0].user]: 7 });
  assert.deepEqual((await host.read()).accounts.map(account => account.weight), initial.accounts.map(account => account.weight));
});

test("manual up and down exchange enabled neighbors across disabled slots and preserve the fixed login", async context => {
  const host = await routingFixture(context);
  host.current.keepLogin = true;
  host.current.keepLoginAs = host.logins[0].user;
  const original = await host.read();
  assert.equal(original.loginFixed, true);
  const ids = original.accounts.map(row => row.id);
  const input = { id: ids[3], direction: "up", revision: original.routingRevision };
  await host.manage("order", input);
  const moved = await host.read();
  assert.deepEqual(moved.accounts.map(row => row.id), [ids[0], ids[3], ids[2], ids[1], ids[4], ids[5]]);
  await assert.rejects(host.manage("order", input), /变化/);
  await host.manage("order", { ...input, direction: "down", revision: moved.routingRevision });
  const restored = await host.read();
  assert.deepEqual(restored.accounts.map(row => row.id), ids);
  await host.manage("order", { id: ids[0], direction: "down", revision: restored.routingRevision });
  assert.equal(host.current.account.logins[1].active, true);
  assert.equal(host.requests.length, 3);
  assert.ok(host.requests.every(([path, body]) => path === "/api/provider/arrange" && body.id === "codex"));
});

test("manual order rejects invalid directions, disabled targets, boundary moves and login changes", async context => {
  const host = await routingFixture(context);
  const { accounts, routingRevision: revision } = await host.read();
  for (const [index, direction] of [[0, "up"], [4, "down"], [2, "down"], [1, "left"], [1, null], [1, {}]])
    await assert.rejects(host.manage("order", { id: accounts[index].id, direction, revision }), /官方账号/);
  for (const [index, direction] of [[0, "down"], [1, "up"]])
    await assert.rejects(host.manage("order", { id: accounts[index].id, direction, revision }), /固定当前/);
  assert.deepEqual(host.requests, []);
});

test("scheduling rejects stale or incomplete lists, unsupported actions and unsafe sign-in changes", async context => {
  const host = await routingFixture(context);
  const view = await host.read();
  const revision = view.routingRevision;
  const id = view.accounts[1].id;
  await assert.rejects(host.manage("routing", { routing: "order" }), /变化/);
  for (const routing of ["unsupported", null, {}, "", undefined])
    await assert.rejects(host.manage("routing", { routing, revision }), /不支持/);
  for (const account of [view.accounts[0], view.accounts[2]])
    await assert.rejects(host.manage("order", { id: account.id, revision }), /启用的 Pro Lite/);
  host.rows[2].on = false;
  await assert.rejects(host.manage("order", { id, revision }), /变化/);
  host.rows[2].on = true;
  host.logins.push(host.logins[0]);
  assert.equal((await host.read()).canOrder, false);
  await assert.rejects(host.manage("order", { id, revision }), /变化|无法唯一匹配/);
  host.logins.pop();
  host.logins[0].active = false;
  host.logins[1].active = true;
  const active = await host.read();
  assert.equal(active.accounts[0].id, id);
  await assert.rejects(host.manage("order", { id, revision: active.routingRevision }), /固定当前/);
  assert.deepEqual(host.requests, []);
  host.current.keepLogin = true;
  host.current.keepLoginAs = host.logins[1].user;
  await host.manage("order", { id, revision: (await host.read()).routingRevision });
  assert.equal(host.requests.length, 1);
});

test("missing, remote, refused and unconfirmed Web operations fail safely without a file fallback", async context => {
  const host = await routingFixture(context);
  const original = await readFile(host.file);
  const view = await host.read();
  const input = { id: view.accounts[1].id, revision: view.routingRevision };
  host.current.refuse = true;
  await assert.rejects(host.manage("order", input), /^Error: 官方调度操作失败，请重新读取并核对结果$/);
  host.current.refuse = false;
  host.current.ignore = true;
  await assert.rejects(host.manage("order", input), /顺序未确认/);
  host.current.ignore = false;
  host.current.switchLogin = true;
  await assert.rejects(host.manage("order", input), /顺序未确认/);
  host.env.MAGPIE_WEB_ADDR = "https://example.invalid";
  await assert.rejects(host.manage("order", input), /接口不可用/);
  delete host.env.MAGPIE_WEB_KEY;
  assert.equal((await host.read()).routingRevision, null);
  await assert.rejects(host.manage("routing", { ...input, routing: "order" }), /接口不可用/);
  assert.deepEqual(await readFile(host.file), original);
  await assert.rejects(readFile(join(host.root, "logins.json")), { code: "ENOENT" });
});

test("GUI routing options match the built-in provider strategies", async () => {
  const html = await readFile(new URL("../gui/dashboard.html", import.meta.url), "utf8");
  const select = html.match(/<select id="officialRouting"[^>]*>(.*?)<\/select>/s)[1];
  assert.deepEqual(Array.from(select.matchAll(/value="([^"]+)"/g), match => match[1]), routings);
});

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

test("Mihomo bindings use only current independent listeners and preserve other accounts", async context => {
  const host = await fixture(context);
  const file = join(host.root, "exits.json");
  const node = { id: "0123456789abcdefabcd", port: 25011, label: "West", ready: true, delay: 32 };
  const publish = (nodes, at = Date.now()) => writeFile(file, JSON.stringify({ at, nodes }));
  await publish([node]);
  let listening = false;
  const provider = createOfficialProvider({ ...host.options, listening: async () => listening });
  const view = await provider.read();
  const choice = view.clash.nodes[0].value;
  assert.doesNotMatch(JSON.stringify(view), /25011|127\.0\.0\.1/);
  const input = { ...view.accounts[1], choice };
  await assert.rejects(provider.manage("save", input), /不可用/);
  listening = true;
  await publish([node], Date.now() - 180000);
  await assert.rejects(provider.manage("save", input), /不可用/);
  await publish([{ ...node, ready: false }]);
  await assert.rejects(provider.manage("save", input), /不可用/);
  for (const nodes of [[node, node], [{ ...node, port: 9090 }], [{ ...node, label: "http://secret" }]]) {
    await publish(nodes);
    assert.deepEqual((await provider.read()).clash.nodes, []);
    await assert.rejects(provider.manage("save", input), /已保存代理/);
  }
  await publish([node]);
  await provider.manage("save", input);
  const saved = await provider.read();
  assert.equal(saved.accounts[0].choice, "@test");
  assert.equal(saved.accounts[1].choice, choice);
  assert.equal(saved.accounts[1].label, "Clash · West");
  await provider.manage("test", saved.accounts[1]);
  assert.deepEqual(host.traces, ["http://127.0.0.1:25011"]);
});

test("a fallback exit reserves its members and refuses a fourth assignment even from a stale page", async context => {
  const host = await fixture(context);
  host.rows.push(...["third", "fourth"].map(pin => ({ ...host.rows[1], pin, user: pin + "@example.org" })));
  const node = { id: "0123456789abcdefabcd", port: 25011, label: "JP", ready: true, fallback: true };
  const member = { ...node, id: "1123456789abcdefabcd", port: 25012, fallback: false, reserved: true };
  await writeFile(join(host.root, "exits.json"), JSON.stringify({ at: Date.now(), nodes: [node, member] }));
  const provider = createOfficialProvider({ ...host.options, listening: async () => true });
  const { accounts, clash } = await provider.read();
  const choice = clash.nodes[0].value;
  assert.equal(clash.nodes[0].fallback, true);
  await assert.rejects(provider.manage("save", { ...accounts[0], choice: clash.nodes[1].value }), /保留/);
  for (const account of accounts.slice(0, 3)) await provider.manage("save", { ...account, choice });
  assert.equal((await provider.read()).clash.nodes[0].used, 3);
  const before = await readFile(host.file);
  await assert.rejects(provider.manage("save", { ...accounts[3], choice }), /出口已满/);
  assert.deepEqual(await readFile(host.file), before);
  await provider.manage("save", { ...(await provider.read()).accounts[1], choice: "direct" });
  await provider.manage("save", { ...accounts[3], choice });
  assert.equal((await provider.read()).clash.nodes[0].used, 3);
});

test("the cap also applies to saved and inherited proxies", async context => {
  const host = await fixture(context);
  host.rows.push(...["third", "fourth"].map(pin => ({ ...host.rows[1], pin, user: pin + "@example.org" })));
  host.provider.proxy = "@test";
  host.provider.accountProxies[host.rows[3].user] = "direct";
  await host.write();
  const view = await host.read();
  assert.equal(view.choices[0].used, 3);
  for (const choice of ["", "@test"]) {
    await assert.rejects(host.manage("save", { ...view.accounts[3], choice }), /出口已满/);
  }
});

test("lifetime usage matches exact Codex workspaces and keeps encrypted snapshots after deletion", async context => {
  const host = await fixture(context);
  const totals = { provider: "codex", account: host.email.toUpperCase(), input: 20, output: 5, cache_read: 13,
    cache_write: 7, reasoning: 3, calls: 2, cost: 0.45, unpriced: 1, ignored: "secret" };
  let rows = [];
  const options = { ...host.options, query: async path => path === "usage?period=all&provider=codex" ? rows : host.options.query(path) };
  const provider = createOfficialProvider(options);
  const read = async () => (await provider.read({ usage: true })).graveyard[0];
  await provider.manage("retire", (await provider.read()).accounts[0]);
  assert.equal((await read()).usage, null);
  rows = [totals, { ...totals, account: host.rows[1].user }, { ...totals, provider: "other" }, { ...totals, from: "remote" }];
  const record = await read();
  assert.deepEqual(record.usage, { tokens: 25, total: 45, calls: 2, cost: 0.45, unpriced: 1 });
  assert.equal(record.cached, false);
  assert.doesNotMatch(JSON.stringify(record), /secret|sampleperson/);
  const file = join(host.root, "graveyard.enc.json");
  const original = await readFile(file, "utf8");
  assert.doesNotMatch(original, /tokens|0\.45/);
  host.rows.shift();
  for (const changed of [rows, [], [totals, totals], [{ ...totals, input: 1 }], [{ ...totals, cost: null }]]) {
    rows = changed;
    assert.deepEqual((await read()).usage, record.usage);
    assert.equal(await readFile(file, "utf8"), original);
  }
  const offline = createOfficialProvider({ ...options, query: async () => { throw new Error("offline"); } });
  const backup = (await offline.read({ usage: true })).graveyard[0];
  assert.deepEqual(backup.usage, record.usage);
  assert.equal(backup.cached, true);
});
