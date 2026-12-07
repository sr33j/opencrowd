// venice-x402-client brings a wallet SDK tree that takes about 200 ms to load:
// imported when `venice-direct` is first used, not by every process that starts.
type VeniceModule = typeof import("venice-x402-client");
let venice: VeniceModule | undefined;
const loadVenice = async () => (venice ??= await import("venice-x402-client"));
const isVeniceError = (error: unknown): error is import("venice-x402-client").VeniceError =>
  error instanceof Error && error.name === "VeniceError" && typeof (error as { code?: unknown }).code === "string";
import { requireAgentCashWallet } from "@opencrowd/core";

/**
 * Typed LLM provider contract. BlockRun, the x402 proxy and Venice (through
 * CrowdCode) pay per request from the shared AgentCash wallet, Venice direct
 * consumes prepaid wallet-funded credit, and OpenRouter uses an API key.
 */

export type ProviderId = "blockrun" | "openrouter-x402-proxy" | "venice" | "venice-direct" | "openrouter";
export type ProviderIdInput = ProviderId | "x402";

export const PROVIDER_IDS: ProviderId[] = ["blockrun", "openrouter-x402-proxy", "venice", "venice-direct", "openrouter"];

export interface ProviderModel {
  id: string;
  name?: string;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  inputCostCentsPer1k?: number;
  outputCostCentsPer1k?: number;
  supportsTools?: boolean;
  raw?: unknown;
}

/** Normalized usage for one completion, including cache metrics when supplied. */
export interface LlmUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  /** Actual cost in cents when the provider reports it. */
  costCents?: number;
}

export interface WireToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /**
   * Offsets into `content`, each the end of a part to cache (SRI-242): the
   * runtime marks the system message's stable start. A provider that sends a
   * model which caches only where asked (Claude) puts a cache point at each.
   */
  cachePoints?: number[];
  toolCallId?: string;
  toolCalls?: WireToolCall[];
}

export interface WireToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface CompletionRequest {
  /** Called with the real quote before signing a payment. Approval may pause. */
  authorizePayment?: (amountCents: number, identity: string) => Promise<void>;
  signal?: AbortSignal;
  model: string;
  messages: WireMessage[];
  tools: WireToolDefinition[];
  /** Stable per-session cache key; byte-identical prefixes hit provider cache. */
  promptCacheKey?: string;
  /** Streaming callback for assistant text deltas (time-to-first-token). */
  onTextDelta?: (delta: string) => void;
  /** Output cap forwarded as max_tokens (long structured generations, e.g. the eval proposer). */
  maxOutputTokens?: number;
}

export interface ProviderCompletion {
  content: string;
  toolCalls: WireToolCall[];
  usage: LlmUsage;
  /** OpenAI-compatible reason the provider stopped generating. */
  finishReason?: string;
  /** Milliseconds until the first streamed token, when streaming. */
  firstTokenMs?: number;
}

export interface TypedLlmProvider {
  readonly quotesPayments?: boolean;
  readonly id: ProviderId;
  /** Model catalog; cached per instance with an explicit refresh path. */
  listModels(options?: { refresh?: boolean }): Promise<ProviderModel[]>;
  complete(request: CompletionRequest): Promise<ProviderCompletion>;
  /** Optional credit top-up (Venice). Bounded and invoked by the budget layer only. */
  topUpCredit?(amountUsd: number): Promise<void>;
}

export class PaymentUncertainError extends Error {
  constructor(message: string) { super(message); this.name = "PaymentUncertainError"; }
}

/** Venice signals exhausted prepaid credit; the budget layer may perform one bounded top-up. */
export class InsufficientCreditError extends Error {
  constructor(message: string, readonly minimumTopUpUsd?: number, readonly suggestedTopUpUsd?: number) {
    super(message);
    this.name = "InsufficientCreditError";
  }
}

export interface VeniceProviderOptions {
  timeoutMs?: number;
  /** Test hook: supply the Venice client instead of building one from the wallet. */
  clientFactory?: () => Promise<VeniceLikeClient>;
}

/** The VeniceClient surface the provider needs (test seam). */
export interface VeniceLikeClient {
  readonly balance: number;
  requestRaw(path: string, init?: RequestInit): Promise<Response>;
  getBalance(): Promise<{ balanceUsd: number; canConsume: boolean; minimumTopUpUsd: number; suggestedTopUpUsd: number }>;
  topUp(amountUsd: number): Promise<void>;
}

/**
 * `venice-direct`: Venice itself, with the AgentCash wallet's own prepaid
 * credit ($5 minimum top-up). `venice` is the per-call CrowdCode service
 * (crowdcode-venice.ts).
 */
export class VeniceProvider implements TypedLlmProvider {
  readonly id = "venice-direct" as const;
  private client?: VeniceLikeClient;
  private clientPromise?: Promise<VeniceLikeClient>;
  private modelsCache?: ProviderModel[];
  /** Concurrent completions in flight; balance-delta cost needs an exclusive window. */
  private inFlight = 0;

  constructor(private readonly options: VeniceProviderOptions = {}) {}

  /** One long-lived client per provider instance/process. */
  async getClient(): Promise<VeniceLikeClient> {
    if (this.client) {
      return this.client;
    }
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        if (this.options.clientFactory) {
          this.client = await this.options.clientFactory();
        } else {
          const wallet = await requireAgentCashWallet();
          const { VeniceClient } = await loadVenice();
          this.client = new VeniceClient(wallet.privateKey, { timeoutMs: this.options.timeoutMs ?? 600_000 });
        }
        return this.client;
      })();
      this.clientPromise.catch(() => {
        this.clientPromise = undefined;
      });
    }
    return this.clientPromise;
  }

  /** Last credit balance observed from inference responses; no remote call. */
  cachedCreditUsd(): number | undefined {
    const balance = this.client?.balance;
    return balance !== undefined && balance > 0 ? balance : undefined;
  }

  async listModels(options: { refresh?: boolean } = {}): Promise<ProviderModel[]> {
    if (!this.modelsCache || options.refresh) {
      const client = await this.getClient();
      const response = await client.requestRaw("/api/v1/models?type=text");
      const body = await response.json().catch(() => undefined);
      this.modelsCache = normalizeProviderModels(body);
    }
    return this.modelsCache;
  }

  /**
   * One network inference request per steady-state turn: no balance
   * preflight, streaming when a delta callback is provided. Balance facts
   * come from response headers via the client's cached balance.
   */
  async complete(request: CompletionRequest): Promise<ProviderCompletion> {
    const client = await this.getClient();
    const streaming = request.onTextDelta !== undefined;
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map(toWireChatMessage),
      tools: request.tools.map(toWireToolDefinition),
      tool_choice: request.tools.length > 0 ? "auto" : undefined
    };
    if (request.promptCacheKey) {
      body.prompt_cache_key = request.promptCacheKey;
    }
    if (request.maxOutputTokens) {
      body.max_tokens = request.maxOutputTokens;
    }
    if (streaming) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    const balanceBefore = client.balance;
    const exclusiveWindow = this.inFlight === 0;
    this.inFlight += 1;
    let completion: ProviderCompletion;
    try {
      let response: Response;
      const started = Date.now();
      try {
        response = await client.requestRaw("/api/v1/chat/completions", {
          signal: request.signal,
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        });
      } catch (error) {
        throw veniceRemediationError(error);
      }
      completion = streaming
        ? await readSseCompletion(response, request.onTextDelta, started)
        : parseChatCompletionResponse(await response.json().catch(() => undefined));
    } finally {
      this.inFlight -= 1;
    }
    // Actual cost from the credit-balance delta the response headers carry —
    // but only when this call had the client to itself: with concurrent
    // requests the delta includes other lanes' spend and would double-count.
    // Callers fall back to usage x catalog pricing otherwise.
    const balanceAfter = client.balance;
    if (completion.usage.costCents === undefined && exclusiveWindow && this.inFlight === 0
      && balanceBefore > 0 && balanceAfter > 0 && balanceBefore > balanceAfter) {
      completion.usage.costCents = (balanceBefore - balanceAfter) * 100;
    }
    return completion;
  }

  async topUpCredit(amountUsd: number): Promise<void> {
    const client = await this.getClient();
    await client.topUp(amountUsd);
  }
}

function veniceRemediationError(error: unknown): Error {
  // Recognised by name: the module is loaded lazily, and a client a test (or
  // another copy of the package) supplies throws its own class.
  if (isVeniceError(error)) {
    if (error.code === "INSUFFICIENT_BALANCE") {
      const details = (error.details ?? {}) as Record<string, unknown>;
      const minimum = typeof details.minimumTopUpUsd === "number" ? details.minimumTopUpUsd : undefined;
      const suggested = typeof details.suggestedTopUpUsd === "number" ? details.suggestedTopUpUsd : undefined;
      return new InsufficientCreditError(
        "Venice prepaid credit is exhausted. Fund the AgentCash wallet with USDC on Base; " +
        "OpenCrowd performs one bounded automatic top-up within the session budget.",
        minimum,
        suggested
      );
    }
    return new Error(`Venice inference failed (${error.code}): ${error.message}. Run \`opencrowd doctor\` to diagnose.`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Accumulate an OpenAI-compatible SSE stream into one completion.
 * `onActivity` fires on every raw chunk (including keep-alive comments) so
 * callers can distinguish a live-but-slow stream from a dead connection.
 */
export async function readSseCompletion(
  response: Response,
  onTextDelta: ((delta: string) => void) | undefined,
  startedAtMs: number,
  onActivity?: () => void
): Promise<ProviderCompletion> {
  if (!response.body) {
    throw new Error("streaming response has no body");
  }
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let buffered = "";
  let content = "";
  let usage: LlmUsage = {};
  let firstTokenMs: number | undefined;
  let finishReason: string | undefined;
  let sawDone = false;
  const toolCallsByIndex = new Map<number, { id?: string; name?: string; argumentsText: string }>();

  const consumeChunk = (chunk: unknown) => {
    const record = chunk && typeof chunk === "object" ? chunk as Record<string, unknown> : {};
    if (record.error) {
      const error = objectValue(record.error);
      throw new Error(typeof record.error === "string" ? record.error : String(error?.message ?? error?.code ?? "Provider stream error"));
    }
    if (record.usage) {
      usage = normalizeUsage(record.usage);
    }
    const choice = Array.isArray(record.choices) ? record.choices[0] as Record<string, unknown> | undefined : undefined;
    if (typeof choice?.finish_reason === "string") {
      finishReason = choice.finish_reason;
    }
    const delta = choice?.delta && typeof choice.delta === "object" ? choice.delta as Record<string, unknown> : undefined;
    if (!delta) {
      return;
    }
    if (typeof delta.content === "string" && delta.content.length > 0) {
      if (firstTokenMs === undefined) {
        firstTokenMs = Date.now() - startedAtMs;
      }
      content += delta.content;
      onTextDelta?.(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const [position, item] of delta.tool_calls.entries()) {
        const toolDelta = item && typeof item === "object" ? item as Record<string, unknown> : {};
        const index = typeof toolDelta.index === "number" ? toolDelta.index : position;
        const entry = toolCallsByIndex.get(index) ?? { argumentsText: "" };
        // Continuation chunks may omit the id or send "" (Qwen/DashScope);
        // keep the first real id so tool results stay correlated.
        if (typeof toolDelta.id === "string" && toolDelta.id.length > 0 && !entry.id) {
          entry.id = toolDelta.id;
        }
        const fn = toolDelta.function && typeof toolDelta.function === "object" ? toolDelta.function as Record<string, unknown> : {};
        // Names are normally sent once; some providers repeat the full name
        // on every chunk, which must not be concatenated.
        if (typeof fn.name === "string" && fn.name.length > 0 && fn.name !== entry.name) {
          entry.name = (entry.name ?? "") + fn.name;
        }
        if (typeof fn.arguments === "string") {
          entry.argumentsText += fn.arguments;
        } else if (objectValue(fn.arguments)) {
          entry.argumentsText += JSON.stringify(fn.arguments);
        }
        toolCallsByIndex.set(index, entry);
        if (firstTokenMs === undefined) {
          firstTokenMs = Date.now() - startedAtMs;
        }
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    onActivity?.();
    if (done) {
      break;
    }
    buffered += decoder.decode(value, { stream: true });
    let newlineIndex: number;
    while ((newlineIndex = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, newlineIndex).trim();
      buffered = buffered.slice(newlineIndex + 1);
      if (!line.startsWith("data:")) {
        continue;
      }
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") {
        sawDone = true;
        continue;
      }
      let chunk: unknown;
      try {
        chunk = JSON.parse(payload);
      } catch {
        // Ignore malformed keep-alive fragments.
        continue;
      }
      // Outside the parse guard so in-stream provider errors surface.
      try {
        consumeChunk(chunk);
      } catch (error) {
        void reader.cancel().catch(() => undefined);
        throw error;
      }
    }
  }

  // A clean OpenAI-compatible stream ends with either a final choice carrying
  // finish_reason or the [DONE] sentinel. Treat a bare EOF as a dropped
  // connection so the bounded provider rescue ladder handles it instead of
  // silently accepting a partial answer.
  if (!sawDone && finishReason === undefined) {
    throw new Error("LLM stream terminated before a finish reason or [DONE] marker (unexpected EOF)");
  }

  const toolCalls = [...toolCallsByIndex.entries()]
    .sort(([left], [right]) => left - right)
    .map(([index, entry]) => {
      const parsed = parseToolArguments(entry.argumentsText);
      return {
        id: entry.id ?? `call-${index}`,
        name: entry.name ?? "",
        ...parsed
      };
    })
    .filter((toolCall) => toolCall.name !== "");
  return { content, toolCalls, usage, finishReason, firstTokenMs };
}

export interface OpenRouterProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class OpenRouterProvider implements TypedLlmProvider {
  readonly id = "openrouter" as const;
  private modelsCache?: ProviderModel[];
  private readonly baseUrl: string;

  constructor(private readonly options: OpenRouterProviderOptions = {}) {
    this.baseUrl = options.baseUrl ?? "https://openrouter.ai/api/v1";
  }

  private apiKey(): string {
    const key = this.options.apiKey ?? process.env.OPENROUTER_API_KEY;
    if (!key) {
      throw new Error(
        "OpenRouter requires an API key. Set OPENROUTER_API_KEY (create one at https://openrouter.ai/keys) " +
        "or switch back to the default provider with `/provider blockrun`."
      );
    }
    return key;
  }

  async listModels(options: { refresh?: boolean } = {}): Promise<ProviderModel[]> {
    if (!this.modelsCache || options.refresh) {
      const response = await (this.options.fetchImpl ?? fetch)(`${this.baseUrl}/models`, {
        headers: { authorization: `Bearer ${this.apiKey()}` }
      });
      if (!response.ok) {
        throw new Error(`OpenRouter model list failed: HTTP ${response.status}. Check OPENROUTER_API_KEY and network access.`);
      }
      this.modelsCache = normalizeProviderModels(await response.json().catch(() => undefined));
    }
    return this.modelsCache;
  }

  async complete(request: CompletionRequest): Promise<ProviderCompletion> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map(toWireChatMessage),
      tools: request.tools.map(toWireToolDefinition),
      tool_choice: request.tools.length > 0 ? "auto" : undefined,
      // Returned usage/cost/cache accounting; no separate balance query.
      usage: { include: true },
      ...(request.maxOutputTokens ? { max_tokens: request.maxOutputTokens } : {}),
      ...(request.model.startsWith("anthropic/") ? anthropicCaching(request.messages) : {})
    };
    const timeout = this.options.timeoutMs ?? 600_000;
    const response = await (this.options.fetchImpl ?? fetch)(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey()}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(body),
      signal: request.signal ? AbortSignal.any([request.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout)
    });
    const parsed = await response.json().catch(() => undefined);
    if (!response.ok) {
      const detail = errorDetail(parsed) ?? `HTTP ${response.status}`;
      if (response.status === 401 || response.status === 403) {
        throw new Error(`OpenRouter rejected the API key (${detail}). Check OPENROUTER_API_KEY.`);
      }
      if (response.status === 402) {
        throw new Error(`OpenRouter account credit is exhausted (${detail}). Add credits at https://openrouter.ai/credits.`);
      }
      throw new Error(`OpenRouter completion failed: ${detail}`);
    }
    return parseChatCompletionResponse(parsed);
  }
}

/** Anthropic takes four cache points in a request, and the top-level marker is one. */
const MAX_CACHE_POINTS = 3;

/**
 * What a Claude call through OpenRouter adds to be cached (SRI-247), the
 * same as the hosted gateway's `openRouterBody`. Anthropic caches only where
 * asked; every other lab caches by itself and is sent nothing.
 *
 * - A top-level `cache_control` caches the conversation so far on every
 *   turn, so call 2 onwards reads its prefix at a tenth of the input price.
 * - A cache point at each of the system message's `cachePoints` (at its end
 *   when none are marked) caches tools and system prompt across sessions,
 *   so a new session's first call reads them from the last one.
 */
function anthropicCaching(messages: WireMessage[]): Record<string, unknown> {
  let left = MAX_CACHE_POINTS;
  const wire = messages.map((message) => {
    const sent = toWireChatMessage(message);
    if (message.role !== "system" || !left) return sent;
    const points = message.cachePoints?.length ? message.cachePoints : [message.content.length];
    const parts: { type: "text"; text: string; cache_control?: { type: "ephemeral" } }[] = [];
    let start = 0;
    // A point out of order, repeated or past the end is ignored, so a mark
    // never splits text wrongly or makes an empty part.
    for (const point of points) {
      if (!left || point <= start || point > message.content.length) continue;
      parts.push({ type: "text", text: message.content.slice(start, point), cache_control: { type: "ephemeral" } });
      start = point;
      left -= 1;
    }
    if (!parts.length) return sent;
    if (start < message.content.length) parts.push({ type: "text", text: message.content.slice(start) });
    return { ...sent, content: parts };
  });
  return { messages: wire, cache_control: { type: "ephemeral" } };
}

export function isProviderId(value: unknown): value is ProviderId {
  return value === "blockrun" || value === "openrouter-x402-proxy" || value === "venice" || value === "venice-direct" || value === "openrouter";
}

/** Accept the pre-0.3.1 `x402` route name without exposing it as canonical UI. */
export function normalizeProviderId(value: unknown): ProviderId | undefined {
  return value === "x402" ? "openrouter-x402-proxy" : isProviderId(value) ? value : undefined;
}

/** Resolved per-session model selection, persisted for reproducibility. */
export interface ResolvedSessionModels {
  provider: ProviderId;
  main: string;
  /** Absent when subagents are disabled (`off`). */
  subagent?: string;
  resolvedAt: string;
}

/** Minimum context window a subagent model must offer before price wins. */
export const SUBAGENT_CONTEXT_FLOOR_TOKENS = 32_000;

export interface ModelPreferences {
  /** Exact model ID or "auto". */
  main: string;
  /** Exact model ID, "auto", or "off". */
  subagent: string;
}

/**
 * Resolve "auto"/explicit model preferences against the provider's live
 * catalog. Resolved IDs are exact and must be persisted on the session.
 */
export function resolveSessionModels(
  provider: ProviderId,
  models: ProviderModel[],
  preferences: ModelPreferences
): ResolvedSessionModels {
  if (models.length === 0) {
    throw new Error(`cannot resolve models: the ${provider} catalog returned no models`);
  }
  const main = preferences.main === "auto"
    ? autoMainModel(models)
    : requireModel(provider, models, preferences.main, "main");
  const subagent = preferences.subagent === "off"
    ? undefined
    : preferences.subagent === "auto"
      ? autoSubagentModel(models)
      : requireModel(provider, models, preferences.subagent, "subagent");
  return { provider, main, subagent, resolvedAt: new Date().toISOString() };
}

function autoMainModel(models: ProviderModel[]): string {
  // Tool calling is required by the agent loop; blended price is the best
  // capability proxy catalog metadata reliably carries.
  const toolCapable = models.filter((model) => model.supportsTools !== false);
  const candidates = toolCapable.length > 0 ? toolCapable : models;
  return candidates.reduce((best, model) => blendedCostPer1k(model) > blendedCostPer1k(best) ? model : best).id;
}

function autoSubagentModel(models: ProviderModel[]): string {
  const toolCapable = models.filter((model) => model.supportsTools !== false);
  const pool = toolCapable.length > 0 ? toolCapable : models;
  const aboveFloor = pool.filter((model) => contextWindow(model) >= SUBAGENT_CONTEXT_FLOOR_TOKENS);
  let candidates = aboveFloor.length > 0 ? aboveFloor : pool;
  // Zero/unpriced entries are usually stealth or experimental routes;
  // prefer the cheapest PRICED model so subagents stay dependable.
  const priced = candidates.filter((model) => blendedCostPer1k(model) > 0);
  if (priced.length > 0) {
    candidates = priced;
  }
  return candidates.reduce((cheapest, model) => blendedCostPer1k(model) < blendedCostPer1k(cheapest) ? model : cheapest).id;
}

function requireModel(provider: ProviderId, models: ProviderModel[], id: string, role: string): string {
  if (!models.some((model) => model.id === id)) {
    throw new Error(`${role} model \`${id}\` is not in the ${provider} catalog; run \`/models\` to list available models`);
  }
  return id;
}

function blendedCostPer1k(model: ProviderModel): number {
  return (model.inputCostCentsPer1k ?? 0) + (model.outputCostCentsPer1k ?? 0);
}

function contextWindow(model: ProviderModel): number {
  return model.contextWindowTokens ?? fallbackContextWindowTokens(model.id);
}

export function fallbackContextWindowTokens(modelId: string | undefined): number {
  const model = modelId?.toLowerCase() ?? "";
  if (model.includes("gpt-5") || model.includes("gpt-4.1") || model.includes("claude") || model.includes("gemini")) {
    return 200_000;
  }
  if (model.includes("gpt-4o") || model.includes("glm") || model.includes("llama")) {
    return 128_000;
  }
  return 64_000;
}

/**
 * Some catalogs report absurd context lengths (128M tokens); trusting them
 * disables compaction forever. Fall back to the per-family default instead.
 */
function plausibleContextWindow(value: number | undefined): number | undefined {
  return value !== undefined && value > 4_000_000 ? undefined : value;
}

export function normalizeProviderModels(body: unknown): ProviderModel[] {
  const records = Array.isArray(body)
    ? body
    : Array.isArray((body as { data?: unknown[] })?.data)
      ? (body as { data: unknown[] }).data
      : Array.isArray((body as { models?: unknown[] })?.models)
        ? (body as { models: unknown[] }).models
        : [];
  return records.map(normalizeModel).filter((model): model is ProviderModel => model !== null);
}

function normalizeModel(record: unknown): ProviderModel | null {
  if (typeof record === "string") {
    return { id: record, raw: record };
  }
  if (!record || typeof record !== "object") {
    return null;
  }
  const item = record as Record<string, unknown>;
  const id = stringValue(item.id ?? item.model ?? item.slug);
  if (!id) {
    return null;
  }
  const spec = objectValue(item.model_spec);
  const pricing = objectValue(item.pricing) ?? objectValue(spec?.pricing);
  const capabilities = objectValue(spec?.capabilities);
  return {
    id,
    name: stringValue(item.name ?? item.display_name ?? spec?.name),
    maxOutputTokens: numberValue(item.max_output ?? item.max_output_tokens ?? objectValue(item.top_provider)?.max_completion_tokens),
    contextWindowTokens: plausibleContextWindow(numberValue(
      item.context_length ?? item.context_window ?? spec?.availableContextTokens ?? spec?.contextLength
    )),
    inputCostCentsPer1k: costCentsPer1k(pricing?.prompt ?? pricing?.input),
    outputCostCentsPer1k: costCentsPer1k(pricing?.completion ?? pricing?.output),
    supportsTools: booleanValue(capabilities?.supportsFunctionCalling ?? toolSupportFromList(item.supported_parameters)),
    raw: record
  };
}

function toolSupportFromList(value: unknown): boolean | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.map(String).includes("tools");
}

/**
 * Pricing normalization. OpenRouter reports USD per token (strings); Venice
 * reports USD per million tokens objects ({ usd }) or plain numbers.
 */
function costCentsPer1k(value: unknown): number | undefined {
  const usd = objectValue(value)?.usd ?? value;
  const parsed = typeof usd === "number" ? usd : typeof usd === "string" && usd.trim() !== "" ? Number(usd) : undefined;
  if (parsed === undefined || !Number.isFinite(parsed) || parsed < 0) {
    return undefined;
  }
  // Heuristic: USD-per-token values are tiny (< 0.01); USD-per-million are >= 0.01.
  if (parsed < 0.01) {
    return parsed * 1_000 * 100;
  }
  return (parsed / 1_000_000) * 1_000 * 100;
}

/** Serialize a loop message into the OpenAI-compatible wire shape. */
export function toWireChatMessage(message: WireMessage): Record<string, unknown> {
  if (message.role === "tool") {
    return {
      role: "tool",
      tool_call_id: message.toolCallId ?? "",
      content: message.content
    };
  }
  if (message.role === "assistant") {
    const toolCalls = message.toolCalls?.map((toolCall) => ({
      id: toolCall.id,
      type: "function",
      function: {
        name: toolCall.name,
        arguments: JSON.stringify(toolCall.arguments)
      }
    }));
    if (toolCalls?.length) {
      return { role: "assistant", tool_calls: toolCalls };
    }
    return { role: "assistant", content: message.content };
  }
  return { role: message.role, content: message.content };
}

function toWireToolDefinition(tool: WireToolDefinition): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters
    }
  };
}

export function parseChatCompletionResponse(body: unknown): ProviderCompletion {
  const firstChoice = Array.isArray((body as { choices?: unknown[] })?.choices)
    ? (body as { choices: unknown[] }).choices[0]
    : undefined;
  const message = objectValue(objectValue(firstChoice)?.message) ?? {};
  return {
    content: messageContent(message.content),
    toolCalls: Array.isArray(message.tool_calls)
      ? message.tool_calls.map(toParsedToolCall).filter((toolCall): toolCall is WireToolCall => toolCall !== null)
      : [],
    usage: normalizeUsage((body as { usage?: unknown })?.usage),
    finishReason: stringValue(objectValue(firstChoice)?.finish_reason)
  };
}

export function normalizeUsage(value: unknown): LlmUsage {
  const usage = objectValue(value);
  if (!usage) {
    return {};
  }
  const promptDetails = objectValue(usage.prompt_tokens_details ?? usage.input_tokens_details);
  const costUsd = numberishValue(usage.cost ?? usage.total_cost);
  return {
    inputTokens: numberValue(usage.prompt_tokens ?? usage.input_tokens),
    outputTokens: numberValue(usage.completion_tokens ?? usage.output_tokens),
    // Every spelling the sellers use. Venice reports cache reads as
    // `cached_tokens` and writes as `cache_creation_input_tokens`, both inside
    // `prompt_tokens_details`; an adapter relaying Anthropic's own usage puts
    // them at the top level under its names. A hit read under none of these
    // names is a hit the run cannot compact around.
    cachedInputTokens: numberValue(promptDetails?.cached_tokens ?? usage.cached_tokens ?? usage.cache_read_input_tokens),
    cacheWriteTokens: numberValue(promptDetails?.cache_creation_input_tokens ?? promptDetails?.cache_write_tokens
      ?? usage.cache_creation_input_tokens),
    costCents: costUsd !== undefined ? costUsd * 100 : undefined
  };
}

function toParsedToolCall(value: unknown): WireToolCall | null {
  const object = objectValue(value);
  if (!object) {
    return null;
  }
  const fn = objectValue(object.function) ?? {};
  const name = stringValue(fn.name);
  if (!name) {
    return null;
  }
  const parsed = typeof fn.arguments === "string" ? parseToolArguments(fn.arguments) : { arguments: objectValue(fn.arguments) ?? {} };
  return {
    id: stringValue(object.id) ?? `call-${Date.now()}`,
    name,
    ...parsed
  };
}

/**
 * A tool call's argument text as an object, or `{}` with the raw text kept
 * when it is not one, so the loop can tell the model instead of running the
 * tool with no arguments as though it had asked for that.
 */
function parseToolArguments(text: string | undefined): { arguments: Record<string, unknown>; invalidArguments?: string } {
  if (!text?.trim()) return { arguments: {} };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { arguments: parsed as Record<string, unknown> };
  } catch { /* reported below */ }
  return { arguments: {}, invalidArguments: text.slice(0, 2000) };
}

function messageContent(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === "string") {
        return part;
      }
      const text = objectValue(part)?.text;
      return typeof text === "string" ? text : "";
    }).join("");
  }
  return "";
}

function errorDetail(body: unknown): string | undefined {
  const error = objectValue(body)?.error;
  if (typeof error === "string") {
    return error;
  }
  const message = objectValue(error)?.message;
  return typeof message === "string" ? message : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.round(value);
  }
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Math.round(Number(value));
  }
  return undefined;
}

function numberishValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
