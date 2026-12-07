import { appendFile, mkdir, readFile, readdir, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ArtifactRecord, SessionState } from "./types.js";
import { appendLedgerEntry } from "./ledger.js";
import { assertPathId, atomicWrite, containedPath, runtimeFileMode } from "./paths.js";
import { ARCHIVE_SEARCH, CONTEXT_DIR, modelStringLimit, TRANSCRIPT_DIR } from "./outputs.js";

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

type ModelRead = { content: string; content_file?: string; lines?: string; total_lines?: number } | { binary: true; path: string; bytes: number; shell_path: string; note: string };

/**
 * What `read_file` returns: a text file's content, or, for a binary one (a
 * NUL byte near its start), its size and where run_shell reaches it. A
 * `.tgz` read as text was thousands of tokens of noise to the model and NUL
 * characters to the run's event log (w141).
 *
 * `lines` reads a window of a long file: `offset` is the first line (1-based)
 * and `limit` how many. A file longer than the model is shown says where it is
 * (`content_file`), so what is left out is one read away (w152). A path under
 * `context/` is the session's own records (`readContextForModel`).
 */
export async function readArtifactForModel(state: SessionState, path: string, lines?: { offset: number; limit?: number }): Promise<ModelRead> {
  return readForModel(await safeArtifactPath(state, path), path, `artifacts/${path.replace(/^\/+/, "").replace(/^artifacts\//, "")}`, lines);
}

async function readForModel(target: string, path: string, shellPath: string, lines?: { offset: number; limit?: number }): Promise<ModelRead> {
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

/**
 * A path in the session's `context/` (tool outputs, job logs, run transcripts,
 * compaction archives), as run_shell sees it from the session directory, or
 * undefined for an artifact path. An absolute path inside the session
 * directory is taken as the relative path it names.
 *
 * read_file used to reach only `context/outputs/` and `context/jobs/` here and
 * put every other path under artifacts/. On 2026-12-05 a scheduled run carried
 * a compaction pointer, "Earlier context archived at
 * context/<sha>/transcript.jsonl", from the same conversation's earlier runs;
 * its `rg` of that path worked, and its `read_file` of it failed with ENOENT
 * at artifacts/context/<sha>/transcript.jsonl (run a8229642).
 */
export function contextReadPath(state: SessionState, path: string): string | undefined {
  let clean = path.trim().replace(/^(\.\/)+/, "");
  if (isAbsolute(clean)) {
    const rel = relative(resolve(state.sessionDir), resolve(clean));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    clean = rel.split(sep).join("/");
  }
  clean = clean.replace(/\/+$/, "");
  return clean === CONTEXT_DIR || clean.startsWith(`${CONTEXT_DIR}/`) ? clean : undefined;
}

/** At most this many paths in one listing of a context/ folder. */
const CONTEXT_LIST_LIMIT = 200;

/**
 * read_file of a `context/` path (`contextReadPath`): a file's content, or a
 * folder's files as session-relative paths. Undefined when the session has no
 * such path but artifacts/ does (a folder the agent named context), so the
 * caller reads that as before. When neither has it, the error names the
 * transcripts and archives that do exist and how to search them.
 */
export async function readContextForModel(state: SessionState, path: string, lines?: { offset: number; limit?: number }):
  Promise<ModelRead | string[] | { files: string[]; truncated: true } | undefined> {
  const root = join(state.sessionDir, CONTEXT_DIR);
  const target = await containedPath(root, path.slice(CONTEXT_DIR.length + 1) || ".");
  const found = await stat(target).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (found?.isDirectory()) {
    const files: string[] = [];
    await walkFiles(target, state.sessionDir, files);
    const sorted = files.map((file) => file.split(sep).join("/")).sort();
    return sorted.length > CONTEXT_LIST_LIMIT ? { files: sorted.slice(-CONTEXT_LIST_LIMIT), truncated: true } : sorted;
  }
  if (found) return readForModel(target, path, path, lines);
  const artifact = await safeArtifactPath(state, path).catch(() => undefined);
  if (artifact && await stat(artifact).then(() => true, () => false)) return undefined;
  throw new Error(await missingContext(state, path));
}

/** What exists under context/, for a read of a path that does not. */
async function missingContext(state: SessionState, path: string): Promise<string> {
  const newest = async (dir: string, pick: (entry: Dirent) => Promise<string | undefined>) => {
    const entries = await readdir(join(state.sessionDir, dir), { withFileTypes: true }).catch(() => [] as Dirent[]);
    const found: { path: string; at: number }[] = [];
    for (const entry of entries) {
      const rel = await pick(entry);
      if (rel) found.push({ path: rel, at: (await stat(join(state.sessionDir, rel))).mtimeMs });
    }
    return found.sort((a, b) => a.at - b.at).map((file) => file.path);
  };
  const transcripts = await newest(TRANSCRIPT_DIR, async (entry) => entry.isFile() && entry.name.endsWith(".jsonl") ? `${TRANSCRIPT_DIR}/${entry.name}` : undefined);
  const archives = await newest(CONTEXT_DIR, async (entry) => {
    if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name)) return undefined;
    const rel = `${CONTEXT_DIR}/${entry.name}/transcript.jsonl`;
    return await stat(join(state.sessionDir, rel)).then(() => rel, () => undefined);
  });
  const some = (paths: string[]) => paths.slice(-3).join(", ") + (paths.length > 3 ? ` and ${paths.length - 3} older` : "");
  return `No file at ${path}. read_file and run_shell both read context/ in this session's directory (where run_shell starts). `
    + (transcripts.length ? `Run transcripts, one JSONL file per run, every message word for word, newest last: ${some(transcripts)}. ` : `There are no run transcripts in ${TRANSCRIPT_DIR}/ yet. `)
    + (archives.length ? `What context compactions archived: ${some(archives)}. ` : "No context compaction has archived anything in this session. ")
    + `Search all of them at once with \`${ARCHIVE_SEARCH.replace("KEYWORD", "keyword")}\`, or list a folder with read_file (for example "${TRANSCRIPT_DIR}/").`;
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
