import { spawn } from "node:child_process";
import { isIP } from "node:net";

function curlConfig(address, saved) {
  if (!address) return "";
  if (address === "direct") return 'proxy = ""\n';
  if (address.startsWith("@") && !saved || saved?.members?.length)
    throw new Error("请在 Magpie 中检测代理组或修复失效引用");
  const raw = saved?.url || address;
  if (/[\x00-\x1f]/.test(raw)) throw new Error("出口检测失败，代理地址无效");
  const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol))
    throw new Error("请在 Magpie 中检测该类型的代理");
  if (saved?.user) {
    url.username = saved.user;
    url.password = saved.pass || "";
  }
  if (url.protocol === "socks5:") url.protocol = "socks5h:";
  return `proxy = ${JSON.stringify(url.href)}\nnoproxy = ""\n`;
}

export async function traceExit(address, saved, runner = spawn) {
  const config = curlConfig(address, saved);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  if (!address) {
    for (const key of ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy"]) {
      const value = process.env["MAGPIE_" + key] || process.env[key];
      if (value) env[key] = value;
    }
  }
  const output = await new Promise(resolve => {
    const child = runner("curl", ["-q", "-fsS", "--max-time", "10", "--max-filesize", "4096",
      "--config", "-", "https://www.cloudflare.com/cdn-cgi/trace"], {
      stdio: ["pipe", "pipe", "ignore"], env, timeout: 12000, windowsHide: true,
    });
    let data = "";
    child.stdout.on("data", chunk => { data += chunk; });
    child.stdin.on("error", () => {});
    child.on("error", () => resolve(""));
    child.on("close", code => resolve(code === 0 ? data : ""));
    child.stdin.end(config + 'write-out = "\\ntime=%{time_starttransfer}\\n"\n');
  });
  const ip = /^ip=([a-fA-F0-9:.]+)$/m.exec(output)?.[1];
  const loc = /^loc=([A-Z]{2})$/m.exec(output)?.[1];
  const elapsed = Number(/^time=([\d.]+)$/m.exec(output)?.[1]);
  if (!isIP(ip || "") || !Number.isFinite(elapsed))
    throw new Error("出口检测失败，请检查代理、网络或 curl");
  return { ip, loc: loc || "—", ms: Math.round(elapsed * 1000), at: new Date().toISOString() };
}
