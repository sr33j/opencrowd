import { MAX_REASONING_CHARS, FinancialStateSchema, parseNetworkBalances, type FinancialState, ContextWindowExceeded, isContextWindowError, isRequestTooLargeError, upstreamRefusalSummary, MODEL_SELLER_REQUEST_MAX_BYTES, MODEL_BRIDGE_TIMEOUT_MS, HOSTED_TOOL_BRIDGE_TIMEOUT_MS, HOSTED_CONTROL_TOOL_TIMEOUT_MS, SERVICE_RESPONSE_MAX_BYTES } from "@opencrowd/protocol";
import { request } from "node:http";
import { isAbsolute } from "node:path";
import { OPEN_CROWD_TOOLS, RunBudgetReached, hostOffers, readArtifact, type ToolResult } from "@opencrowd/core";
import { boundResponse } from "@opencrowd/economy";
import type { DynamicToolDefinition, LlmProvider, LlmResponse } from "./index.js";
import { type HostedToolExecutor } from "./worker.js";
import { RuntimePause, pauseFunding } from "./pause.js";
import { chatOnlyMessages } from "./chat-only.js";

/** A definitive request failure with resolved payment state; fail with the
 * gateway's message instead of pausing for reconciliation. */
export class HostedRequestError extends Error {
  constructor(readonly code: string, readonly status: number, message: string,
    /** The seller's own refusal, when the gateway relayed one. */
    readonly upstream?: { status: number; code: string }) {
    super(message);
    this.name = "HostedRequestError";
  }
  /** What the owner reads as the run's summary; undefined keeps the generic copy. */
  get summary(): string | undefined {
    return upstreamRefusalSummary(this);
  }
}

/** Narrow local transport. The supervisor owns remote authorization; neither
 * model code nor the agent subprocess receives wallet or gateway credentials.
 * `extraTools` are the run's dynamic (economy gateway) definitions, advertised
 * to the hosted model alongside the built-in tools. */
export function createHostedProvider(options: { socketPath: string; runId: string; sessionId: string; extraTools?: DynamicToolDefinition[];
  /** A chat-only model is sent no tools, and a history without tool calls (`chat-only.ts`). */
  chatOnly?: boolean }): LlmProvider {
  if (!isAbsolute(options.socketPath)) throw new Error("Hosted bridge socket must be absolute");
  // list_files is read_file on a folder: its slot is publish_site's, within MODEL_MAX_TOOLS (SRI-166).
  const tools = options.chatOnly ? [] : [...OPEN_CROWD_TOOLS.filter(tool => !["spawn_subagent", "check_subagents", "list_files"].includes(tool.name) && hostOffers(tool.name)).map(tool => tool.name === "get_budget_status"
    ? { ...tool, description: "Read authoritative hosted finances in full: live USDC wallet balance per network, settled inference and service spending for this run, pending holds, and the runway (what a model call costs and how many are left)." } : tool), ...(options.extraTools ?? [])];
  return {
    async complete(messages, context) {
      const operationId = context?.operationId;
      if (!operationId?.startsWith(`${options.runId}:llm:`)) throw new Error("Hosted model operation scope is missing");
      // `stream` asks the supervisor for the reply's text as it arrives, as
      // NDJSON lines before the usual answer (FAST_START.md). An older
      // supervisor ignores it and answers with one JSON body, read below as before.
      const streaming = typeof context?.onTextDelta === "function";
      const body = JSON.stringify({ runId: options.runId, sessionId: options.sessionId, operationId, messages: (options.chatOnly ? chatOnlyMessages(messages) : messages).map(({ contextArchive: _archive, ...message }) => message), tools,
        ...(streaming ? { stream: true } : {}),
        // Only a turn asked again after its tool call was cut off; the gateway bounds it by the model's ceiling.
        ...(context?.maxOutputTokens ? { maxOutputTokens: context.maxOutputTokens } : {}) });
      // Too big for the seller is a conversation to compact, not a run to end:
      // the shared loop trims and asks again rather than failing here.
      if (Buffer.byteLength(body) > MODEL_SELLER_REQUEST_MAX_BYTES)
        throw new ContextWindowExceeded(`Hosted request is ${Buffer.byteLength(body)} bytes, above the ${MODEL_SELLER_REQUEST_MAX_BYTES} a seller accepts`);
      const result = await new Promise<any>((resolve, reject) => {
        const req = request({ socketPath: options.socketPath, path: "/model", method: "POST", signal: context?.signal,
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, res => {
          const chunks: Buffer[] = []; let bytes = 0;
          const lines = streaming && res.statusCode === 200 && String(res.headers["content-type"] ?? "").startsWith("application/x-ndjson");
          let pending = "", final: unknown;
          // One line is one event: `{"type":"delta","text":…}` while the model
          // writes, then `{"type":"final",…}` carrying exactly the body a
          // non-streaming answer would have had.
          const line = (raw: string) => {
            if (!raw.trim()) return;
            const event = JSON.parse(raw);
            if (event?.type === "delta" && typeof event.text === "string") { try { context!.onTextDelta!(event.text); } catch { /* a viewer's fault never ends a paid call */ } }
            // The model's reasoning, where its provider returns it readable, before its reply.
            else if (event?.type === "reasoning" && typeof event.text === "string") { try { context?.onReasoningDelta?.(event.text); } catch { /* as above */ } }
            else if (event?.type === "final") { const { type: _type, ...rest } = event; final = rest; }
          };
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            // The deltas repeat the reply's text once more before the final body.
            if (bytes > (lines ? 2 : 1) * 1024 * 1024) { res.destroy(new Error("Hosted response exceeds 1 MiB")); return; }
            if (!lines) { chunks.push(chunk); return; }
            pending += chunk.toString("utf8");
            let at: number;
            while ((at = pending.indexOf("\n")) >= 0) {
              const raw = pending.slice(0, at); pending = pending.slice(at + 1);
              try { line(raw); } catch (error) { res.destroy(error as Error); return; }
            }
          });
          res.on("error", reject);
          res.on("end", () => {
            try {
              if (lines) {
                line(pending);
                if (final === undefined) throw new Error("Hosted stream ended without an answer");
                // An answer that came after the text had started streaming
                // carries the status it would have had as a plain response.
                const { httpStatus, ...answer } = final as { httpStatus?: number } & Record<string, unknown>;
                if (httpStatus !== undefined && httpStatus !== 200)
                  throw rejectedRequest(httpStatus, JSON.stringify(answer)) ?? new Error("Hosted bridge request failed");
                resolve(answer);
                return;
              }
              const text = Buffer.concat(chunks).toString("utf8");
              if (res.statusCode !== 200) throw rejectedRequest(res.statusCode ?? 0, text) ?? new Error("Hosted bridge request failed");
              resolve(JSON.parse(text));
            } catch (error) { reject(error); }
          });
        });
        req.setTimeout(MODEL_BRIDGE_TIMEOUT_MS, () => req.destroy(new Error("Hosted bridge timed out")));
        // The idle timer above cannot end a reply that keeps trickling, and a
        // model call this process never stops waiting for is a run the owner
        // never hears back from. The pause below is the honest answer.
        const total = setTimeout(() => req.destroy(new Error("Hosted bridge exceeded its total deadline")), MODEL_BRIDGE_TIMEOUT_MS);
        total.unref?.();
        req.once("close", () => clearTimeout(total));
        req.on("error", reject); req.end(body);
      }).catch(error => {
        if (context?.signal?.aborted || error instanceof HostedRequestError || error instanceof ContextWindowExceeded || error instanceof RunBudgetReached) throw error;
        // An interrupted bridge may have submitted payment. Pause this exact
        // operation; never switch providers or create a fresh purchase.
        throw new RuntimePause("payment_unknown", operationId, "Model request interrupted; payment status needs reconciliation.");
      });
      if (result.status === "context_exceeded" && result.operationId === operationId && ["settled", "unpaid"].includes(result.payment))
        throw new ContextWindowExceeded("Provider context window exceeded");
      if (result.status === "paused") {
        if (!["waiting_for_approval", "waiting_for_funds", "waiting_for_delegation", "payment_unknown"].includes(result.outcome)
          || result.operationId !== operationId) throw new Error("Invalid hosted pause response");
        // A funds pause's amounts let the loop ask a raised turn again within the wallet (fittedOutputTokens).
        throw new RuntimePause(result.outcome, operationId, String(result.message ?? "Run paused"),
          result.outcome === "waiting_for_funds" ? pauseFunding(result.funding) : undefined);
      }
      if (result.status !== "complete" || typeof result.response?.content !== "string" || !Array.isArray(result.response.toolCalls))
        throw new Error("Invalid hosted model response");
      for (const call of result.response.toolCalls) {
        if (typeof call.id !== "string" || !call.id || typeof call.name !== "string" || !call.arguments
          || typeof call.arguments !== "object" || Array.isArray(call.arguments)) throw new Error("Invalid hosted tool call");
        // A call whose arguments were not JSON arrives with its raw text, and
        // is answered with a tool error rather than failing the paid response.
        if (call.invalidArguments !== undefined && typeof call.invalidArguments !== "string") delete call.invalidArguments;
      }
      // The gateway asked another model because this one could not serve (SRI-166).
      const fallback = result.fallback && typeof result.fallback === "object" && typeof result.fallback.from === "string" && typeof result.fallback.to === "string"
        ? { from: String(result.fallback.from), to: String(result.fallback.to), ...(typeof result.fallback.reason === "string" ? { reason: result.fallback.reason.slice(0, 300) } : {}) }
        : undefined;
      // The reasoning whole, for an answer that came in one body; bounded like the gateway bounds it.
      const reasoning = typeof result.response.reasoning === "string" && result.response.reasoning.trim()
        ? result.response.reasoning.slice(0, MAX_REASONING_CHARS) : undefined;
      const { reasoning: _reasoning, ...response } = result.response;
      return { ...response, ...(fallback ? { fallback } : {}), ...(reasoning ? { reasoning } : {}) } as LlmResponse;
    }
  };
}

/** Unpaid rejections and saved, settled model failures need no reconciliation. */
function rejectedRequest(status: number, text: string): Error | undefined {
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object") return undefined;
    if (body.paid === true && body.error === "model_failed")
      return new HostedRequestError("model_failed", status, String(body.message ?? "The model response failed after payment settled. Its receipt is saved."));
    if (body.paid !== false) return undefined;
    // A scheduled run at its own budget: nothing was bought, and the run ends here.
    if (body.error === "run_budget_reached")
      return new RunBudgetReached(typeof body.message === "string" && body.message ? body.message : "This run reached its budget.");
    // What the seller itself refused, when the gateway relayed its verdict
    // rather than inventing one of its own.
    const upstream = body.upstream && typeof body.upstream === "object" && typeof body.upstream.code === "string"
      ? { status: Number(body.upstream.status) || status, code: body.upstream.code } : undefined;
    const refusal = { code: upstream?.code ?? body.error, message: body.message };
    if (isContextWindowError(refusal)) return new ContextWindowExceeded(String(body.message ?? "Provider context window exceeded"));
    // A body this seller will not take is the same problem as a window it will
    // not fill, and has the same answer: compact the conversation and ask again.
    if (isRequestTooLargeError(refusal, upstream?.status ?? status))
      return new ContextWindowExceeded(String(body.message ?? "The model provider refused this request as too large"));
    const code = typeof body.error === "string" && body.error ? body.error : `http_${status}`;
    return new HostedRequestError(code, status, typeof body.message === "string" && body.message ? body.message : `The model request was rejected (${code})`, upstream);
  } catch { return undefined; }
}

/** Upper bound on one supervisor-executed tool request, including inlined source. */
const HOSTED_TOOL_REQUEST_BYTES = 1024 * 1024;

export interface HostedBridgeOptions { socketPath: string; runId: string; sessionId: string }

/** Diagnostic reads must never turn an already-paid answer into a retry. */
export async function readHostedFinancialState(options: HostedBridgeOptions): Promise<FinancialState> {
  try {
    const reply = await postHostedTool(options, "economy.balance", {}, { timeoutMs: 10000 });
    const data = reply.data as { financial_state?: unknown; networks?: unknown } | undefined;
    const parsed = FinancialStateSchema.safeParse(data?.financial_state);
    if (reply.ok && parsed.success && parsed.data.status === "available" && parsed.data.run_id === options.runId) {
      // Control may report per-network balances beside the snapshot rather than inside it.
      const networks = parsed.data.wallet.networks ?? parseNetworkBalances(data?.networks);
      return networks ? { ...parsed.data, wallet: { ...parsed.data.wallet, networks } } : parsed.data;
    }
  } catch { /* unavailable is explicit; never fall back to local accounting */ }
  return { status: "unavailable", reason: "Hosted financial state could not be read. Do not infer balance or spending from the local session budget." };
}

/** The supervisor's reply to `POST /tool`: a tool result, optionally with a machine-readable failure code. */
export interface HostedToolReply { ok: boolean; data?: unknown; error?: string; code?: string }

/**
 * One bounded `POST /tool` on the credential-free supervisor socket. Rejects
 * on oversize, transport failure, a non-200 status, or a malformed reply;
 * callers decide whether a lost reply is harmless (deploys) or ambiguous
 * (payments).
 */
/** The runtime gave up waiting on the supervisor socket; the request may still be executing behind it. */
export class HostedToolTimeout extends Error {
  readonly code = "hosted_tool_timeout";
  constructor(name: string, readonly timeoutMs: number) {
    super(`Hosted tool ${name} timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = "HostedToolTimeout";
  }
}

export async function postHostedTool(options: HostedBridgeOptions, name: string, args: Record<string, unknown>,
  settings: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<HostedToolReply> {
  if (!isAbsolute(options.socketPath)) throw new Error("Hosted bridge socket must be absolute");
  const body = JSON.stringify({ runId: options.runId, sessionId: options.sessionId, name, arguments: args });
  if (Buffer.byteLength(body) > HOSTED_TOOL_REQUEST_BYTES) throw new Error("tool request exceeds 1 MiB");
  const result = await new Promise<any>((resolve, reject) => {
    const req = request({ socketPath: options.socketPath, path: "/tool", method: "POST", signal: settings.signal,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, res => {
      const chunks: Buffer[] = []; let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > SERVICE_RESPONSE_MAX_BYTES) res.destroy(new Error("Hosted tool response exceeds media limit"));
        else chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) throw new Error(`Hosted tool request failed (${res.statusCode})`);
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) { reject(error); }
      });
    });
    const timeoutMs = settings.timeoutMs ?? HOSTED_TOOL_BRIDGE_TIMEOUT_MS;
    // Two timers, because `setTimeout` on a request is an *idle* timer: it
    // never fires while a reply keeps trickling in, and the supervisor queues
    // every request behind the one in flight, so a slow neighbour pushes this
    // one's first byte arbitrarily far out. The second timer is the total.
    req.setTimeout(timeoutMs, () => req.destroy(new HostedToolTimeout(name, timeoutMs)));
    const total = setTimeout(() => req.destroy(new HostedToolTimeout(name, timeoutMs)), timeoutMs);
    total.unref?.();
    req.once("close", () => clearTimeout(total));
    req.on("error", reject); req.end(body);
  });
  if (typeof result?.ok !== "boolean") throw new Error("Invalid hosted tool response");
  return result.ok
    ? { ok: true, data: result.data }
    : { ok: false, error: String(result.error ?? "tool failed"), ...(typeof result.code === "string" ? { code: result.code } : {}),
      // What a refusal carries besides its words: a paid call's answer and hold (SRI-96).
      ...(result.data !== undefined ? { data: result.data } : {}) };
}

/**
 * Supervisor-executed tools (deploy_service, request_secret) travel over the
 * same credential-free socket. For deploy_service the worker inlines the entry
 * artifact so the supervisor never reads the workspace on the agent's behalf;
 * request_secret forwards its arguments untouched. The supervisor owns every
 * remote credential and secret value and returns a plain tool result.
 */
export function createHostedToolExecutor(options: HostedBridgeOptions): HostedToolExecutor {
  if (!isAbsolute(options.socketPath)) throw new Error("Hosted bridge socket must be absolute");
  return async (name, args, context) => {
    let source: string | undefined;
    if (name === "deploy_service") {
      if (typeof args.entry !== "string" || !args.entry) return { ok: false, error: "entry is required: the artifact path of the service module" };
      try { source = await readArtifact(context.session, args.entry); }
      catch (error) { return { ok: false, error: `entry could not be read: ${(error as Error).message}` }; }
    }
    try {
      // These three are brokered by control (an upload, a vault read, a
      // deploy), which takes up to 170s of its own; the rest answer in seconds.
      // Control-declared tools (`control.<name>`, C2) are answered by control too.
      const timeoutMs = ["deploy_service", "request_secret", "vault_request"].includes(name) || name.startsWith("control.")
        ? HOSTED_CONTROL_TOOL_TIMEOUT_MS : undefined;
      const result = await postHostedTool(options, name, { ...args, ...(source === undefined ? {} : { source }) },
        { signal: context.signal, ...(timeoutMs ? { timeoutMs } : {}) });
      // vault_request returns an upstream HTTP body: media in it becomes an
      // artifact and the rest is capped, exactly as a paid response is.
      if (result.ok) return { ok: true, data: await boundResponse(context.session, result.data) };
      return { ok: false, error: result.error ?? "tool failed" } as ToolResult;
    } catch (error) {
      if (context.signal?.aborted) throw error;
      if ((error as Error).message === "tool request exceeds 1 MiB") return { ok: false, error: "tool request exceeds 1 MiB; reduce the service source" };
      // Unlike model calls, a lost tool response never implies a payment; the
      // deploy is idempotent per slug, so the model may simply retry.
      return { ok: false, error: `hosted tool unavailable: ${(error as Error).message}` };
    }
  };
}
