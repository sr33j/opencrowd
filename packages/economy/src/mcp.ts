// The MCP SDK is loaded when a server is first connected, not by every process
// that starts (FAST_START.md).
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpServerConfig } from "@opencrowd/core";

/**
 * One long-lived MCP connection per vendor process. Calls are never
 * auto-retried: a transport failure on a state-changing call is ambiguous —
 * the vendor may or may not have executed it — and is reported as such.
 */

const CALL_TIMEOUT_MS = 5 * 60 * 1000;

export interface McpCallResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  /** True when the failure happened in transport: the call may or may not have executed. */
  transportError?: boolean;
}

export interface McpConnectionOptions {
  /** Test hook: supply a transport (e.g. InMemory) instead of spawning a stdio command. */
  transportFactory?: (config: McpServerConfig) => Transport;
  log?: (message: string) => void;
}

export class McpConnection {
  private client?: Client;
  private connecting?: Promise<Client>;
  private instructionsText?: string;

  constructor(
    readonly name: string,
    private readonly config: McpServerConfig,
    private readonly options: McpConnectionOptions = {}
  ) {}

  /** The command line this connection spawns, for error messages. */
  command(): string {
    return [this.config.command, ...this.config.args].join(" ");
  }

  instructions(): string | undefined {
    return this.instructionsText;
  }

  async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    let client: Client;
    try {
      client = await this.connect();
    } catch (error) {
      return { ok: false, error: `${this.name} is unavailable: ${(error as Error).message}` };
    }
    try {
      const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS, signal });
      const body = parseToolContent(result.content);
      if (result.isError) {
        return { ok: false, error: typeof body === "string" ? body : JSON.stringify(body) };
      }
      return { ok: true, data: body };
    } catch (error) {
      // Drop the client so the NEXT call reconnects; this call is not retried.
      this.client = undefined;
      return {
        ok: false,
        transportError: true,
        error: `${this.name}.${tool} failed: ${(error as Error).message}. The call was not retried; if it may have changed state (a payment or transfer), verify before calling again.`
      };
    }
  }

  async close(): Promise<void> {
    await this.client?.close().catch(() => undefined);
    this.client = undefined;
    this.connecting = undefined;
  }

  async connect(): Promise<Client> {
    if (this.client) {
      return this.client;
    }
    if (!this.connecting) {
      this.connecting = (async () => {
        this.options.log?.(`connecting MCP server ${this.name} (${this.config.command} ${this.config.args.join(" ")})`);
        const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
        const transport = this.options.transportFactory
          ? this.options.transportFactory(this.config)
          : new (await import("@modelcontextprotocol/sdk/client/stdio.js")).StdioClientTransport({ command: this.config.command, args: this.config.args, stderr: "ignore" });
        const client = new Client({ name: "opencrowd", version: "0.1.0" });
        await client.connect(transport);
        this.client = client;
        this.instructionsText = client.getInstructions();
        return client;
      })();
      this.connecting.catch(() => {
        this.connecting = undefined;
      });
    }
    return this.connecting;
  }
}

function parseToolContent(content: unknown): unknown {
  if (!Array.isArray(content)) {
    return content;
  }
  const texts = content
    .filter((block) => block && typeof block === "object" && (block as { type?: unknown }).type === "text")
    .map((block) => String((block as { text?: unknown }).text ?? ""));
  if (texts.length <= 1) {
    return parseMaybeJson(texts[0] ?? "");
  }
  // Multiple text blocks are distinct values (AgentCash's fetch returns the
  // response body and a payment-metadata object as separate blocks); joining
  // them would corrupt both, so each block is parsed on its own.
  return texts.map(parseMaybeJson);
}

function parseMaybeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
