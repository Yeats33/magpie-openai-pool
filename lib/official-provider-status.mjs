import { createHmac, randomBytes } from "node:crypto";
import { lstat, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { safeAccountName } from "./credentials.mjs";
import { listRetired, saveRetiredUsage, updateRetired, poolDir } from "./pool-vault.mjs";
import { traceExit } from "./trace-exit.mjs";
import { checkListener, readMihomo } from "./mihomo.mjs";
import { codexProvider, isProLite, moveEnabled, orderedAccounts, routings } from "./official-provider-order.mjs";

const secret = randomBytes(32);
const exitLimit = 3;
export const DEFAULT_NEW_ACCOUNT_WEIGHT = 99;
const digest = value => createHmac("sha256", secret).update(value).digest("hex").slice(0, 24);
const normalize = value => String(value || "").trim().toLowerCase();
export function normalizeNewAccountWeight(value, fallback = DEFAULT_NEW_ACCOUNT_WEIGHT) {
  return Number.isInteger(value) && value >= 1 && value <= 1000 ? value : fallback;
}
const configRoot = process.env.MAGPIE_CONFIG_DIR ||
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie");

async function gateway(path) {
  const port = process.env.MAGPIE_ADDR?.match(/:(\d+)$/)?.[1] || "3425";
  const response = await fetch(`http://127.0.0.1:${port}/v1/magpie/${path}`, {
    headers: process.env.MAGPIE_LOCAL_KEY ? { Authorization: `Bearer ${process.env.MAGPIE_LOCAL_KEY}` } : {},
    redirect: "error", signal: AbortSignal.timeout(path.startsWith("usage?") ? 15000 : 4500),
  });
  if (!response.ok) throw new Error("Gateway unavailable");
  const body = await response.json();
  const data = path.startsWith("usage?") ? body.period === "all" && body.accounts : body.data;
  if (!Array.isArray(data)) throw new Error("Invalid gateway response");
  return data.filter(row => row.provider === "codex" && !row.from);
}

function proxyName(proxy) {
  const name = String(proxy.name || "").trim();
  return name && !/[:@/\\\r\n]/.test(name) ? name.slice(0, 48) : "已保存代理";
}

function masked(user) {
  const email = user.split(" · ")[0];
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) return "官方账号";
  const [name, domain] = email.split("@");
  return name.length >= 7 ? `${name.slice(0, 2)}***${name.slice(-2)}@${domain}` : safeAccountName(email);
}

async function lifetimeUsage(query) {
  const result = new Map();
  const rows = await query("usage?period=all&provider=codex");
  for (const row of rows) {
    if (row.provider !== "codex" || row.from || typeof row.account !== "string") continue;
    const user = normalize(row.account);
    if (!user) continue;
    const { input, output, cache_read: read, cache_write: write, calls, cost, unpriced } = row;
    const total = input + output + read + write;
    if (result.has(user) || ![input, output, read, write, total, calls, unpriced].every(value =>
      Number.isSafeInteger(value) && value >= 0) || unpriced > calls || !Number.isFinite(cost) || cost < 0) {
      result.set(user, null);
      continue;
    }
    result.set(user, { tokens: input + output, total, calls, cost, unpriced });
  }
  return result;
}

function graveyard(records, entries = [], current = new Map()) {
  return records.map(({ id, user, plan, at, usage, usageAt }) => ({
    id, email: masked(user), plan, at,
    usage: usage || null, usageAt: usageAt || null,
    cached: Boolean(usage && JSON.stringify(current.get(user)) !== JSON.stringify(usage)),
    enabled: entries.find(entry => entry.user === user)?.public.enabled ?? null,
  }));
}

async function snapshot({ root, query, records, catalog, web, newAccountWeight }) {
  const file = join(root, "providers.json");
  const settingsFile = join(root, "settings.json");
  const [accounts, quotas, raw, settingsRaw, clash, current] = await Promise.all([
    query("accounts?provider=codex"),
    query("quotas?kept=1&holds=0").catch(() => []),
    readFile(file, "utf8"), readFile(settingsFile, "utf8"), catalog(),
    web ? web().catch(() => null) : null,
  ]);
  const config = JSON.parse(raw, (key, value) => {
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error("Unsafe number");
    return value;
  });
  const settings = JSON.parse(settingsRaw);
  const providers = config.providers.filter(item => item.id === "codex");
  const provider = providers[0] || {};
  const refs = new Map((settings.proxies || []).filter(item => /^[a-z0-9_-]{1,40}$/.test(item.id))
    .map(item => ["@" + item.id, item]));
  const own = provider.accountProxies || {};
  const inherited = provider.proxy || settings.proxy || "";
  const nodes = new Map(clash.nodes.map(node => [node.url, node]));
  const destination = value => {
    const saved = refs.get(value);
    if (saved?.members?.length) return value;
    const address = saved?.url || value;
    return /^http:\/\/127\.0\.0\.1:\d+\/?$/.test(address) ? address.replace(/\/$/, "") : value;
  };
  if (typeof own !== "object" || Array.isArray(own)) throw new Error("Invalid proxy settings");
  const local = accounts.filter(item => item.provider === "codex" && !item.from && normalize(item.user) && item.kind === "account");
  const routing = current?.routing ?? provider.routing;
  const localWeights = provider.accountWeights && typeof provider.accountWeights === "object" &&
    !Array.isArray(provider.accountWeights) ? provider.accountWeights : {};
  const remoteWeights = current?.accountWeights && typeof current.accountWeights === "object" &&
    !Array.isArray(current.accountWeights) ? current.accountWeights : null;
  const knownUsers = new Set(local.map(item => normalize(item.user)));
  const localUnknownWeights = Object.fromEntries(Object.entries(localWeights)
    .filter(([key]) => !knownUsers.has(normalize(key))));
  const rawWeights = remoteWeights ? { ...localUnknownWeights, ...remoteWeights } : localWeights;
  const weightEntries = Object.entries(rawWeights).filter(([key, value]) =>
    typeof key === "string" && Number.isInteger(value) && value >= 1 && value <= 1000);
  const remoteWeightEntries = remoteWeights ? Object.entries(remoteWeights).filter(([key, value]) =>
    typeof key === "string" && Number.isInteger(value) && value >= 1 && value <= 1000) : [];
  const ordered = orderedAccounts(current, local);
  const rows = ordered?.rows || local;
  const entries = rows.map((item, index) => {
    const user = normalize(item.user);
    const id = digest(user + "\n" + item.pin);
    const keys = Object.keys(own).filter(key => normalize(key) === user);
    const choice = keys.length ? own[keys[0]] : "";
    const effective = choice || inherited;
    const proxy = refs.get(effective);
    const node = nodes.get(effective);
    const source = choice ? "账号" : provider.proxy ? "Provider" : settings.proxy ? "全局" : "系统";
    const label = node ? `Clash · ${node.label}${node.ready ? "" : "（不可用）"}`
      : !effective ? "系统默认" : effective === "direct" ? "直连"
      : proxy ? proxyName(proxy) : effective.startsWith("@") ? "引用失效" : "自定义代理";
    const quota = quotas.find(row => row.provider === "codex" && !row.from && row.pin && row.pin === item.pin);
    const retired = records.some(row => row.user === user);
    const configuredWeight = remoteWeightEntries.find(([key]) => normalize(key) === user)?.[1] ||
      weightEntries.find(([key]) => normalize(key) === user)?.[1];
    const weight = configuredWeight ?? (routing === "weight" ? newAccountWeight : 1);
    const revision = digest(JSON.stringify([id, item.on, item.plan, retired, choice, effective, proxy, provider.proxy, settings.proxy, settings.proxies, settings.modelProxies, weight]));
    const editable = providers.length === 1 && keys.length <= 1 &&
      rows.filter(row => normalize(row.user) === user).length === 1;
    return { user, keys, effective, proxy, public: {
      id, revision, editable, retired, email: masked(user) + (rows.some(other =>
        other !== item && masked(normalize(other.user)) === masked(user)) ? ` · #${id.slice(0, 5)}` : ""),
      plan: item.plan || quota?.plan || "unknown", enabled: item.on === true,
      order: ordered ? index + 1 : null, proLite: isProLite(item.plan),
      readAt: quota?.readAt || null, error: Boolean(quota?.error || quota?.readError),
      windows: (quota?.windows || []).map(({ name, remaining, resetsAt }) => ({ name, remaining, resetsAt })),
      choice: nodes.get(choice)?.value ?? (!choice || choice === "direct" || refs.has(choice) ? choice : "custom"),
      weight,
      source, label, route: digest(JSON.stringify([effective, proxy])),
    } };
  });
  const capacity = (address, entry) => {
    const target = destination(address);
    const used = entries.filter(other => other !== entry && destination(other.effective) === target).length;
    return { used, reserved: Boolean(nodes.get(target)?.reserved) };
  };
  const routingRevision = current && providers.length === 1 ? digest(JSON.stringify([
    routing, newAccountWeight, weightEntries, ordered?.kept, current.keepLoginAs, rows.map(({ user, pin, on, active, loginOn, plan }) =>
      [user, pin, on, active, loginOn, plan]), entries.map(({ public: row }) =>
      [row.id, row.retired]),
  ])) : null;
  const canOrder = Boolean(routingRevision && ordered && entries.every(entry => entry.public.editable));
  return { file, settingsFile, raw, settingsRaw, config, provider, refs, entries, nodes, capacity, inherited,
    accountWeights: rawWeights, currentRouting: routing, ordered, public: {
    exitLimit,
    provider: { connected: true, accountCount: entries.length, lastCheckedAt: new Date().toISOString(),
      routing: typeof routing === "string" && routing ? routing : "smart" },
    routingRevision, canOrder, loginFixed: Boolean(ordered?.kept), build: "0.14.0",
    modelOverrides: Object.keys(settings.modelProxies || {}).filter(key => key.startsWith("codex/")).length,
    newAccountWeight,
    weights: Object.fromEntries(entries.map(entry => [entry.public.id, entry.public.weight])),
    choices: Array.from(refs, ([value, proxy]) => ({ value, label: proxyName(proxy), ...capacity(value) })),
    clash: { at: clash.at, stale: clash.stale, nodes: clash.nodes.map(({ value, label, ready, delay, url, fallback }) =>
      ({ value, label, ready, delay, fallback, ...capacity(url) })) },
    accounts: entries.map(entry => entry.public),
  } };
}

export function createOfficialProvider({ root = configRoot, vault = poolDir(), query = gateway, trace = traceExit,
  catalog = readMihomo, listening = checkListener, web = codexProvider,
  newAccountWeight = DEFAULT_NEW_ACCOUNT_WEIGHT } = {}) {
  newAccountWeight = normalizeNewAccountWeight(newAccountWeight);
  const storage = { root: vault };
  const load = async () => snapshot({ root, query, catalog, records: await listRetired(storage), newAccountWeight });
  async function read({ usage = false, scheduling = true } = {}) {
    let records = await listRetired(storage).catch(() => null);
    if (!records) return { provider: { connected: false }, graveyard: null };
    const current = usage && records.length ? await lifetimeUsage(query).catch(() => new Map()) : new Map();
    if (current.size) {
      const updates = new Map(records.map(row => [row.id, current.get(row.user)]));
      records = await saveRetiredUsage(updates, storage);
    }
    try {
      const state = await snapshot({ root, query, catalog, records, web: scheduling ? web : null, newAccountWeight });
      return { ...state.public, graveyard: graveyard(records, state.entries, current) };
    }
    catch {
      return { provider: { connected: false }, graveyard: graveyard(records, [], current), error: "无法读取本机 Magpie 网关或配置" };
    }
  }
  async function schedule(action, input) {
    const state = await snapshot({ root, query, catalog, records: await listRetired(storage), web, newAccountWeight });
    const { routingRevision, canOrder, provider } = state.public;
    if (!routingRevision) throw new Error("官方调度接口不可用，请检查本机 Magpie Web 和 Codex 配置");
    if (input?.revision !== routingRevision) throw new Error("配置已变化，请重新读取");
    if (action === "routing") {
      if (!routings.includes(input.routing)) throw new Error("不支持的 Codex 调度策略");
      const routing = input.routing === "smart" ? "" : input.routing;
      if (provider.routing !== input.routing && (await web("route", { routing })).routing !== routing)
        throw new Error("官方调度策略未确认，请重新读取");
      return { saved: true, routing: input.routing };
    }
    if (action === "weights") {
      if (state.currentRouting !== "weight") throw new Error("请先将官方调度策略切换为 weight");
      if (!input?.weights || typeof input.weights !== "object" || Array.isArray(input.weights))
        throw new Error("账号权重格式无效");
      const byId = new Map(state.entries.map(entry => [entry.public.id, entry]));
      const ids = Object.keys(input.weights);
      if (ids.length !== byId.size || ids.some(id => !byId.has(id)))
        throw new Error("账号列表已变化，请重新读取");
      const weights = new Map();
      for (const [id, value] of Object.entries(input.weights)) {
        if (!Number.isInteger(value) || value < 1 || value > 1000)
          throw new Error("账号权重必须是 1 到 1000 的整数");
        weights.set(byId.get(id).user, value);
      }
      const map = { ...state.accountWeights };
      const configuredUsers = new Set(Object.keys(state.accountWeights || {}).map(normalize));
      for (const key of Object.keys(map)) {
        if ([...weights.keys()].some(user => normalize(user) === normalize(key))) delete map[key];
      }
      for (const [user, value] of weights) {
        if (value !== 1 || configuredUsers.has(normalize(user))) map[user] = value;
      }
      if (JSON.stringify(map) === JSON.stringify(state.accountWeights || {})) return { saved: true };
      const updated = await web("route", {
        routing: state.currentRouting === "smart" ? "" : state.currentRouting,
        accountWeights: map,
      });
      const confirmed = updated.accountWeights && typeof updated.accountWeights === "object" ? updated.accountWeights : {};
      for (const [user, value] of weights) {
        const foundEntry = Object.entries(confirmed).find(([key]) => normalize(key) === normalize(user));
        const found = foundEntry ? foundEntry[1] : 1;
        if (found !== value) throw new Error("官方账号权重未确认，请重新读取");
      }
      return { saved: true, weights: Object.fromEntries(weights) };
    }
    const index = state.entries.findIndex(entry => entry.public.id === input.id);
    if (!canOrder || index < 0 || state.entries[index].public.retired)
      throw new Error("官方账号列表不完整或无法唯一匹配，请重新读取");
    const { rows, kept } = state.ordered;
    const target = rows[index];
    const accountOrder = moveEnabled(rows, target, input.direction);
    if (rows.every((row, position) => row.user === accountOrder[position])) return { saved: true };
    if (!kept && !rows.some(row => row.user === accountOrder[0] && row.active))
      throw new Error("排序会切换登录，请先在 Magpie 固定当前 Codex 登录账号");
    const updated = await web("arrange", { accountOrder });
    const result = orderedAccounts(updated, rows);
    const before = new Map(rows.map(row => [row.user, row]));
    if (!result || (updated.routing || "smart") !== provider.routing || result.kept !== kept ||
        result.rows.some((row, position) => row.user !== accountOrder[position] ||
          row.active !== before.get(row.user).active || row.loginOn !== before.get(row.user).loginOn))
      throw new Error("官方账号顺序未确认，请重新读取");
    return { saved: true };
  }
  async function perform(action, input) {
    if (action === "routing" || action === "order" || action === "weights") return schedule(action, input);
    if (action === "restore" && typeof input?.id === "string" && input.id)
      return updateRetired({ restoreId: input.id }, storage);
    const state = await load();
    const entry = state.entries.find(row => row.public.id === input?.id);
    if (!entry || entry.public.retired || !entry.public.editable || entry.public.revision !== input.revision)
      throw new Error("账号或出口配置已变化，请重新读取");
    if (action === "retire") {
      const usage = await lifetimeUsage(query).then(rows => rows.get(entry.user)).catch(() => null);
      const latest = (await load()).entries.find(row => row.public.id === input.id);
      if (!latest?.public.editable || latest.public.revision !== input.revision)
        throw new Error("账号或出口配置已变化，请重新读取");
      return updateRetired({ user: entry.user, plan: entry.public.plan, usage }, storage);
    }
    if (action === "test") {
      const result = await trace(entry.effective, entry.proxy);
      return { ...result, revision: entry.public.revision };
    }
    const selected = [...state.nodes.values()].find(node => node.value === input.choice);
    if (action !== "save" || !selected && !["", "direct"].includes(input.choice) && !state.refs.has(input.choice))
      throw new Error("请从 Magpie 已保存代理或可用的 Clash 节点中选择");
    const target = selected?.url || input.choice || state.inherited;
    if (target && target !== "direct") {
      const { used, reserved } = state.capacity(target, entry);
      if (reserved) throw new Error("出口已保留为主备组成员，请选择整组");
      if (used >= exitLimit) throw new Error(`出口已满，每个代理出口最多绑定 ${exitLimit} 个账号`);
    }
    if (selected && (!selected.ready || !await listening(selected.url)))
      throw new Error("Clash 节点不可用，请重读列表后再选择");
    const { provider, file, config } = state;
    const map = { ...provider.accountProxies };
    for (const key of entry.keys) delete map[key];
    if (input.choice) Object.defineProperty(map, entry.user, { value: selected?.url || input.choice, enumerable: true });
    if (Object.keys(map).length) provider.accountProxies = map;
    else delete provider.accountProxies;
    const tmp = file + "." + randomBytes(12).toString("hex") + ".tmp";
    const handle = await open(tmp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify(config, null, 2) + "\n");
        await handle.sync();
      } finally { await handle.close(); }
      if (!(await lstat(file)).isFile() || await readFile(state.settingsFile, "utf8") !== state.settingsRaw ||
          await readFile(file, "utf8") !== state.raw) throw new Error("配置已变化，请重新读取");
      await rename(tmp, file);
    } finally { await rm(tmp, { force: true }); }
    return { saved: true };
  }
  let busy = false;
  async function manage(action, input) {
    if (busy) throw new Error("正在处理其他出口操作");
    busy = true;
    try { return await perform(action, input); }
    catch (error) {
      if (action === "routing" || action === "order" || action === "weights") {
        if (/^(官方调度|官方账号|账号权重|排序会切换|只能将启用|不支持的 Codex|配置已变化|请先将)/.test(error.message)) throw error;
        throw new Error("官方调度操作失败，请重新读取并核对结果");
      }
      if (/^(Clash 节点不可用|墓场记录已变化|账号或出口配置已变化|配置已变化|请从 Magpie|请在 Magpie|出口已满|出口已保留|出口检测失败)/.test(error.message)) throw error;
      throw new Error("出口操作失败，请重新读取配置");
    } finally { busy = false; }
  }
  return { read, manage };
}

export const officialProvider = createOfficialProvider();
export const readOfficialProviderStatus = officialProvider.read;
