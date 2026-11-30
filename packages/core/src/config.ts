import { DEFAULT_PER_CALL_ATOMIC, DEFAULT_PER_QUERY_ATOMIC } from "@opencrowd/protocol";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWrite, resolveAgentPaths, type AgentPaths } from "./paths.js";
import type { ApprovalMode } from "./types.js";

export interface McpServerConfig {
  command: string;
  args: string[];
  /** Optional tool allowlist; empty/absent means every vendor tool is exposed. */
  allow?: string[];
}

/** Per-provider default model preferences: exact ID, "auto", or "off" (submodel only). */
export interface ProviderModelDefaults {
  model: string;
  submodel: string;
}

export interface OpenCrowdConfig {
  /** Persisted schema version for deterministic upgrades. */
  configVersion: 3;
  /** Vendor MCP servers (AgentCash, CrowdCode). Pin versions. */
  mcpServers: Record<string, McpServerConfig>;
  /** Default LLM provider for new sessions. */
  provider: "blockrun" | "openrouter-x402-proxy" | "venice" | "venice-direct" | "openrouter";
  blockrun: ProviderModelDefaults;
  "openrouter-x402-proxy": ProviderModelDefaults;
  /** Venice through CrowdCode's per-call x402 service. */
  venice: ProviderModelDefaults;
  /** Venice itself, with the wallet's own prepaid credit. */
  "venice-direct": ProviderModelDefaults;
  openrouter: ProviderModelDefaults;
  /** OpenAI-compatible, x402-metered proxy fronting OpenRouter-grade serving. */
  openrouterX402ProxyUrl: string;
  /** Per-request LLM timeout; reasoning models can think for minutes. */
  llmTimeoutMs: number;
  /** Automatic spending limit for every model or paid tool call. */
  llmMaxCostCentsPerCall: number;
  /** Ceiling for one automatic Venice credit top-up; also bounded by session allowance. */
  veniceMaxTopUpCents: number;
  /** Default per-query automatic spend limit in cents; local policy, not funds. */
  defaultBudgetCents: number;
  /** Default external-service approval mode for new sessions. */
  approval: ApprovalMode;
  /**
   * Preferred settlement network when a service offers several. Its offer wins
   * whenever present; otherwise the first of Base, Solana and Tempo (MPP) the
   * wallet's balance covers. `solana` pays x402 through AgentCash's Solana
   * account; `monad` pays eip155:143 USDC natively and is used only when set.
   */
  paymentNetwork: PaymentNetwork;
}

export type PaymentNetwork = "base" | "solana" | "monad";
export const PAYMENT_NETWORKS: readonly PaymentNetwork[] = ["base", "solana", "monad"];

export const DEFAULT_CONFIG: OpenCrowdConfig = {
  configVersion: 3,
  mcpServers: {
    agentcash: { command: "npx", args: ["--yes", "agentcash@0.17"] },
    // 0.13.6 and later install without onnxruntime-node's native download,
    // whose Linux x64 asset 404s: 0.9.1 could not start on Linux at all.
    // 0.13.11 exits when its stdin closes, so it is never left orphaned.
    crowdcode: { command: "npx", args: ["--yes", "crowdcode-mcp@0.13.11"] }
  },
  // GAIA provider benchmark (2026-08-25): same-model BlockRun matched the
  // current route's accuracy and completed the sample 6.7x faster. The
  // current x402 route remains the bounded per-call rescue provider.
  provider: "blockrun",
  blockrun: { model: "openai/gpt-5.6-sol", submodel: "openai/gpt-5.6-luna" },
  "openrouter-x402-proxy": { model: "openai/gpt-5.6-sol", submodel: "openai/gpt-5.6-luna" },
  // Venice defaults are benchmark-informed (GAIA smoke, 2026-08): sonnet led
  // answered-accuracy at 4-11c/question; deepseek-v4-flash subagents were
  // near-free with high cache-hit rates.
  venice: { model: "claude-sonnet-4-6", submodel: "deepseek-v4-flash" },
  "venice-direct": { model: "claude-sonnet-4-6", submodel: "deepseek-v4-flash" },
  openrouter: { model: "auto", submodel: "auto" },
  openrouterX402ProxyUrl: "https://x402-tokens.fly.dev/v1",
  llmTimeoutMs: 300_000,
  llmMaxCostCentsPerCall: Number(DEFAULT_PER_CALL_ATOMIC) / 10000,
  // Venice credit is deposit-only (no withdrawals), so keep single top-ups
  // small; in ask mode each top-up additionally requires user confirmation.
  veniceMaxTopUpCents: 500,
  defaultBudgetCents: Number(DEFAULT_PER_QUERY_ATOMIC) / 10000,
  approval: "auto",
  paymentNetwork: "base"
};

export function configDir(paths?: AgentPaths): string {
  return (paths ?? resolveAgentPaths()).config;
}

export function configPath(paths?: AgentPaths): string {
  return join(configDir(paths), "config.json");
}

export async function loadConfig(paths?: AgentPaths): Promise<OpenCrowdConfig> {
  try {
    const text = await readFile(configPath(paths), "utf8");
    return normalizeConfig(JSON.parse(text));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return { ...DEFAULT_CONFIG };
  }
}

export async function saveConfig(config: OpenCrowdConfig, paths?: AgentPaths): Promise<void> {
  await mkdir(dirname(configPath(paths)), { recursive: true });
  await atomicWrite(configPath(paths), `${JSON.stringify(config, null, 2)}\n`);
}

export async function updateConfig(patch: Partial<OpenCrowdConfig>): Promise<OpenCrowdConfig> {
  const next = { ...(await loadConfig()), ...patch };
  await saveConfig(next);
  return next;
}

/** CrowdCode pins earlier releases shipped as the default; a config holding one follows the current default. */
export const SHIPPED_CROWDCODE_PINS: readonly string[] = ["0.5", "0.5.2", "0.5.3", "0.6.0", "0.7.0", "0.8.0", "0.9.0", "0.9.1"];

function normalizeConfig(value: unknown): OpenCrowdConfig {
  const raw = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const legacyProvider = raw.provider === "x402";
  // An `x402` config with no BlockRun section predates 0.3.0, when x402 was
  // the shipped default. Upgrade that default to BlockRun. A later config
  // that explicitly selected the legacy alias already contains BlockRun
  // defaults and is normalized to the proxy's canonical name instead.
  const provider = legacyProvider && raw.blockrun === undefined
    ? "blockrun"
    : normalizeConfigProvider(raw.provider) ?? DEFAULT_CONFIG.provider;
  const proxyDefaults = providerDefaults(
    raw["openrouter-x402-proxy"] ?? raw.x402,
    DEFAULT_CONFIG["openrouter-x402-proxy"]
  );
  const mcpServers = recordValue(raw.mcpServers);
  const servers = { ...DEFAULT_CONFIG.mcpServers, ...mcpServers } as OpenCrowdConfig["mcpServers"];
  // Upgrade previously shipped defaults, preserving other custom pins, commands,
  // allowlists, and extra vendor options.
  if (servers.crowdcode?.command === "npx" &&
      SHIPPED_CROWDCODE_PINS.some(version => JSON.stringify(servers.crowdcode!.args) === JSON.stringify(["--yes", `crowdcode-mcp@${version}`]))) {
    servers.crowdcode = { ...servers.crowdcode, args: [...DEFAULT_CONFIG.mcpServers.crowdcode!.args] };
  }
  return {
    configVersion: 3,
    mcpServers: servers,
    provider,
    blockrun: providerDefaults(raw.blockrun, DEFAULT_CONFIG.blockrun),
    "openrouter-x402-proxy": proxyDefaults,
    venice: providerDefaults(raw.venice, DEFAULT_CONFIG.venice),
    "venice-direct": providerDefaults(raw["venice-direct"], DEFAULT_CONFIG["venice-direct"]),
    openrouter: providerDefaults(raw.openrouter, DEFAULT_CONFIG.openrouter),
    openrouterX402ProxyUrl: stringValue(raw.openrouterX402ProxyUrl)
      ?? stringValue(raw.x402ProxyUrl)
      ?? DEFAULT_CONFIG.openrouterX402ProxyUrl,
    llmTimeoutMs: numberValue(raw.llmTimeoutMs) ?? DEFAULT_CONFIG.llmTimeoutMs,
    llmMaxCostCentsPerCall: raw.configVersion === 3 ? numberValue(raw.llmMaxCostCentsPerCall) ?? DEFAULT_CONFIG.llmMaxCostCentsPerCall : DEFAULT_CONFIG.llmMaxCostCentsPerCall,
    veniceMaxTopUpCents: numberValue(raw.veniceMaxTopUpCents) ?? DEFAULT_CONFIG.veniceMaxTopUpCents,
    defaultBudgetCents: raw.configVersion === 3 ? numberValue(raw.defaultBudgetCents) ?? DEFAULT_CONFIG.defaultBudgetCents : DEFAULT_CONFIG.defaultBudgetCents,
    approval: raw.approval === "off" ? "off" : raw.configVersion === 3 && raw.approval === "ask" ? "ask" : "auto",
    paymentNetwork: parsePaymentNetwork(raw.paymentNetwork) ?? DEFAULT_CONFIG.paymentNetwork
  };
}

export function parsePaymentNetwork(value: unknown): PaymentNetwork | undefined {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : undefined;
  if (normalized === "monad" || normalized === "eip155:143") return "monad";
  if (normalized === "solana" || normalized === "solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp") return "solana";
  if (normalized === "base" || normalized === "eip155:8453") return "base";
  return undefined;
}

/** `OPENCROWD_PAYMENT_NETWORK` (also set by `--payment-network`) overrides the config. */
export function resolvePaymentNetwork(config?: Pick<OpenCrowdConfig, "paymentNetwork">): PaymentNetwork {
  const env = process.env.OPENCROWD_PAYMENT_NETWORK;
  if (env !== undefined && env.trim() !== "") {
    const parsed = parsePaymentNetwork(env);
    if (!parsed) throw new Error(`OPENCROWD_PAYMENT_NETWORK must be ${PAYMENT_NETWORKS.join(", ")}`);
    return parsed;
  }
  return config?.paymentNetwork ?? DEFAULT_CONFIG.paymentNetwork;
}

function normalizeConfigProvider(value: unknown): OpenCrowdConfig["provider"] | undefined {
  if (value === "x402") return "openrouter-x402-proxy";
  return value === "blockrun" || value === "openrouter-x402-proxy" || value === "venice" || value === "venice-direct" || value === "openrouter"
    ? value
    : undefined;
}

function providerDefaults(value: unknown, fallback: ProviderModelDefaults): ProviderModelDefaults {
  const record = recordValue(value);
  return {
    model: stringValue(record?.model) ?? fallback.model,
    submodel: stringValue(record?.submodel) ?? fallback.submodel
  };
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
