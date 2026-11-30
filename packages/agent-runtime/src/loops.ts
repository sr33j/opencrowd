import { createHash } from "node:crypto";
import { callFingerprint } from "./persistence.js";
import { ARCHIVE_SEARCH } from "./transcript.js";

/**
 * A run that keeps doing what it has already done (w134).
 *
 * The flat 100-turn stop ended the Taskmarket chief's daily sweep twice (runs
 * 6faccc56 and 68255ef1, 2026-11-28/29), each after about 200 `run_shell`
 * calls that went round the same cycle four or five times: install the skill,
 * `taskmarket --help`, `start`, `inbox`, `task list`, `task get` on the same
 * four bounties. Every call succeeded, so the failure streak in
 * persistence.ts never moved; the turn count was the only thing that ended it.
 *
 * This counts the work instead. Each call is reduced to what it does (for a
 * shell command, each step of it with its words sorted, without the pipes,
 * redirections and `timeout` around it, since the model rewrote the same
 * `taskmarket --network base start` as `timeout 60s taskmarket start
 * --network base 2>&1`), and a call whose every step the run has already made
 * is a repeat. Status reads (rules, to-dos, budget) are expected to repeat and
 * are not counted either way.
 *
 * When most of the recent calls are repeats, the run is told once what it is
 * repeating and where its earlier results are; if it keeps looping it is asked
 * to deliver what it has and finish (`wrapUpPrompt`). A run that goes back to
 * new work is forgiven. Separately, a run that redoes old steps right after
 * its context was compacted is pointed at its summary and archive at once.
 *
 * Thresholds were set against the 14 production runs with 60 or more tool
 * calls from 2026-11-09 to 11-29: 12 repeats in 20 calls tells 68255ef1 at
 * turn 33 of 100, the chief's other long sweeps (e913792e, 67cf0d1e) and a run
 * that searched for the same image service six times (d20be67e), and none of
 * the other ten.
 */
export interface LoopState {
  /** Call keys made in this run (hashed), with how many times. */
  seen: Record<string, number>;
  /** The last calls that counted: 1 a repeat, 0 new work. */
  window: number[];
  /** Times the run has been told it is repeating itself, since it last did new work. */
  nudges: number;
  /** Readable labels of recent repeats, newest last, for the message. */
  recent: { label: string; count: number }[];
  /** Counting the first calls after a compaction. */
  afterCompaction?: { calls: number; repeats: number };
}

/** Calls the window looks at. */
export const LOOP_WINDOW = 20;
/** Repeats among them that mean the run is going round in circles. */
export const LOOP_REPEATS = 12;
/** At or below this many repeats in a full window, the run is doing new work again. */
const LOOP_RECOVERED = 5;
/** After a compaction: the first calls checked, and how many repeats mean it restarted. */
export const RESTART_CALLS = 6, RESTART_REPEATS = 4;
/** Keys remembered; older ones are forgotten first. */
const SEEN_MAX = 600;

export const newLoopState = (): LoopState => ({ seen: {}, window: [], nudges: 0, recent: [] });

/** Tools whose calls are bookkeeping and repeat by nature. */
const NEUTRAL = new Set(["complete_session", "get_budget_status", "get_wallet_status", "check_subagents", "submit_harness_feedback", "review_paid_service", "control.org_progress"]);
/** First words of a shell step that look around rather than do anything. */
const TRIVIAL = /^(cd|echo|printf|true|false|set|export|sleep|mkdir|ls|pwd|date|which|command|type|exit|test|\[)$/;
/** Words that only wrap the command after them. */
const WRAPPER = /^(timeout|env|nice|nohup|stdbuf|time)$/;

/** A status read: listing or reading the mission's own records. Reading a file is work, and counts. */
const statusRead = (name: string, args: Record<string, unknown>) =>
  NEUTRAL.has(name) || (name.startsWith("control.") && name !== "control.org_files"
    && ["read", "list", "status", "earnings", "get"].includes(String(args.action ?? "")));

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** One step of a shell command as a bag of words, or undefined for a trivial one. */
function shellStep(segment: string): string | undefined {
  const words = segment.replace(/\d*>>?\s*&?\S+/g, " ").replace(/<\s*\S+/g, " ").trim().split(/\s+/).filter(Boolean);
  while (words.length && WRAPPER.test(words[0])) {
    words.shift();
    while (words.length && (/^-/.test(words[0]) || /^\d+(\.\d+)?[smhd]?$/.test(words[0]) || /^\w+=/.test(words[0]))) words.shift();
  }
  if (!words.length || TRIVIAL.test(words[0])) return undefined;
  return words.map((word) => word.replace(/^['"]+|['"]+$/g, "")).sort().join(" ");
}

/**
 * The steps a shell command takes: a heredoc is its body's hash, a quoted
 * string is its content's hash, a pipeline is its first command. Quotes go
 * before splitting, so `python3 -c 'import json; d=…'` is one step and not
 * fragments that two different scripts would share (run a3adc073).
 */
export function shellSteps(command: string): string[] {
  const withoutBodies = command.replace(/<<-?\s*['"]?(\w+)['"]?([\s\S]*?)\n\1(?=\s|$)/g, (_all, _tag, body: string) => ` heredoc:${hash(body)} `)
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (quoted) => `q:${hash(quoted.slice(1, -1))}`);
  return withoutBodies.split(/\n|&&|\|\||;/)
    .map((segment) => segment.split(/(?<!\|)\|(?!\|)/)[0])
    .map(shellStep).filter((step): step is string => step !== undefined);
}

/** What a call does, as keys: none for a status read or a shell command that only looks around. */
export function callKeys(name: string, args: Record<string, unknown>): string[] {
  if (statusRead(name, args)) return [];
  if (name === "run_shell") return shellSteps(String(args.command ?? "")).map((step) => `sh:${step}`);
  return [callFingerprint(name, args)];
}

const label = (name: string, args: Record<string, unknown>) => {
  const text = name === "run_shell" ? String(args.command ?? "") : `${name} ${JSON.stringify(args)}`;
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 100 ? `${flat.slice(0, 99)}…` : flat;
};

export type LoopVerdict = { kind: "nudge" | "stop" | "restart"; repeated: { label: string; count: number }[] };

/** Record one finished call. Returns what the run should be told, if anything. */
export function recordCall(state: LoopState, name: string, args: Record<string, unknown>): LoopVerdict | undefined {
  const keys = callKeys(name, args).map(hash);
  if (!keys.length) return undefined;
  const repeat = keys.every((key) => (state.seen[key] ?? 0) > 0);
  for (const key of keys) {
    if (!(key in state.seen) && Object.keys(state.seen).length >= SEEN_MAX) delete state.seen[Object.keys(state.seen)[0]];
    state.seen[key] = (state.seen[key] ?? 0) + 1;
  }
  if (repeat) {
    const count = Math.max(...keys.map((key) => state.seen[key]));
    const text = label(name, args);
    state.recent = [...state.recent.filter((r) => r.label !== text), { label: text, count }].slice(-6);
  }
  state.window = [...state.window, repeat ? 1 : 0].slice(-LOOP_WINDOW);
  const repeats = state.window.reduce((sum, value) => sum + value, 0);
  if (state.afterCompaction) {
    state.afterCompaction.calls += 1;
    state.afterCompaction.repeats += repeat ? 1 : 0;
    if (state.afterCompaction.calls >= RESTART_CALLS) {
      const restarted = state.afterCompaction.repeats >= RESTART_REPEATS;
      state.afterCompaction = undefined;
      if (restarted) return { kind: "restart", repeated: [...state.recent] };
    }
  }
  if (state.window.length < LOOP_WINDOW) return undefined;
  if (repeats <= LOOP_RECOVERED) { state.nudges = 0; return undefined; }
  if (repeats < LOOP_REPEATS) return undefined;
  state.window = [];
  state.nudges += 1;
  return { kind: state.nudges >= 2 ? "stop" : "nudge", repeated: [...state.recent] };
}

/** Start checking the calls after a compaction. */
export function compacted(state: LoopState): void {
  state.afterCompaction = { calls: 0, repeats: 0 };
}

const list = (repeated: LoopVerdict["repeated"]) => repeated.slice(-4).reverse().map((r) => `\`${r.label}\` (${r.count}×)`).join(", ");

/** What the run is told. */
export function loopMessage(verdict: LoopVerdict): string {
  const search = ARCHIVE_SEARCH.replace("KEYWORD", "keyword");
  if (verdict.kind === "restart")
    return `CrowdCode: since your earlier context was compacted you have been redoing steps this run already did${verdict.repeated.length ? `: ${list(verdict.repeated)}` : ""}. `
      + "The summary of your work so far is in the message after the request; it lists what is done and what is open. "
      + `Every earlier result is still in context/ (\`${search}\`). Read what you already found there instead of running it again, and continue with the next open step.`;
  return `CrowdCode: most of your last ${LOOP_WINDOW} tool calls repeated work this run had already done${verdict.repeated.length ? `, for example ${list(verdict.repeated)}` : ""}. `
    + `Their results are in your conversation and, word for word, in context/ (\`${search}\`). `
    + "Check what you already found, then change strategy: do the next step that is not done yet, or try a different approach. If the task is done or blocked, call complete_session with what you found and what is blocked. "
    + "If you keep repeating these steps, CrowdCode will end the run.";
}

/** Why the run is being ended, for the wrap-up and the owner. */
export function loopStopReason(verdict: LoopVerdict): string {
  return `it kept repeating the same steps after being told to change strategy${verdict.repeated.length ? ` (${list(verdict.repeated)})` : ""}.`;
}
