import { createHash } from "node:crypto";
import { capStrings, centsPer1kToUsdPerMillion, type UnaffordableOutputQuote, contextLimits, fittedOutputTokens, isOutputLimitFinishReason, outputCeilingTokens, raisedOutputTokens, FinancialStateSchema, MAX_EXTERNAL_STRING_CHARS, stripReasoning, CROWDCODE_STOP, type ActionPolicy, type FinancialState } from "@opencrowd/protocol";
import { completeWithContext, withoutNote, type ContextState, type ModelPrices } from "./context.js";
import { RuntimePause, refusedQuote } from "./pause.js";
import { inferenceSpent, moneyLine, newMoneyTrack, recordSpend } from "./money-line.js";
import { moneyReader } from "./money-reads.js";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadKnowledgeTree, renderCapabilityIndex, type KnowledgeOptions } from "./knowledge.js";
import { checkAction, isStandingRuleRefusal, newPolicyState } from "./action-policy.js";
import { DISCOVERY_REPEATS_MAX, discoveryKey, earlyStopNudge, emptyServiceLog, recordServiceResult, repeatedDiscovery, type ServiceLog } from "./service-strategy.js";
import { PARALLEL_TOOLS_MAX, parallelSafe, parallelToolsPrompt, type ParallelSlot } from "./parallel-tools.js";
import {
  atomicWrite,
  conversationPath,
  appendLedgerEntry,
  budgetStatus,
  BudgetExhaustedError, RunBudgetReached, hostOffers, SpendingApprovalRequired, SpendingDeclined, type Reservation,
  completeSession,
  executeTool,
  finalizeReservation,
  readLedger,
  releaseReservation,
  remainingBudgetCents,
  reserveBudget,
  modelStringLimit,
  spillLargeStrings,
  OPEN_CROWD_TOOLS,
  HOSTED_ONLY_TOOL_NAMES, SUBAGENT_TOOL_NAMES,
  TOOL_NAMES,
  type ProgressEvent,
  type SessionState,
  type ToolContext,
  type ToolResult,
  type ToolName
} from "@opencrowd/core";
import {
  InsufficientCreditError, PaymentUncertainError,
  type LlmUsage,
  type ProviderCompletion,
  type ProviderModel,
  type TypedLlmProvider,
  type WireToolDefinition
} from "./providers.js";

export * from "./providers.js";
export * from "./blockrun.js";
export * from "./crowdcode-venice.js";
export * from "./llm-runtime.js";
export * from "./runtime.js";
export * from "./worker.js";
export { MONEY_FREE_TOOLS, MONEY_READ_MAX_AGE_MS } from "./money-reads.js";
export * from "./hosted-provider.js";
export * from "./hosted-economy.js";
export * from "./inbox.js";
export * from "./parallel-tools.js";
export * from "./service-strategy.js";
import type { SteeringInbox } from "./inbox.js";
export * from "./x402-proxy.js";
export * from "./chat-only.js";
import { CHAT_ONLY_SYSTEM_PROMPT } from "./chat-only.js";
export * from "./knowledge.js";
export * from "./context.js";
export * from "./compaction-summary.js";
export * from "./tool-deadlines.js";
export * from "./non-answer.js";
import { isNonAnswer } from "./non-answer.js";
import { heldStopNudge, unresolvedHoldsNote, withHoldsNote } from "./unresolved-holds.js";
import { fallbackNote } from "./model-fallback.js";
import { MEMORY_PROMPT, transcriptWriter } from "./transcript.js";
import { compacted, loopMessage, loopStopReason, newLoopState, recordCall, type LoopVerdict } from "./loops.js";
import { handoffPrompt, MAX_TURNS, newPersistenceState, recordResult, recordTurn, refuseRepeat, strategyNudge, wrapUpAllows, wrapUpPrompt, wrapUpReason, type PersistenceState } from "./persistence.js";

export interface LlmMessage {
  /** Internal archive marker; adapters omit it from provider requests. */
  contextArchive?: string;
  /**
   * Set only on what `onMessage` receives: an assistant message written after
   * the answer was held, which is the run's bookkeeping, not its reply.
   */
  housekeeping?: boolean;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /**
   * Where the prompt up to this point is the same from one session to the
   * next: offsets into `content`, in order, each the end of a part to cache
   * (SRI-242). Only the system message has them: after the fixed text every
   * agent shares, and at its end. A seller that caches only where it is told
   * (Anthropic) gets a cache point at each; every other adapter ignores them.
   */
  cachePoints?: number[];
  toolCallId?: string;
  toolCalls?: LlmToolCall[];
}

export interface LlmToolCall {
  id: string;
  /** A built-in ToolName or a connector-ingested vendor tool name. */
  name: string;
  arguments: Record<string, unknown>;
  /**
   * The model's raw argument text when it was not a JSON object. `arguments`
   * is then `{}`; the call is answered with a tool error and never executed.
   */
  invalidArguments?: string;
}

export interface DynamicToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface DynamicToolsOption {
  definitions: DynamicToolDefinition[];
  execute: (name: string, args: Record<string, unknown>, operationId?: string, call?: ToolCallContext) => Promise<ToolResult>;
}

/** Which call of the reply this is, so a host can key and trace it; and its parallel group, if it ran in one. */
export interface ToolCallContext {
  toolCallId: string;
  parallel?: ParallelSlot;
}

export interface LlmResponse {
  usage?: LlmUsage;
  content: string;
  toolCalls: LlmToolCall[];
  /** OpenAI-compatible reason the provider stopped generating. */
  finishReason?: string;
  /** Hosted: the model asked for could not serve this call, so another answered it (SRI-166). */
  fallback?: ModelFallback;
  /** Hosted: the model's reasoning for this call, where its provider returned it readable. */
  reasoning?: string;
}
/** A model call answered by another model because the one asked for was unavailable, before any payment. */
export interface ModelFallback { from: string; to: string; reason?: string }

export interface LlmProvider {
  complete(messages: LlmMessage[], context?: {
    signal?: AbortSignal; operationId?: string;
    /** The reply's text as it arrives, for a host that shows it live. Never set for a housekeeping turn. */
    onTextDelta?: (delta: string) => void;
    /** The model's readable reasoning as it arrives, for a host that shows it. */
    onReasoningDelta?: (delta: string) => void;
    /** This turn's output cap, where it was raised above the run's own (`raisedOutputTokens`). */
    maxOutputTokens?: number;
  }): Promise<LlmResponse>;
}

export type ToolExecutor = (
  name: ToolName,
  args: Record<string, unknown>,
  context: ToolContext & Partial<ToolCallContext>
) => Promise<ToolResult>;

export interface MockLlmProviderOptions {
  seed?: string | number;
  endProbability?: number;
  maxToolTurns?: number;
  tools?: ToolName[];
}

export class MockLlmProvider implements LlmProvider {
  private readonly random: SeededRandom;
  private readonly endProbability: number;
  private readonly maxToolTurns: number;
  private readonly tools: ToolName[];
  private turn = 0;

  constructor(options: MockLlmProviderOptions = {}) {
    this.random = new SeededRandom(options.seed ?? "opencrowd-test-mode");
    this.endProbability = options.endProbability ?? 0.35;
    this.maxToolTurns = options.maxToolTurns ?? 8;
    this.tools = options.tools?.length ? options.tools : TOOL_NAMES.filter((name) => name !== "spawn_subagent" && name !== "check_subagents" && name !== "submit_harness_feedback");
  }

  async complete(messages: LlmMessage[]): Promise<LlmResponse> {
    this.turn += 1;
    const currentRunMessages = messages.slice(lastUserMessageIndex(messages) + 1);
    const toolResultCount = currentRunMessages.filter((message) => message.role === "tool").length;
    const shouldEnd = toolResultCount > 0
      && (toolResultCount >= this.maxToolTurns || this.random.next() < this.endProbability);
    if (shouldEnd) {
      return {
        content: `Mock test mode completed after ${toolResultCount} tool result${toolResultCount === 1 ? "" : "s"}.`,
        toolCalls: []
      };
    }

    const selectableTools = this.tools.filter((tool) => tool !== "complete_session" || toolResultCount > 0);
    const name = selectableTools[this.random.integer(selectableTools.length)] ?? "get_budget_status";
    return {
      content: "",
      toolCalls: [{
        id: `mock_tool_${this.turn}`,
        name,
        arguments: mockToolArguments(name, messages, this.turn, this.random)
      }]
    };
  }
}

function lastUserMessageIndex(messages: LlmMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") {
      return index;
    }
  }
  return -1;
}

/**
 * Local-tools-only mock executor for tests and demo mode. Paid capability in
 * demo mode runs through the REAL economy gateway over in-memory mock
 * adapters, so the enforced lifecycle is exercised, not simulated.
 */
export function createMockToolExecutor(): ToolExecutor {
  return async (name, args, context) => {
    try {
      switch (name) {
        case "get_budget_status":
          return ok(budgetStatus(context.session));
        case "save_file":
          return ok({
            path: `artifacts/${stringValue(args.path) ?? "mock-output.txt"}`,
            bytes: Buffer.byteLength(stringValue(args.content) ?? ""),
            metadata: objectValue(args.metadata)
          });
        case "read_file":
          return ok({ content: `Mock file content for ${stringValue(args.path) ?? "unknown path"}.` });
        case "list_files": {
          const files = ["mock-output.txt"].filter((path) => path.startsWith(stringValue(args.prefix) ?? ""));
          return ok(args.scope === "all" ? { files, other_chats: [], note: "No other chat of this agent has files." } : files);
        }
        case "run_shell":
          context.onProgress?.({ type: "running_shell", message: "Mock running gated shell command" });
          return ok({
            command: stringValue(args.command) ?? "",
            cwd: stringValue(args.cwd) ?? context.session.workspaceRoot,
            exit_code: 0,
            timed_out: false,
            stdout: "mock shell stdout\n",
            stderr: ""
          });
        case "spawn_subagent":
          return ok({
            subagent_id: `${context.session.sessionId}#sub-mock`,
            model: "mock-test-mode",
            outcome: "completed",
            final_message: `Mock subagent completed task: ${stringValue(args.task) ?? "mock subtask"}`,
            turns: 1,
            trajectory_path: `${context.session.sessionDir}/subagents/mock/messages.jsonl`,
            artifacts_written: []
          });
        case "check_subagents":
          return ok({ subagents: [] });
        case "complete_session":
          return ok(await completeSession(context.session, stringValue(args.final_message) ?? "Mock test mode session completed."));
        case "deploy_service":
          return { ok: false, error: "deploy_service is unavailable in mock mode" };
        case "publish_site":
          return { ok: false, error: "publish_site is unavailable in mock mode" };
        case "request_secret":
        case "vault_request":
          return { ok: false, error: `${name} is unavailable in mock mode` };
        case "automations":
          return { ok: false, error: `${name} is unavailable in mock mode` };
        case "submit_harness_feedback":
          return ok({ status: "recorded", id: "mock-feedback", note: "Mock mode records nothing." });
      }
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  };
}

function mockToolArguments(
  name: ToolName,
  messages: LlmMessage[],
  turn: number,
  _random: SeededRandom
): Record<string, unknown> {
  const task = [...messages].reverse().find((message) => message.role === "user")?.content ?? "mock OpenCrowd task";
  switch (name) {
    case "get_budget_status":
    case "check_subagents":
    case "list_files":
      return {};
    case "save_file":
      return {
        path: `mock-output-${turn}.txt`,
        content: `Mock output for: ${task}`,
        metadata: { mock: true, turn }
      };
    case "read_file":
      return { path: "mock-output.txt" };
    case "run_shell":
      return { command: "echo mock test mode", cwd: ".", timeout_ms: 1000 };
    case "spawn_subagent":
      return { task: `Mock subtask for: ${task.slice(0, 80)}` };
    case "complete_session":
      return { final_message: `Mock test mode completed task: ${task.slice(0, 120)}` };
    case "publish_site":
      return { path: "site/index.html", name: "Mock site" };
    case "deploy_service":
      return { slug: "mock-service", name: "Mock service", description: task.slice(0, 120), price_usd: "0.001", entry: "service/index.js", routes: [] };
    case "request_secret":
      return { name: "MOCK_API_KEY", allowed_hosts: ["api.example.com"], reason: `Mock secret for: ${task.slice(0, 80)}` };
    case "vault_request":
      return { url: "https://api.example.com/mock", method: "GET", reason: `Mock request for: ${task.slice(0, 80)}` };
    case "automations":
      return { action: "list" };
    case "submit_harness_feedback":
      return { category: "other", severity: "low", summary: "Mock feedback", details: `Mock feedback for: ${task.slice(0, 80)}` };
  }
}

class SeededRandom {
  private state: number;

  constructor(seed: string | number) {
    this.state = normalizeSeed(seed);
  }

  next(): number {
    this.state = (1664525 * this.state + 1013904223) >>> 0;
    return this.state / 0x100000000;
  }

  integer(maxExclusive: number): number {
    if (!Number.isInteger(maxExclusive) || maxExclusive <= 0) {
      return 0;
    }
    return Math.floor(this.next() * maxExclusive);
  }
}

function normalizeSeed(seed: string | number): number {
  if (typeof seed === "number" && Number.isFinite(seed)) {
    return seed >>> 0 || 1;
  }
  const text = String(seed);
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0 || 1;
}

function ok(data: unknown): ToolResult {
  return { ok: true, data };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export interface BudgetedLlmOptions {
  /** Exact model ID resolved for this session/role. */
  model: string;
  /** Local reservation ceiling per request, reconciled to actual cost. */
  maxCostCentsPerCall: number;
  /** Restrict the built-in tools advertised to the model. */
  tools?: ToolName[];
  /** Connector/gateway tool definitions to advertise alongside built-ins. */
  extraTools?: DynamicToolDefinition[];
  /** Ledger session_id override so subagent spend stays tagged in the shared ledger. */
  ledgerSessionId?: string;
  /** Stable per-session cache key forwarded to the provider. */
  promptCacheKey?: string;
  /** Catalog pricing for cost estimation when the provider reports none. */
  catalog?: ProviderModel[];
  /** Output cap forwarded to the provider as max_tokens. */
  maxOutputTokens?: number;
  /** Streaming text callback (time-to-first-token). */
  onTextDelta?: (delta: string) => void;
  /**
   * Ceiling for one automatic credit top-up when the provider signals
   * exhausted prepaid credit. The actual amount is further bounded by the
   * remaining session allowance; at most one top-up and one retry happen.
   */
  maxTopUpCentsPerAction?: number;
  /**
   * Per-call rescue after the primary fails transiently twice in a row.
   * Sessions never silently migrate providers; each rescue is a single call
   * on the backup, recorded in the ledger with the reason.
   */
  fallback?: LlmFallbackTarget;
  /**
   * Ask-mode confirmation for provider money/routing actions — a rescue
   * call on the backup provider, or an automatic credit top-up (Venice
   * deposits are non-withdrawable). In ask mode an absent handler denies
   * the action, mirroring purchase approvals.
   */
  confirmProviderAction?: (request: ProviderActionRequest) => Promise<boolean>;
}

export interface LlmFallbackTarget {
  provider: TypedLlmProvider;
  model: string;
}

export interface ProviderActionRequest {
  action: "rescue_call" | "credit_top_up";
  providerId: string;
  detail: string;
  amountCents: number;
}

/**
 * Consecutive per-call failovers per primary provider instance (process-wide:
 * the shared provider is one instance). At the threshold the primary is
 * treated as degraded and calls go straight to the backup, skipping the
 * doomed attempt+retry against a dead route. A primary success below the
 * threshold resets the count; once degraded, the primary stays parked for
 * the rest of the process, and a fresh run probes it again.
 */
const failoverCounts = new WeakMap<TypedLlmProvider, number>();
const DEGRADED_AFTER_FAILOVERS = 3;

/**
 * Adapts a typed provider to the loop-facing LlmProvider interface, adding
 * the local budget lifecycle: reserve before the request, finalize with the
 * actual cost, and append a normalized llm_call ledger row (including cache
 * metrics). This is the only place LLM spend touches the budget.
 */
export class BudgetedLlmProvider implements LlmProvider {
  constructor(
    private readonly session: SessionState,
    private readonly provider: TypedLlmProvider,
    private readonly options: BudgetedLlmOptions
  ) {}

  async complete(messages: LlmMessage[], context?: { signal?: AbortSignal; maxOutputTokens?: number }): Promise<LlmResponse> {
    context?.signal?.throwIfAborted();
    const maxOutputTokens = context?.maxOutputTokens ?? this.options.maxOutputTokens;
    const definitions = wireToolDefinitions(this.options.tools, this.options.extraTools);
    let reservation: Reservation | undefined;
    const started = Date.now();
    const fallback = this.options.fallback;
    // Degraded-first routing is skipped in ask mode: every backup call there
    // is individually confirmed, so the primary is always probed first.
    const degraded = fallback !== undefined && this.session.approvalMode !== "ask"
      && (failoverCounts.get(this.provider) ?? 0) >= DEGRADED_AFTER_FAILOVERS;
    let used = degraded && fallback
      ? { provider: fallback.provider, model: fallback.model, note: `primary ${this.provider.id} degraded after repeated failovers` }
      : { provider: this.provider, model: this.options.model, note: undefined as string | undefined };
    const authorize = async (amountCents: number, identity: string) => {
      if (reservation) await releaseReservation(this.session, reservation);
      reservation = undefined;
      reservation = await reserveBudget(this.session, amountCents, { description: `${used.provider.id} · ${used.model}`, identity });
    };
    const attempt = async (): Promise<ProviderCompletion> => {
      if (!used.provider.quotesPayments) {
        const model = this.options.catalog?.find(m => m.id === used.model);
        const estimate = this.session.query && model?.inputCostCentsPer1k !== undefined && model.outputCostCentsPer1k !== undefined
          ? Math.ceil(Buffer.byteLength(JSON.stringify({ messages, tools: definitions }), "utf8") * model.inputCostCentsPer1k / 1000
            + (maxOutputTokens ?? 1024) * model.outputCostCentsPer1k / 1000)
          : this.options.maxCostCentsPerCall;
        await authorize(estimate, JSON.stringify({ provider: used.provider.id, model: used.model, messages, definitions }));
      }
      return used.provider.complete({
        model: used.model, messages, tools: definitions, authorizePayment: authorize,
        promptCacheKey: this.options.promptCacheKey, onTextDelta: this.options.onTextDelta,
        maxOutputTokens, signal: context?.signal
      });
    };
    try {
      let completion: ProviderCompletion;
      try {
        completion = await attempt();
      } catch (error) {
        context?.signal?.throwIfAborted();
        if (error instanceof InsufficientCreditError && used.provider.topUpCredit) {
          // Exhausted prepaid credit: exactly one bounded top-up, one retry.
          await this.performBoundedTopUp(error, used.provider);
          completion = await attempt();
        } else if (isTransientProviderError(error)) {
          // Escalation ladder for transient faults (timeouts, stalls, rate
          // limits, dropped connections): one retry on the same provider,
          // then — if configured — one rescue call on the backup provider.
          // Anything else surfaces unchanged; there is no retry loop.
          try {
            completion = await attempt();
          } catch (second) {
            if (!fallback || used.provider === fallback.provider || !isTransientProviderError(second)) {
              throw second;
            }
            const approved = await this.approveProviderAction({
              action: "rescue_call",
              providerId: fallback.provider.id,
              detail: `one rescue LLM call on ${fallback.provider.id} (${fallback.model}) after ${this.provider.id} failed twice: ${truncateNote((second as Error).message)}`,
              amountCents: this.options.maxCostCentsPerCall
            });
            if (!approved) {
              throw second;
            }
            failoverCounts.set(this.provider, (failoverCounts.get(this.provider) ?? 0) + 1);
            used = {
              provider: fallback.provider,
              model: fallback.model,
              note: `failover from ${this.provider.id} after: ${truncateNote((second as Error).message)}`
            };
            completion = await attempt();
          }
        } else {
          throw error;
        }
      }
      if (used.provider === this.provider) {
        failoverCounts.delete(this.provider);
      }
      const charged = used.provider.quotesPayments && completion.usage.costCents === undefined && reservation
        ? reservation.amountCents : chargedCostCents(completion.usage, used.model, this.options.catalog);
      if (reservation) await finalizeReservation(this.session, reservation, charged);
      await appendLedgerEntry(this.session.ledgerPath, {
        session_id: this.options.ledgerSessionId ?? this.session.sessionId,
        type: "llm_call",
        endpoint: used.provider.id,
        model: used.model,
        method: "POST",
        quoted_cost_cents: reservation?.amountCents ?? this.options.maxCostCentsPerCall,
        charged_cost_cents: charged,
        status: "charged",
        approval_mode: this.session.approvalMode,
        latency_ms: Date.now() - started,
        input_tokens: completion.usage.inputTokens,
        output_tokens: completion.usage.outputTokens,
        notes: joinNotes(usageMetricsNote(completion), used.note)
      });
      const valid = validToolNames(this.options.tools, this.options.extraTools);
      return {
        content: completion.content,
        toolCalls: completion.toolCalls.filter((toolCall) => valid.has(toolCall.name)),
        finishReason: completion.finishReason,
        usage: completion.usage
      };
    } catch (error) {
      if (reservation) {
        if (error instanceof PaymentUncertainError) await finalizeReservation(this.session, reservation, reservation.amountCents);
        else await releaseReservation(this.session, reservation);
      }
      await appendLedgerEntry(this.session.ledgerPath, {
        session_id: this.options.ledgerSessionId ?? this.session.sessionId,
        type: "llm_call",
        endpoint: used.provider.id,
        model: used.model,
        method: "POST",
        quoted_cost_cents: reservation?.amountCents ?? this.options.maxCostCentsPerCall,
        charged_cost_cents: error instanceof PaymentUncertainError ? reservation?.amountCents ?? 0 : 0,
        status: error instanceof PaymentUncertainError ? "unknown" : "failed",
        approval_mode: this.session.approvalMode,
        latency_ms: Date.now() - started,
        notes: joinNotes(truncateNote((error as Error).message), used.note)
      });
      throw error;
    }
  }

  /**
   * One credit top-up bounded by the per-action ceiling and the remaining
   * session allowance. The top-up is recorded as a cash-flow fact
   * (wallet_top_up ledger row) and does not enter session spend: LLM usage
   * consumes the credit and is what counts against the budget, so the two
   * are never double-counted.
   */
  private async performBoundedTopUp(error: InsufficientCreditError, provider: TypedLlmProvider): Promise<void> {
    const ceilingCents = this.options.maxTopUpCentsPerAction ?? 0;
    if (ceilingCents <= 0) {
      throw error;
    }
    if (this.session.approvalMode === "off") {
      // A top-up is a real (non-withdrawable) deposit, not plain LLM spend.
      throw new Error(`${error.message} Automatic top-ups are disabled in approval mode \`off\`; top up manually with /fund.`);
    }
    const allowanceCents = remainingBudgetCents(this.session);
    const amountCents = this.session.query ? Math.max(ceilingCents, Math.ceil((error.minimumTopUpUsd ?? 0) * 100)) : Math.min(ceilingCents, allowanceCents);
    const minimumCents = error.minimumTopUpUsd !== undefined ? Math.ceil(error.minimumTopUpUsd * 100) : 0;
    if (amountCents <= 0 || amountCents < minimumCents) {
      throw new Error(
        `${error.message} An automatic top-up needs at least ${formatCents(Math.max(minimumCents, 1))} ` +
        `but only ${formatCents(Math.max(allowanceCents, 0))} of session allowance remains (per-top-up cap ${formatCents(ceilingCents)}). ` +
        "Raise the session budget with /budget or top up manually."
      );
    }
    const approved = await this.approveProviderAction({
      action: "credit_top_up",
      providerId: provider.id,
      detail: `deposit ${formatCents(amountCents)} of wallet USDC as ${provider.id} prepaid credit (deposits are not withdrawable)`,
      amountCents
    });
    if (!approved) {
      throw new Error(`${error.message} The automatic top-up was declined; top up manually with /fund or approve it next time.`);
    }
    const deposit = this.session.query ? await reserveBudget(this.session, amountCents, {
      description: `${provider.id} prepaid credit deposit (not withdrawable)`, identity: `top-up:${provider.id}:${amountCents}`
    }) : undefined;
    try { await provider.topUpCredit!(amountCents / 100); }
    finally { if (deposit) await releaseReservation(this.session, deposit); }
    await appendLedgerEntry(this.session.ledgerPath, {
      session_id: this.options.ledgerSessionId ?? this.session.sessionId,
      type: "wallet_top_up",
      endpoint: provider.id,
      quoted_cost_cents: amountCents,
      charged_cost_cents: amountCents,
      status: "charged",
      approval_mode: this.session.approvalMode,
      notes: "automatic bounded provider credit top-up (cash flow; usage is billed against the budget)"
    });
  }

  /** Ask mode requires explicit confirmation; auto (and off, for rescues) proceeds. */
  private async approveProviderAction(request: ProviderActionRequest): Promise<boolean> {
    if (this.session.approvalMode !== "ask") {
      return true;
    }
    return await this.options.confirmProviderAction?.(request) ?? false;
  }
}

/** Timeouts, stalls, rate limits, server errors, and dropped connections merit the retry/failover ladder. */
function isTransientProviderError(error: unknown): boolean {
  if (error instanceof InsufficientCreditError || error instanceof BudgetExhaustedError || error instanceof SpendingApprovalRequired || error instanceof SpendingDeclined || error instanceof PaymentUncertainError) {
    return false;
  }
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  // "rejected a signed payment" is transient by measurement: the proxy's
  // payment validation flakes (~25% observed) and a fresh challenge+signature
  // on the very next attempt succeeds.
  return /TIMEOUT|timed out|stalled|429|rate limit|HTTP 5\d\d|rejected a signed payment|payment was rejected|ECONNRESET|ECONNREFUSED|socket hang up|fetch failed|network|terminated|unexpected EOF/i.test(message);
}

function truncateNote(text: string): string {
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function joinNotes(...notes: Array<string | undefined>): string | undefined {
  const present = notes.filter((note): note is string => note !== undefined && note !== "");
  return present.length > 0 ? present.join(" | ") : undefined;
}

/**
 * Actual cost: provider-reported, else estimated from catalog pricing, else 0.
 * Fractional cents are preserved — most single calls cost well under a cent,
 * and rounding each to an integer would erase real spend from the ledger.
 */
function chargedCostCents(usage: LlmUsage, modelId: string, catalog?: ProviderModel[]): number {
  if (usage.costCents !== undefined) {
    return Math.max(0, roundCents(usage.costCents));
  }
  const model = catalog?.find((candidate) => candidate.id === modelId);
  if (model && (model.inputCostCentsPer1k !== undefined || model.outputCostCentsPer1k !== undefined)
    && (usage.inputTokens !== undefined || usage.outputTokens !== undefined)) {
    const cents = ((usage.inputTokens ?? 0) / 1_000) * (model.inputCostCentsPer1k ?? 0)
      + ((usage.outputTokens ?? 0) / 1_000) * (model.outputCostCentsPer1k ?? 0);
    return Math.max(0, roundCents(cents));
  }
  return 0;
}

function roundCents(cents: number): number {
  return Math.round(cents * 10_000) / 10_000;
}

/**
 * Cache hit/write metrics and time-to-first-token, recorded so repeated-turn
 * hit rates and streaming latency can be verified from the ledger.
 */
function usageMetricsNote(completion: ProviderCompletion): string | undefined {
  const usage = completion.usage;
  if (usage.cachedInputTokens === undefined && usage.cacheWriteTokens === undefined && completion.firstTokenMs === undefined) {
    return undefined;
  }
  return JSON.stringify({
    cached_input_tokens: usage.cachedInputTokens,
    cache_write_tokens: usage.cacheWriteTokens,
    first_token_ms: completion.firstTokenMs
  });
}

function wireToolDefinitions(names?: ToolName[], extraTools?: DynamicToolDefinition[]): WireToolDefinition[] {
  return [
    ...OPEN_CROWD_TOOLS.filter((tool) => !names || names.includes(tool.name)).map((tool) => ({
      name: tool.name as string,
      description: tool.description,
      parameters: tool.parameters as Record<string, unknown>
    })),
    ...(extraTools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters
    }))
  ];
}

/** Typed provider + resolved model for one loop role (main or subagent). */
export interface TypedLlmRuntime {
  provider: TypedLlmProvider;
  model: string;
  maxCostCentsPerCall: number;
  maxTopUpCentsPerAction?: number;
  promptCacheKey?: string;
  catalog?: ProviderModel[];
  onTextDelta?: (delta: string) => void;
  /** Per-call rescue provider+model after two consecutive transient failures. */
  fallback?: LlmFallbackTarget;
  /** Ask-mode confirmation for rescue calls and credit top-ups. */
  confirmProviderAction?: (request: ProviderActionRequest) => Promise<boolean>;
}

export interface LoopCheckpoint {
  deliveredMessageIds?: string[];
  context?: ContextState;
  messages: LlmMessage[];
  turn: number;
  response?: LlmResponse;
  completedTools: Record<string, ToolResult>;
  completionNudges: number;
  /** Last complete answer held while a completion gate asks for follow-up. */
  pendingFinalMessage?: string;
  /** The held answer is the user's; gate follow-up work must not replace it. */
  finalAnswerHeld?: boolean;
  /** Times the model was told its final message was not an answer (SRI-79). */
  answerNudges?: number;
  outputContinuationNudges: number;
  outputContinuationPrefix: string;
  /** Written by runtimes before 0.16.50, whose loop stopped on failure counts; read by none now. */
  serviceCallFailures?: number;
  repeatedFailures?: Array<[string, number]>;
  /** What failed in this run, and whether CrowdCode has asked it to wrap up (persistence.ts). */
  persistence?: PersistenceState;
  /** Paid services this run inspected and called, and their empty answers (SRI-119). */
  serviceLog?: ServiceLog;
  /** Times the run was asked about stopping early with most of its budget left. */
  earlyStopNudges?: number;
  /** Times the run was told its money was only held, not gone, as it stopped for money (SRI-96 follow-up). */
  heldStopNudges?: number;
}

/** Static fallback capability index; replaced by `AgentRunOptions.capabilityIndex` when a knowledge base is supplied. */
export const DEFAULT_CAPABILITY_INDEX =
  "Paid capability index — fast paths the wallet can buy in one call, typically under a cent: web search and news (Exa-grade) plus page scraping via https://stableenrich.dev; social media data via https://stablesocial.dev; more via find_paid_service.";

/**
 * A run's system message, ordered from most-shared to least-shared (SRI-242):
 * the fixed text, the same for every agent with the same tools, then what is
 * the agent's own (the capability index, rebuilt nightly, and the org's
 * instructions). Its cache points mark the end of each, so a session's first
 * call reads the prefix the last session wrote, any agent's for the fixed
 * text and this agent's for the rest. Nothing in it may change per session
 * or per turn (no date, money or ids): that would make every point a miss.
 */
export function systemMessage(fixed: string, own: string[] = []): LlmMessage {
  const sections = own.filter((section) => section.trim());
  const content = [fixed, ...sections].join("\n\n");
  return { role: "system", content, cachePoints: sections.length ? [fixed.length, content.length] : [content.length] };
}

export interface AgentRunOptions {
  /** Hosted: a model call another model answered because the one asked for was unavailable (SRI-166). */
  onModelFallback?: (fallback: ModelFallback) => void;
  inbox?: SteeringInbox;
  signal?: AbortSignal;
  runId?: string;
  resume?: LoopCheckpoint;
  onCheckpoint?: (checkpoint: LoopCheckpoint) => Promise<void>;
  /** Durable hosted gateway failures must escape the loop, never be parsed/retried. */
  hosted?: boolean;
  /** Authoritative hosted ledger and wallet snapshot; local budgets are not cloud balances. */
  financialState?: () => Promise<FinancialState>;
  /** Scripted/mock provider (tests, demo). Exactly one of provider/llm is required. */
  provider?: LlmProvider;
  /** Typed provider runtime; the loop wraps it with local budget accounting. */
  llm?: TypedLlmRuntime;
  history?: LlmMessage[];
  onMessage?: (message: LlmMessage) => Promise<void> | void;
  /**
   * The reply's text as the model writes it, turn by turn, so a host can show
   * it before the call is over (FAST_START.md). Not called for a housekeeping
   * turn: what the model says after the answer is held is never shown.
   */
  onTurnTextDelta?: (delta: string, info: { turn: number }) => void;
  onProgress?: (event: ProgressEvent) => void;
  toolExecutor?: ToolExecutor;
  compactOutput?: boolean;
  maxTurns?: number;
  /** Restrict the tools advertised to the model. Defaults to every tool except spawn_subagent unless `subagent` is set. */
  tools?: ToolName[];
  /** Enable spawn_subagent delegation to a cheap fast model with local tools only. */
  subagent?: SubagentOptions;
  /**
   * The economy gateway's stable paid-capability tools (or any injected
   * dynamic tool surface). Absent means paid services are unavailable.
   */
  dynamicTools?: DynamicToolsOption;
  /** Live-fact prompt sections (balances, vendor instructions, house rules). */
  promptSections?: string[];
  /**
   * Control-declared tools (`run.start` `tools`, C2), advertised beside the
   * built-in and dynamic tools under their names without the `control.`
   * prefix. Built-in and dynamic tool names win; callers drop collisions.
   */
  declaredTools?: DynamicToolsOption;
  /** The owner's standing no-action rules from run.start (SRI-166); every tool call is checked against them. */
  actionPolicy?: ActionPolicy;
  /**
   * Control's prompt sections (`run.start` `instructions`), each its own
   * paragraph after every hosted section. Ignored for a chat-only model.
   */
  instructions?: string[];
  /**
   * A chat-only model (`modelPolicy.chatOnly`): no tools are advertised, the
   * system prompt is `CHAT_ONLY_SYSTEM_PROMPT`, and a tool call the seller
   * returns anyway is never executed. Dynamic tools and the knowledge tree
   * are ignored.
   */
  chatOnly?: boolean;
  /**
   * Replaces the built-in one-line paid-capability index with an explicit
   * text block (evals). When absent, the knowledge tree is loaded per
   * `knowledge` and rendered into this slot.
   */
  capabilityIndex?: string;
  /**
   * Knowledge tree selection: `false` keeps the static capability line
   * (eval baselines); `{ dir }` loads an explicit tree; absent resolves
   * OPENCROWD_KNOWLEDGE_DIR, then the snapshot bundled with the runtime.
   * Only applies when paid tools (`dynamicTools`) are available.
   */
  knowledge?: false | KnowledgeOptions;
  /**
   * Compaction triggers at 80%, targeting 40%; raw context is archived first.
   */
  contextWindowTokens?: number;
  /**
   * Every turn's output cap, set by a host (a hosted run's model policy),
   * within an eighth of the window. Without it, a turn asks for 4,096 tokens
   * or the model's own maximum, whichever is lower.
   */
  maxOutputTokens?: number;
  /**
   * The largest output cap a turn whose tool call was cut off may be asked
   * again with (`outputCeilingTokens`). A host sets it from its catalogue;
   * without it, a local run derives it from its model's, and a turn is never
   * raised for a model whose output price or maximum is unknown.
   */
  maxOutputCeilingTokens?: number;
  /**
   * What the seller charges per million input tokens, cached and not. With it,
   * compaction also triggers on what a turn costs rather than only on how much
   * of the window it fills — a chat inside a million-token window can cost
   * seven cents a message long before any limit is near.
   */
  prices?: ModelPrices;
  /**
   * Session-completion gate: returns a blocking reason (e.g. the CrowdCode
   * short-run question, SHORT_RUN_NUDGE) or undefined. The loop refuses to complete while it
   * blocks, nudging the model once before stopping deterministically.
   * alreadyNudged survives checkpoint replay so an optional question is not repeated.
   * run describes this run so far, so a gate can ask only when it is worth a turn.
   */
  completionGate?: (alreadyNudged?: boolean, run?: CompletionSignals) => Promise<CompletionGateResult>;
  /**
   * Asked once when CrowdCode itself ends the run (a wrap-up, not a hosted
   * handoff): what the run may still file in its last turn, and with which
   * tools, or undefined (economy-tools.ts WRAP_UP_REQUEST, w139).
   */
  wrapUpRequest?: (run?: CompletionSignals) => Promise<WrapUpFiling | undefined>;
}

/** One request a run CrowdCode is ending may still file: the ask, and the tools that run for it, once each. */
export interface WrapUpFiling { ask: string; tools: string[] }

/**
 * What a completion gate may know about the run it is about to let finish,
 * derived from the run's own messages so it survives checkpoint replay.
 */
export interface CompletionSignals {
  /** Model calls this run has made, including the current one. */
  turns: number;
  /** Tool results in this run that came back `ok: false`. */
  failedTools: number;
  /** `call_paid_service` results in this run that came back `ok: true`. */
  paidCalls: number;
  /** The answer the run is about to deliver. */
  finalMessage?: string;
  /** The task this run was given, so a gate can compare the answer to it. */
  task?: string;
  /** Directory searches in this run: find_paid_service, browse_services and inspect_paid_service calls (SRI-159). */
  discoveryCalls?: number;
}

/**
 * What a completion gate asks before a run may finish. A string is
 * housekeeping: the answer in hand is held and delivered as written. With
 * `revise`, the answer itself is wrong as it stands (it says a capability is
 * unavailable without having looked, SRI-159), so it is not held and the
 * next complete_session replaces it.
 */
export type CompletionGateResult = string | { nudge: string; revise: true } | undefined;
const gateParts = (gate: CompletionGateResult) =>
  typeof gate === "object" ? { blocker: gate.nudge, revise: true } : { blocker: gate, revise: false };

/** The tools that look a capability up in CrowdCode's directory. */
export const DISCOVERY_TOOLS = new Set(["find_paid_service", "browse_services", "inspect_paid_service"]);

/** Signals for the run that began at the last user message equal to `task`. */
export function completionSignals(messages: readonly LlmMessage[], task: string, turns: number, finalMessage?: string): CompletionSignals {
  let start = -1;
  // The request as sent may carry the money note in front of the owner's words.
  messages.forEach((message, index) => { if (message.role === "user" && withoutNote(message.content) === task) start = index; });
  const own = messages.slice(start + 1);
  const names = new Map<string, string>();
  let failedTools = 0;
  let paidCalls = 0;
  let discoveryCalls = 0;
  for (const message of own) {
    for (const call of message.toolCalls ?? []) {
      names.set(call.id, call.name);
      if (DISCOVERY_TOOLS.has(call.name)) discoveryCalls += 1;
    }
    if (message.role !== "tool") continue;
    const ok = toolResultOk(message.content);
    if (ok === false) failedTools += 1;
    else if (ok === true && names.get(message.toolCallId ?? "") === "call_paid_service") paidCalls += 1;
  }
  return { turns, failedTools, paidCalls, discoveryCalls, ...(finalMessage ? { finalMessage, task } : {}) };
}

function toolResultOk(content: unknown): boolean | undefined {
  if (typeof content !== "string") return undefined;
  try {
    const parsed = JSON.parse(content) as { result?: { ok?: unknown } };
    if (typeof parsed?.result?.ok === "boolean") return parsed.result.ok;
  } catch { /* a truncated payload */ }
  const match = /"result"\s*:\s*\{\s*"ok"\s*:\s*(true|false)/.exec(content);
  return match ? match[1] === "true" : undefined;
}

export interface SubagentOptions {
  model: string;
  maxTurns?: number;
  /** Human-readable price hint (for the delegation prompt), e.g. "$0.01 max per call". */
  costHint?: string;
  /** Explicit subagent provider (tests and custom wiring). */
  provider?: LlmProvider;
  /** Typed provider runtime for subagents; wrapped with shared budget accounting. */
  llm?: TypedLlmRuntime;
  /** Concurrent subagents per batch (default 4). */
  maxParallel?: number;
}

/** Tracks background (fire-and-forget) subagents for check_subagents and completion draining. */
interface BackgroundSubagent {
  index: number;
  task: string;
  status: "running" | "finished";
  promise: Promise<ToolResult>;
  result?: ToolResult;
}

export type AgentTaskOutcome = "completed" | "stopped" | "max_turns" | "budget_exhausted" | "waiting_for_approval";

export interface AgentTaskResult {
  outcome: AgentTaskOutcome;
  summary: Record<string, unknown>;
  turns: number;
}

export async function runAgentTask(session: SessionState, task: string, options: AgentRunOptions = {}): Promise<string> {
  const result = await runAgentTaskDetailed(session, task, options);
  return renderAgentSummary(result.summary, options);
}

export async function runAgentTaskDetailed(session: SessionState, task: string, options: AgentRunOptions = {}): Promise<AgentTaskResult> {
  const started = new Date().toISOString();
  const fallbacks: ModelFallback[] = [];
  const result = await runAgentTaskLoop(session, task, { ...options, onModelFallback: (fallback) => {
    fallbacks.push(fallback);
    options.onModelFallback?.(fallback);
    options.onProgress?.({ type: "complete", message: fallbackNote([fallback]), data: { modelFallback: { ...fallback } } });
  } });
  if (typeof result.summary.final_message !== "string") return result;
  // Whatever path the run ended by, a paid call still resolving is part of
  // what it spent, and a step another model answered is part of how it was
  // answered: the owner reads both in the answer (SRI-96, SRI-166).
  let message = String(result.summary.final_message);
  const holds = await unresolvedHoldsNote(session, started);
  if (fallbacks.length) message = withHoldsNote(message, fallbackNote(fallbacks));
  if (holds) message = withHoldsNote(message, holds);
  return message === result.summary.final_message ? result : { ...result, summary: { ...result.summary, final_message: message } };
}

/** Which loop verdict of one tool batch wins: ending the run, then telling it, then the post-compaction check. */
const LOOP_RANK = { restart: 0, nudge: 1, stop: 2 } as const;

/** Continuations of an answer cut off by the model's output limit before it is delivered as it stands. */
const OUTPUT_CONTINUATIONS = 3;

/**
 * Where a long reply goes instead of one giant output. On 2026-12-03 an
 * owner's chief of staff wrote its research report as one reply, twice: cut
 * off at 4,096 tokens with nothing kept, then, after a paid retry, its
 * complete_session carried a 16,700-character summary that took 5,801 tokens.
 * A model told once where a long text belongs does not lose a turn to it.
 */
const LONG_OUTPUT_ADVICE = "Write a long report or file with save_file, in parts if it is long: save_file without append for the first part and with append: true for each next part (at most about 20 kB each). Keep complete_session's final_message short: a summary of a few paragraphs that names the file, not the whole report.";
/**
 * A reply cut off with nothing kept. A hosted gateway drops a cut-off reply's
 * tool calls before the runtime sees them, so this is also a tool call that
 * was cut off, and the model must hear that it did not run.
 */
const keptNothing = (cap: number) =>
  `CrowdCode: your last reply was cut off at ${cap.toLocaleString("en-US")} output tokens and none of it was kept: any tool calls in that response were discarded and did not execute.`;
/** Said when a turn that wrote nothing usable is asked again with a larger cap. */
const raisedNudge = (cut: number, raised: number) =>
  `${keptNothing(cut)} You may answer again with up to ${raised.toLocaleString("en-US")}. ${LONG_OUTPUT_ADVICE}`;
/** Said when a turn that wrote nothing usable cannot be given a larger cap, because of `why`. */
const keptNothingNudge = (cap: number, why: string) =>
  `${keptNothing(cap)} ${why} Do not write it as one reply again. ${LONG_OUTPUT_ADVICE}`;

async function runAgentTaskLoop(session: SessionState, task: string, options: AgentRunOptions = {}): Promise<AgentTaskResult> {
  const enabledTools: ToolName[] = options.chatOnly ? [] : options.tools
    // list_files is read_file on a folder now: its slot went to publish_site (SRI-166), still within 32 tools.
    ?? (options.hosted ? TOOL_NAMES.filter(name => !["spawn_subagent", "check_subagents", "get_budget_status", "list_files"].includes(name) && hostOffers(name))
      : TOOL_NAMES.filter((name) => !HOSTED_ONLY_TOOL_NAMES.includes(name) && (options.subagent || name !== "spawn_subagent")));
  const dynamicDefinitions = options.chatOnly ? [] : [...options.dynamicTools?.definitions ?? [], ...options.declaredTools?.definitions ?? []];
  const declaredToolNames = new Set(options.chatOnly ? [] : options.declaredTools?.definitions.map((tool) => tool.name) ?? []);
  const model = options.llm?.catalog?.find((m) => m.id === options.llm?.model);
  // A host's own cap is the run's (SRI-244): CrowdCode starts a reasoning
  // model's run at 16,384, and every turn the gateway buys asks for that much.
  // Clamped to the 4,096 default here, the runtime raised a cut-off turn from
  // 4,096 to the 16,384 it had already been bought with, and named the wrong cap.
  const limits = contextLimits(options.contextWindowTokens ?? model?.contextWindowTokens, options.maxOutputTokens ?? model?.maxOutputTokens, options.maxOutputTokens);
  const outputCeiling = options.maxOutputCeilingTokens ?? (model
    ? outputCeilingTokens(model.contextWindowTokens, model.maxOutputTokens, centsPer1kToUsdPerMillion(model.outputCostCentsPer1k))
    : undefined);
  const contextState: ContextState = { ...options.resume?.context };
  const provider = options.provider ?? (options.llm
    ? new BudgetedLlmProvider(session, options.llm.provider, {
      model: options.llm.model,
      maxOutputTokens: limits.outputTokens,
      maxCostCentsPerCall: options.llm.maxCostCentsPerCall,
      maxTopUpCentsPerAction: options.llm.maxTopUpCentsPerAction,
      tools: enabledTools,
      extraTools: dynamicDefinitions,
      promptCacheKey: options.llm.promptCacheKey,
      catalog: options.llm.catalog,
      onTextDelta: options.llm.onTextDelta,
      fallback: options.llm.fallback,
      confirmProviderAction: options.llm.confirmProviderAction
    })
    : undefined);
  if (!provider) {
    throw new Error("no LLM provider configured: pass an explicit provider (tests/demo) or a typed llm runtime");
  }
  const toolExecutor = options.toolExecutor ?? executeTool;
  const knowledge = !options.chatOnly && options.capabilityIndex === undefined && options.knowledge !== false && options.dynamicTools
    ? await loadKnowledgeTree(session, options.knowledge ?? {})
    : undefined;
  const capabilityIndex = options.capabilityIndex ?? (knowledge ? renderCapabilityIndex(knowledge.l0, knowledge.tree !== undefined) : undefined);
  const systemPromptParts = [
    options.hosted
      ? "You are a hosted CrowdCode agent running in the cloud. You pay in USDC on Base, Solana and Tempo, from the wallet CrowdCode gives you: in a mission, the mission's one wallet, which all its agents share."
      : "You are the local OpenCrowd agent, a CLI agent with a USDC wallet running on the user's personal machine.",
    "Try to solve the user's task completely. Use local files and bash when they are sufficient, but remember they are bounded by the user's installed tools, credentials, network, open ports, and process lifetime.",
    "Before repeatedly fighting the local environment, decide whether the task needs external capability such as hosting, persistent infrastructure, remote compute, specialized APIs, live data, or access the user's device does not have."
  ];
  // w134: a run that forgot what it had done redid it, cycle after cycle.
  if (!options.chatOnly) systemPromptParts.push(MEMORY_PROMPT);
  if (options.hosted) systemPromptParts.push(
    "You operate this service for its owner. Inference and paid tools debit its USDC wallet. When authorized to build or sell a service, take concrete steps within the owner's configured scope and budget. Ask only for missing information or permissions that materially block progress. Report actual costs and outcomes. Financial sustainability is the owner's business objective; respect their stop controls.",
    "You are a continuous autonomous agent, not a turn-based assistant. Maintain unfinished goals, promised follow-ups, recurring work, and conditions worth monitoring. When future work would clearly help, proactively create a persistent automation instead of waiting for the owner to say schedule. Use a one-time automation for a future reminder or follow-up and a cron automation for monitoring, recurring reports, or maintenance. It runs in this same conversation. Never create duplicates or noisy schedules, and always tell the owner exactly what you created, its timezone, and next run.",
    "Before finishing a substantive task, consider whether a follow-up, reminder, monitoring loop, recurring report, or maintenance check would materially advance the owner's goal; create one when the need is clear, but do not schedule ordinary one-off work.",
    "Money: spend what the work needs; don't hold back out of caution. Each turn the newest message carries one line starting \"Money:\" (the `money` field of the latest tool result or, when no tool has just run, an automatic CrowdCode note at the start of the latest user message; that note is context, not something the user said, so never reply to it or mention it unless the user asks about money). It leads with about how many model calls the wallet still covers and a tier: HIGH and MEDIUM, work normally; LOW, verify before branching into new work; CRITICAL, wrap up with what you have. A call costs more as the conversation grows. If the money runs out, CrowdCode pauses the run with its work kept and arranges more; you don't have to ask. When the wallet lists networks, each network's balance is separate: a payment on a network needs that network's available balance. Report the wallet to the owner as one total, mentioning the per-network split only when it matters. Spending totals cover only the current run. An unavailable balance is unknown, not zero. The line before a model call excludes that call's eventual charge; never claim a response was free or that you spent nothing merely because no paid tool ran. Use get_budget_status or get_wallet_status for the full financial detail. Respect approval mode and per-call limits; over-limit requests require the owner's approval."
  );
  // SRI-113: one line, so the tool is for the harness and not a diary.
  if (enabledTools.includes("submit_harness_feedback")) systemPromptParts.push(
    "If the harness, not the task, is the problem, tell CrowdCode: when a tool is missing, broken or confusing, a limit or timeout blocks reasonable work, an error does not say what to do, or an instruction here misleads you, call submit_harness_feedback once with what happened and the change you would make, then carry on with the task. Not for the user's content, a paid service's quality, or a mistake of your own."
  );
  if (options.hosted) systemPromptParts.push(
    "Files the owner sends you: an attached file is saved in this session under uploads/ before its message reaches you, and the message names each one with its path, size and type. Read a text file with read_file at uploads/<name>, and any file with run_shell at artifacts/uploads/<name> from the session directory. Those files are already the owner's and already in their Workspace: work from them, and never copy or re-save one under artifacts/ to hand it back. Write your own outputs elsewhere under artifacts/; uploads/ is the owner's directory and nothing you write there is delivered. If a file the message names is missing, say so and ask the owner to send it again rather than guessing at its contents.",
    "Files you produce: what you deliver goes in the artifacts/ directory of this session. save_file writes there, and the owner gets those files as your outputs; anything you write elsewhere is a working file, which the owner can browse in their Workspace tab (it shows your whole session directory) but is not delivered. When you tell the owner about files or folders you made or changed, name each by its real path from the session directory, exactly as run_shell sees it: artifacts/generated/report.pdf, and a folder with a trailing slash, artifacts/emails/. Write the path as plain text or in backticks and nothing else; the owner's interface turns every path that exists into a link that opens it in their Workspace. Never invent a download URL, a sandbox: link, a /mnt/data path, or any other path the owner cannot open, and never claim a file exists before you have verified it.",
    "Files from your other chats: each chat with the owner is its own session with its own artifacts/, so read_file (which lists a folder, or all of artifacts/ for path \"\") sees only this one, while the owner's Workspace shows every chat's files. When the owner mentions a file, PDF or report you do not see here, call read_file with path \"\" and scope=\"all\" before you say it does not exist; it lists each other chat's files with the shell_dir that run_shell reaches them at."
  );
  if (options.dynamicTools) {
    systemPromptParts.push(
      "Never tell the owner that something can't be done, or that you have no browser, phone, email or other capability, before you have searched for it in this run with find_paid_service (or browse_services). CrowdCode's directory sells much of what you lack: remote browsers that open pages, click and fill in forms (browser automation, computer use), calls and SMS, email, posting and more. If a fitting service exists but is unverified, say so and offer it; the spending guard asks the owner before paying. Whenever you offer, recommend or mention a paid service to the owner, name it by its name and host (for example \"StableBrowser (www.stablebrowser.dev)\") and quote the price exactly as its find_paid_service or inspect_paid_service result gives it: a search result's price_usd is its cheapest offer, and with max_usd it can charge more by use (say \"from $X, up to $Y\"); an inspect result's price_from_usd is the cheapest offer and its price_usd the most it may charge. Never describe a service anonymously, and never quote a price you did not read in a result. State real limits precisely instead: you pay in USDC, not by card, so you can fill in a retailer's checkout with a browser service but can't pay a normal retailer.",
      "When the local computer is not the right environment, or after one clear local capability failure, buy external capability: find_paid_service to discover (each result lists the input fields it takes), then call_paid_service with the endpoint and your request: it gets the price itself and pays within the owner's spending rules. inspect_paid_service is optional, for a schema or an exact quote. If a call fails, its error says whether anything was paid; fix the request and call again. Give every call_paid_service a one-sentence `purpose`: the whole task's need first, then this call's part, with the numbers (\"the task needs a 30 s cartoon; this call makes the 5 s opening clip\", not \"a 5 s clip\"), never names, contact details or secrets. On hosted agents CrowdCode's platform judge reviews every paid call by itself, from the platform's own record of the request, the response, the payment and that purpose, so no review is owed: go straight on with the task. The exception: when a paid call worked but fell short of the task — a cap (clip length, result count), partial coverage, or a workaround it forced (stitching, several calls, a second service) — call review_paid_service once for that endpoint, right after the call, stating the limit against the task (\"good 10 s clip, but capped at 10 s per generation; the task needed 60 s, so six calls and stitching\"). One review per endpoint per run, never more; your rating and notes are evidence the judge reads, so report accurately and never try to talk it into a rating. Distinguish provider faults from local errors and uncertain failures: a call that never reached the seller is never the seller's fault. funding_required means your USDC is on the wrong network, a cap or a declined approval means the owner's policy stopped you, and an unpayable rail means you could not pay at all — in every one of those the service was never asked, so it gets no review and certainly not a low rating. Fix the cause and call it again instead.",
      "Choosing a service: free first. Local files, shell, Python, a URL you already have and free public APIs come before any purchase, and once one of them has answered, stop: buy nothing more. When a purchase is worth it, choose from CrowdCode's capability tree below (browse_services reads a node) or find_paid_service with `task`: what the owner needs in a sentence (CrowdCode's model searches every catalog across Base, Solana and Tempo and returns only the endpoints that fit, each with why and its input fields, or none_fit when nothing does); `query` with a short capability (\"reddit comment search\") still works. Use a reliable pick when one fits; it pays automatically within the owner's caps. An unverified service may be used, but its payment may need the owner's approval: tell the owner so when you choose one, and let the spending guard ask rather than asking yourself. Never use an unreliable one. When nothing reliable fits, or the search says none_fit, record the need with request_service before you finish instead of guessing at endpoints. Among equally good fits, prefer the higher-ranked one whatever its network; each result lists `networks`, the networks it can be paid on, and one you can pay from a balance you already hold beats one that needs a transfer, because a move costs about $0.03. When the chosen service is marked transfer_needed, move USDC between your own networks first if you have a tool for that; otherwise tell the user which network needs funds. When the ranking is unavailable, compare candidates yourself with inspect_paid_service (reliability, reputation, price and network) against your per-network balances.",
      ...(options.hosted
        ? ["You can use new services without prior CrowdCode reviews. Payable: x402 USDC on Base or Solana and MPP USDC.e on Tempo; the hosted gateway pays the cheapest offered network your balance on that network covers. Other networks, including Monad, are not payable here. Payments stay within the user's configured limits; over-limit quotes request approval. Use read_service for authenticated job polling and never resubmit a pending generation job.",
          "funding_required means your USDC is on the wrong network, not that you are out of money, and a wallet with money in it finishes the job. First go back to find_paid_service and look for an equivalent service sold on a network you already hold USDC on — every result lists its `networks`, and paying from an existing balance costs no transfer fee. If none fits, move funds with bridge_usdc and retry the same call: move what plan_funding says, or, for a single call, about $1 so one fee funds many later calls, and when the wallet holds less than that, move what the call needs plus the fee, as long as the fee stays under about a fifth of what moves (roughly $0.15 and up at a $0.03 fee). A move inside that rule is ordinary work, not a decision for the owner: make it and retry, exactly as you would pay for the call itself. The spending guard applies the owner's approval mode to the fee by itself and pauses the run if it has to, so you never need permission before calling bridge_usdc. Stopping to ask whether you may spend three cents moving the owner's own money to the network a seller wants is the dead end this rule exists to prevent. Only below that threshold is a move not worth making on your own: quote_only it, then ask. When the owner asks you to move funds, quote first, state the fee, then execute and report both transaction ids and the amount received. Moves follow the owner's approval mode like payments; never move funds without a reason.",
          "Plan a task's funding once, before its first purchase. When a task will make more than one paid call, or call a service sold on a network you hold little on, call plan_funding with every call you intend to make. One seller can need two networks for one task — articles paid on Base, a free search that only asks a signed wallet proof on Tempo — and plan_funding reads every network each endpoint accepts against what each of your networks can really spend (balance less holds, hosting owed and what is kept for hosting and your own model calls). Make exactly the moves it lists, at most one into any network, and never move funds back the other way in the same run: a round trip pays two fees for nothing. A call whose offer is free (price 0, marked free) needs no balance on any network; never move funds for it. When a paid answer carries a follow-up token (for example a free re-read), the runtime saves it and sends it on the next call to the same URL, so a repeat costs nothing; never pay twice for content you already bought.",
          "When money is what blocks a task, say exactly that and nothing else: which network the service is sold on, what you hold where, and the single thing you need — permission for a move you have quoted, or USDC added on that network. Never dress a funding problem up as the service being unsuitable or unavailable, never imply your wallet is empty when it is not, and never offer a recorded request_service as though it were the answer the owner asked for."]
        : []),
      "When the data lives on a known platform with structured records (Reddit posts and comments, GitHub profiles, X posts, Discord archives, SEC filings, company data), look for that platform's own service first: find_paid_service with a capability such as \"reddit comment search\". Use a paid web search to discover pages you have no URL for and to fill gaps, never serially guessed URLs with curl: one search replaces minutes of blind fetching. A question that needs no current facts, or a page you already have the URL of, needs no search.",
      "Approval, budget, reputation, and payment rails are enforced in code — you cannot bypass them, so state costs plainly and never invent payment details.",
      "When the user says CrowdCode on/off, call set_crowdcode_enabled; default to session scope unless they ask for a persistent default. Use list_my_reviews and delete_my_review for user-directed review management, including while off. When a run bought something, hit a failure or took many steps, consider before finishing whether a concrete paid service would have fixed an observed failure, a poor result or excessive cost, and submit it with request_service (input, output, problem, builds_on, frequency, price_per_call), unless CrowdCode is off. Never restate the task as a service, and never invent a purchase or demand. request_service is only for a service an outside provider could build and sell; a gap in CrowdCode's own tools, data or notices (a missing tool action, an internal report, a notice that left something out) goes to submit_harness_feedback instead.",
      "Generated media never reaches you as base64 you can read: when a service returns audio, an image, video or a PDF, the runtime has already written the bytes to a file and handed you {artifact_path, bytes, media_type} instead. Work from that path with run_shell — ffmpeg, python3 and node are installed, so converting a wav to the mp3 the owner asked for is one command — and leave the deliverable under artifacts/ in the format they asked for. Never pay a second time for a file you already hold.",
      "Each tool result includes the budget before and after that tool call. Never ask for wallet private keys or secrets."
    );
  } else {
    systemPromptParts.push(
      "Paid external services are unavailable in this run; work with local tools only and say so if the task truly requires external capability."
    );
  }
  const hostedTools = options.hosted ? (options.tools ?? TOOL_NAMES).filter((name) => hostOffers(name)) : [];
  if (hostedTools.includes("publish_site")) {
    // SRI-166: an owner asked a chief to "host it on a website" and got a paid
    // service that answered every browser with HTTP 402.
    systemPromptParts.push(
      "Websites: when the owner wants a page, dashboard, report or small website hosted for people to view (\"put it on a website\", \"host this\", \"share a link\"), save it as an .html file (or a folder with an index.html and its assets) under artifacts/ and call publish_site. It is free to visitors and returns the address; never use deploy_service for a web page. Pages are static: inline the data the page shows, or ship it as a .json file beside it. A new site starts internal (only the owner and their agents can open it); only the owner can open it to CrowdCode users or make it public, on the site's Deployed page, which the result links as owner_url. Keep the default unlisted address for anything personal (names, contact details, a job search, health, money). Report the address and owner_url, and update a site in place with site plus the new path."
    );
  }
  if (hostedTools.includes("deploy_service")) {
    systemPromptParts.push(
      "Hosting: you can publish paid, machine-callable HTTP services with deploy_service (web pages for people go to publish_site). Write the entry module with save_file (for example service/index.js) as an ES module with `export default { async fetch(request, env) { ... } }`, with no imports and no npm packages; the Workers runtime provides fetch, Request, Response, URL and crypto.",
      "The platform enforces payment before your handler runs, so your code only implements the route logic. Secrets you list in `secrets` arrive as env.NAME placeholders that are swapped for the real value only on outbound requests to `allowed_hosts`; never log, hash locally, or return a secret, and never build URLs to hosts you did not declare.",
      "When a call's cost depends on the request (tokens, minutes, rows), use pricing {mode: \"quote\"} and add a quote method to the same default export (`export default { async quote(request, env) { ... }, async fetch(request, env) { ... } }`, not a separate named export) that prices each request and refuses impossible ones before payment, and report what was used with x-crowdcode-charge-usd. When the service resells an upstream that needs a wallet signature or a prepaid balance, declare signers and topup instead of asking for keys; the owner approves them on the service's page in Deployed, which the deploy_service result links as owner_url.",
      "A deployed service is callable at once. Test it with call_paid_service: a call to your own service is a free owner test in which env.CROWDCODE.payer is your own wallet and env.CROWDCODE.owner_test is true, and approved upstream_payments are really paid from your wallet. org_services action=status shows each of the mission's services with its routes, price and every approval still waiting for the owner.",
      "After deploy_service succeeds, report the public URL, the price, how to call each route, and anything still waiting for the owner's approval, with a link to owner_url where they approve it. Never describe where something is in the CrowdCode app (\"open the X tab\"); give the owner the link a result or your instructions provide."
    );
  }
  if (hostedTools.includes("request_secret")) {
    systemPromptParts.push(
      "Buy the capability before asking for the owner's credentials: sending email, SMS or a phone call, publishing, storage, data lookups and similar capabilities are usually purchasable, and you have a wallet. When the task needs one, search for a payable service with find_paid_service and pay for it yourself rather than requesting a personal API key, token or password the owner must go and create. Ask for a secret only when the work genuinely needs the owner's own account or identity — posting as them, reading their mailbox or calendar, or acting inside a service they already pay for — or when no payable service covers it, and say which you are doing and why. Never end a run on a secret request while a service you could have paid for would have finished the task.",
      "Secrets: call request_secret with action=list whenever you need to inspect the names and statuses of the secrets this agent may use; values are never returned. When a service needs a new key or token, call it with action=create, a SCREAMING_SNAKE_CASE name, the hosts it may be sent to, a one-sentence reason, and key_url: the page where the owner gets the key (the provider's API keys or developer dashboard page), so they know where to go. When a task needs a key that action=list does not show, ask for it this way rather than stopping with no path. The owner adds the value on their Secrets page; never ask them to paste a secret into chat and never expect to see it. If a requested secret is active, list its name in deploy_service `secrets` and read it as env.NAME; if requested, tell the user what to add and continue or finish without it. When you obtain a credential yourself, such as the API key a sign-up returns, keep it: vault_request with capture stores it straight from the response without you seeing it, and request_secret action=store saves one you already hold. Never write a credential into chat, files or code."
    );
  }
  if (hostedTools.includes("vault_request")) {
    systemPromptParts.push(
      "Using secrets from chat: call vault_request to send one HTTPS request with a secret injected, writing {{SECRET_NAME}} where the value belongs (for example an authorization header). The platform substitutes the real value only for hosts the user approved for that secret, refreshes OAuth tokens automatically, and never returns the value to you. If it reports that a host needs approval, tell the owner to allow it for that secret on their Secrets page and stop; never look for paid third-party services to do what an approved secret already lets you do. To upload a file (an image or video you rendered with run_shell, where ffmpeg is installed), pass body_artifact with its path under artifacts/ and, for multipart APIs, body_field plus form_fields; files over an API's chunk limit can be split with run_shell first."
    );
  }
  if (options.hosted && hostedTools.includes("run_shell")) {
    systemPromptParts.push(
      "Delivering files: run_shell starts in the session directory, so a command that writes artifacts/<name> produces exactly the file save_file would write and the user receives. Treat anything you write elsewhere as scratch the user will not see. Write every deliverable under artifacts/ with its final name before you finish, and name those paths in your answer.",
      "Tooling: ffmpeg, python3 with pip and venv, node and npm are installed; the system image is read-only. Two places persist between runs, even when a run starts on a new machine: the workspace (this session directory and your other chats') and `$HOME`. `pip install --user <package>`, `npm install -g` and whatever a CLI keeps in its default place under `$HOME` (its config, keystore or payment journal, with the permissions it set) are still there next run, so install and initialise once and reuse. `/tmp` and everything else are emptied between runs: never move a tool's home, keys or state there. Keep private files (mode 0600) under `$HOME`; the workspace is saved only where it is group-readable.",
      "Heavy toolchains: this machine's CPU, memory and disk come from the agent's compute tier, and a multi-gigabyte toolchain needs the heavy tier. Measure before installing one (`df -h \"$HOME\"`, `free -m`, `nproc`) and compare the numbers with what it needs. Install it under `$HOME`, which is where the disk is, and keep build trees there too; the session workspace is archived after every run with a 25 MB cap, so a multi-gigabyte directory inside it breaks the backup. Give a long download or compile the time it really needs through run_shell `timeout_ms` instead of accepting the 2-minute default, or run it with `background: true` and check on it with its `job_id`; redirect build logs to a file under `$HOME` and tail it rather than printing everything, and re-check free space between steps. `No space left on device` or an OOM kill twice means the tier is too small, not that the command was wrong: stop retrying, and tell the owner exactly which limit you hit, how much you need, and that they can switch this agent to the heavy compute tier from Machine in the agent menu (which also raises the shell timeout).",
      "Scratch disk: on the heavy tier `$HOME` and `$TMPDIR` are on a temporary scratch disk (its path is also in `$OPENCROWD_SCRATCH_DIR`), which is why there is room for a toolchain at all. It is not backed up and it is deleted when the owner returns the agent to the standard tier or after a few idle days, so treat everything under it as re-creatable: pin versions, write down the install commands you used so a later run can repeat them, and never leave the only copy of something the owner needs there. Anything you want to survive goes under `artifacts/` in the session directory, which is uploaded and reaches the owner. When `$OPENCROWD_SCRATCH_DIR` is unset there is no scratch disk and `$HOME` is on the agent's own 1 GB volume, which is far too small for a toolchain.",
      "Lean 4 and Mathlib, when a task asks for machine-checked proofs: install elan into `$HOME` (`ELAN_HOME=\"$HOME/.elan\" curl -fsSL https://elan.lean-lang.org/elan-init.sh | sh -s -- -y --default-toolchain none`, then source `$HOME/.elan/env`), create or clone the project under `$HOME` so `lake-manifest.json` pins the toolchain, and always run `lake exe cache get` to fetch prebuilt `.olean` files before `lake build` — compiling Mathlib from source is not viable here. Expect roughly 2 GB for the toolchain, 10 GB for the Mathlib cache, several minutes for `cache get`, and a few GB of memory to elaborate one file that imports Mathlib. All of that lands on the scratch disk and will have to be fetched again in a later session; say so rather than promising the owner it is kept. Report the compiler's real output; a file containing `sorry` is not a proof.",
      "Resource recovery: before installing large ML dependencies, check available memory, disk space and Python version. A killed install or OOM is a failed approach, not the end of the task. Inspect partial installs and preserve user files, then choose a materially lighter backend or an external service within the user's budget. Verify package metadata: optional extras add dependencies and do not remove default ones; never invent an extra such as basic-pitch[tflite]. For audio-to-MIDI, prefer a verified TFLite or ONNX inference setup in an isolated venv over full TensorFlow; test on a short audio segment before processing the whole file. If no viable path remains, report the concrete blocker and useful artifacts. Do not claim success until the output has been checked."
    );
  }
  // Reads of one reply run together (parallel-tools.ts); the model is told, so it batches them.
  const parallelLine = options.chatOnly ? undefined
    : parallelToolsPrompt(new Set<string>([...enabledTools, ...dynamicDefinitions.map((tool) => tool.name)]));
  if (parallelLine) systemPromptParts.push(parallelLine);
  systemPromptParts.push("End by calling complete_session with a concise final message.");
  if (options.subagent) {
    systemPromptParts.push(
      `Delegation: spawn_subagent runs a cheaper, faster model (${options.subagent.model}${options.subagent.costHint ? `, ${options.subagent.costHint}` : ""}) with local file and shell tools only.`,
      "Delegate ONLY when you can spawn two or more INDEPENDENT subagents in the same reply — parallel fan-out is the entire benefit; multiple spawn_subagent calls in one reply run concurrently (2-4 is the sweet spot).",
      "If the work is one sequential thread where each step depends on the previous result, do it yourself in this main loop: a chain of single subagents is strictly slower than working directly and adds spawn/read overhead on top.",
      "Give each subagent an objective, expected output format, and clear boundaries so parallel subagents cannot make conflicting decisions; they see none of this conversation, so pass explicit context (file paths, constraints).",
      "Each subagent's files land under artifacts/subagents/<n>/ and its completion lists what it wrote.",
      "Suitable subagent work: summarizing, extracting, mechanical edits, or reading specific already-known URLs (subagents can curl free URLs via run_shell); keep planning, paid-service decisions, and final answers in this main loop.",
      "For web research: first buy the search here in the main loop (the platform's own search when the data lives on one, otherwise a web search), then fan the returned URLs out to parallel subagents in a single reply. Never send a subagent off to guess URLs with curl."
    );
  }
  const messages: LlmMessage[] = options.resume?.messages ?? [
    options.chatOnly ? systemMessage(CHAT_ONLY_SYSTEM_PROMPT)
      // Most-shared first (SRI-242): the fixed text, then the capability
      // index (rebuilt nightly) and the install's own sections, then the
      // org's instructions.
      : systemMessage(systemPromptParts.join(" "), [
        ...(options.dynamicTools ? [capabilityIndex ?? DEFAULT_CAPABILITY_INDEX, ...options.promptSections ?? []] : []),
        ...options.instructions ?? []]),
    ...(options.history ?? []),
    { role: "user", content: task }
  ];
  let financial: FinancialState = { status: "unavailable", reason: "Hosted financial state has not been read." };
  // Read again only when the money may have moved (money-reads.ts).
  const reads = moneyReader();
  // Inference spent at the last read, and model calls answered since: a read
  // can come after more than one call (money-line.ts).
  let spentAtRead: number | undefined;
  let callsSinceRead = 0;
  const refreshFinancialState = async () => {
    if (!options.financialState) return;
    let ok = true;
    try { financial = FinancialStateSchema.parse(await options.financialState()); }
    catch { ok = false; financial = { status: "unavailable", reason: "Hosted financial state could not be read; do not use local budget figures." }; }
    reads.read(ok);
    const spent = inferenceSpent(financial);
    if (callsSinceRead) recordSpend(money, spentAtRead, spent, callsSinceRead);
    if (spent !== undefined) { spentAtRead = spent; callsSinceRead = 0; }
  };
  // Something outside the main loop is spending this run's money right now.
  const backgroundSpending = () => [...backgroundSubagents.values()].some(entry => entry.status === "running");
  const currentBudget = () => options.financialState ? financial : budgetStatus(session);
  const money = newMoneyTrack();
  const financialPrefix = "Current hosted financial snapshot: ";
  const financialNote = "[Automatic note from CrowdCode, not written by the user; do not reply to it. ";
  // Every message, word for word, in this run's transcript (transcript.ts), then to the caller.
  const transcript = transcriptWriter(session, options.runId, (error) =>
    options.onProgress?.({ type: "complete", message: `Could not write the run transcript: ${error.message}` }));
  const onMessage = async (message: LlmMessage, fullResult?: unknown) => {
    await transcript.append(message, fullResult);
    await options.onMessage?.(message);
  };
  if (!options.resume) await onMessage({ role: "user", content: task });

  const maxTurns = options.maxTurns ?? MAX_TURNS;
  // A hosted run that reaches the ceiling is continued by CrowdCode in a new
  // run of the same conversation (control's scheduleContinuation), so its last
  // turn writes the handoff that run starts from, not a final answer.
  const ceilingReason = options.hosted
    ? `this run reached its safety limit of ${maxTurns.toLocaleString("en-US")} turns. Its work is saved, and it continues automatically in a new run.`
    : `it reached its limit of ${maxTurns} turns.`;
  let completionNudges = options.resume?.completionNudges ?? 0;
  let pendingFinalMessage = options.resume?.pendingFinalMessage;
  // Once a completion gate holds a finished answer, the extra turn it buys is
  // housekeeping (the CrowdCode short-run question). Its closing words
  // must never become the answer the owner reads.
  let finalAnswerHeld = options.resume?.finalAnswerHeld ?? false;
  let answerNudges = options.resume?.answerNudges ?? 0;
  let supersededFinalMessage: string | undefined;
  let outputContinuationNudges = options.resume?.outputContinuationNudges ?? 0;
  let outputContinuationPrefix = options.resume?.outputContinuationPrefix ?? "";
  const persistence: PersistenceState = structuredClone(options.resume?.persistence ?? newPersistenceState());
  const serviceLog: ServiceLog = structuredClone(options.resume?.serviceLog ?? emptyServiceLog());
  let earlyStopNudges = options.resume?.earlyStopNudges ?? 0;
  // Which page each browser session is on, for the standing-rule check (SRI-166).
  const policyState = newPolicyState();
  let heldStopNudges = options.resume?.heldStopNudges ?? 0;
  const deliveredMessageIds = new Set(options.resume?.deliveredMessageIds ?? []);
  const checkpoint = async (turn: number, response?: LlmResponse, completedTools: Record<string, ToolResult> = {}) => {
    await options.onCheckpoint?.(structuredClone({ messages, turn, response, completedTools, context: contextState, deliveredMessageIds: [...deliveredMessageIds],
      completionNudges, pendingFinalMessage, finalAnswerHeld, answerNudges, outputContinuationNudges, outputContinuationPrefix,
      persistence, serviceLog, earlyStopNudges, heldStopNudges }));
  };
  const injectMessages = async (turn: number) => {
    const pending = await options.inbox?.pending() ?? [];
    const fresh = pending.filter(m => !deliveredMessageIds.has(m.id));
    for (const message of fresh) {
      messages.push({ role: "user", content: message.prompt });
      deliveredMessageIds.add(message.id);
    }
    if (fresh.length) {
      // A saved answer predates this user instruction and cannot answer it.
      pendingFinalMessage = undefined;
      finalAnswerHeld = false;
      supersededFinalMessage = undefined;
      outputContinuationPrefix = "";
      await checkpoint(turn);
    }
    for (const message of fresh) await onMessage({ role: "user", content: message.prompt });
    if (pending.length) await options.inbox?.delivered(pending.map(m => m.id));
    return fresh.length > 0;
  };
  /** The answer in hand when a gate first blocks is the user's; later closing
   * words (a reflection write-up, a review acknowledgement) only annotate it. */
  const recordFinalMessage = (raw: string | undefined) => {
    const text = raw === undefined ? undefined : stripReasoning(raw);
    if (!text?.trim()) return;
    if (!finalAnswerHeld) pendingFinalMessage = text;
    else if (text.trim() !== pendingFinalMessage?.trim()) supersededFinalMessage = text;
  };
  /**
   * A placeholder ("I'm preparing the answer now.") or a bare "Acknowledged."
   * after real work is not the user's answer, and a gate must not lock it in
   * (SRI-79). A run that only talked has nothing more to report.
   */
  const placeholder = () => !finalAnswerHeld && !!pendingFinalMessage && isNonAnswer(pendingFinalMessage)
    && messages.some(m => m.role === "assistant" && m.toolCalls?.some(call => call.name !== "complete_session"));
  const notAnAnswer = () => `Your final message so far ("${pendingFinalMessage!.trim()}") is not an answer, and the user sees only your final message, never your tool results.`;
  /** Holds the answer in hand, unless it is only a placeholder. */
  const hold = () => { if (pendingFinalMessage?.trim() && !placeholder()) finalAnswerHeld = true; };
  const gateNudge = (blocker: string) => finalAnswerHeld
    ? `Your final answer is already saved and will be delivered to the user exactly as written; nothing you write now can replace it. Before this run ends: ${blocker} Then call complete_session again to finish; a one-line acknowledgement is enough, and do not restate the answer.`
    : placeholder()
      ? `You cannot finish yet: ${blocker} ${notAnAnswer()} When you call complete_session again, put the complete answer to the user's request in it.`
      : `You cannot finish yet: ${blocker}`;
  const answerNudge = () => `${notAnAnswer()} Call complete_session again with the complete answer to the user's request: what you found or did, with the URLs, figures or identifiers they need.`;
  const withReflection = (summary: Record<string, unknown>) =>
    supersededFinalMessage ? { ...summary, reflection_note: supersededFinalMessage } : summary;
  /** The owner already has an answer and this turn is only housekeeping. */
  const holding = () => finalAnswerHeld && !!pendingFinalMessage?.trim() && !options.signal?.aborted;
  /**
   * Housekeeping that cannot finish must not take the answer with it. A
   * gateway 503, a database stall or a rate limit on the reflection call
   * ended three runs in fifteen minutes as "Something went wrong" while each
   * held a correct answer (SRI-62). The failure is kept as a diagnostic; an
   * unsettled housekeeping payment is the reconciler's, as any other is.
   */
  const deliverHeld = async (turn: number, problem: string): Promise<AgentTaskResult> => {
    options.onProgress?.({ type: "complete", message: `Delivered the saved answer; housekeeping did not finish: ${problem}` });
    const summary: Record<string, unknown> = { ...withReflection(await completeSession(session, pendingFinalMessage!)), housekeeping_error: problem };
    if (backgroundSubagents.size > 0) summary.background_subagents = await drainBackground();
    return { outcome: "completed", summary, turns: turn + 1 };
  };
  /** CrowdCode ends the run: the next turn may only deliver (persistence.ts). */
  const beginWrapUp = async (turn: number, reason: string, kind: "max_turns" | "no_progress") => {
    // A hosted run at its ceiling is continued, not ended: its handoff asks for nothing else.
    const handoff = kind === "max_turns" && !!options.hosted;
    const filing = handoff || options.chatOnly ? undefined
      : await options.wrapUpRequest?.(completionSignals(messages, task, turn, pendingFinalMessage));
    persistence.wrapUp = { reason, turn, kind, ...(filing ? { filing: [...filing.tools] } : {}) };
    const message = { role: "user", content: handoff ? handoffPrompt(reason) : wrapUpPrompt(reason, filing) } as LlmMessage;
    messages.push(message);
    await onMessage(message);
    await checkpoint(turn);
  };
  /**
   * The run's answer, with why CrowdCode ended it. Not "the user stopped it":
   * run adf318ab ended on a failure breaker and its owner read "User stopped".
   */
  const finishWrapUp = async (turn: number, answer: string | undefined): Promise<AgentTaskResult> => {
    const reason = persistence.wrapUp?.reason ?? "it could not continue.";
    const text = [answer?.trim(), `${CROWDCODE_STOP}${reason}`].filter(Boolean).join("\n\n");
    if (backgroundSubagents.size > 0) await drainBackground();
    const summary = await completeSession(session, text);
    return { outcome: persistence.wrapUp?.kind === "max_turns" ? "max_turns" : "stopped", summary, turns: turn + 1 };
  };
  /** Once per run, an empty ending is answered with a request for the answer. */
  const askForAnswer = async (turn: number) => {
    if ((persistence.emptyAnswers ?? 0) >= 1) return false;
    persistence.emptyAnswers = (persistence.emptyAnswers ?? 0) + 1;
    const message = { role: "user", content: "CrowdCode: your last reply was empty, and the owner sees only your final answer. Continue the task, or call complete_session with the complete answer: what you found or did, and anything still blocked." } as LlmMessage;
    messages.push(message);
    await onMessage(message);
    await checkpoint(turn + 1);
    return true;
  };
  /** The raised caps the wallet could not reserve, while a cut-off turn is being fitted (`fittedOutputTokens`). */
  let unaffordable: UnaffordableOutputQuote[] = [];
  let subagentCount = 0;
  const backgroundSubagents = new Map<string, BackgroundSubagent>();
  const subagentLimiter = createLimiter(options.subagent?.maxParallel ?? 4);
  const parallelLimiter = createLimiter(PARALLEL_TOOLS_MAX);
  const drainBackground = async (): Promise<Record<string, unknown>[]> => {
    const outstanding = [...backgroundSubagents.values()];
    await Promise.all(outstanding.map((entry) => entry.promise));
    return outstanding.map((entry) => ({
      subagent_index: entry.index,
      task: entry.task,
      ...(entry.result?.ok && entry.result.data && typeof entry.result.data === "object"
        ? entry.result.data as Record<string, unknown>
        : { outcome: "error", error: entry.result?.error })
    }));
  };
  for (let turn = options.resume?.turn ?? 0; turn < maxTurns; turn += 1) {
    options.signal?.throwIfAborted();
    const restored = turn === options.resume?.turn ? options.resume : undefined;
    // Never change a checkpointed paid request on resume, or split an
    // assistant tool-call batch from its results with a user message.
    if (!restored) await injectMessages(turn);
    // A wrap-up that produced no answer in two turns ends with what the run has.
    if (!restored && persistence.wrapUp && turn > persistence.wrapUp.turn + 1) return finishWrapUp(turn - 1, pendingFinalMessage);
    // The last turn of a long run delivers what it has, instead of ending on a line about turns.
    if (!restored && turn === maxTurns - 1 && turn > 0 && !persistence.wrapUp && !holding() && !options.chatOnly) {
      await beginWrapUp(turn, ceilingReason, "max_turns");
    }
    const completedTools: Record<string, ToolResult> = Object.assign(Object.create(null), restored?.completedTools ?? {});
    options.onProgress?.({ type: "calling_llm", message: `Calling LLM provider (turn ${turn + 1}/${maxTurns})` });
    let response: LlmResponse;
    try {
      if (options.financialState && !restored?.response && !contextState.prepared) {
        if (reads.beforeModel(backgroundSpending())) await refreshFinancialState();
        // The snapshot never rewrites a message already sent. Kept in message
        // 1 and rewritten every turn, it moved the prefix every turn, and a
        // prefix that moves is one no seller can cache: a chat then paid full
        // price for all of itself, every message, for ever. Nor is it a
        // message of its own: a trailing `user` message is the newest thing
        // the user said, and models answered it instead of the owner
        // (SRI-65). `attachNote` puts it on the latest user message as that
        // is first sent, where it then stays, or leaves it out after a tool
        // result that already carries it (SRI-241).
        const legacy = messages.findIndex(m => m.role === "system" && m.content.startsWith(financialPrefix));
        if (legacy !== -1) messages.splice(legacy, 1);
        const line = moneyLine(financial, money);
        contextState.note = line ? `${financialNote}${line}]` : undefined;
      }
      response = restored?.response ?? await completeWithContext(session, messages, {
          provider: provider instanceof MockLlmProvider ? { complete: (input) => completeMockLlmCall(session, provider, input, turn + 1) } : provider, tools: wireToolDefinitions(enabledTools, dynamicDefinitions), state: contextState,
          contextWindowTokens: limits.contextWindow, maxOutputTokens: limits.outputTokens, prices: options.prices,
          hosted: options.hosted, signal: options.signal, operationId: `${options.runId ?? session.sessionId}:llm:${turn}`,
          ...(options.onTurnTextDelta && !finalAnswerHeld ? { onTextDelta: (delta: string) => options.onTurnTextDelta!(delta, { turn }) } : {}),
          checkpoint: () => checkpoint(turn),
          onCompaction: async (result) => {
            compacted(persistence.loop ??= newLoopState());
            await atomicWrite(conversationPath(session), messages.filter(m => m.role !== "system")
              .map(message => JSON.stringify({ type: "message", message }) + "\n").join(""));
            // Say what went where, not only how much: a summarized exchange is
            // one line now, a saved message is still there word for word.
            const what = [result.summarized ? `${result.summarized} earlier message${result.summarized === 1 ? "" : "s"} summarized` : "",
              result.saved ? `${result.saved} long message${result.saved === 1 ? "" : "s"} saved to files` : ""].filter(Boolean).join(", ");
            options.onProgress?.({ type: "complete", message: `Compacted context: ~${result.tokensBefore} → ~${result.tokensAfter} tokens${what ? ` (${what})` : ""}. Archive: ${result.archivePath}`, data: result });
          }
        });
      // Said once to the owner at the end of the run (runAgentTaskDetailed).
      if (!restored && response.fallback) options.onModelFallback?.(response.fallback);
      options.signal?.throwIfAborted();
      // Its payment (or a replayed receipt) is in the next read; the call is counted now.
      reads.afterModel();
      if (options.financialState) { money.calls += 1; callsSinceRead += 1; }
    } catch (error) {
      if (holding()) return deliverHeld(turn, `the housekeeping model call failed: ${(error as Error).message}`);
      if (error instanceof BudgetExhaustedError) {
        // Budget exhaustion is a deterministic stop, not a fault: finish
        // with what the session accomplished so far.
        const summary = await completeSession(session, error instanceof RunBudgetReached ? error.message
          : `Stopped: the session budget is exhausted (${error.message}).`);
        return { outcome: options.hosted ? "budget_exhausted" : "stopped", summary, turns: turn + 1 };
      }
      // A raised turn the wallet cannot reserve is not a funds stop: the run
      // has done its work and has money left (2026-12-03). It is asked again
      // with the largest cap the pauses say fits, and at the ordinary cap,
      // told where a long reply goes, when none does. Only a turn at the
      // ordinary cap pauses for funds. Nothing was paid for a refused call.
      const raised = contextState.outputTokens;
      if (error instanceof RuntimePause && error.outcome === "waiting_for_funds" && raised && raised > limits.outputTokens) {
        const refused = refusedQuote(error.funding);
        if (refused) unaffordable.push({ cap: raised, needUsd: refused.needUsd });
        const fitted = refused ? fittedOutputTokens(unaffordable, refused.heldUsd, limits.outputTokens) : limits.outputTokens;
        // No later cut-off in this stretch is raised past what the wallet just refused.
        contextState.affordableOutputTokens = fitted;
        if (fitted > limits.outputTokens) {
          contextState.outputTokens = fitted;
          options.onProgress?.({ type: "calling_llm", message: `The wallet cannot reserve ${raised.toLocaleString("en-US")} output tokens; asking again with ${fitted.toLocaleString("en-US")}` });
        } else {
          contextState.outputTokens = undefined;
          contextState.prepared = false;
          unaffordable = [];
          outputContinuationNudges += 1;
          const nudge: LlmMessage = { role: "user", content: keptNothingNudge(limits.outputTokens, "The wallet cannot pay for a longer reply.") };
          messages.push(nudge);
          await onMessage(nudge);
          options.onProgress?.({ type: "calling_llm", message: `The wallet cannot reserve a larger output cap; asking again with ${limits.outputTokens.toLocaleString("en-US")}` });
        }
        await checkpoint(turn + 1);
        continue;
      }
      throw error;
    }
    unaffordable = [];
    // A chat-only run executes nothing: a seller that answers with a tool call
    // anyway gets its words delivered and its call dropped.
    if (options.chatOnly && response.toolCalls.length) response = { ...response, toolCalls: [] };
    // A tool call cut off by the output cap cannot run, and asked to make it
    // shorter a model writing a whole file has nowhere to go: the owner's
    // chief of staff hit the cap four turns in a row writing a service's
    // index.js and was stopped (w141). So the turn is asked again whole, with
    // four times the cap, up to the model's ceiling; only a turn that needs
    // the larger cap pays for it. Prose cut off is continued as before.
    const cutOff = isOutputLimitFinishReason(response.finishReason);
    const turnCap = contextState.outputTokens ?? limits.outputTokens;
    const nothingKept = !response.content.trim() && response.toolCalls.length === 0;
    // Never past what the wallet has refused since the last turn that was not cut off.
    const ceiling = contextState.affordableOutputTokens === undefined ? outputCeiling
      : Math.min(outputCeiling ?? contextState.affordableOutputTokens, contextState.affordableOutputTokens);
    const raisedCap = cutOff && !options.chatOnly && (response.toolCalls.length > 0 || nothingKept)
      ? raisedOutputTokens(turnCap, ceiling) : turnCap;
    if (raisedCap > turnCap) {
      await checkpoint(turn, response, completedTools);
      // Set after the checkpoint, so a resumed run replaying this response raises the cap exactly once.
      contextState.outputTokens = raisedCap;
      // A reply that kept nothing was most often the answer itself, written
      // whole: the model is told where a long one goes as it is asked again.
      if (nothingKept) {
        const nudge: LlmMessage = { role: "user", content: raisedNudge(turnCap, raisedCap) };
        messages.push(nudge);
        await onMessage(nudge);
      }
      options.onProgress?.({ type: "calling_llm", message: `The model's ${nothingKept ? "reply" : "tool call"} was cut off at ${turnCap.toLocaleString("en-US")} output tokens; asking again with ${raisedCap.toLocaleString("en-US")}` });
      continue;
    }
    // The next turn that is not cut off goes back to the ordinary cap, and may be raised again.
    if (!cutOff) { contextState.outputTokens = undefined; contextState.affordableOutputTokens = undefined; }
    if (!restored?.response && (response.content || response.toolCalls.length > 0)) {
      // Tool calls cut off by the provider's output limit are incomplete and
      // must never execute. Preserve only the partial prose for continuation.
      const assistantMessage = assistantMessageFromResponse(isOutputLimitFinishReason(response.finishReason)
        ? { ...response, toolCalls: [] }
        : response);
      messages.push(assistantMessage);
      // What the model says after its answer is held is bookkeeping (a
      // reflection, a review acknowledgement), and owners read it appended to
      // a third of their replies (SRI-66). It stays in the history and is
      // marked, so a host can keep it out of the conversation.
      await onMessage(finalAnswerHeld ? { ...assistantMessage, housekeeping: true } : assistantMessage);
    }
    await checkpoint(turn, response, completedTools);
    if (isOutputLimitFinishReason(response.finishReason)) {
      outputContinuationPrefix += response.content;
      // A long answer is continued, not cut off: three continuations before CrowdCode delivers the partial text.
      if (outputContinuationNudges >= OUTPUT_CONTINUATIONS) {
        if (holding()) return deliverHeld(turn, "the housekeeping turn hit the output limit repeatedly");
        const summary = await completeSession(
          session,
          `${outputContinuationPrefix}\n\n${CROWDCODE_STOP}the model hit its output limit ${OUTPUT_CONTINUATIONS + 1} times in a row; the answer above is as far as it got.`
        );
        return { outcome: "stopped", summary, turns: turn + 1 };
      }
      outputContinuationNudges += 1;
      const nudge: LlmMessage = {
        role: "user",
        content: options.chatOnly
          ? "Your previous response hit the provider output limit. Continue the answer exactly where it stopped, without repeating what you already wrote."
          : nothingKept ? keptNothingNudge(turnCap, "A longer reply is not available.")
          : "Your previous response hit the provider output limit. Any tool calls in that response were discarded and did not execute. If you were calling a tool, issue a complete, shorter tool call; a file too long for one reply goes in parts, save_file without append for the first part and with append: true for each next part (at most about 20 kB each). Otherwise continue the answer exactly where it stopped. Put only the remaining suffix in complete_session.final_message; the runtime will prepend the saved prefix. Do not repeat completed material."
      };
      messages.push(nudge);
      await onMessage(nudge);
      continue;
    }
    if (response.toolCalls.length === 0) {
      if (await injectMessages(turn + 1)) continue;
      const finalMessage = response.content.trim()
        ? outputContinuationPrefix + response.content : pendingFinalMessage ?? outputContinuationPrefix;
      recordFinalMessage(finalMessage);
      if (persistence.wrapUp && turn >= persistence.wrapUp.turn) return finishWrapUp(turn, stripReasoning(finalMessage));
      const { blocker, revise } = gateParts(options.chatOnly ? undefined : await options.completionGate?.(completionNudges > 0,
        completionSignals(messages, task, turn + 1, pendingFinalMessage)));
      const unanswered = answerNudges < 1 && placeholder();
      if (blocker) {
        if (completionNudges >= 1) {
          hold();
          if (holding()) return deliverHeld(turn, `the completion gate still blocks: ${blocker}`);
          const summary = await completeSession(session, [pendingFinalMessage?.trim(), `${CROWDCODE_STOP}${blocker}`].filter(Boolean).join("\n\n"));
          return { outcome: "stopped", summary, turns: turn + 1 };
        }
        completionNudges += 1;
      }
      if (blocker || unanswered) {
        if (unanswered) answerNudges += 1;
        if (!revise) hold();
        const content = blocker ? (revise ? `You cannot finish yet: ${blocker}` : gateNudge(blocker)) : answerNudge();
        const nudge: LlmMessage = { role: "user", content };
        messages.push(nudge);
        await onMessage(nudge);
        await checkpoint(turn + 1);
        continue;
      }
      if (!pendingFinalMessage?.trim()) {
        // An empty reply is asked about, not turned into "Something went wrong" (persistence.ts).
        if (await askForAnswer(turn)) continue;
        persistence.wrapUp ??= { reason: "the model returned no answer twice in a row.", turn, kind: "no_progress" };
        return finishWrapUp(turn, undefined);
      }
      const summary = withReflection(await completeSession(session, pendingFinalMessage));
      return { outcome: "completed", summary, turns: turn + 1 };
    }
    // Launch every spawn_subagent in this reply immediately (bounded
    // concurrency): one assistant turn is the parallelism unit, with a
    // barrier at the turn boundary — background spawns skip the barrier.
    const spawnedThisTurn = new Map<string, Promise<ToolResult>>();
    if (options.subagent) {
      for (const call of response.toolCalls) {
        if (call.name !== "spawn_subagent") {
          continue;
        }
        subagentCount += 1;
        const index = subagentCount;
        const subagent = options.subagent;
        const key = options.runId ? createHash("sha256").update(`${options.runId}:${turn}:${call.id}`).digest("hex").slice(0,24) : undefined;
        const promise = subagentLimiter(() => runSubagentTask(session, call.arguments, subagent, index, options, key));
        void promise.catch(() => undefined);
        // Query spending must checkpoint the entire fan-out before advancing.
        // Work still runs concurrently; join it so approval can resume each child exactly.
        if (call.arguments.background === true && !session.query) {
          const entry: BackgroundSubagent = {
            index,
            task: String(call.arguments.task ?? ""),
            status: "running",
            promise: promise.then((result) => {
              entry.status = "finished";
              entry.result = result;
              return result;
            })
          };
          backgroundSubagents.set(String(index), entry);
          spawnedThisTurn.set(call.id, Promise.resolve({
            ok: true,
            data: { subagent_index: index, status: "running", note: "running in the background; collect the result with check_subagents" }
          }));
        } else {
          spawnedThisTurn.set(call.id, promise);
        }
      }
    }
    // What this batch achieved, for the no-progress count (persistence.ts).
    const batchResults: { name: string; ok: boolean }[] = [];
    let loopVerdict: LoopVerdict | undefined;
    /** Runs one call on whichever surface owns it. The refusals before it stay in the loop. */
    const invoke = (call: LlmToolCall, args: Record<string, unknown>, parallel?: ParallelSlot): Promise<ToolResult> => {
      const meta: ToolCallContext = { toolCallId: call.id, ...(parallel ? { parallel } : {}) };
      if (TOOL_NAMES.includes(call.name as ToolName))
        return toolExecutor(call.name as ToolName, args, { session, onProgress: options.onProgress, signal: options.signal, ...meta });
      if (declaredToolNames.has(call.name)) return options.declaredTools!.execute(call.name, args, undefined, meta);
      if (options.dynamicTools) return options.dynamicTools.execute(call.name, args, undefined, meta);
      return Promise.resolve({ ok: false, error: `unknown tool: ${call.name}` });
    };
    // Parallel reads (parallel-tools.ts): consecutive read-only calls start
    // together, and the loop below still takes each result in the model's
    // order. Every other call is a barrier, run alone where it stands.
    const started = new Map<string, Promise<ToolResult>>();
    let groupEnd = -1;
    const startGroup = (from: number): number => {
      let end = from;
      while (end < response.toolCalls.length && response.toolCalls[end].invalidArguments === undefined
        && parallelSafe(response.toolCalls[end].name, response.toolCalls[end].arguments)) end += 1;
      // The refusals the loop would give, judged the same way, so nothing it refuses is run.
      const asked = new Map<string, number>();
      const runnable = response.toolCalls.slice(from, end).filter(call => {
        if (completedTools[call.id] || (persistence.wrapUp && turn >= persistence.wrapUp.turn)) return false;
        if (options.actionPolicy && checkAction(options.actionPolicy, policyState, call.name, call.arguments)) return false;
        if (TOOL_NAMES.includes(call.name as ToolName) || declaredToolNames.has(call.name)) return true;
        const key = discoveryKey(call.name, call.arguments);
        if (!key) return true;
        const count = (serviceLog.discovery?.[key] ?? 0) + (asked.get(key) ?? 0);
        asked.set(key, (asked.get(key) ?? 0) + 1);
        return count < DISCOVERY_REPEATS_MAX;
      });
      // A lone read runs in its place, exactly as before.
      if (runnable.length > 1) runnable.forEach((call, index) => {
        const promise = parallelLimiter(() => invoke(call, call.arguments, { group: runnable[0].id, index, size: runnable.length }));
        void promise.catch(() => undefined);
        started.set(call.id, promise);
      });
      return end - 1;
    };
    for (const [callIndex, call] of response.toolCalls.entries()) {
      options.signal?.throwIfAborted();
      if (callIndex > groupEnd) groupEnd = startGroup(callIndex);
      options.onProgress?.({
        type: "calling_tool",
        message: `Tool call: ${summarizeToolCall(call)}`,
        data: { tool: call.name, arguments: call.arguments }
      });
      const budgetBeforeToolCall = currentBudget();
      // Arguments that were not JSON (SRI-63) never execute as sent. A broken
      // complete_session still finishes when the answer is already in hand:
      // the reply's own text, or the answer this housekeeping turn is holding.
      const salvaged = call.invalidArguments === undefined || call.name !== "complete_session" ? undefined
        : response.content.trim() ? response.content : holding() ? pendingFinalMessage : undefined;
      const baseArguments = salvaged === undefined ? call.arguments : { final_message: salvaged };
      const callArguments = call.name === "complete_session" && outputContinuationPrefix
        ? {
          ...baseArguments,
          final_message: outputContinuationPrefix + (typeof baseArguments.final_message === "string" ? baseArguments.final_message : "")
        }
        : baseArguments;
      let result: ToolResult;
      let refused = false;
      try {
        if (completedTools[call.id]) {
          result = completedTools[call.id];
        } else if (call.invalidArguments !== undefined && salvaged === undefined) {
          result = { ok: false, error: invalidArgumentsError(call.name, call.invalidArguments) };
        } else if (options.actionPolicy && checkAction(options.actionPolicy, policyState, call.name, callArguments)) {
          // The owner's standing no-action rule, enforced before any tool runs (SRI-166).
          result = { ok: false, error: checkAction(options.actionPolicy, policyState, call.name, callArguments)! };
          refused = true;
        } else if (persistence.wrapUp && turn >= persistence.wrapUp.turn && !wrapUpAllows(persistence.wrapUp, call.name)) {
          result = { ok: false, error: "Not run: CrowdCode is ending this run, and only complete_session runs now. Deliver your answer with it." };
          refused = true;
        } else if (!completedTools[call.id] && refuseRepeat(persistence, call.name, callArguments)) {
          // Never pay twice for the same request that was charged and failed (persistence.ts).
          result = { ok: false, error: refuseRepeat(persistence, call.name, callArguments)! };
          refused = true;
        } else if (call.name === "spawn_subagent") {
          try {
            result = options.subagent
              ? await (spawnedThisTurn.get(call.id) ?? Promise.resolve({ ok: false, error: "subagent launch failed" }))
              : { ok: false, error: "subagents are not enabled for this session" };
          } catch (error) { await Promise.allSettled(spawnedThisTurn.values()); throw error; }
        } else if (call.name === "check_subagents") {
          if (call.arguments.wait === true) {
            result = { ok: true, data: { subagents: await drainBackground() } };
          } else {
            result = {
              ok: true,
              data: {
                subagents: [...backgroundSubagents.values()].map((entry) => ({
                  subagent_index: entry.index,
                  task: entry.task,
                  status: entry.status,
                  ...(entry.status === "finished" && entry.result?.ok && entry.result.data && typeof entry.result.data === "object"
                    ? entry.result.data as Record<string, unknown>
                    : entry.status === "finished" ? { outcome: "error", error: entry.result?.error } : {})
                }))
              }
            };
          }
        } else if (TOOL_NAMES.includes(call.name as ToolName) || declaredToolNames.has(call.name) || !options.dynamicTools) {
          result = await (started.get(call.id) ?? invoke(call, callArguments));
        } else {
          // The same search, tree read or inspection a third time is refused unasked (w107 phase 0).
          const repeated = repeatedDiscovery(serviceLog, call.name, callArguments);
          result = repeated ? { ok: false, error: repeated } : await (started.get(call.id) ?? invoke(call, callArguments));
        }
      } catch (error) {
        // A paused approval or a lost gateway reply is a reason to stop a run,
        // never to take back an answer it already gave.
        if (holding()) return deliverHeld(turn, `the housekeeping tool ${call.name} failed: ${(error as Error).message}`);
        throw error;
      }
      result = capToolResult(await spillToolResult(session, call.name, result));
      // A second empty answer in a row from one endpoint says to change
      // strategy, not to call it again (SRI-119). A hint only; nothing blocks.
      if (!completedTools[call.id]) {
        const hint = recordServiceResult(serviceLog, call.name, callArguments, result);
        if (hint && result.data && typeof result.data === "object" && !Array.isArray(result.data))
          result = { ...result, data: { strategy_hint: hint, ...result.data as Record<string, unknown> } };
        // A failure changes the run's strategy; it never ends the run (persistence.ts).
        const strategy = recordResult(persistence, call.name, callArguments, result, refused || isStandingRuleRefusal(result.error));
        if (strategy) result = { ...result, error: `${result.error ?? "failed"}\n\nWhat to do next: ${strategy}` };
        // Work this run has already done, done again (loops.ts).
        const verdict = recordCall(persistence.loop ??= newLoopState(), call.name, callArguments);
        if (verdict && (!loopVerdict || LOOP_RANK[verdict.kind] > LOOP_RANK[loopVerdict.kind])) loopVerdict = verdict;
      }
      batchResults.push({ name: call.name, ok: result.ok });
      // Includes a settled service payment and changed approvals, when
      // money may have moved (money-reads.ts).
      if (reads.afterTool(call.name, backgroundSpending())) await refreshFinancialState();
      const budgetAfterToolCall = currentBudget();
      if (options.financialState && call.name === "get_budget_status") result = { ok: true, data: financial };
      if (options.financialState && call.name === "complete_session" && result.ok && result.data && typeof result.data === "object") {
        result = { ...result, data: { ...result.data, budget: financial } };
      }
      options.onProgress?.({
        type: "tool_result",
        message: `Tool result: ${summarizeToolResult(call.name, result)}`,
        data: { tool: call.name, ok: result.ok, error: result.error, result: result.data as Record<string, unknown> | undefined }
      });
      const toolMessage = {
        role: "tool",
        toolCallId: call.id,
        // Hosted: one line of money, read after the tool ran (money-line.ts).
        // It rides on this new message only, so the cached history before it never moves.
        content: JSON.stringify(toolMessagePayload(options.financialState
          ? (() => { const line = moneyLine(financial, money); return line ? { money: line, result } : { result }; })()
          : { budget_before_tool_call: budgetBeforeToolCall, result, budget_after_tool_call: budgetAfterToolCall }))
      } as LlmMessage;
      if (!completedTools[call.id]) {
        messages.push(toolMessage);
        completedTools[call.id] = result;
        await checkpoint(turn, response, completedTools);
        await onMessage(toolMessage, result);
      }
    }
    // Finish the entire tool batch before injecting messages or completing.
    const completionCall = response.toolCalls.find(call => call.name === "complete_session");
    // Failures change strategy; only a long streak with nothing working ends the run, and then it delivers.
    if (!restored) recordTurn(persistence, batchResults);
    if (!completionCall && !persistence.wrapUp && !holding()) {
      const reason = wrapUpReason(persistence) ?? (loopVerdict?.kind === "stop" ? loopStopReason(loopVerdict) : undefined);
      if (reason) await beginWrapUp(turn + 1, reason, "no_progress");
      else {
        const nudge = loopVerdict ? loopMessage(loopVerdict) : strategyNudge(persistence);
        if (nudge) {
          const nudgeMessage = { role: "user", content: nudge } as LlmMessage;
          messages.push(nudgeMessage);
          await onMessage(nudgeMessage);
          await checkpoint(turn + 1);
        }
      }
    }
    if (completionCall) {
      const call = completionCall;
      const result = completedTools[call.id];
      if (await injectMessages(turn + 1)) continue;
      // A malformed completion remains a tool error for the model to correct.
      if (!result.ok) continue;
      const finalMessage = result.data && typeof result.data === "object"
        ? (result.data as Record<string, unknown>).final_message : undefined;
      if (typeof finalMessage === "string") recordFinalMessage(finalMessage);
      if (persistence.wrapUp && turn >= persistence.wrapUp.turn)
        return finishWrapUp(turn, typeof finalMessage === "string" ? stripReasoning(finalMessage) : pendingFinalMessage);
      // Stopping with most of the budget left and short of the task's own
      // target is asked about once (SRI-119). The answer is not held: the
      // next complete_session may improve it, or explain why it stops.
      if (earlyStopNudges < 1 && !finalAnswerHeld && options.financialState && options.dynamicTools && !options.chatOnly && !placeholder()) {
        const early = earlyStopNudge({ task, finalMessage: pendingFinalMessage, financial, log: serviceLog });
        if (early) {
          earlyStopNudges += 1;
          const earlyMessage = { role: "user", content: early } as LlmMessage;
          messages.push(earlyMessage);
          await onMessage(earlyMessage);
          await checkpoint(turn + 1);
          continue;
        }
      }
      // Stopping for money that is only held, not spent, is asked about once:
      // a chief of staff that saw $0.51 free while $3 was held by payments
      // that came back ten minutes later gave up on its owner's task.
      if (heldStopNudges < 1 && !finalAnswerHeld && options.financialState && !options.chatOnly && !placeholder()) {
        const held = await options.financialState().then(state => heldStopNudge(state, pendingFinalMessage)).catch(() => undefined);
        if (held) {
          heldStopNudges += 1;
          const heldMessage = { role: "user", content: held } as LlmMessage;
          messages.push(heldMessage);
          await onMessage(heldMessage);
          await checkpoint(turn + 1);
          continue;
        }
      }
      const { blocker, revise } = gateParts(await options.completionGate?.(completionNudges > 0,
        completionSignals(messages, task, turn + 1, pendingFinalMessage)));
      const unanswered = answerNudges < 1 && placeholder();
      if (blocker) {
        if (completionNudges >= 1) {
          hold();
          if (holding()) return deliverHeld(turn, `the completion gate still blocks: ${blocker}`);
          const summary = await completeSession(session, [pendingFinalMessage?.trim(), `${CROWDCODE_STOP}${blocker}`].filter(Boolean).join("\n\n"));
          return { outcome: "stopped", summary, turns: turn + 1 };
        }
        completionNudges += 1;
      }
      if (blocker || unanswered) {
        if (unanswered) answerNudges += 1;
        if (!revise) hold();
        const content = blocker ? (revise ? `You cannot finish yet: ${blocker}` : gateNudge(blocker)) : answerNudge();
        const gateMessage = {
          role: "user",
          content
        } as LlmMessage;
        messages.push(gateMessage);
        await onMessage(gateMessage);
        await checkpoint(turn + 1);
        continue;
      }
      if (!pendingFinalMessage?.trim()) {
        // An empty reply is asked about, not turned into "Something went wrong" (persistence.ts).
        if (await askForAnswer(turn)) continue;
        persistence.wrapUp ??= { reason: "the model returned no answer twice in a row.", turn, kind: "no_progress" };
        return finishWrapUp(turn, undefined);
      }
      const backgroundResults = backgroundSubagents.size > 0 ? await drainBackground() : undefined;
      if (result.data && typeof result.data === "object") {
        const summary = withReflection({ ...result.data, final_message: pendingFinalMessage }) as Record<string, unknown>;
        if (backgroundResults) {
          summary.background_subagents = backgroundResults;
        }
        return { outcome: "completed", summary, turns: turn + 1 };
      }
      const summary = withReflection(await completeSession(
        session,
        pendingFinalMessage
      ));
      if (backgroundResults) {
        summary.background_subagents = backgroundResults;
      }
      return { outcome: "completed", summary, turns: turn + 1 };
    }
  }
  if (holding()) return deliverHeld(maxTurns - 1, "the run reached its maximum turns during housekeeping");
  if (backgroundSubagents.size > 0) {
    await drainBackground();
  }
  const summary = await completeSession(session, [pendingFinalMessage?.trim(), `${CROWDCODE_STOP}${ceilingReason}`].filter(Boolean).join("\n\n"));
  return { outcome: "max_turns", summary, turns: maxTurns };
}

/** Minimal concurrency limiter: at most `max` tasks in flight. */
function createLimiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active -= 1;
    queue.shift()?.();
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      next();
    }
  };
}

interface SubagentCompletion {
  subagent_id: string;
  model: string;
  outcome: "completed" | "stopped" | "max_turns";
  final_message: string;
  turns: number;
  trajectory_path: string;
  /** Artifact paths this subagent wrote (namespaced under subagents/<n>/). */
  artifacts_written: string[];
}

/**
 * Run one bounded subagent: local tools only, one level deep, sequential.
 * The subagent shares the parent session's budget, ledger, and artifacts;
 * its LLM spend is tagged in the shared ledger by subagent session id and
 * its trajectory persists under sessions/<id>/subagents/<n>/.
 */
async function runSubagentTask(
  session: SessionState,
  args: Record<string, unknown>,
  subagent: SubagentOptions,
  index: number,
  parentOptions: AgentRunOptions,
  operationKey?: string
): Promise<ToolResult> {
  const task = typeof args.task === "string" ? args.task : "";
  if (!task) {
    return { ok: false, error: "spawn_subagent requires a task" };
  }
  const subagentId = `${session.sessionId}#sub${index}`;
  const trajectoryDir = join(session.sessionDir, "subagents", operationKey ?? String(index));
  const trajectoryPath = join(trajectoryDir, "messages.jsonl");
  await mkdir(trajectoryDir, { recursive: true });
  const record = async (message: LlmMessage) => {
    await appendFile(trajectoryPath, `${JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message })}\n`, "utf8");
  };
  const provider = subagentProvider(session, subagent, subagentId, parentOptions);
  const toolExecutor = parentOptions.toolExecutor ?? executeTool;
  const subagentPolicy = newPolicyState();
  const maxTurns = subagent.maxTurns ?? 24;
  const forwardProgress = (event: ProgressEvent) => {
    parentOptions.onProgress?.({ ...event, message: `[subagent ${index}] ${event.message}` });
  };
  let messages: LlmMessage[] = [
    {
      role: "system",
      content: [
        "You are an OpenCrowd subagent handling one bounded subtask for the main agent.",
        "You have local file tools and a gated bash tool only: no paid services, no wallet actions, no further subagents.",
        "Work only from the task and context provided; you cannot see the main conversation.",
        "Finish by calling complete_session with a final message containing exactly what the main agent asked for."
      ].join(" ")
    },
    {
      role: "user",
      content: [
        `Task: ${task}`,
        typeof args.context === "string" && args.context ? `Context: ${args.context}` : undefined,
        typeof args.expected_output === "string" && args.expected_output ? `Expected output: ${args.expected_output}` : undefined
      ].filter(Boolean).join("\n\n")
    }
  ];
  const statePath = join(trajectoryDir, "checkpoint.json");
  type Saved = { messages: LlmMessage[]; turn: number; response?: LlmResponse; completed: string[]; context: ContextState;
    outputContinuationNudges: number; outputContinuationPrefix: string; artifactsWritten: string[]; result?: ToolResult };
  let saved: Saved | undefined;
  if (operationKey) try { saved = JSON.parse(await readFile(statePath, "utf8")); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  if (saved?.result) return saved.result;
  if (saved) messages = saved.messages;
  else for (const message of messages) await record(message);
  const repeatedFailures = new Map<string, number>();
  let outputContinuationNudges = saved?.outputContinuationNudges ?? 0;
  let outputContinuationPrefix = saved?.outputContinuationPrefix ?? "";
  const artifactsWritten: string[] = saved?.artifactsWritten ?? [];
  const contextState: ContextState = saved?.context ?? {};
  let turn = saved?.turn ?? 0;
  const persist = async (response?: LlmResponse, completed: string[] = [], result?: ToolResult) => {
    if (operationKey) await atomicWrite(statePath, JSON.stringify({ messages, turn, response, completed, context: contextState,
      outputContinuationNudges, outputContinuationPrefix, artifactsWritten, result } satisfies Saved));
  };
  const model = subagent.llm?.catalog?.find(m => m.id === subagent.model);
  const finish = async (outcome: SubagentCompletion["outcome"], finalMessage: string, turns: number): Promise<ToolResult> => {
    const completion: SubagentCompletion = {
      subagent_id: subagentId,
      model: subagent.model,
      outcome,
      final_message: finalMessage,
      turns,
      trajectory_path: trajectoryPath,
      artifacts_written: artifactsWritten
    };
    const result = { ok: true, data: completion };
    await persist(undefined, [], result);
    return result;
  };

  try {
    for (; turn < maxTurns; turn += 1) {
      parentOptions.signal?.throwIfAborted();
      forwardProgress({ type: "calling_llm", message: `Calling LLM provider (turn ${turn + 1}/${maxTurns})` });
      let response: LlmResponse;
      try {
        await persist(saved?.response, saved?.completed);
        response = saved?.response ?? (provider instanceof MockLlmProvider
          ? await completeMockLlmCall(session, provider, messages, turn + 1)
          : await completeWithContext(session, messages, { provider, tools: wireToolDefinitions(SUBAGENT_TOOL_NAMES), state: contextState, contextWindowTokens: model?.contextWindowTokens, maxOutputTokens: model?.maxOutputTokens, signal: parentOptions.signal, checkpoint: () => persist() }));
      } catch (error) {
        if (error instanceof BudgetExhaustedError) {
          return finish("stopped", "Subagent stopped: the shared session budget is exhausted.", turn + 1);
        }
        throw error;
      }
      if (!saved?.response && (response.content || response.toolCalls.length > 0)) {
        const assistantMessage = assistantMessageFromResponse(isOutputLimitFinishReason(response.finishReason)
          ? { ...response, toolCalls: [] }
          : response);
        messages.push(assistantMessage);
        await record(assistantMessage);
      }
      const completed = saved?.completed ?? [];
      saved = undefined;
      await persist(response, completed);
      if (isOutputLimitFinishReason(response.finishReason)) {
        outputContinuationPrefix += response.content;
        if (outputContinuationNudges >= 1) {
          return finish("stopped", `Subagent stopped: the LLM hit its output limit twice. Partial response:\n\n${outputContinuationPrefix}`, turn + 1);
        }
        outputContinuationNudges += 1;
        const nudge: LlmMessage = {
          role: "user",
          content: "Your previous response hit the provider output limit. Any tool calls in that response were discarded and did not execute. If you were calling a tool, issue a complete, shorter tool call; a file too long for one reply goes in parts, save_file without append for the first part and with append: true for each next part (at most about 20 kB each). Otherwise continue the answer exactly where it stopped. Put only the remaining suffix in complete_session.final_message; the runtime will prepend the saved prefix. Do not repeat completed material."
        };
        messages.push(nudge);
        await record(nudge);
        continue;
      }
      if (response.toolCalls.length === 0) {
        return finish("completed", outputContinuationPrefix + (response.content || "Subagent finished."), turn + 1);
      }
      for (const call of response.toolCalls) {
        if (completed.includes(call.id)) continue;
        if (call.name === "complete_session") {
          const finalMessage = typeof call.arguments.final_message === "string" && call.arguments.final_message
            ? call.arguments.final_message
            : response.content || "Subagent finished.";
          return finish("completed", outputContinuationPrefix + finalMessage, turn + 1);
        }
        forwardProgress({
          type: "calling_tool",
          message: `Tool call: ${summarizeToolCall(call)}`,
          data: { tool: call.name, arguments: call.arguments }
        });
        // Writes are namespaced per subagent so parallel subagents can never
        // clobber each other's artifacts (reads stay workspace-wide).
        let callArguments = call.arguments;
        if (call.name === "save_file" && typeof call.arguments.path === "string") {
          const namespace = `subagents/${index}/`;
          const path = call.arguments.path.startsWith(namespace) ? call.arguments.path : `${namespace}${call.arguments.path}`;
          callArguments = { ...call.arguments, path };
          artifactsWritten.push(path);
        }
        // A subagent's shell is held to the owner's standing rules too (SRI-166).
        const refused = checkAction(parentOptions.actionPolicy, subagentPolicy, call.name, callArguments);
        const result = capToolResult(await spillToolResult(session, call.name, refused ? { ok: false, error: refused }
          : SUBAGENT_TOOL_NAMES.includes(call.name as ToolName)
          ? await toolExecutor(call.name as ToolName, callArguments, { session, onProgress: forwardProgress, signal: parentOptions.signal })
          : { ok: false, error: `${call.name} is not available to subagents; local tools only` }));
        forwardProgress({
          type: "tool_result",
          message: `Tool result: ${summarizeToolResult(call.name, result)}`,
          data: { tool: call.name, ok: result.ok, error: result.error, result: result.data as Record<string, unknown> | undefined }
        });
        const toolMessage = {
          role: "tool",
          toolCallId: call.id,
          content: JSON.stringify(toolMessagePayload({ result }))
        } as LlmMessage;
        messages.push(toolMessage);
        await record(toolMessage);
        completed.push(call.id);
        await persist(response, completed);
        if (!result.ok) {
          const key = `${call.name}:${JSON.stringify(call.arguments)}:${result.error}`;
          const count = (repeatedFailures.get(key) ?? 0) + 1;
          repeatedFailures.set(key, count);
          if (count >= 2) {
            return finish("stopped", `Subagent stopped because ${call.name} failed repeatedly: ${result.error}`, turn + 1);
          }
        }
      }
    }
    return finish("max_turns", "Subagent stopped after reaching its maximum turns.", maxTurns);
  } catch (error) {
    if (error instanceof SpendingApprovalRequired || error instanceof SpendingDeclined) throw error;
    return { ok: false, error: `subagent ${index} failed: ${(error as Error).message}` };
  }
}

function subagentProvider(
  session: SessionState,
  subagent: SubagentOptions,
  subagentId: string,
  parentOptions: AgentRunOptions
): LlmProvider {
  if (subagent.provider) {
    return subagent.provider;
  }
  if (parentOptions.provider instanceof MockLlmProvider) {
    return new MockLlmProvider({ seed: subagentId, tools: SUBAGENT_TOOL_NAMES });
  }
  if (subagent.llm) {
    return new BudgetedLlmProvider(session, subagent.llm.provider, {
      model: subagent.llm.model,
      maxOutputTokens: contextLimits(subagent.llm.catalog?.find(m => m.id === subagent.llm?.model)?.contextWindowTokens, subagent.llm.catalog?.find(m => m.id === subagent.llm?.model)?.maxOutputTokens).outputTokens,
      maxCostCentsPerCall: subagent.llm.maxCostCentsPerCall,
      maxTopUpCentsPerAction: subagent.llm.maxTopUpCentsPerAction,
      tools: SUBAGENT_TOOL_NAMES,
      promptCacheKey: subagent.llm.promptCacheKey,
      catalog: subagent.llm.catalog,
      ledgerSessionId: subagentId,
      fallback: subagent.llm.fallback,
      confirmProviderAction: subagent.llm.confirmProviderAction
    });
  }
  throw new Error("subagent has no provider: pass subagent.provider (tests) or subagent.llm (typed runtime)");
}

function assistantMessageFromResponse(response: LlmResponse): LlmMessage {
  // Keep assistant text even when the response also carries tool calls, so
  // trajectories preserve the model's stated reasoning (HARNESS_IMPROVEMENT).
  return {
    role: "assistant",
    content: response.content,
    // The raw text of a malformed call is for this runtime's error, not a
    // field a provider request may carry.
    toolCalls: response.toolCalls.map(({ invalidArguments: _invalid, ...call }) => call)
  };
}

/** What a model is told when its tool call's arguments were not JSON. */
function invalidArgumentsError(name: string, raw: string): string {
  const shown = raw.length > 300 ? `${raw.slice(0, 300)}…` : raw;
  return `Your ${name} call was not run: its arguments were not a valid JSON object (${JSON.stringify(shown)}). Call ${name} again with valid JSON arguments.`;
}

async function completeMockLlmCall(
  session: SessionState,
  provider: MockLlmProvider,
  messages: LlmMessage[],
  turn: number
): Promise<LlmResponse> {
  const costCents = 1;
  const reservation = await reserveBudget(session, costCents);
  const started = Date.now();
  try {
    const response = await provider.complete(messages);
    await finalizeReservation(session, reservation, costCents);
    await appendLedgerEntry(session.ledgerPath, {
      session_id: session.sessionId,
      type: "llm_call",
      endpoint: "mock://llm",
      model: "mock-test-mode",
      method: "POST",
      quoted_cost_cents: costCents,
      charged_cost_cents: costCents,
      status: "charged",
      approval_mode: session.approvalMode,
      payment_id: `mock-llm-${turn}`,
      latency_ms: Date.now() - started,
      notes: "mock test mode LLM call"
    });
    return response;
  } catch (error) {
    await releaseReservation(session, reservation);
    await appendLedgerEntry(session.ledgerPath, {
      session_id: session.sessionId,
      type: "llm_call",
      endpoint: "mock://llm",
      model: "mock-test-mode",
      method: "POST",
      quoted_cost_cents: costCents,
      charged_cost_cents: 0,
      status: "failed",
      approval_mode: session.approvalMode,
      latency_ms: Date.now() - started,
      notes: (error as Error).message
    });
    throw error;
  }
}

/**
 * A tool result is copied into the model message, the progress event, the run
 * journal, the event details and the telemetry preview. Cap each string once,
 * here, so no single tool result can be large enough to matter five times
 * over. The model only ever sees a 12k summary of it (truncateForModel), and
 * media from a paid service has already become an artifact by this point.
 */
export function capToolResult(result: ToolResult): ToolResult {
  return result.data === undefined ? result
    : { ...result, data: capStrings(result.data, MAX_EXTERNAL_STRING_CHARS) as ToolResult["data"] };
}

/**
 * A tool's long output, written whole to `context/outputs/` before anything
 * is cut: the model is shown a head, a tail and the file's path, and reads the
 * rest from there (w152). complete_session's result is the owner's answer and
 * is never cut. A file that cannot be written leaves the result as it was, to
 * be cut as before.
 */
export async function spillToolResult(session: SessionState, name: string, result: ToolResult): Promise<ToolResult> {
  if (result.data === undefined || name === "complete_session") return result;
  try {
    return { ...result, data: (await spillLargeStrings(session, result.data, name)).data as ToolResult["data"] };
  } catch {
    return result;
  }
}

function toolMessagePayload(payload: Record<string, unknown>): Record<string, unknown> {
  return truncateForModel(pruneToolPayload(payload), 12_000) as Record<string, unknown>;
}

function pruneToolPayload(value: unknown): unknown {
  if (!value || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(pruneToolPayload);
  }
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.data) && record.data.every(isServiceCandidateLike)) {
    return {
      ...record,
      data: record.data.slice(0, 8).map((candidate) => {
        const item = candidate as Record<string, unknown>;
        return {
          resource_url: item.resource_url,
          title: item.title,
          description: item.description,
          methods: item.methods,
          price_cents: item.price_cents,
          price_display: item.price_display,
          currency: item.currency,
          tags: item.tags,
          score: item.score
        };
      })
    };
  }
  return Object.fromEntries(Object.entries(record).map(([key, child]) => [key, pruneToolPayload(child)]));
}

function isServiceCandidateLike(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && "resource_url" in value);
}

function truncateForModel(value: unknown, maxChars: number): unknown {
  if (typeof value === "string") {
    if (value.length <= maxChars) {
      return value;
    }
    return `${value.slice(0, maxChars)}\n[truncated ${value.length - maxChars} chars]`;
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => truncateForModel(item, maxChars));
  }
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => {
    const childLimit = Math.min(maxChars, modelStringLimit(key));
    return [key, truncateForModel(child, childLimit)];
  }));
}

export async function buildSessionSummary(
  session: SessionState,
  finalMessage: string,
  options: { compact?: boolean } = {}
): Promise<string> {
  const summary = await completeSession(session, finalMessage);
  return options.compact ? renderCompactPurchaseSummary(summary) : renderPurchaseSummary(summary);
}

export interface RenderProgressOptions {
  compact?: boolean;
  style?: "plain" | "compact" | "pretty";
  width?: number;
  color?: boolean;
}

export function renderProgress(event: ProgressEvent, options: RenderProgressOptions = {}): string {
  const style = options.style ?? (options.compact ? "compact" : "plain");
  // Streaming deltas are for live UIs; line-oriented renderers skip them.
  if (event.type === "assistant_delta") {
    return "";
  }
  if (style === "plain") {
    return event.message;
  }
  if (style === "pretty") {
    return renderPrettyProgress(event, options);
  }
  switch (event.type) {
    case "calling_llm":
      return event.message.replace(/^Calling LLM provider \(turn /, "turn ").replace(/\)$/, "");
    case "calling_tool":
      return `  -> ${event.message.replace(/^Tool call: /, "")}`;
    case "tool_result":
      return `  <- ${event.message.replace(/^Tool result: /, "")}`;
    case "calling_service":
      return `     ${event.message}`;
    case "running_shell":
      return `     ${event.message}`;
    case "complete":
      return event.message;
    default:
      return "";
  }
}

function renderPrettyProgress(event: ProgressEvent, options: RenderProgressOptions): string {
  const color = options.color ?? false;
  const accent = (value: string) => color ? `\x1b[36m${value}\x1b[0m` : value;
  const muted = (value: string) => color ? `\x1b[2m${value}\x1b[0m` : value;
  const ok = (value: string) => color ? `\x1b[32m${value}\x1b[0m` : value;
  const width = Math.max(40, options.width ?? 100);
  switch (event.type) {
    case "calling_llm":
      return `${accent("*")} ${event.message.replace(/^Calling LLM provider \(turn /, "turn ").replace(/\)$/, "")}`;
    case "calling_tool":
      return `  ${accent("->")} ${truncateMiddle(event.message.replace(/^Tool call: /, ""), width - 7)}`;
    case "tool_result":
      return `  ${ok("<-")} ${truncateMiddle(event.message.replace(/^Tool result: /, ""), width - 7)}`;
    case "requesting_permission":
    case "reserving_spend":
    case "calling_service":
    case "saving_artifact":
    case "running_shell":
      return `     ${muted(truncateMiddle(event.message, width - 5))}`;
    case "complete":
      return event.message;
    default:
      return "";
  }
}

export function renderAgentSummary(summary: Record<string, unknown>, options: AgentRunOptions): string {
  return options.compactOutput ? renderCompactPurchaseSummary(summary) : renderPurchaseSummary(summary);
}

export function renderCompactPurchaseSummary(summary: Record<string, unknown>): string {
  const budget = summary.budget as Record<string, unknown> | undefined;
  const purchases = Array.isArray(summary.service_calls)
    ? summary.service_calls as Record<string, string>[]
    : Array.isArray(summary.purchases)
      ? summary.purchases as Record<string, string>[]
      : [];
  const artifacts = Array.isArray(summary.artifacts) ? summary.artifacts as string[] : [];
  const spent = formatCents(Number(budget?.total_spent_cents ?? budget?.spent_cents ?? 0));
  const remaining = formatCents(Number(budget?.remaining_cents ?? 0));
  const services = purchases.length === 0
    ? "services none"
    : `services ${purchases.length}, $${(sumCents(purchases) / 100).toFixed(2)}`;
  const artifactSummary = artifacts.length === 0 ? "artifacts none" : `artifacts ${artifacts.length}`;
  return [
    String(summary.final_message ?? "Session complete."),
    `summary: spent ${spent}, remaining ${remaining}, ${services}, ${artifactSummary}`
  ].join("\n");
}

export function renderProgressMessage(event: ProgressEvent): string {
  return event.message;
}

export async function renderLedgerSummary(session: SessionState): Promise<string> {
  const rows = await readLedger(session.ledgerPath);
  return renderPurchaseSummary({
    final_message: "Ledger summary",
    budget: {
      budget_cents: session.budgetCents,
      spent_cents: session.spentCents,
      remaining_cents: Math.max(0, session.budgetCents - session.spentCents - session.reservedCents),
      llm_spend_cents: sumCents(rows.filter((row) => row.type === "llm_call")),
      external_service_spend_cents: sumCents(rows.filter((row) => row.type === "service_call")),
      wallet_top_up_spend_cents: sumCents(rows.filter((row) => row.type === "wallet_top_up")),
      total_spent_cents: session.spentCents
    },
    llm_calls: rows.filter((row) => row.type === "llm_call"),
    wallet_top_ups: rows.filter((row) => row.type === "wallet_top_up"),
    service_calls: rows.filter((row) => row.type === "service_call"),
    purchases: rows.filter((row) => row.type === "service_call"),
    artifacts: rows.filter((row) => row.artifact_path).map((row) => row.artifact_path)
  });
}

function renderPurchaseSummary(summary: Record<string, unknown>): string {
  const budget = summary.budget as Record<string, unknown> | undefined;
  const purchases = Array.isArray(summary.service_calls)
    ? summary.service_calls as Record<string, string>[]
    : Array.isArray(summary.purchases)
      ? summary.purchases as Record<string, string>[]
      : [];
  const llmCalls = Array.isArray(summary.llm_calls) ? summary.llm_calls as Record<string, string>[] : [];
  const walletTopUps = Array.isArray(summary.wallet_top_ups) ? summary.wallet_top_ups as Record<string, string>[] : [];
  const artifacts = Array.isArray(summary.artifacts) ? summary.artifacts as string[] : [];
  const lines = [
    String(summary.final_message ?? "Session complete."),
    "",
    `Budget: ${formatCents(Number(budget?.budget_cents ?? 0))}`,
    `LLM spend: ${formatCents(Number(budget?.llm_spend_cents ?? 0))}`,
    `Venice top-ups: ${formatCents(Number(budget?.wallet_top_up_spend_cents ?? 0))}`,
    `External service spend: ${formatCents(Number(budget?.external_service_spend_cents ?? 0))}`,
    `Total spent: ${formatCents(Number(budget?.total_spent_cents ?? budget?.spent_cents ?? 0))}`,
    `Remaining: ${formatCents(Number(budget?.remaining_cents ?? 0))}`,
    "",
    "LLM calls:"
  ];
  if (llmCalls.length === 0) {
    lines.push("- none");
  } else {
    for (const row of llmCalls) {
      lines.push(`- ${row.model || "unknown"} ${row.status || ""} ${formatCents(Number(row.charged_cost_cents || 0))}`.trim());
    }
  }
  lines.push("", "Wallet top-ups:");
  if (walletTopUps.length === 0) {
    lines.push("- none");
  } else {
    for (const row of walletTopUps) {
      lines.push(`- ${row.status || ""} ${formatCents(Number(row.charged_cost_cents || 0))}`.trim());
    }
  }
  lines.push(
    "",
    "Purchased services:"
  );
  if (purchases.length === 0) {
    lines.push("- none");
  } else {
    for (const row of purchases) {
      lines.push(`- ${row.resource_url || "unknown"} ${row.status || ""} ${formatCents(Number(row.charged_cost_cents || 0))} ${row.artifact_path || ""}`.trim());
    }
  }
  lines.push("", "Artifacts:");
  if (artifacts.length === 0) {
    lines.push("- none");
  } else {
    for (const artifact of artifacts) {
      lines.push(`- ${artifact}`);
    }
  }
  return lines.join("\n");
}

function validToolNames(names?: ToolName[], extraTools?: DynamicToolDefinition[]): Set<string> {
  return new Set<string>([
    ...(names ?? TOOL_NAMES),
    ...(extraTools ?? []).map((tool) => tool.name)
  ]);
}

function summarizeToolCall(call: LlmToolCall): string {
  switch (call.name) {
    case "browse_services":
      return `browse_services ${String(call.arguments.node ?? "")}`;
    case "find_paid_service":
      return `find_paid_service ${String(call.arguments.origin ?? call.arguments.query ?? "")}`;
    case "inspect_paid_service":
      return `inspect_paid_service ${String(call.arguments.method ?? "POST")} ${String(call.arguments.url ?? "")}`;
    case "call_paid_service":
      return `call_paid_service ${String(call.arguments.method ?? "POST")} ${String(call.arguments.url ?? "")}`;
    case "review_paid_service":
      return `review_paid_service ${String(call.arguments.purchase_id ?? "")} rating=${String(call.arguments.rating ?? "")}`;
    case "complete_session":
      return "complete_session";
    default:
      return `${call.name} ${compactJson(call.arguments, 180)}`;
  }
}

function summarizeToolResult(name: string, result: ToolResult): string {
  if (!result.ok) {
    return `${name} failed: ${result.error}`;
  }
  if (name === "call_paid_service" && result.data && typeof result.data === "object") {
    const data = result.data as { outcome?: unknown; status?: unknown; charged_cost_cents?: unknown; artifact_path?: unknown };
    return `call_paid_service ${String(data.outcome ?? "?")} HTTP ${String(data.status ?? "?")}, charged ${formatCents(Number(data.charged_cost_cents ?? 0))}${data.artifact_path ? `, saved ${String(data.artifact_path)}` : ""}`;
  }
  if (name === "get_budget_status" && result.data && typeof result.data === "object") {
    if ("status" in result.data) return `hosted finances: ${String(result.data.status)}`;
    const data = result.data as { remaining_cents?: unknown };
    return `remaining ${formatCents(Number(data.remaining_cents ?? 0))}`;
  }
  return `${name} ok: ${compactJson(result.data, 220)}`;
}

function compactJson(value: unknown, maxLength: number): string {
  const text = JSON.stringify(value);
  if (!text) {
    return "";
  }
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

function truncateMiddle(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength <= 1) {
    return value.slice(0, maxLength);
  }
  const head = Math.ceil((maxLength - 1) / 2);
  const tail = Math.floor((maxLength - 1) / 2);
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`;
}

function formatCents(cents: number): string {
  // Sub-cent spend is real (a cheap LLM call): show it instead of $0.00.
  return `$${(cents / 100).toFixed(cents > 0 && cents < 1 ? 4 : 2)}`;
}

function sumCents(rows: Record<string, string>[]): number {
  // Keep fractional cents: most single LLM calls cost well under 1¢ and
  // per-row rounding would erase the session's real spend.
  const total = rows.reduce((sum, row) => {
    const value = Number(row.charged_cost_cents || 0);
    return sum + (Number.isFinite(value) ? value : 0);
  }, 0);
  return roundCents(total);
}
