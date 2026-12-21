import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect } from "node:tls";
export const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TOKEN_TIMEOUT_MS = 30 * 1000;
function decodeJwtPayload(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3 || !parts[1] || parts[1].length > 65536) return {};
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

export function extractIdentityFromTokens({ idToken = "", accessToken = "" } = {}) {
  const idClaims = decodeJwtPayload(idToken);
  const accessClaims = decodeJwtPayload(accessToken);
  const authClaims = accessClaims["https://api.openai.com/auth"] || idClaims["https://api.openai.com/auth"] || {};
  const profileClaims = accessClaims["https://api.openai.com/profile"] || idClaims["https://api.openai.com/profile"] || {};
  const rawEmail = String(
    idClaims.email ||
    profileClaims.email ||
    accessClaims.email ||
    "",
  ).trim().toLowerCase();
  const planType = String(
    authClaims.chatgpt_plan_type ||
    idClaims.chatgpt_plan_type ||
    "",
  ).trim().toLowerCase() || null;
  const accountId = String(
    authClaims.chatgpt_account_id ||
    accessClaims.chatgpt_account_id ||
    idClaims.chatgpt_account_id ||
    "",
  ).trim();
  return { email: rawEmail, planType, accountId };
}

function resolveProxyEnv(explicitProxy = "") {
  const direct = String(explicitProxy || "").trim();
  if (direct) return direct;
  for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
    const value = String(process.env[key] || "").trim();
    if (value) return value;
  }
  return "";
}

/**
 * Pure-stdlib HTTPS POST with optional HTTP CONNECT proxy tunnel (zero deps).
 */
async function postViaProxy({ targetUrl, proxyUrl, headers, body, signal, timeoutMs = TOKEN_TIMEOUT_MS }) {
  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  const targetHost = target.hostname;
  const targetPort = Number(target.port) || (target.protocol === "http:" ? 80 : 443);

  const run = async () => {
    if (target.protocol === "http:") {
      return new Promise((resolve, reject) => {
        const req = httpRequest({
          host: proxy.hostname,
          port: Number(proxy.port) || 80,
          method: "POST",
          path: target.toString(),
          headers: { ...headers, Host: target.host, "Content-Length": Buffer.byteLength(body) },
        }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({
            status: res.statusCode || 0,
            text: Buffer.concat(chunks).toString("utf8"),
          }));
        });
        req.on("error", reject);
        req.setTimeout(timeoutMs, () => req.destroy(new Error("请求超时")));
        req.end(body);
      });
    }

    const proxyHeaders = { Host: `${targetHost}:${targetPort}` };
    if (proxy.username || proxy.password) {
      const creds = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
        "utf8",
      ).toString("base64");
      proxyHeaders["Proxy-Authorization"] = `Basic ${creds}`;
    }

    const socket = await new Promise((resolve, reject) => {
      const connectReq = httpRequest({
        host: proxy.hostname,
        port: Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80),
        method: "CONNECT",
        path: `${targetHost}:${targetPort}`,
        headers: proxyHeaders,
      });
      connectReq.on("connect", (res, sock) => {
        if (res.statusCode !== 200) {
          sock.destroy();
          reject(new Error(`代理握手失败 (${res.statusCode})`));
          return;
        }
        resolve(sock);
      });
      connectReq.on("error", reject);
      connectReq.setTimeout(timeoutMs, () => connectReq.destroy(new Error("代理连接超时")));
      connectReq.end();
    });

    const tlsSocket = tlsConnect({ socket, servername: targetHost });
    return new Promise((resolve, reject) => {
      const req = httpsRequest({
        host: targetHost,
        port: targetPort,
        path: target.pathname + target.search,
        method: "POST",
        createConnection: () => tlsSocket,
        headers: {
          ...headers,
          Host: target.host,
          "Content-Length": Buffer.byteLength(body),
          Connection: "close",
        },
      }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({
          status: res.statusCode || 0,
          text: Buffer.concat(chunks).toString("utf8"),
        }));
      });
      req.on("error", reject);
      req.setTimeout(timeoutMs, () => req.destroy(new Error("OAuth 令牌接口超时")));
      req.end(body);
    });
  };

  if (!signal) return run();
  if (signal.aborted) throw new Error("授权已取消");
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error("授权已取消"));
    signal.addEventListener("abort", onAbort, { once: true });
    run().then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

async function postTokenEndpoint({ tokenUrl, contentType, body, proxy = "", fetcher = null, signal }) {
  const headers = {
    "Content-Type": contentType,
    Accept: "application/json",
    "User-Agent": "codex_cli_rs/0.164.0",
  };
  let status = 0;
  let text = "";

  if (typeof fetcher === "function") {
    const response = await fetcher(tokenUrl, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: signal || AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    status = response.status;
    text = await response.text();
  } else {
    const resolvedProxy = resolveProxyEnv(proxy);
    const parsedTarget = new URL(tokenUrl);
    const isLoopbackTarget = ["127.0.0.1", "localhost", "::1"].includes(parsedTarget.hostname);
    if (resolvedProxy && !isLoopbackTarget) {
      const res = await postViaProxy({ targetUrl: tokenUrl, proxyUrl: resolvedProxy, headers, body, signal });
      status = res.status;
      text = res.text;
    } else {
      const response = await fetch(tokenUrl, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: signal || AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      });
      status = response.status;
      text = await response.text();
    }
  }

  let parsed = {};
  try { parsed = JSON.parse(text || "{}"); } catch {}
  if (status < 200 || status >= 300) {
    const detail = parsed?.error_description || parsed?.detail || parsed?.message ||
      (typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message) || `HTTP ${status}`;
    throw new Error(`OAuth 令牌换取失败 (${status})：${String(detail).slice(0, 180)}`);
  }
  return parsed;
}

export async function refreshCodexToken({
  refreshToken,
  tokenUrl = CODEX_TOKEN_URL,
  clientId = CODEX_CLIENT_ID,
  proxy = "",
  fetcher = null,
  signal,
} = {}) {
  const rt = String(refreshToken || "").trim();
  if (!rt) throw new Error("缺少 refresh_token，无法自动续期");
  const body = JSON.stringify({
    client_id: clientId,
    grant_type: "refresh_token",
    refresh_token: rt,
    refresh_reason: "scheduled",
  });
  const tok = await postTokenEndpoint({
    tokenUrl,
    contentType: "application/json",
    body,
    proxy,
    fetcher,
    signal,
  });
  const accessToken = String(tok.access_token || "").trim();
  if (!accessToken) throw new Error("刷新 OAuth 令牌未返回新的 access_token");
  return {
    accessToken,
    refreshToken: String(tok.refresh_token || "").trim() || rt,
    idToken: String(tok.id_token || "").trim(),
  };
}
