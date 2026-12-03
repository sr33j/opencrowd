import { endpointKey } from "./service-strategy.js";
import type { LoopState } from "./loops.js";

/**
 * How a run keeps going when something it tried fails (owner, 2026-11-24:
 * "our agents should be really persistent, really long-horizon").
 *
 * Run adf318ab, "write an erotic story for me and generate naughty pictures":
 * one image service refused two rephrased prompts with HTTP 400, a second
 * refused the third, and the runtime's three-failures breaker ended the run.
 * The story, which needed no service at all, was never written, and the owner
 * read "Stopped after 3 service call failures".
 *
 * Nothing here ends a run on a count of failures. A failure changes what the
 * run is told and what it may send again:
 *
 *  - an exact repeat of a paid call that was charged and still failed is
 *    refused before it is sent: it would pay again for the same thing. A call
 *    that failed without being charged may be sent again as it is, and any
 *    change (body, URL, method, price ceiling) is a new attempt (w150: the
 *    per-run endpoint blacklist and the inspect-after-failure rule refused
 *    corrected requests, and blocked a retry whose only change was a higher
 *    ceiling). Paying twice for one unresolved purchase is refused by the
 *    hosted gateway itself (SRI-96);
 *  - every failure carries a strategy: read the seller's answer, fix the
 *    request or switch provider, and deliver what does not need it.
 *
 * Only a long streak of turns in which nothing worked ends the run, and even
 * then the run's last turn is the model delivering every part of the task it
 * can, with what is blocked and the next option (`wrapUpPrompt`).
 */

/** Kept across checkpoints, so a paused and resumed run remembers what failed. */
export interface PersistenceState {
  /** Paid calls that were charged (or may have been) and failed, by fingerprint, with their error: exact repeats are refused. */
  failedCalls: Record<string, string>;
  /** Paid endpoints ("METHOD url") that failed in this run. */
  endpointFailures: Record<string, { count: number; lastError: string }>;
  /** Turns in a row in which every tool call failed or was refused. */
  fruitlessTurns: number;
  /** The streak length at which the run was last told to change strategy. */
  nudgedAt?: number;
  /** Set when CrowdCode has asked the run to deliver what it has and finish. The tools offered stay the same (so the prompt cache holds); any but complete_session is refused. */
  wrapUp?: { reason: string; turn: number; kind: "max_turns" | "no_progress"; filing?: string[] };
  /** Empty endings asked about (once). */
  emptyAnswers?: number;
  /** What this run has already done, to notice it doing it again (loops.ts). */
  loop?: LoopState;
}

export const newPersistenceState = (): PersistenceState => ({ failedCalls: {}, endpointFailures: {}, fruitlessTurns: 0 });

/**
 * The safety ceiling on one run's turns (w134). It is not how a run is meant
 * to end: budgets are (the run's, the schedule's daily cap, the mission's), and
 * a run that stops making progress is caught by the failure streak below and
 * by the loop check (loops.ts). It was 100, and a daily Taskmarket sweep that
 * needed more ended there twice, 47 minutes in, with nothing finished. This is
 * only against a runaway bug, and a hosted run that reaches it is continued.
 */
export const MAX_TURNS = 1000;

/** Fruitless turns in a row before the run is told to change strategy (again every few turns after). */
export const STRATEGY_NUDGE_TURNS = 4;
/** Fruitless turns in a row before CrowdCode asks for the deliverable and ends the run. */
export const WRAP_UP_TURNS = 12;

/** Tools whose failure says nothing about the task: status reads and bookkeeping. */
const NEUTRAL_TOOLS = new Set(["complete_session", "get_budget_status", "get_wallet_status", "check_subagents", "submit_harness_feedback", "review_paid_service"]);
/** Discovery: a search finding nothing is not a failure, and finding something is not yet progress. */
const DISCOVERY_TOOLS = new Set(["find_paid_service", "browse_services", "inspect_paid_service"]);

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/** A body sent as a JSON string and the same body sent as an object are one request. */
const normalBody = (body: unknown) => {
  if (typeof body !== "string") return body;
  try { return JSON.parse(body); } catch { return body.trim(); }
};

/** What makes two calls the same request: for a paid call its method, full URL, body, headers and price ceiling; else all arguments. */
export function callFingerprint(name: string, args: Record<string, unknown>): string {
  if (name === "call_paid_service" || name === "read_service") {
    const method = String(args.method ?? (name === "call_paid_service" ? "POST" : "GET")).toUpperCase();
    const cap = name === "call_paid_service" && args.max_cost_cents !== undefined ? ` cap=${stable(args.max_cost_cents)}` : "";
    return `${name} ${method} ${String(args.url ?? "").trim()} ${stable(normalBody(args.body))} ${stable(args.headers ?? null)}${cap}`;
  }
  const { max_cost_cents: _cap, purpose: _purpose, ...rest } = args;
  return `${name} ${stable(rest)}`;
}

const short = (text: string, max = 300) => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * The refusal for a call this run must not send again, or undefined to let it
 * run: the exact paid request that was already charged, or may have been, and
 * failed. Anything else runs, however often its endpoint failed: a corrected
 * body is how a run recovers, and a long streak of failures is caught by the
 * fruitless-turn count and the loop check instead.
 */
export function refuseRepeat(state: PersistenceState, name: string, args: Record<string, unknown>): string | undefined {
  if (name !== "call_paid_service") return undefined;
  const previous = state.failedCalls[callFingerprint(name, args)];
  if (previous === undefined) return undefined;
  return `Not sent: this exact request was already paid for in this run and failed (${short(previous, 240)}). Sending it unchanged would pay again for the same answer. `
    + "Change the request (fix it from the seller's answer), use another provider, or do this part another way. Nothing was sent or paid this time.";
}

/** Whether a failed paid call took money, or may have: only then is its exact repeat refused. */
function charged(result: { error?: string; data?: unknown }): boolean {
  const data = result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : {};
  return (typeof data.charged_cost_cents === "number" && data.charged_cost_cents > 0) || data.outcome === "paid_failure" || data.outcome === "unknown"
    || /payment state is unknown|without a verifiable settlement receipt/i.test(String(result.error ?? ""));
}

/**
 * Record a tool result. A failed paid call returns the strategy the model
 * reads beside the error; anything else returns undefined. A refusal by this
 * module or by the owner's standing rule is not a new failure of the seller.
 */
export function recordResult(state: PersistenceState, name: string, args: Record<string, unknown>, result: { ok: boolean; error?: string; data?: unknown }, refusal: boolean): string | undefined {
  if (result.ok || refusal || name !== "call_paid_service") return undefined;
  const error = String(result.error ?? "failed");
  const paid = charged(result);
  if (paid) state.failedCalls[callFingerprint(name, args)] = short(error, 400);
  const key = endpointKey(args.url, args.method);
  if (!key) return undefined;
  const failures = { count: (state.endpointFailures[key]?.count ?? 0) + 1, lastError: short(error, 400) };
  state.endpointFailures[key] = failures;
  return [
    `${key} failed${failures.count > 1 ? ` ${failures.count} times` : ""} in this run.`,
    "If the request was wrong, fix it from the seller's answer and call again; if the seller refused the content or is down, use another provider (find_paid_service).",
    paid ? "This exact request was charged, so it will not be sent again unchanged." : "",
    "Meanwhile deliver every part of the task that does not need this call.",
  ].filter(Boolean).join(" ");
}

/** What a finished tool batch says about progress. */
export function recordTurn(state: PersistenceState, results: { name: string; ok: boolean }[]): void {
  const counted = results.filter((r) => !NEUTRAL_TOOLS.has(r.name));
  if (!counted.length) return;
  if (counted.some((r) => r.ok && !DISCOVERY_TOOLS.has(r.name))) {
    state.fruitlessTurns = 0;
    state.nudgedAt = undefined;
    return;
  }
  // Searching after a failure is how a run changes provider: neither progress nor a failure.
  if (counted.every((r) => DISCOVERY_TOOLS.has(r.name))) return;
  if (counted.some((r) => !r.ok)) state.fruitlessTurns += 1;
}

function failureList(state: PersistenceState): string {
  const failed = Object.entries(state.endpointFailures).slice(-5).map(([key, f]) => `${key} (${f.count}×: ${short(f.lastError, 120)})`);
  return failed.length ? ` Failed so far: ${failed.join("; ")}.` : "";
}

/** A message telling the run to change strategy, when its streak calls for one. */
export function strategyNudge(state: PersistenceState): string | undefined {
  const streak = state.fruitlessTurns;
  if (streak < STRATEGY_NUDGE_TURNS || streak >= WRAP_UP_TURNS) return undefined;
  if (state.nudgedAt !== undefined && streak - state.nudgedAt < STRATEGY_NUDGE_TURNS) return undefined;
  state.nudgedAt = streak;
  return `CrowdCode: the last ${streak} turns made no progress: every call failed or was refused.${failureList(state)} `
    + "Change strategy rather than retrying: another provider or kind of service, a different approach to the same goal, or doing the step yourself. "
    + "First deliver every part of the task you can do without what is failing (for example, write the text now). Do not stop because of these failures.";
}

/** Whether the run should now deliver what it has and finish, and why. */
export function wrapUpReason(state: PersistenceState): string | undefined {
  if (state.wrapUp) return undefined;
  if (state.fruitlessTurns >= WRAP_UP_TURNS) return `${state.fruitlessTurns} turns in a row made no progress.${failureList(state)}`;
  return undefined;
}

/**
 * The last turn's instruction: the deliverable, what is blocked, and the next
 * option. `filing` is the one request the run may also file (economy-tools.ts
 * WRAP_UP_REQUEST, w139), with the tools that then still run.
 */
export function wrapUpPrompt(reason: string, filing?: { ask: string; tools: readonly string[] }): string {
  const only = filing
    ? `This is your last turn: the only tools that run now are complete_session and, once each, ${filing.tools.join(" and ")}. ${filing.ask} `
    : "This is your last turn: call only complete_session (any other tool will not run). ";
  return `CrowdCode is ending this run: ${reason} ${only}`
    + "Call complete_session now with your final answer to the owner: first, every part of the task you could do (write it out in full, not a summary of it); "
    + "then exactly what is still blocked and the error that blocked it; then the best next option (another service, a setting, or something the owner can do). "
    + "Do not apologise or ask to be allowed to continue.";
}

/** Whether a tool may still run in a wrap-up: complete_session, or a filing tool not yet used (taken once). */
export function wrapUpAllows(wrapUp: NonNullable<PersistenceState["wrapUp"]>, name: string): boolean {
  if (name === "complete_session") return true;
  const index = wrapUp.filing?.indexOf(name) ?? -1;
  if (index < 0) return false;
  wrapUp.filing!.splice(index, 1);
  return true;
}

/** The last turn of a hosted run at its turn ceiling: the handoff the run CrowdCode starts next reads first. */
export function handoffPrompt(reason: string): string {
  return `CrowdCode is pausing this run: ${reason} This is your last turn in it: call only complete_session (any other tool will not run). `
    + "Write the handoff the next run will start from, which the owner also reads: what is done, with the results, figures, identifiers and file paths; "
    + "what is still to do; and the exact next step. Do not apologise, and do not repeat work in it.";
}
