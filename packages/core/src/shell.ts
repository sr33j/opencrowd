import { spawn } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { isAbsolute, join, relative, resolve } from "node:path";
import { appendLedgerEntry } from "./ledger.js";
import { localSandboxSettings, sandboxCommand, sandboxUnavailable, type SandboxedCommand } from "./local-sandbox.js";
import { JOBS_DIR, newOutputFile, OUTPUT_FILE_MAX_BYTES } from "./outputs.js";
import { runtimeFileMode } from "./paths.js";
import type { SessionState } from "./types.js";

export interface ShellResult {
  command: string;
  cwd: string;
  exit_code: number | null;
  timed_out: boolean;
  stdout: string;
  stderr: string;
  /** How long the command ran. */
  elapsed_ms?: number;
  /**
   * Set when a stream was longer than a result carries: the file under
   * `context/outputs/` that holds all of it, and its whole length. `stdout`
   * is then its head and tail.
   */
  stdout_file?: string;
  stdout_bytes?: number;
  stderr_file?: string;
  stderr_bytes?: number;
}

export interface ShellOptions {
  signal?: AbortSignal;
  maxTimeoutMs?: number;
  outputCapBytes?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * A command with no timeout_ms of its own. Ten seconds was too short for a
 * first matplotlib import: a chart command produced a valid PNG and was
 * reported as timed out (w152). Two minutes covers ordinary scripts, installs
 * and renders; a longer job passes its own timeout_ms or runs in the background.
 */
export const DEFAULT_SHELL_TIMEOUT_MS = 120_000;
/** How much of a stream a result carries in full before the rest goes to a file. */
export const SHELL_OUTPUT_CAP_BYTES = 64_000;

/** Long enough for a video render or a large download. */
export const DEFAULT_MAX_SHELL_TIMEOUT_MS = 300_000;
/** No single command may hold the agent loop longer than this, whatever the host asks for. */
export const SHELL_TIMEOUT_CEILING_MS = 2_700_000;

/**
 * The longest a single shell command may run. Heavy toolchains (a Lean +
 * Mathlib build, a large compile) need far more than five minutes, and the
 * host that provisioned the machine knows how much time its CPU and memory
 * justify, so it raises this with OPENCROWD_MAX_SHELL_TIMEOUT_MS. The runtime
 * keeps heartbeating while a command runs; the ceiling keeps a hung command
 * from owning the run.
 */
export function maxShellTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const requested = Number(env.OPENCROWD_MAX_SHELL_TIMEOUT_MS);
  if (!Number.isInteger(requested) || requested <= DEFAULT_MAX_SHELL_TIMEOUT_MS) {
    return DEFAULT_MAX_SHELL_TIMEOUT_MS;
  }
  return Math.min(SHELL_TIMEOUT_CEILING_MS, requested);
}

export async function runShell(
  state: SessionState,
  command: string,
  cwd = state.sessionDir,
  timeoutMs = DEFAULT_SHELL_TIMEOUT_MS,
  options: ShellOptions = {}
): Promise<ShellResult> {
  const prepared = await prepareShell(state, command, cwd, timeoutMs, options);
  const { resolvedCwd, confined, sandboxNote } = prepared;
  let result: ShellResult;
  const started = Date.now();
  try {
    const capture = (name: "stdout" | "stderr") => new StreamCapture(options.outputCapBytes ?? SHELL_OUTPUT_CAP_BYTES, () => newOutputFile(state, `shell-${name}`));
    result = await execute(command, resolvedCwd, timeoutMs, capture("stdout"), capture("stderr"), options.env, options.signal, confined);
  } finally {
    await confined?.close();
  }
  result.elapsed_ms = Date.now() - started;
  await appendLedgerEntry(state.ledgerPath, {
    session_id: state.sessionId,
    type: "shell",
    status: result.exit_code === 0 ? "ok" : "failed",
    approval_mode: state.approvalMode,
    notes: JSON.stringify({ command, cwd: resolvedCwd, exit_code: result.exit_code, timed_out: result.timed_out, sandbox: sandboxNote })
  });
  return result;
}

/** Checks a command may run here, and confines it where the local sandbox can. */
async function prepareShell(state: SessionState, command: string, cwd: string, timeoutMs: number, options: ShellOptions):
  Promise<{ resolvedCwd: string; confined?: SandboxedCommand; sandboxNote: string }> {
  if (!state.shellEnabled) {
    throw new Error("shell tool is disabled for this session");
  }
  options.signal?.throwIfAborted();
  const maxTimeout = options.maxTimeoutMs ?? maxShellTimeoutMs();
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeout) {
    throw new Error(`timeout_ms must be between 1 and ${maxTimeout}`);
  }
  const resolvedCwd = resolveShellCwd(state, cwd);
  const root = resolve(state.workspaceRoot);
  // On 2026-12-02 a model passed cwd "/home/tester", a directory it imagined,
  // and was told only "shell cwd must stay inside the workspace" (w152).
  if (resolvedCwd !== root && !resolvedCwd.startsWith(`${root}/`)) {
    throw new Error(`cwd ${cwd} is outside this agent's workspace (${root}), so the command was not run. Leave cwd out to run in this chat's session directory (${state.sessionDir}), or give a folder inside the workspace, such as artifacts or an absolute path under ${root}. A command may still cd to any folder in the workspace itself (cd artifacts/site && ls).`);
  }
  try {
    if (!(await stat(resolvedCwd)).isDirectory()) throw new Error(`cwd ${cwd} is a file, not a folder, so the command was not run. Leave cwd out, or name the folder it is in.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error(`cwd ${cwd} does not exist (${relative(state.sessionDir, resolvedCwd) || "."} under the session directory), so the command was not run. Create it first (mkdir -p ${cwd}) or leave cwd out to run in the session directory.`);
  }
  // The local CLI's sandbox (local-sandbox.ts). A hosted executor's own
  // sandbox program takes precedence: it already confines.
  let confined: SandboxedCommand | undefined, sandboxNote: string;
  if (shellSandbox()) sandboxNote = "host";
  else {
    const settings = localSandboxSettings();
    const unavailable = await sandboxUnavailable(settings);
    if (unavailable && settings.network.mode !== "open")
      throw new Error(`The shell network is restricted (OPENCROWD_SHELL_NETWORK) but the sandbox that enforces it cannot run: ${unavailable}. The command was not run.`);
    if (unavailable) sandboxNote = `unavailable: ${unavailable}`;
    else {
      confined = await sandboxCommand({ command, cwd: resolvedCwd, workspaceRoot: root, env: options.env ?? minimalEnv(), settings,
        readOnly: [...SESSION_BOOKS.map((name) => join(state.sessionDir, name)), ...GIT_EXECUTABLES.map((name) => join(root, ".git", name))] });
      sandboxNote = `${confined.program === "bwrap" ? "bubblewrap" : "sandbox-exec"}, network ${settings.network.mode}`;
    }
  }
  return { resolvedCwd, confined, sandboxNote };
}

/** What a sandboxed command may read but not change: its session's budget, ledger and conversation. */
const SESSION_BOOKS = ["session.json", "ledger.csv", "messages.jsonl", "query-checkpoint.json"];
/**
 * What git runs later, outside any sandbox: hooks, and a config that can name
 * a program (`core.fsmonitor`, `core.hooksPath`, an alias). A command may
 * commit and branch; it may not plant something the owner's next `git status` runs.
 */
const GIT_EXECUTABLES = ["hooks", "config"];

function execute(
  command: string,
  cwd: string,
  timeoutMs: number,
  stdoutCapture: StreamCapture,
  stderrCapture: StreamCapture,
  env: NodeJS.ProcessEnv = minimalEnv(),
  signal?: AbortSignal,
  confined?: SandboxedCommand
): Promise<ShellResult> {
  return new Promise((resolvePromise) => {
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let closeGraceTimer: NodeJS.Timeout | undefined;
    let exitCode: number | null = null;
    const detached = process.platform !== "win32";
    const settle = (exit: number | null, extraStderr = "") => {
      if (settled) {
        return;
      }
      settled = true;
      signal?.removeEventListener("abort", abort);
      if (timer) {
        clearTimeout(timer);
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
      }
      if (closeGraceTimer) {
        clearTimeout(closeGraceTimer);
      }
      cleanupProcessGroup(child, detached);
      if (extraStderr) stderrCapture.write(Buffer.from(extraStderr));
      void Promise.all([stdoutCapture.finish(), stderrCapture.finish()]).then(([stdout, stderr]) => resolvePromise({
        command, cwd, exit_code: exit, timed_out: timedOut, stdout: stdout.text, stderr: stderr.text,
        ...(stdout.file ? { stdout_file: stdout.file, stdout_bytes: stdout.bytes } : {}),
        ...(stderr.file ? { stderr_file: stderr.file, stderr_bytes: stderr.bytes } : {})
      }));
    };
    const child = spawnCommand(command, cwd, env, detached, confined);
    const abort = () => {
      signalProcessGroup(child, detached, "SIGKILL");
      settle(null);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    timer = setTimeout(() => {
      timedOut = true;
      signalProcessGroup(child, detached, "SIGTERM");
      forceKillTimer = setTimeout(() => {
        signalProcessGroup(child, detached, "SIGKILL");
        settle(exitCode);
      }, 1_000);
    }, timeoutMs);
    child.stdout!.on("data", (chunk: Buffer) => stdoutCapture.write(chunk));
    child.stderr!.on("data", (chunk: Buffer) => stderrCapture.write(chunk));
    child.on("error", (error) => settle(null, error.message));
    child.on("exit", (code) => {
      exitCode = code;
      closeGraceTimer = setTimeout(() => settle(code), 250);
    });
    child.on("close", (code) => settle(code));
  });
}

/**
 * Starts `command` with stdout and stderr piped. A host that runs the model's
 * commands as another user names the program that switches to it. It
 * receives an absolute program and its arguments, never a shell string, and
 * the environment travels as `env -i` arguments because a setuid program's
 * loader drops some variables (TMPDIR among them) on the way in. Every path
 * hands the command to `/bin/sh -c` as one string, so a multi-line script,
 * a heredoc or a pipeline reaches the shell exactly as the model wrote it.
 */
function spawnCommand(command: string, cwd: string, env: NodeJS.ProcessEnv, detached: boolean, confined?: SandboxedCommand) {
  const sandbox = shellSandbox();
  return confined
    ? spawn(confined.program, confined.args, { cwd, env: confined.env, detached, stdio: ["ignore", "pipe", "pipe"] })
    : sandbox
    ? spawn(sandbox, ["/usr/bin/env", "-i", ...environmentArguments(env), "/bin/sh", "-c", command], {
      cwd,
      env: {},
      detached,
      stdio: ["ignore", "pipe", "pipe"]
    })
    : spawn(command, {
      cwd,
      shell: true,
      env,
      detached,
      stdio: ["ignore", "pipe", "pipe"]
    });
}

/**
 * One output stream of a command. Up to `cap` bytes are kept as they are.
 * Past that, the whole stream is written to a file under `context/outputs/`
 * (up to OUTPUT_FILE_MAX_BYTES), and the result carries its head and tail and
 * the file's path. Until w152 everything past 64 kB was dropped, and nothing
 * said where it went.
 */
class StreamCapture {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail = Buffer.alloc(0);
  private total = 0;
  /** Writes to the overflow file, in order; set once the stream outgrows `cap`. */
  private file?: { rel?: string; error?: string; written: number; chain: Promise<WriteStream | undefined> };
  constructor(private readonly cap: number, private readonly open?: () => Promise<{ path: string; rel: string }>) {}

  write(chunk: Buffer): void {
    this.total += chunk.length;
    if (!this.file && this.headBytes + chunk.length <= this.cap) {
      this.head.push(chunk);
      this.headBytes += chunk.length;
      return;
    }
    if (!this.file && this.open) {
      const file: NonNullable<StreamCapture["file"]> = { written: 0, chain: Promise.resolve(undefined) };
      const kept = Buffer.concat(this.head);
      file.chain = this.open().then(({ path, rel }) => {
        file.rel = rel;
        const stream = createWriteStream(path, { mode: runtimeFileMode() });
        stream.on("error", (error) => { file.error ??= error.message; });
        this.writeOut(stream, kept);
        return stream;
      }, (error: Error) => { file.error = error.message; return undefined; });
      this.file = file;
    }
    if (this.file) {
      const file = this.file;
      file.chain = file.chain.then((stream) => { if (stream) this.writeOut(stream, chunk); return stream; });
    }
    // The result keeps the stream's first half-cap and its last half-cap.
    // One pipe read can be larger than the whole cap, so the head is filled
    // from the chunk before the rest goes to the tail.
    const half = Math.floor(this.cap / 2);
    if (this.headBytes > half) {
      const whole = Buffer.concat(this.head);
      this.head = [whole.subarray(0, half)];
      this.tail = whole.subarray(half);
      this.headBytes = half;
    }
    let rest = chunk;
    if (this.headBytes < half) {
      const take = rest.subarray(0, half - this.headBytes);
      this.head.push(take);
      this.headBytes += take.length;
      rest = rest.subarray(take.length);
    }
    this.tail = Buffer.concat([this.tail, rest]);
    if (this.tail.length > half) this.tail = this.tail.subarray(this.tail.length - half);
  }

  private writeOut(stream: WriteStream, chunk: Buffer): void {
    const file = this.file!;
    if (file.error || file.written >= OUTPUT_FILE_MAX_BYTES) return;
    const part = chunk.subarray(0, OUTPUT_FILE_MAX_BYTES - file.written);
    file.written += part.length;
    stream.write(part);
    if (file.written >= OUTPUT_FILE_MAX_BYTES)
      stream.write(`\n[output file stops here: the command printed more than ${OUTPUT_FILE_MAX_BYTES} bytes. Redirect large output to a file yourself (command > artifacts/out.txt).]\n`);
  }

  async finish(): Promise<{ text: string; file?: string; bytes?: number }> {
    if (!this.file) {
      const text = Buffer.concat(this.head).toString("utf8");
      return { text: this.total > this.cap ? `${text}\n[output truncated]\n` : text };
    }
    const file = this.file;
    const stream = await file.chain;
    if (stream) await new Promise<void>((done) => stream.end(done));
    const head = Buffer.concat(this.head).toString("utf8");
    const tail = this.tail.toString("utf8");
    const omitted = this.total - this.headBytes - this.tail.length;
    if (file.error || !file.rel)
      return { text: `${head}\n[… ${omitted} bytes of output were not kept: the file for them could not be written (${file.error ?? "unknown"}) …]\n${tail}` };
    return {
      text: `${head}\n[… ${omitted} bytes not shown here. The whole output (${this.total} bytes) is in ${file.rel} …]\n${tail}`,
      file: file.rel,
      bytes: this.total
    };
  }
}

function signalProcessGroup(child: ReturnType<typeof spawn>, detached: boolean, signal: NodeJS.Signals): void {
  if (!child.pid) {
    return;
  }
  try {
    if (detached) {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    // The process may already be gone by the time cleanup runs.
  }
}

function cleanupProcessGroup(child: ReturnType<typeof spawn>, detached: boolean): void {
  child.stdout?.destroy();
  child.stderr?.destroy();
  signalProcessGroup(child, detached, "SIGTERM");
}

/**
 * A relative cwd resolves inside the session directory, so `artifacts/<name>`
 * means the same file to the shell as it does to save_file, read_file and
 * list_files. Resolving it against the workspace root instead created a decoy
 * `<workspace>/artifacts` that no publisher ever looked at, and everything an
 * agent wrote there was lost without an error.
 */
function resolveShellCwd(state: SessionState, cwd: string): string {
  return isAbsolute(cwd) ? resolve(cwd) : resolve(join(state.sessionDir, cwd));
}

/**
 * The program a host runs every shell command through, when it has one.
 *
 * A hosted CrowdCode executor sets this to a setuid helper that runs the
 * command as a separate, unprivileged user in its own PID namespace, so a
 * command the model wrote cannot reach the supervisor's tokens, its Unix
 * socket or the worker's state, all of which belong to the user this process
 * runs as. Nothing else changes: the command, its working directory, its
 * timeout and its output are the same. It is read from this process's own
 * environment and never passed on to the command.
 */
export function shellSandbox(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const program = env.OPENCROWD_SHELL_SANDBOX;
  if (!program) return undefined;
  if (!isAbsolute(program)) throw new Error("OPENCROWD_SHELL_SANDBOX must be an absolute path");
  return program;
}

function environmentArguments(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry[0]))
    .map(([key, value]) => `${key}=${value}`);
}

/**
 * The shell gets a deliberately small environment, so nothing the host holds
 * leaks into a command the model wrote. `OPENCROWD_SCRATCH_DIR` is here
 * because the hosted heavy tier puts `$HOME` and `$TMPDIR` on a temporary
 * disk, and an agent has to be able to tell whether it has one: its absence is
 * the difference between a 1 GB volume and room for a toolchain.
 */
function minimalEnv(): NodeJS.ProcessEnv {
  return {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    USER: process.env.USER,
    TMPDIR: process.env.TMPDIR,
    ...(process.env.OPENCROWD_SCRATCH_DIR
      ? { OPENCROWD_SCRATCH_DIR: process.env.OPENCROWD_SCRATCH_DIR }
      : {}),
    ...packageManagerEnv()
  };
}

/**
 * Where package managers install and cache, when the host says. These are
 * paths, never credentials. A hosted agent's volume is 1 GB: on 2026-11-23 an
 * agent's `npm install -g` of a 600 MB package, with npm's cache on the same
 * volume beside the copy it was replacing, filled it, and the run hung for ten
 * hours. The host now puts the global prefix where its `bin` is on PATH and
 * the caches off the volume.
 */
export const PACKAGE_MANAGER_ENV = ["NPM_CONFIG_PREFIX", "NPM_CONFIG_CACHE", "PIP_CACHE_DIR"] as const;
function packageManagerEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(PACKAGE_MANAGER_ENV.flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
}

/** A background job's state, as run_shell reports it. */
export interface ShellJobStatus {
  job_id: string;
  state: "running" | "exited" | "timed_out" | "stopped" | "lost";
  command: string;
  cwd: string;
  exit_code: number | null;
  started_at: string;
  elapsed_ms: number;
  /** When the job is stopped if it has not finished. */
  timeout_ms: number;
  /** Everything the job printed, stdout and stderr together, under the session directory. */
  log_file: string;
  log_bytes: number;
  /** The log's last few thousand characters. */
  output_tail: string;
  note: string;
}

interface ShellJob {
  id: string;
  sessionId: string;
  sessionDir: string;
  command: string;
  cwd: string;
  startedAt: number;
  timeoutMs: number;
  state: ShellJobStatus["state"];
  exitCode: number | null;
  logRel: string;
  logBytes: number;
  done: Promise<void>;
  stop: (state: "stopped" | "timed_out") => void;
}

/** Jobs this process started; a job never outlives the process that holds its pipes. */
const jobs = new Map<string, ShellJob>();
let exitHook = false;
const JOB_TAIL_CHARS = 4_000;
/** The longest one status call waits for a job to finish. */
export const SHELL_JOB_MAX_WAIT_MS = 600_000;

/**
 * Starts a command in the background and returns at once with its job id.
 * Hosted, every command runs in a PID namespace that dies when its shell
 * exits, so `cmd &` cannot outlive the call; a background job keeps its own
 * shell alive until it finishes or its timeout. Its stdout and stderr go to
 * `context/jobs/<id>.log`, and `shellJobStatus` reports on it, waiting for it
 * when asked. Jobs end with the run that started them (`stopShellJobs`).
 *
 * A job holds nothing up while it runs, so it may run to the shell's
 * ceiling (SHELL_TIMEOUT_CEILING_MS), not the foreground maximum: on
 * production a 750-million-step simulation started as a job was stopped at
 * the standard tier's 300 s (w152, run 1be2660a).
 */
export async function startShellJob(
  state: SessionState,
  command: string,
  cwd = state.sessionDir,
  timeoutMs = SHELL_TIMEOUT_CEILING_MS,
  options: Omit<ShellOptions, "signal" | "outputCapBytes"> = {}
): Promise<ShellJobStatus> {
  const prepared = await prepareShell(state, command, cwd, timeoutMs, { maxTimeoutMs: SHELL_TIMEOUT_CEILING_MS, ...options });
  const id = `job-${randomBytes(4).toString("hex")}`;
  const dir = join(state.sessionDir, JOBS_DIR);
  await mkdir(dir, { recursive: true });
  const logRel = `${JOBS_DIR}/${id}.log`;
  const log = createWriteStream(join(state.sessionDir, logRel), { mode: runtimeFileMode() });
  const detached = process.platform !== "win32";
  const child = spawnCommand(command, prepared.resolvedCwd, options.env ?? minimalEnv(), detached, prepared.confined);
  let finished!: () => void;
  const job: ShellJob = {
    id, sessionId: state.sessionId, sessionDir: state.sessionDir, command, cwd: prepared.resolvedCwd, startedAt: Date.now(), timeoutMs,
    state: "running", exitCode: null, logRel, logBytes: 0, done: new Promise((resolveDone) => { finished = resolveDone; }),
    stop: (reason) => {
      if (job.state !== "running") return;
      job.state = reason;
      signalProcessGroup(child, detached, "SIGTERM");
      setTimeout(() => signalProcessGroup(child, detached, "SIGKILL"), 1_000).unref();
    }
  };
  jobs.set(id, job);
  // A local CLI that exits takes its jobs with it, as a hosted worker does.
  if (!exitHook) {
    exitHook = true;
    process.once("exit", () => { for (const running of jobs.values()) running.stop("stopped"); });
  }
  const append = (chunk: Buffer) => {
    if (job.logBytes >= OUTPUT_FILE_MAX_BYTES) return;
    const part = chunk.subarray(0, OUTPUT_FILE_MAX_BYTES - job.logBytes);
    job.logBytes += part.length;
    log.write(part);
  };
  child.stdout!.on("data", append);
  child.stderr!.on("data", append);
  const timer = setTimeout(() => job.stop("timed_out"), timeoutMs);
  timer.unref();
  let closed = false;
  const close = (code: number | null, error?: string) => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (error) append(Buffer.from(`\n${error}\n`));
    job.exitCode = code;
    if (job.state === "running") job.state = "exited";
    cleanupProcessGroup(child, detached);
    void new Promise<void>((done) => log.end(done))
      .then(() => prepared.confined?.close())
      .then(() => writeJobRecord(job))
      .catch(() => undefined)
      .finally(finished);
  };
  child.on("error", (error) => close(null, error.message));
  // A grandchild that keeps the pipes open must not keep the job running once its shell has exited.
  child.on("exit", (code) => { setTimeout(() => close(code), 250).unref(); });
  child.on("close", (code) => close(code));
  await writeJobRecord(job);
  await appendLedgerEntry(state.ledgerPath, {
    session_id: state.sessionId,
    type: "shell",
    status: "ok",
    approval_mode: state.approvalMode,
    notes: JSON.stringify({ command, cwd: prepared.resolvedCwd, background: true, job_id: id, timeout_ms: timeoutMs, sandbox: prepared.sandboxNote })
  });
  return jobStatus(job);
}

/**
 * A background job's state, its exit code and the tail of its log. With
 * `waitMs`, waits up to that long for a running job to finish first.
 */
export async function shellJobStatus(state: SessionState, jobId: string, waitMs = 0): Promise<ShellJobStatus> {
  if (!/^job-[0-9a-f]{8}$/.test(jobId)) throw new Error(`job_id ${jobId} is not a background job id (job-xxxxxxxx, from run_shell with background: true)`);
  const job = jobs.get(jobId);
  if (job && job.sessionId === state.sessionId) {
    const wait = Math.min(Math.max(0, Math.floor(waitMs)), SHELL_JOB_MAX_WAIT_MS);
    if (wait > 0 && job.state === "running") {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([job.done, new Promise((done) => { timer = setTimeout(done, wait); })]);
      clearTimeout(timer);
    }
    if (job.state !== "running") await job.done;
    return jobStatus(job);
  }
  // Not in this process: a job from before a restart, or another chat's.
  let record: ShellJobStatus;
  try {
    record = JSON.parse(await readFile(join(state.sessionDir, JOBS_DIR, `${jobId}.json`), "utf8")) as ShellJobStatus;
  } catch {
    throw new Error(`no background job ${jobId} in this chat. Start one with run_shell background: true.`);
  }
  const tail = await logTail(state.sessionDir, record.log_file);
  return record.state === "running"
    ? { ...record, ...tail, state: "lost", note: "The runtime restarted while this job ran, so it was stopped. Its log holds what it printed until then; check its files before running it again." }
    : { ...record, ...tail };
}

/** Stops a running background job. */
export async function stopShellJob(state: SessionState, jobId: string): Promise<ShellJobStatus> {
  const job = jobs.get(jobId);
  if (job && job.sessionId === state.sessionId && job.state === "running") {
    job.stop("stopped");
    await job.done;
  }
  return shellJobStatus(state, jobId);
}

/** Stops every background job of a session (every job, without one): a run's jobs end with the run. */
export async function stopShellJobs(sessionId?: string): Promise<void> {
  const ending = [...jobs.values()].filter((job) => job.state === "running" && (!sessionId || job.sessionId === sessionId));
  for (const job of ending) job.stop("stopped");
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(ending.map((job) => job.done)), new Promise((done) => { timer = setTimeout(done, 5_000); })]);
  clearTimeout(timer);
}

async function jobStatus(job: ShellJob): Promise<ShellJobStatus> {
  const tail = await logTail(job.sessionDir, job.logRel);
  const seconds = Math.round(job.timeoutMs / 1000);
  return {
    job_id: job.id, state: job.state, command: job.command, cwd: job.cwd, exit_code: job.exitCode,
    started_at: new Date(job.startedAt).toISOString(), elapsed_ms: Date.now() - job.startedAt, timeout_ms: job.timeoutMs,
    log_file: job.logRel, ...tail,
    note: job.state === "running"
      ? `Running in the background (stopped after ${seconds} s, or when this run ends). Check it with run_shell {"job_id": "${job.id}", "wait_ms": 60000}, which returns as soon as it finishes; read its whole log at ${job.logRel}. Wait for it before you complete the session.`
      : job.state === "exited" ? `Finished with exit code ${job.exitCode}. Its whole log is ${job.logRel}.`
      : job.state === "timed_out" ? `Stopped at its ${seconds} s timeout. Check its files before rerunning; pass a larger timeout_ms for a longer job.`
      : `Stopped before it finished. Its log holds what it printed until then.`
  };
}

async function writeJobRecord(job: ShellJob): Promise<void> {
  const status = await jobStatus(job);
  const { output_tail: _tail, ...record } = status;
  await writeFile(join(job.sessionDir, JOBS_DIR, `${job.id}.json`), JSON.stringify(record, null, 2), { mode: runtimeFileMode() });
}

async function logTail(sessionDir: string, rel: string): Promise<{ log_bytes: number; output_tail: string }> {
  let handle;
  try {
    handle = await open(join(sessionDir, rel), "r");
    const size = (await handle.stat()).size;
    const length = Math.min(size, JOB_TAIL_CHARS * 2);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return { log_bytes: size, output_tail: buffer.toString("utf8").slice(-JOB_TAIL_CHARS) };
  } catch {
    return { log_bytes: 0, output_tail: "" };
  } finally {
    await handle?.close();
  }
}
