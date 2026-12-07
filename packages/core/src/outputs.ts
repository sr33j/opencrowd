import { randomBytes } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runtimeFileMode } from "./paths.js";
import type { SessionState } from "./types.js";

/**
 * Where a tool's output goes when it is longer than what the model is shown:
 * `context/outputs/` in the session directory, where run_shell starts and
 * read_file can reach. On 2026-11-25 a run's `sed -n` of a 100 kB chunk came
 * back as its first 6,000 characters and "[truncated 58020 chars]", and the
 * rest of the chunk was nowhere: the shell had kept 64 kB and the model was
 * shown 6,000 of them (w152). Now the whole text is in a file and the model is
 * told where.
 */
export const OUTPUTS_DIR = "context/outputs";
/** Background shell jobs' logs and status (`run_shell` with `background`). */
export const JOBS_DIR = "context/jobs";
/**
 * The session's own records: tool outputs, job logs, run transcripts
 * (`context/transcript/run-<id>.jsonl`) and what each compaction archived
 * (`context/<id>/transcript.jsonl`). Every pointer the runtime hands the model
 * names a path under it relative to the session directory, where run_shell
 * starts, and read_file resolves it the same way (artifacts.ts).
 */
export const CONTEXT_DIR = "context";
/** One JSONL file per run, every message word for word (agent-runtime transcript.ts). */
export const TRANSCRIPT_DIR = "context/transcript";
/**
 * How to search all of it, as one command a weak model can copy. `-o` with a
 * bounded pattern prints the match and its surroundings, never a whole
 * 30,000-character JSONL line; `tail` keeps the newest hits.
 */
export const ARCHIVE_SEARCH = "rg -n -o '.{0,120}KEYWORD.{0,240}' context/ | tail -30";
/** One output file holds at most this much; past it the file says where it stopped. */
export const OUTPUT_FILE_MAX_BYTES = 16 * 1024 * 1024;
/** The oldest output files are removed past this, so a loop of large reads cannot fill a 1 GB volume. */
const OUTPUTS_DIR_MAX_BYTES = 256 * 1024 * 1024;

/**
 * How much of one string a tool result shows the model. A shell stream is
 * shown less than other text because a command's tail usually matters as much
 * as its head and both are shown. The runtime's own last cut
 * (`truncateForModel`) uses the same figures.
 */
export function modelStringLimit(key: string): number {
  return key === "stdout" || key === "stderr" || key === "output_tail" ? 6_000 : key === "command" ? 2_000 : 12_000;
}

/** A new file under `context/outputs/`: its absolute path and the path the model uses. */
export async function newOutputFile(state: SessionState, label: string, extension = "txt"): Promise<{ path: string; rel: string }> {
  const dir = join(state.sessionDir, OUTPUTS_DIR);
  await mkdir(dir, { recursive: true });
  await pruneOutputs(dir);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  const name = `${stamp}-${slug(label)}-${randomBytes(3).toString("hex")}.${extension}`;
  return { path: join(dir, name), rel: `${OUTPUTS_DIR}/${name}` };
}

/** Writes `text` to a new output file and returns the path the model reads it at. */
export async function saveOutputText(state: SessionState, label: string, text: string): Promise<string> {
  const file = await newOutputFile(state, label);
  const bytes = Buffer.from(text);
  const kept = bytes.length > OUTPUT_FILE_MAX_BYTES
    ? Buffer.concat([bytes.subarray(0, OUTPUT_FILE_MAX_BYTES), Buffer.from(`\n[output file stops here: the text was ${bytes.length} bytes and an output file holds ${OUTPUT_FILE_MAX_BYTES}]\n`)])
    : bytes;
  await writeFile(file.path, kept, { mode: runtimeFileMode() });
  return file.rel;
}

/**
 * The text a result carries in place of a long string: its head and tail, and
 * between them where the whole of it is. `size` describes the whole text
 * ("52000 characters", or a stream's "200000 bytes").
 */
export function previewWithPointer(text: string, limit: number, file: string, size = `${text.length} characters`): string {
  const marker = `\n[… not all of this is shown. The whole text (${size}) is in ${file}: read parts of it with read_file (path, offset, limit) or run_shell (sed -n '200,400p' ${file}, rg -n 'word' ${file}, tail -c 3000 ${file}) …]\n`;
  if (text.length <= limit) return `${text}${marker}`;
  const room = Math.max(0, limit - marker.length);
  const head = Math.ceil(room * 2 / 3);
  const tail = room - head;
  return `${text.slice(0, head)}${marker}${tail ? text.slice(-tail) : ""}`;
}

/**
 * Every string in a tool's result that is longer than the model is shown is
 * written whole to `context/outputs/` and replaced by its head, its tail and
 * the file's path. A string whose whole text is already in a file names it in
 * a sibling `<key>_file` (run_shell's own overflow, a read_file of a large
 * file), and is previewed with that path instead of being written again.
 * `command` is the call's own input echoed back and is never written out.
 */
export async function spillLargeStrings(state: SessionState, data: unknown, label: string, options: { listFiles?: boolean } = {}): Promise<{ data: unknown; files: string[] }> {
  const files: string[] = [];
  const visit = async (value: unknown, key: string, depth: number, siblings?: Record<string, unknown>): Promise<unknown> => {
    if (typeof value === "string") {
      const limit = modelStringLimit(key);
      if (value.length <= limit || key === "command" || key.endsWith("_file")) return value;
      const existing = siblings?.[`${key}_file`];
      if (typeof existing === "string" && existing) return previewWithPointer(value, limit, existing, totalOf(siblings, key, value));
      const file = await saveOutputText(state, `${label}-${key}`, value);
      files.push(file);
      return previewWithPointer(value, limit, file);
    }
    if (depth > 30 || !value || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const [index, item] of value.entries()) out.push(await visit(item, `${key}[${index}]`, depth + 1));
      return out;
    }
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [child, item] of Object.entries(record)) out[child] = await visit(item, child, depth + 1, record);
    return out;
  };
  const result = await visit(data, "data", 0);
  if (options.listFiles !== false && files.length && result && typeof result === "object" && !Array.isArray(result))
    return { data: { ...result as Record<string, unknown>, output_files: files }, files };
  return { data: result, files };
}

/** A sibling `<key>_bytes` says how long the whole text is, where the string is already a preview. */
function totalOf(siblings: Record<string, unknown> | undefined, key: string, value: string): string {
  const bytes = siblings?.[`${key}_bytes`];
  return typeof bytes === "number" ? `${bytes} bytes` : `${value.length} characters`;
}

/** Removes the oldest output files while the folder is over its size. */
async function pruneOutputs(dir: string): Promise<void> {
  let names: string[];
  try { names = await readdir(dir); } catch { return; }
  const files: { path: string; size: number; mtime: number }[] = [];
  for (const name of names) {
    try {
      const info = await stat(join(dir, name));
      if (info.isFile()) files.push({ path: join(dir, name), size: info.size, mtime: info.mtimeMs });
    } catch { /* removed meanwhile */ }
  }
  let total = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files.sort((a, b) => a.mtime - b.mtime)) {
    if (total <= OUTPUTS_DIR_MAX_BYTES - OUTPUT_FILE_MAX_BYTES) break;
    await rm(file.path, { force: true });
    total -= file.size;
  }
}

function slug(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "output";
}
