import { execFileSync } from "node:child_process";
import { loadConfig, resolvePaymentNetwork, type McpServerConfig } from "@opencrowd/core";
import { McpConnection } from "./mcp.js";
import { McpAgentCashAdapter, type AgentCashAdapter } from "./agentcash.js";
import { McpCrowdCodeAdapter, type CrowdCodeAdapter } from "./crowdcode.js";

/**
 * Process-wide economy runtime: one long-lived AgentCash connection and one
 * long-lived CrowdCode connection, shared by every session in the process.
 */

export interface EconomyRuntime {
  agentcash: AgentCashAdapter;
  crowdcode: CrowdCodeAdapter;
  /** Vendor-published usage instructions for the prompt (stable text only). */
  instructions(): string[];
  close(): Promise<void>;
}

let shared: EconomyRuntime | undefined;
let sharedPromise: Promise<EconomyRuntime> | undefined;

export async function sharedEconomyRuntime(log?: (message: string) => void): Promise<EconomyRuntime> {
  if (shared) {
    return shared;
  }
  if (!sharedPromise) {
    sharedPromise = (async () => {
      const config = await loadConfig();
      const agentcashConfig = config.mcpServers.agentcash;
      const crowdcodeConfig = config.mcpServers.crowdcode;
      if (!agentcashConfig || !crowdcodeConfig) {
        throw new Error("config.mcpServers must define both `agentcash` and `crowdcode`");
      }
      const agentcashConnection = new McpConnection("agentcash", resolvePinnedCommand(agentcashConfig, "agentcash"), { log });
      const crowdcodeConnection = new McpConnection("crowdcode", resolvePinnedCommand(crowdcodeConfig, "crowdcode-mcp"), { log });
      await connectAll([agentcashConnection, crowdcodeConnection]);
      shared = {
        agentcash: new McpAgentCashAdapter(agentcashConnection, { paymentNetwork: resolvePaymentNetwork(config) }),
        crowdcode: new McpCrowdCodeAdapter(crowdcodeConnection),
        instructions: () => [agentcashConnection, crowdcodeConnection]
          .map((connection) => connection.instructions())
          .filter((text): text is string => Boolean(text))
          .map((text, index) => `Instructions from the ${index === 0 ? "agentcash" : "crowdcode"} vendor:\n${text.slice(0, 16000)}`),
        close: async () => {
          await Promise.all([agentcashConnection.close(), crowdcodeConnection.close()]);
          shared = undefined;
          sharedPromise = undefined;
        }
      };
      return shared;
    })();
    sharedPromise.catch(() => {
      sharedPromise = undefined;
    });
  }
  return sharedPromise;
}

/**
 * Start every vendor or none. When one cannot start, the ones that did are
 * closed: their child processes would otherwise keep the CLI alive after it
 * finished (`opencrowd doctor` and headless runs never exited). The error
 * names the vendor that failed, so `doctor` does not blame AgentCash for
 * CrowdCode.
 */
async function connectAll(connections: McpConnection[]): Promise<void> {
  const results = await Promise.allSettled(connections.map((connection) => connection.connect()));
  const failed = results.flatMap((result, index) => result.status === "rejected"
    ? [`${connections[index]!.name} vendor could not start (${connections[index]!.command()}): ${(result.reason as Error)?.message ?? String(result.reason)}`]
    : []);
  if (failed.length === 0) return;
  await Promise.all(connections.map((connection) => connection.close()));
  throw new Error(failed.join("; "));
}

/**
 * Prefer a pinned installed binary over running `npx` on every startup:
 * `npx` re-resolves the package (and may hit the network) each launch. When
 * the vendor binary is already installed on PATH, spawn it directly.
 */
export function resolvePinnedCommand(config: McpServerConfig, binaryName: string): McpServerConfig {
  // CrowdCode's configured version is part of the review contract. An arbitrary
  // PATH installation must not silently override the pinned npm release.
  if (binaryName === "crowdcode-mcp") return config;
  if (config.command !== "npx") {
    return config;
  }
  try {
    const lookup = process.platform === "win32" ? "where" : "which";
    // `which` reports a miss on stderr; inherited, that line lands in the TUI.
    const resolved = execFileSync(lookup, [binaryName], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n")[0];
    if (resolved) {
      return { command: resolved, args: [] };
    }
  } catch {
    // Not installed globally; fall back to the pinned npx invocation.
  }
  return config;
}

export async function closeSharedEconomyRuntime(): Promise<void> {
  const runtime = shared;
  shared = undefined;
  sharedPromise = undefined;
  await runtime?.close();
}
