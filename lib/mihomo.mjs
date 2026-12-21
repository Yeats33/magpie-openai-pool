import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export function mihomoExitsPath(env = process.env, home = homedir()) {
  const configured = String(env.MAGPIE_MIHOMO_EXITS_FILE || "").trim();
  if (configured) return configured;
  const stateHome = String(env.XDG_STATE_HOME || "").trim() || join(home, ".local", "state");
  return join(stateHome, "magpie", "mihomo", "exits.json");
}

// Upgrades of the original system service may still publish to this location.
// Only a missing default file permits fallback. Never override a configured path.
export async function readMihomo(path, env = process.env, legacy = "/var/lib/magpie-mihomo/exits.json") {
  const empty = { nodes: [], at: null, stale: true };
  try {
    const source = path ?? mihomoExitsPath(env);
    const raw = await readFile(source, "utf8").catch(error => {
      if (error.code !== "ENOENT" || path != null || env.MAGPIE_MIHOMO_EXITS_FILE?.trim()) throw error;
      return readFile(legacy, "utf8");
    });
    const { nodes, at } = JSON.parse(raw);
    if (!Array.isArray(nodes) || nodes.length > 1000 || !Number.isSafeInteger(at)) return empty;
    const age = Date.now() - at;
    const stale = age < -5000 || age > 150000;
    const keys = new Set(), ports = new Set();
    const results = [];
    for (const { id, label, port, delay, ready, reserved, fallback } of nodes) {
      if (typeof id !== "string" || !/^[a-f0-9]{20}$/.test(id) || keys.has(id) || ports.has(port) ||
          !Number.isInteger(port) || port < 25000 || port >= 26000 || typeof label !== "string" ||
          !label || label.length > 160 || /[\x00-\x1f@]|:\/\//.test(label)) return empty;
      keys.add(id);
      ports.add(port);
      results.push({
        label, value: `mihomo:${id}`, url: `http://127.0.0.1:${port}`,
        reserved: reserved === true, fallback: fallback === true,
        ready: !stale && ready === true, delay: Number.isSafeInteger(delay) && delay > 0 ? delay : null,
      });
    }
    return { at, stale, nodes: results };
  } catch {
    return empty;
  }
}

export async function checkListener(url) {
  return new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(new URL(url).port) });
    const finish = ok => { socket.destroy(); resolve(ok); };
    socket.setTimeout(1000, () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("connect", () => finish(true));
  });
}
