export const routings = Object.freeze([
  "smart", "order", "drain", "pace-drain", "rotate", "usage", "pace", "weight", "free", "fast",
]);

export function isProLite(plan) {
  return typeof plan === "string" && plan.toLowerCase().replace(/[\s_-]/g, "") === "prolite";
}

export async function codexProvider(action, fields, env = process.env) {
  const key = env.MAGPIE_WEB_KEY || env.MAGPIE_WEB_RUNKEY;
  if (!key || !/^[a-zA-Z0-9._~-]{16,}$/.test(key)) throw new Error("Magpie Web 未配置");
  const address = env.MAGPIE_WEB_ADDR || "127.0.0.1:3430";
  const endpoint = new URL(address.includes("://") ? address : `http://${address}`);
  if (!["http:", "https:"].includes(endpoint.protocol) ||
      !["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash)
    throw new Error("Magpie Web 需要本机回环地址");
  const port = endpoint.port || (endpoint.protocol === "https:" ? "443" : "80");
  endpoint.pathname = fields ? `/api/provider/${action}` : "/api/providers";
  const response = await fetch(endpoint, {
    method: fields ? "POST" : "GET",
    headers: { "Content-Type": "application/json", Cookie: `magpie_web_${port}=${key}` },
    body: fields ? JSON.stringify({ id: "codex", ...fields }) : undefined,
    redirect: "error", signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("Magpie Web 拒绝请求");
  const data = await response.json();
  const providers = data.providers.filter(item => item.id === "codex");
  if (providers.length !== 1 || typeof providers[0].routing !== "string")
    throw new Error("无法确认官方 Codex Provider");
  return providers[0];
}

export function orderedAccounts(provider, rows) {
  const logins = provider?.account?.logins;
  if (provider?.account?.agent !== "codex" || !Array.isArray(logins) || !logins.length ||
      logins.length !== rows.length) return null;
  const byUser = new Map(rows.map(row => [row.user, row]));
  const ordered = [];
  for (const login of logins) {
    const row = byUser.get(login?.user);
    if (!row || typeof row.user !== "string" || typeof row.on !== "boolean" ||
        typeof login.on !== "boolean" || typeof login.active !== "boolean" ||
        (row.on && (!login.on || login.paused))) return null;
    byUser.delete(login.user);
    ordered.push({ ...row, active: login.active, loginOn: login.on, plan: login.plan || row.plan });
  }
  const kept = provider.keepLogin === true && !provider.switchOnly && typeof provider.keepLoginAs === "string" &&
    rows.some(row => row.user.toLowerCase() === provider.keepLoginAs.toLowerCase());
  if (!kept) ordered.sort((left, right) => Number(right.active) - Number(left.active));
  return { rows: ordered, kept: Boolean(kept) };
}

export function moveEnabled(rows, target, direction) {
  const enabled = rows.filter(row => row.on);
  const from = enabled.indexOf(target);
  if (direction === undefined) {
    if (from < 0 || !isProLite(target.plan)) throw new Error("只能将启用的 Pro Lite 账号移至末位");
    enabled.push(...enabled.splice(from, 1));
  } else {
    if (from < 0 || !["up", "down"].includes(direction)) throw new Error("官方账号或移动方向无效");
    const to = from + (direction === "up" ? -1 : 1);
    if (to < 0 || to >= enabled.length) throw new Error("官方账号已在边界，无法继续移动");
    [enabled[from], enabled[to]] = [enabled[to], enabled[from]];
  }
  let index = 0;
  return rows.map(row => (row.on ? enabled[index++] : row).user);
}
