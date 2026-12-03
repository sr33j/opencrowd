import { appendFile, mkdir, readFile, readdir, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { ArtifactRecord, SessionState } from "./types.js";
import { appendLedgerEntry } from "./ledger.js";
import { assertPathId, atomicWrite, containedPath, runtimeFileMode } from "./paths.js";
import { JOBS_DIR, modelStringLimit, OUTPUTS_DIR } from "./outputs.js";

export async function saveArtifact(
  state: SessionState,
  path: string,
  content: string | Uint8Array,
  metadata?: Record<string, unknown>
): Promise<ArtifactRecord> {
  const target = await safeArtifactPath(state, path);
  await mkdir(dirname(target), { recursive: true });
  await atomicWrite(target, content);
  const rel = relative(state.sessionDir, target);
  await appendLedgerEntry(state.ledgerPath, {
    session_id: state.sessionId,
    type: "artifact",
    status: "ok",
    approval_mode: state.approvalMode,
    artifact_path: rel,
    notes: metadata ? JSON.stringify(metadata) : undefined
  });
  return { path: rel, bytes: Buffer.byteLength(content), metadata };
}

/**
 * Adds `content` to the end of an artifact, creating it if it is new. A model
 * writes a file larger than one reply can hold in parts: on 2026-12-02 an
 * agent tried twelve times to write a whole JavaScript file in one save_file
 * call, each one cut off at its output cap (w152).
 */
export async function appendArtifact(
  state: SessionState,
  path: string,
  content: string,
  metadata?: Record<string, unknown>
): Promise<ArtifactRecord & { appended_bytes: number; created: boolean }> {
  const target = await safeArtifactPath(state, path);
  await mkdir(dirname(target), { recursive: true });
  const created = !(await stat(target).then((info) => info.isFile(), () => false));
  await appendFile(target, content, { mode: runtimeFileMode() });
  const rel = relative(state.sessionDir, target);
  if (created) await appendLedgerEntry(state.ledgerPath, {
    session_id: state.sessionId,
    type: "artifact",
    status: "ok",
    approval_mode: state.approvalMode,
    artifact_path: rel,
    notes: metadata ? JSON.stringify(metadata) : undefined
  });
  return { path: rel, bytes: (await stat(target)).size, appended_bytes: Buffer.byteLength(content), created, metadata };
}

export async function readArtifact(state: SessionState, path: string): Promise<string> {
  return readFile(await safeArtifactPath(state, path), "utf8");
}

/** How far into a file `read_file` looks for a NUL byte, as git does to call a file binary. */
const BINARY_SNIFF_BYTES = 8000;

/**
 * What `read_file` returns: a text file's content, or, for a binary one (a
 * NUL byte near its start), its size and where run_shell reaches it. A
 * `.tgz` read as text was thousands of tokens of noise to the model and NUL
 * characters to the run's event log (w141).
 *
 * `lines` reads a window of a long file: `offset` is the first line (1-based)
 * and `limit` how many. A file longer than the model is shown says where it is
 * (`content_file`), so what is left out is one read away (w152). read_file
 * also reaches the files the runtime keeps a long tool output in
 * (`context/outputs/`) and background jobs' logs (`context/jobs/`).
 */
export async function readArtifactForModel(state: SessionState, path: string, lines?: { offset: number; limit?: number }):
  Promise<{ content: string; content_file?: string; lines?: string; total_lines?: number } | { binary: true; path: string; bytes: number; shell_path: string; note: string }> {
  const internal = internalReadPath(path);
  const target = internal ? await containedPath(state.sessionDir, internal) : await safeArtifactPath(state, path);
  const shellPath = internal ?? `artifacts/${path.replace(/^\/+/, "").replace(/^artifacts\//, "")}`;
  const bytes = await readFile(target);
  if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0))
    return { binary: true, path, bytes: bytes.length, shell_path: shellPath,
      note: `Binary file, ${bytes.length} bytes: read_file returns text only. Inspect it with run_shell at ${shellPath} (for example file, tar -tzf, unzip -l or xxd | head).` };
  const text = bytes.toString("utf8");
  if (!lines) return text.length > modelStringLimit("content") ? { content: text, content_file: shellPath, total_lines: lineCount(text) } : { content: text };
  const all = text.split("\n");
  if (all.length > 1 && all[all.length - 1] === "") all.pop();
  const first = Math.min(lines.offset, all.length + 1);
  const window = all.slice(first - 1, lines.limit ? first - 1 + lines.limit : undefined);
  const last = first - 1 + window.length;
  return { content: window.join("\n"), lines: window.length ? `${first}-${last}` : `none (the file has ${all.length} lines)`, total_lines: all.length,
    ...(window.join("\n").length > modelStringLimit("content") ? { content_file: shellPath } : {}) };
}

/** A path under the session's own output and job folders, which read_file may read but never write. */
function internalReadPath(path: string): string | undefined {
  const clean = path.replace(/^\.\//, "");
  return clean.startsWith(`${OUTPUTS_DIR}/`) || clean.startsWith(`${JOBS_DIR}/`) ? clean : undefined;
}

function lineCount(text: string): number {
  if (!text) return 0;
  const count = text.split("\n").length;
  return text.endsWith("\n") ? count - 1 : count;
}

/** Whether a path names a folder in this chat's artifacts (read_file lists one). */
export async function isArtifactDirectory(state: SessionState, path: string): Promise<boolean> {
  try { return (await stat(await safeArtifactPath(state, path))).isDirectory(); } catch { return false; }
}

export async function listArtifacts(state: SessionState, prefix = ""): Promise<string[]> {
  const start = await safeArtifactPath(state, prefix || ".");
  const files: string[] = [];
  await walkFiles(start, state.artifactsDir, files);
  return files.sort();
}

/** Files one other chat of this agent left in its own artifacts/ directory. */
export interface OtherChatFiles {
  session_id: string;
  /** That chat's artifacts/ directory relative to this session directory, where run_shell starts. */
  shell_dir: string;
  files: string[];
}

/** At most this many files from other chats in one listing, newest chats first. */
const OTHER_CHAT_FILE_LIMIT = 300;

/**
 * Every chat of an agent is its own session, with its own artifacts/
 * directory, but the owner's Workspace shows all of them. A
 * file made in one chat is invisible to `list_files` in the next unless
 * the agent asks for the others, which is how an agent holding three PDFs
 * told its owner it had none (agent 2aeb8505, 2026-11-04).
 */
export async function listOtherChatArtifacts(state: SessionState): Promise<{ chats: OtherChatFiles[]; truncated: boolean }> {
  const sessionsDir = dirname(state.sessionDir);
  let entries: Dirent[];
  try { entries = await readdir(sessionsDir, { withFileTypes: true }); }
  catch { return { chats: [], truncated: false }; }
  const others: { id: string; dir: string; mtime: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === state.sessionId) continue;
    try { assertPathId(entry.name); } catch { continue; }
    const dir = join(sessionsDir, entry.name, "artifacts");
    try {
      const info = await stat(join(sessionsDir, entry.name));
      others.push({ id: entry.name, dir, mtime: info.mtimeMs });
    } catch { /* gone between readdir and stat */ }
  }
  others.sort((a, b) => b.mtime - a.mtime);
  const chats: OtherChatFiles[] = [];
  let remaining = OTHER_CHAT_FILE_LIMIT, truncated = false;
  for (const other of others) {
    if (remaining <= 0) { truncated = true; break; }
    let root: string;
    try { root = await containedPath(sessionsDir, join(other.id, "artifacts")); } catch { continue; }
    const files: string[] = [];
    try { await walkFiles(root, root, files); } catch { continue; }
    if (!files.length) continue;
    files.sort();
    if (files.length > remaining) { truncated = true; files.length = remaining; }
    remaining -= files.length;
    chats.push({ session_id: other.id, shell_dir: `../${other.id}/artifacts`, files });
  }
  return { chats, truncated };
}

async function walkFiles(dir: string, root: string, out: string[]): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    // Dirent types do not follow symlinks, so a link out of the tree is skipped.
    if (entry.isDirectory()) await walkFiles(full, root, out);
    else if (entry.isFile()) out.push(relative(root, full));
  }
}

function safeArtifactPath(state: SessionState, requestedPath: string): Promise<string> {
  const normalizedRequest = requestedPath.replace(/^artifacts\//, "");
  return containedPath(state.artifactsDir, normalizedRequest).catch((error: Error) => {
    throw new Error(`artifact path: ${error.message}`);
  });
}
