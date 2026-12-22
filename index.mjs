/**
 * Standalone Magpie GUI and token-pool providers (OpenAI账号池).
 * GUI entry runs in the plugin-host and serves its own sandboxed page.
 * Primary import and management live in the left-sidebar page (OpenAI账号池).
 */
import { CODEX_BASE, discoverPoolModels, poolFetch } from "./lib/codex-pool.mjs";
import { GUI_PORT, startGuiServer } from "./lib/gui-service.mjs";
import { createPoolConnector, POOL_MARKER, POOL_PROVIDER } from "./lib/pool-connection.mjs";
import { nativeImportMethod } from "./lib/provider-native-signin.mjs";
import { DEFAULT_NEW_ACCOUNT_WEIGHT, normalizeNewAccountWeight } from "./lib/official-provider-status.mjs";

let sharedClient = null;
let sharedConnector = null;
let sharedActiveKey = null;

function ensurePoolConnector(ctx) {
  if (typeof ctx?.magpie?.account === "function") {
    sharedActiveKey = () => String(ctx.magpie.account(POOL_PROVIDER) || "");
  }
  if (typeof ctx?.client?.auth?.set === "function" &&
      typeof ctx?.client?.auth?.remove === "function") {
    if (!sharedConnector || sharedClient !== ctx.client) {
      sharedClient = ctx.client;
      sharedConnector = createPoolConnector(ctx.client, {
        getActiveKey: () => (sharedActiveKey ? sharedActiveKey() : ""),
      });
    }
  }
  return sharedConnector;
}

function slotFromAuth(auth) {
  const slot = auth?.metadata?.poolSlot;
  return typeof slot === "string" && /^s[0-9a-f]{6,16}$/i.test(slot) ? slot : "";
}

export const OpenAIPoolGuiPlugin = async (ctx, options) => {
  const raw = options?.port ?? GUI_PORT;
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new Error("OpenAI账号池 GUI: invalid service port");
  const connection = ensurePoolConnector(ctx) || createPoolConnector(ctx.client);
  // The GUI port is normally held by the previous host, which is still
  // shutting down: a host restart overlaps the two for a moment.
  // startGuiServer waits for the port, so the plugin load does not: the
  // pool's provider side needs no GUI service and its models hook must
  // register at once ("OpenAI账号池 has no endpoint configured" otherwise).
  const newAccountWeight = normalizeNewAccountWeight(options?.newAccountWeight, DEFAULT_NEW_ACCOUNT_WEIGHT);
  startGuiServer({ port, newAccountWeight, onPoolChange: () => connection.sync() }).catch(async (error) => {
    const message = "OpenAI账号池 GUI service could not start (" +
      String(error?.message || error) + "); the pool provider stays available, " +
      "the sidebar page is unavailable until the plugin host restarts";
    try {
      await ctx?.client?.app?.log?.({
        body: { service: "openai-pool", level: "warn", message },
      });
    } catch {
      // A log that cannot be written must not stop the plugin from loading.
    }
  });
  // Restore Magpie's per-account local-pool slots automatically after
  // restarting. A corrupt vault must not make the GUI inaccessible.
  try {
    await connection.sync();
  } catch {
    await ctx.client.app.log({
      body: { service: "openai-pool", level: "warn",
        message: "Could not restore local account-pool state; inspect GUI pool storage" },
    }).catch(() => {});
  }
  return {};
};

/**
 * Separate, multi-account access-token pool mode.
 * Every admitted vault account is synchronized to its own Magpie Providers
 * account row, allowing individual selection, preferred routing, and failover.
 */
export const OpenAIPoolPlugin = async (ctx = {}, options = {}) => {
  const connector = ensurePoolConnector(ctx);
  const newAccountWeight = normalizeNewAccountWeight(options?.newAccountWeight, DEFAULT_NEW_ACCOUNT_WEIGHT);
  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[POOL_PROVIDER] ??= {
        name: "OpenAI账号池",
        npm: "@ai-sdk/openai",
        api: CODEX_BASE,
        models: {},
      };
      cfg.provider["gptfree-pool"] ??= cfg.provider[POOL_PROVIDER];
    },
    auth: {
      provider: POOL_PROVIDER,
      maxConcurrency: 2,
      // Multi-account management stays enabled so every pooled account gets its
      // own toggleable row in Magpie Providers. Official sign-in remains owned
      // by Magpie/Codex. This plugin only adds local TXT account import and
      // account-pool management.
      methods: [
        nativeImportMethod({
          ...(connector ? { server: () => startGuiServer({ port: GUI_PORT, newAccountWeight,
            onPoolChange: () => sharedConnector?.sync() }) } : {}),
          syncPool: () => sharedConnector?.sync(),
          claimSlotKey: (slot, key) => sharedConnector?.claimKey(slot, key),
          activeKey: () => (sharedActiveKey ? sharedActiveKey() : ""),
        }),
      ],
      async loader(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "api") return {};
        const preferredSlot = slotFromAuth(auth);
        return {
          baseURL: CODEX_BASE,
          apiKey: POOL_MARKER,
          fetch: (input, init) => poolFetch(input, init, { preferredSlot }),
        };
      },
    },
    provider: {
      id: POOL_PROVIDER,
      async models(_provider, { auth } = {}) {
        if (auth?.type !== "api") return {};
        return discoverPoolModels({ preferredSlot: slotFromAuth(auth) });
      },
    },
  };
};

export const GPTFreeGuiPlugin = OpenAIPoolGuiPlugin;
export const GPTFreePoolPlugin = OpenAIPoolPlugin;
