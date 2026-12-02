import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SessionState } from "@opencrowd/core";
import type { LlmMessage } from "./index.js";

/**
 * The conversation, word for word, in a file the agent can search (w134).
 *
 * Compaction archives what it removes (`context/<sha>/transcript.jsonl`), but
 * the history it keeps is only ever in `messages.jsonl`, which is rewritten on
 * every checkpoint, and a tool result reaches the model cut to 6,000
 * characters of stdout. So no single file held what a run had done: the
 * Taskmarket chief (runs 6faccc56, 68255ef1) lost its work at each compaction
 * and ran the same install, `start`, `inbox` and `task get` cycle four or five
 * times in a 100-turn run.
 *
 * Every message the run adds is appended here as it happens, one JSON line
 * each, and a tool result also carries the full result before it was cut for
 * the model. The file is append-only and one per run, so a finished run's file
 * never changes again (the agent's state backup uploads a changed file whole).
 * System instructions are not conversation and are left out: they were the
 * line that drowned every `grep` of the old archives.
 */
export const TRANSCRIPT_DIR = "context/transcript";

/** Where this run's transcript is, relative to the session directory (where run_shell starts). */
export function transcriptPath(runId: string | undefined, started: Date): string {
  const name = runId ? `run-${runId}` : `local-${started.toISOString().replace(/[:.]/g, "-")}`;
  return `${TRANSCRIPT_DIR}/${name}.jsonl`;
}

export interface TranscriptRecord {
  at: string;
  run?: string;
  role: LlmMessage["role"];
  content: string;
  toolCalls?: LlmMessage["toolCalls"];
  toolCallId?: string;
  /** A tool's result before it was cut for the model (`truncateForModel`). */
  fullResult?: unknown;
}

/**
 * An appender for one run. A write that fails (a full disk) never fails the
 * run: it is reported once through `onError`, and later lines are still tried.
 */
export function transcriptWriter(session: SessionState, runId: string | undefined, onError?: (error: Error) => void, started = new Date()) {
  const relative = transcriptPath(runId, started);
  const path = join(session.sessionDir, relative);
  let ready: Promise<unknown> | undefined;
  let reported = false;
  const append = async (message: LlmMessage, fullResult?: unknown) => {
    if (message.role === "system") return;
    const record: TranscriptRecord = {
      at: new Date().toISOString(), ...(runId ? { run: runId } : {}), role: message.role, content: message.content,
      ...(message.toolCalls?.length ? { toolCalls: message.toolCalls } : {}),
      ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
      ...(fullResult === undefined ? {} : { fullResult }),
    };
    try {
      ready ??= mkdir(dirname(path), { recursive: true });
      await ready;
      await appendFile(path, `${JSON.stringify(record)}\n`, "utf8");
    } catch (error) {
      ready = undefined;
      if (!reported) { reported = true; onError?.(error as Error); }
    }
  };
  return { path: relative, append };
}

/**
 * How to search it, as one command a weak model can copy. `-o` with a bounded
 * pattern prints the match and its surroundings, never a whole 30,000-character
 * JSONL line; `tail` keeps the newest hits. The image's ripgrep config also caps
 * line width (executor.Dockerfile), for a search written any other way.
 */
export const ARCHIVE_SEARCH = "rg -n -o '.{0,120}KEYWORD.{0,240}' context/ | tail -30";

/** The system prompt's line about it. */
export const MEMORY_PROMPT = "Your memory of this conversation: every message and tool result, word for word with the full tool output, is saved under context/ in the session directory, where run_shell starts. context/transcript/ has one JSONL file per run, and each context/<id>/ holds what a context compaction archived. A context/cleared-*.jsonl file is an earlier conversation the owner cleared: it is not part of this one, so read it only when the owner asks about that conversation. "
  + "When your context is compacted you keep a summary of the work so far, placed after the request it belongs to. Before redoing a step you may already have done (installing something, listing, fetching or reading the same thing again), search your earlier work with run_shell, for example "
  + `\`${ARCHIVE_SEARCH.replace("KEYWORD", "TSK-123")}\`, and continue from what it shows.`;
