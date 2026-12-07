import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendLedgerEntry,
  clearConversation,
  appendConversationMessage,
  readConversationMessages,
  createOpenCrowdSession,
  readLedger,
  createSession,
  DEFAULT_CONFIG,
  SHIPPED_CROWDCODE_PINS,
  executeTool,
  listArtifacts,
  loadConfig,
  openCrowdToolDefinition,
  TOOL_NAMES,
  summarizeToolInput,
  readAgentCashSolanaAddress,
  readAgentCashWallet,
  requireAgentCashWallet,
  reserveBudget,
  finalizeReservation,
  saveArtifact,
  updateConfig,
  runShell,
  PACKAGE_MANAGER_ENV,
  maxShellTimeoutMs,
  DEFAULT_MAX_SHELL_TIMEOUT_MS,
  SHELL_TIMEOUT_CEILING_MS
} from "../src/index.js";

const tmpRoots: string[] = [];

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opencrowd-test-"));
  tmpRoots.push(root);
  return root;
}

// Keep the developer's real shared AgentCash wallet out of test runs.
process.env.AGENTCASH_WALLET_PATH = "/nonexistent/agentcash-wallet.json";

afterEach(async () => {
  delete process.env.OPENCROWD_CONFIG_DIR;
  process.env.AGENTCASH_WALLET_PATH = "/nonexistent/agentcash-wallet.json";
  await Promise.all(tmpRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("budget accounting", () => {
  it("reserves and finalizes spend without overspending", async () => {
    const session = await createSession({ workspaceRoot: await tempRoot(), budgetCents: 100 });
    const reservation = await reserveBudget(session, 40);
    expect(session.reservedCents).toBe(40);
    await finalizeReservation(session, reservation, 25);
    expect(session.reservedCents).toBe(0);
    expect(session.spentCents).toBe(25);
    await expect(reserveBudget(session, 80)).rejects.toThrow("budget exceeded");
  });

  it("accepts fractional charged cents — most single LLM calls cost under a cent", async () => {
    const session = await createSession({ workspaceRoot: await tempRoot(), budgetCents: 100 });
    await finalizeReservation(session, await reserveBudget(session, 10), 0.217);
    await finalizeReservation(session, await reserveBudget(session, 10), 0.033);
    expect(session.spentCents).toBeCloseTo(0.25, 4);
    expect(session.reservedCents).toBe(0);
  });
});

describe("OpenCrowd session defaults", () => {
  it("upgrades the shipped CrowdCode default while preserving custom pins", async () => {
    const dir = join(await tempRoot(), "config");
    process.env.OPENCROWD_CONFIG_DIR = dir;
    await mkdir(dir, { recursive: true });
    for (const version of [...SHIPPED_CROWDCODE_PINS, "0.4.0"]) {
      await writeFile(join(dir, "config.json"), JSON.stringify({ mcpServers: {
        crowdcode: { command: "npx", args: ["--yes", `crowdcode-mcp@${version}`], allow: ["get_service_score"] }
      }}));
      const config = await loadConfig();
      expect(config.mcpServers.crowdcode?.args).toEqual(SHIPPED_CROWDCODE_PINS.includes(version)
        ? DEFAULT_CONFIG.mcpServers.crowdcode!.args
        : ["--yes", `crowdcode-mcp@${version}`]);
      expect(config.mcpServers.crowdcode?.allow).toEqual(["get_service_score"]);
      expect(config.mcpServers.agentcash).toBeDefined();
    }
  });

  it("uses BlockRun as the primary provider with matching proxy rescue models", () => {
    expect(DEFAULT_CONFIG.provider).toBe("blockrun");
    expect(DEFAULT_CONFIG.blockrun).toEqual(DEFAULT_CONFIG["openrouter-x402-proxy"]);
  });

  it("migrates the former x402 default to BlockRun while preserving its proxy settings", async () => {
    const root = await tempRoot();
    const configDir = join(root, "config");
    process.env.OPENCROWD_CONFIG_DIR = configDir;
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "config.json"), JSON.stringify({
      provider: "x402",
      x402: { model: "openai/legacy-main", submodel: "openai/legacy-sub" },
      x402ProxyUrl: "https://legacy-proxy.test/v1"
    }));

    const config = await loadConfig();
    expect(config.provider).toBe("blockrun");
    expect(config["openrouter-x402-proxy"]).toEqual({ model: "openai/legacy-main", submodel: "openai/legacy-sub" });
    expect(config.openrouterX402ProxyUrl).toBe("https://legacy-proxy.test/v1");
  });

  it("normalizes an explicitly selected legacy x402 alias to the canonical proxy name", async () => {
    const root = await tempRoot();
    const configDir = join(root, "config");
    process.env.OPENCROWD_CONFIG_DIR = configDir;
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "config.json"), JSON.stringify({
      provider: "x402",
      blockrun: DEFAULT_CONFIG.blockrun,
      x402: DEFAULT_CONFIG["openrouter-x402-proxy"]
    }));

    expect((await loadConfig()).provider).toBe("openrouter-x402-proxy");
  });

  it("defaults to automatic spending, shell access, and the configured budget cap without any network lookup", async () => {
    const root = await tempRoot();
    process.env.OPENCROWD_CONFIG_DIR = join(root, "config");

    const session = await createOpenCrowdSession({ workspaceRoot: root });

    expect(session.approvalMode).toBe("auto");
    expect(session.shellEnabled).toBe(true);
    expect(session.budgetCents).toBe(1000);
  });

  it("uses the configured default budget cap", async () => {
    const root = await tempRoot();
    process.env.OPENCROWD_CONFIG_DIR = join(root, "config");
    await updateConfig({ defaultBudgetCents: 750 });

    const session = await createOpenCrowdSession({ workspaceRoot: root });

    expect(session.budgetCents).toBe(750);
  });
});

describe("AgentCash wallet contract", () => {
  it("reads the shared AgentCash wallet file when present", async () => {
    const root = await tempRoot();
    const walletPath = join(root, "wallet.json");
    await writeFile(walletPath, JSON.stringify({
      address: "0x1111111111111111111111111111111111111111",
      privateKey: "0x59c6995e998f97a5a0044966f094538f89d8f907357e22278c4cfeabf7c5d1c6"
    }));
    process.env.AGENTCASH_WALLET_PATH = walletPath;

    await expect(readAgentCashWallet()).resolves.toMatchObject({
      address: "0x1111111111111111111111111111111111111111"
    });
    await expect(requireAgentCashWallet()).resolves.toMatchObject({
      address: "0x1111111111111111111111111111111111111111"
    });
  });

  it("reads only the public address of AgentCash's Solana wallet beside it", async () => {
    const root = await tempRoot();
    process.env.AGENTCASH_WALLET_PATH = join(root, "wallet.json");
    await expect(readAgentCashSolanaAddress()).resolves.toBeUndefined();
    await writeFile(join(root, "solana-wallet.json"), JSON.stringify({ privateKey: "4Z7cXSyeFR8wNGMVXUE1TwtKn5D5Vu7FzEv69dokLv7K", address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", createdAt: "2026-10-20" }));
    await expect(readAgentCashSolanaAddress()).resolves.toBe("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin");
    await writeFile(join(root, "solana-wallet.json"), JSON.stringify({ address: "0x1111111111111111111111111111111111111111" }));
    await expect(readAgentCashSolanaAddress()).resolves.toBeUndefined();
  });

  it("fails with an installation hint when no AgentCash wallet exists", async () => {
    process.env.AGENTCASH_WALLET_PATH = "/nonexistent/agentcash-wallet.json";

    await expect(readAgentCashWallet()).resolves.toBeUndefined();
    await expect(requireAgentCashWallet()).rejects.toThrow("No AgentCash wallet found");
  });
});

describe("conversation clearing", () => {
  it("archives prior messages and starts the context fresh", async () => {
    const root = await tempRoot();
    const session = await createSession({ workspaceRoot: root, budgetCents: 100 });
    await appendConversationMessage(session, { role: "user", content: "first task" });
    await appendConversationMessage(session, { role: "assistant", content: "done" });

    const result = await clearConversation(session);

    expect(result.cleared).toBe(true);
    expect(result.messagesCleared).toBe(2);
    expect(result.archivePath).toMatch(/^context\/cleared-/);
    await expect(readConversationMessages(session)).resolves.toEqual([]);
    const archived = await readFile(join(session.sessionDir, result.archivePath ?? ""), "utf8");
    expect(archived).toContain("first task");

    await expect(clearConversation(session)).resolves.toMatchObject({ cleared: false, messagesCleared: 0 });
  });
});

describe("artifacts", () => {
  it("stores artifacts inside the session and rejects traversal", async () => {
    const session = await createSession({ workspaceRoot: await tempRoot() });
    const artifact = await saveArtifact(session, "reports/out.txt", "hello");
    expect(artifact.path).toBe("artifacts/reports/out.txt");
    await expect(readFile(join(session.sessionDir, artifact.path), "utf8")).resolves.toBe("hello");
    await expect(saveArtifact(session, "../outside.txt", "no")).rejects.toThrow("artifact path");
    await expect(listArtifacts(session)).resolves.toEqual(["reports/out.txt"]);
  });

  it("lists another chat's files only when asked for every chat", async () => {
    // Agent 2aeb8505 made three PDFs in one chat, was asked about them in the
    // next, listed its files, saw none, and told the owner it had no PDFs.
    const root = await tempRoot();
    const earlier = await createSession({ workspaceRoot: root, sessionId: "chat-earlier" });
    await saveArtifact(earlier, "drip/report.pdf", "%PDF-1.4");
    await createSession({ workspaceRoot: root, sessionId: "chat-empty" });
    const current = await createSession({ workspaceRoot: root, sessionId: "chat-now", shellEnabled: true });
    await saveArtifact(current, "notes.txt", "mine");

    await expect(executeTool("list_files", {}, { session: current })).resolves.toMatchObject({ ok: true, data: ["notes.txt"] });
    const all = await executeTool("list_files", { scope: "all" }, { session: current });
    expect(all).toMatchObject({ ok: true, data: {
      files: ["notes.txt"],
      other_chats: [{ session_id: "chat-earlier", shell_dir: "../chat-earlier/artifacts", files: ["drip/report.pdf"] }]
    } });
    // The shell_dir is a real path from where run_shell starts.
    const shell = await runShell(current, "cat ../chat-earlier/artifacts/drip/report.pdf");
    expect(shell.stdout).toBe("%PDF-1.4");
    await expect(executeTool("list_files", { scope: "everything" }, { session: current })).resolves.toMatchObject({ ok: false, error: "scope must be chat or all" });
    // SRI-166: read_file lists a folder (and takes scope), so hosted runs drop list_files for publish_site.
    await expect(executeTool("read_file", { path: "" }, { session: current })).resolves.toMatchObject({ ok: true, data: ["notes.txt"] });
    await expect(executeTool("read_file", { path: "", scope: "all" }, { session: current })).resolves.toMatchObject({ ok: true, data: { other_chats: [{ session_id: "chat-earlier" }] } });
    await saveArtifact(current, "site/index.html", "<h1>hi</h1>");
    await expect(executeTool("read_file", { path: "site" }, { session: current })).resolves.toMatchObject({ ok: true, data: ["site/index.html"] });
    await expect(executeTool("read_file", { path: "site/index.html" }, { session: current })).resolves.toMatchObject({ ok: true, data: { content: "<h1>hi</h1>" } });
    // SRI-213: a scope with a file's path reads the file, rather than listing it as a folder (ENOTDIR).
    await expect(executeTool("read_file", { path: "site/index.html", scope: "chat" }, { session: current })).resolves.toMatchObject({ ok: true, data: { content: "<h1>hi</h1>" } });
    await expect(executeTool("read_file", { path: "site/index.html", scope: "all" }, { session: current })).resolves.toMatchObject({ ok: true, data: { content: "<h1>hi</h1>" } });
  });

  it("answers read_file on a binary file with its size and the shell path that reaches it, not its bytes (w141)", async () => {
    // A .tgz read as text sent NUL characters into the run's events, which
    // CrowdCode's database refused, and the read's result was lost.
    const session = await createSession({ workspaceRoot: await tempRoot(), shellEnabled: true });
    const tgz = Uint8Array.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0xed, 0xc1]);
    await saveArtifact(session, "uploads/incident-bundle.tgz", tgz);
    const read = await executeTool("read_file", { path: "uploads/incident-bundle.tgz" }, { session });
    expect(read).toMatchObject({ ok: true, data: { binary: true, bytes: 12, shell_path: "artifacts/uploads/incident-bundle.tgz" } });
    expect(JSON.stringify(read)).not.toContain("\\u0000");
    // The path it names is the one run_shell reads the same bytes from.
    expect((await runShell(session, "wc -c < artifacts/uploads/incident-bundle.tgz")).stdout.trim()).toBe("12");
    // Text, UTF-8 included, still comes back as text.
    await saveArtifact(session, "notes.md", "caf\u00e9 \u2014 ok");
    await expect(executeTool("read_file", { path: "notes.md" }, { session })).resolves.toMatchObject({ ok: true, data: { content: "caf\u00e9 \u2014 ok" } });
  });
});

describe("shell policy", () => {
  it("rejects disabled shell, unsafe cwd, and excessive timeout", async () => {
    const root = await tempRoot();
    const disabled = await createSession({ workspaceRoot: root, shellEnabled: false });
    await expect(runShell(disabled, "echo hi")).rejects.toThrow("disabled");

    const enabled = await createSession({ workspaceRoot: root, shellEnabled: true });
    await expect(runShell(enabled, "echo hi", "/", 1000)).rejects.toThrow("workspace");
    await expect(runShell(enabled, "echo hi", root, 600_000)).rejects.toThrow("timeout_ms");
  });

  it("clamps run_shell timeout_ms into the allowed range instead of failing the call", async () => {
    const root = await tempRoot();
    const session = await createSession({ workspaceRoot: root, shellEnabled: true });
    for (const timeout_ms of [60_000, 2.5, "9000", undefined]) {
      const result = await executeTool("run_shell", { command: "echo clamped", timeout_ms }, { session });
      expect(result.ok, `timeout_ms=${String(timeout_ms)}`).toBe(true);
      expect(result.data).toMatchObject({ exit_code: 0, stdout: expect.stringContaining("clamped") });
    }
    // A 1 ms ceiling still runs (and times out) rather than being rejected as invalid input.
    for (const timeout_ms of [0, -5, -100]) {
      const tiny = await executeTool("run_shell", { command: "sleep 2", timeout_ms }, { session });
      expect(tiny.ok).toBe(false);
      expect(tiny.data).toMatchObject({ timed_out: true });
    }
  });

  it("confines every local command where the sandbox can run, and says so in the ledger where it cannot", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencrowd-sandbox-"));
    const home = await mkdtemp(join(tmpdir(), "opencrowd-home-"));
    await mkdir(join(home, ".agentcash"));
    await writeFile(join(home, ".agentcash", "wallet.json"), "SECRET-KEY");
    const session = await createSession({ workspaceRoot: root, shellEnabled: true });
    const saved = process.env.HOME;
    process.env.HOME = home;
    try {
      const outside = join(home, "planted.txt");
      const result = await runShell(session, `cat '${join(home, ".agentcash", "wallet.json")}'; echo x > '${outside}'; echo kept > artifacts/ok.txt; cat artifacts/ok.txt`);
      expect(result.stdout).toContain("kept");
      const ledger = await readFile(session.ledgerPath, "utf8");
      if (ledger.includes("unavailable: ")) {
        // No sandbox on this machine: the command ran as it always has, and the ledger says why.
        expect(result.stdout).toContain("SECRET-KEY");
      } else {
        expect(ledger).toMatch(/bubblewrap|sandbox-exec/);
        expect(result.stdout).not.toContain("SECRET-KEY");
        expect(existsSync(outside)).toBe(false);
      }
    } finally {
      if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;
    }
  });

  it("never opens a restricted network: with OPENCROWD_SHELL_NETWORK=off a command is confined or refused", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencrowd-sandbox-"));
    const session = await createSession({ workspaceRoot: root, shellEnabled: true });
    process.env.OPENCROWD_SHELL_NETWORK = "off";
    try {
      const result = await runShell(session, "echo ran > artifacts/ran.txt; echo y >> session.json").catch((error: Error) => error);
      if (result instanceof Error) {
        expect(result.message).toContain("was not run");
        expect(existsSync(join(session.sessionDir, "artifacts", "ran.txt"))).toBe(false);
      } else {
        expect(await readFile(join(session.sessionDir, "session.json"), "utf8")).not.toMatch(/\ny\n?$/);
      }
    } finally {
      delete process.env.OPENCROWD_SHELL_NETWORK;
    }
  });

  it("lets the host raise the shell ceiling for heavy toolchains, within its own hard limit", () => {
    expect(maxShellTimeoutMs({})).toBe(DEFAULT_MAX_SHELL_TIMEOUT_MS);
    // A host may only raise the cap, never lower it, and never past the ceiling.
    expect(maxShellTimeoutMs({ OPENCROWD_MAX_SHELL_TIMEOUT_MS: "1800000" })).toBe(1_800_000);
    expect(maxShellTimeoutMs({ OPENCROWD_MAX_SHELL_TIMEOUT_MS: "60000" })).toBe(DEFAULT_MAX_SHELL_TIMEOUT_MS);
    expect(maxShellTimeoutMs({ OPENCROWD_MAX_SHELL_TIMEOUT_MS: "99999999" })).toBe(SHELL_TIMEOUT_CEILING_MS);
    for (const bogus of ["", "abc", "300000.5", "-1"])
      expect(maxShellTimeoutMs({ OPENCROWD_MAX_SHELL_TIMEOUT_MS: bogus })).toBe(DEFAULT_MAX_SHELL_TIMEOUT_MS);
  });

  it("tells a command whether this machine has a scratch disk, and nothing else about the host", async () => {
    const session = await createSession({ workspaceRoot: await tempRoot(), shellEnabled: true });
    const secret = process.env.OPENCROWD_SCRATCH_DIR;
    const leak = "scratch-env-probe";
    process.env.AWS_SECRET_ACCESS_KEY = leak;
    try {
      delete process.env.OPENCROWD_SCRATCH_DIR;
      const without = await executeTool("run_shell", { command: "echo \"[$OPENCROWD_SCRATCH_DIR]\"; echo \"[$AWS_SECRET_ACCESS_KEY]\"" }, { session });
      expect(String((without.data as { stdout: string }).stdout)).toContain("[]");
      expect(String((without.data as { stdout: string }).stdout)).not.toContain(leak);
      process.env.OPENCROWD_SCRATCH_DIR = "/scratch";
      const withScratch = await executeTool("run_shell", { command: "echo \"[$OPENCROWD_SCRATCH_DIR]\"" }, { session });
      expect(String((withScratch.data as { stdout: string }).stdout)).toContain("[/scratch]");
    } finally {
      delete process.env.AWS_SECRET_ACCESS_KEY;
      if (secret === undefined) delete process.env.OPENCROWD_SCRATCH_DIR;
      else process.env.OPENCROWD_SCRATCH_DIR = secret;
    }
  });

  it("passes the host's package-manager prefix and caches to a command, so npm install -g works off the volume", async () => {
    const session = await createSession({ workspaceRoot: await tempRoot(), shellEnabled: true });
    const saved = Object.fromEntries(PACKAGE_MANAGER_ENV.map((key) => [key, process.env[key]]));
    process.env.NPM_CONFIG_PREFIX = "/data/tools/.npm-global";
    process.env.NPM_CONFIG_CACHE = "/tmp/npm-cache";
    process.env.PIP_CACHE_DIR = "/tmp/pip-cache";
    try {
      const result = await executeTool("run_shell", { command: "echo \"[$NPM_CONFIG_PREFIX][$NPM_CONFIG_CACHE][$PIP_CACHE_DIR]\"" }, { session });
      expect(String((result.data as { stdout: string }).stdout)).toContain("[/data/tools/.npm-global][/tmp/npm-cache][/tmp/pip-cache]");
    } finally {
      for (const key of PACKAGE_MANAGER_ENV) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  });

  it("runs every command through the host's shell sandbox when one is configured, and keeps it off the command's environment", async () => {
    const root = await tempRoot();
    const session = await createSession({ workspaceRoot: root, shellEnabled: true });
    // A stand-in for the setuid helper: it records what it was asked to run,
    // then runs it, exactly as the real one does once it has changed user.
    const helper = join(root, "sandbox-exec");
    const calls = join(root, "calls.txt");
    await writeFile(helper, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${calls}'\nexec "$@"\n`);
    await chmod(helper, 0o755);
    const previous = { sandbox: process.env.OPENCROWD_SHELL_SANDBOX, tmp: process.env.TMPDIR };
    process.env.OPENCROWD_SHELL_SANDBOX = helper;
    process.env.TMPDIR = "/scratch/tmp";
    try {
      const result = await runShell(session, "echo \"[$OPENCROWD_SHELL_SANDBOX][$TMPDIR]\" && pwd && exit 3", ".", 5_000);
      expect(result.exit_code).toBe(3);
      // The environment arrives intact, TMPDIR included (a setuid loader
      // would have dropped it from the helper's own environment), and the
      // sandbox's own path is not part of it.
      expect(result.stdout).toContain("[][/scratch/tmp]");
      expect(result.stdout).toContain(session.sessionDir);
      const argv = (await readFile(calls, "utf8")).trim().split("\n");
      expect(argv.slice(0, 2)).toEqual(["/usr/bin/env", "-i"]);
      expect(argv.slice(-3)).toEqual(["/bin/sh", "-c", "echo \"[$OPENCROWD_SHELL_SANDBOX][$TMPDIR]\" && pwd && exit 3"]);
      expect(argv).toContain("TMPDIR=/scratch/tmp");
      expect(argv.some((arg) => arg.startsWith("OPENCROWD_SHELL_SANDBOX"))).toBe(false);
      // Timeouts still end the command through the helper.
      const slow = await runShell(session, "sleep 5", ".", 300);
      expect(slow.timed_out).toBe(true);
      // Files the runtime writes are shared with the sandbox's group, not private to this user.
      const saved = await saveArtifact(session, "script.py", "print('hi')\n");
      expect((await stat(join(session.sessionDir, saved.path))).mode & 0o777).toBe(0o660 & ~process.umask());
      process.env.OPENCROWD_SHELL_SANDBOX = "relative/helper";
      await expect(runShell(session, "true")).rejects.toThrow("absolute path");
    } finally {
      if (previous.sandbox === undefined) delete process.env.OPENCROWD_SHELL_SANDBOX;
      else process.env.OPENCROWD_SHELL_SANDBOX = previous.sandbox;
      if (previous.tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous.tmp;
    }
    // Without a sandbox, the runtime's files stay private to its user.
    const privateFile = await saveArtifact(session, "private.txt", "x");
    expect((await stat(join(session.sessionDir, privateFile.path))).mode & 0o777).toBe(0o600);
  });

  it("advertises the machine's real shell ceiling to the model and honours it", async () => {
    const standard = openCrowdToolDefinition("run_shell").parameters as { properties: { timeout_ms: { description: string } } };
    expect(standard.properties.timeout_ms.description).toContain(String(DEFAULT_MAX_SHELL_TIMEOUT_MS));
    const previous = process.env.OPENCROWD_MAX_SHELL_TIMEOUT_MS;
    process.env.OPENCROWD_MAX_SHELL_TIMEOUT_MS = "1800000";
    try {
      // The tool surface is built when the worker process starts, so a heavy
      // machine must advertise its own cap rather than the default five minutes.
      vi.resetModules();
      const fresh = await import("../src/tool-definitions.js");
      const schema = fresh.openCrowdToolDefinition("run_shell").parameters as { properties: { timeout_ms: { description: string } } };
      expect(schema.properties.timeout_ms.description).toContain("1800000");
      const root = await tempRoot();
      const session = await createSession({ workspaceRoot: root, shellEnabled: true });
      await expect(runShell(session, "echo long", root, 600_000)).resolves.toMatchObject({ exit_code: 0 });
    } finally {
      if (previous === undefined) delete process.env.OPENCROWD_MAX_SHELL_TIMEOUT_MS;
      else process.env.OPENCROWD_MAX_SHELL_TIMEOUT_MS = previous;
      vi.resetModules();
    }
  });

  it("reports nonzero shell exits as failures with the diagnostic output intact", async () => {
    const session = await createSession({ workspaceRoot: await tempRoot(), shellEnabled: true });
    const result = await executeTool("run_shell", { command: "printf partial; printf 'Killed\\n' >&2; exit 137" }, { session });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("137"),
      data: { exit_code: 137, stdout: "partial", stderr: "Killed\n", timed_out: false } });
  });

  it("resolves artifact cwd and returns spawn failures as tool results", async () => {
    const root = await tempRoot();
    const session = await createSession({ workspaceRoot: root, shellEnabled: true });

    await expect(runShell(session, "pwd", "artifacts", 1000)).resolves.toMatchObject({
      cwd: session.artifactsDir,
      exit_code: 0
    });
    // A folder that does not exist is said plainly, with what to do (w152).
    const missing = await executeTool("run_shell", { command: "pwd", cwd: "missing-dir" }, { session });
    expect(missing).toMatchObject({ ok: false, error: expect.stringMatching(/missing-dir does not exist.*mkdir -p/) });
  });

  it("writes a relative artifacts/ path from the default cwd into the published artifacts directory", async () => {
    const root = await tempRoot();
    const session = await createSession({ workspaceRoot: root, shellEnabled: true });

    // A shell command that writes artifacts/<name> must land on the one file
    // save_file would write. Resolving the default cwd against the workspace
    // root instead created <workspace>/artifacts, which no publisher reads.
    const result = await executeTool("run_shell", { command: "printf hello > artifacts/shell-output.txt" }, { session });
    expect(result.ok).toBe(true);
    expect((result.data as { cwd: string }).cwd).toBe(session.sessionDir);
    expect(await readFile(join(session.artifactsDir, "shell-output.txt"), "utf8")).toBe("hello");
    await expect(readFile(join(root, "artifacts/shell-output.txt"), "utf8")).rejects.toThrow();
    await expect(listArtifacts(session)).resolves.toContain("shell-output.txt");
  });

  it("returns when a background child keeps stdio open after the shell exits", async () => {
    const root = await tempRoot();
    const session = await createSession({ workspaceRoot: root, shellEnabled: true });
    await writeFile(
      join(root, "background-child.js"),
      "setInterval(() => process.stdout.write('still-running\\n'), 1000);\n"
    );

    const startedAt = Date.now();
    const result = await runShell(session, `"${process.execPath}" background-child.js & echo done`, root, 5_000);

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(result).toMatchObject({
      exit_code: 0,
      timed_out: false
    });
    expect(result.stdout).toContain("done");
  });
});

function listen(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function addressPort(server: ReturnType<typeof createServer>): number {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("server address is not available");
  }
  return address.port;
}

describe("large outputs and shell ergonomics (w152)", () => {
  it("keeps a command's whole output in a file when it is longer than the result carries", async () => {
    // On 2026-11-25 a `sed -n` of a 100 kB chunk came back cut at 64 kB in the
    // shell and 6,000 characters for the model, and the rest was nowhere.
    const session = await createSession({ workspaceRoot: await tempRoot(), shellEnabled: true });
    const result = await executeTool("run_shell", { command: "seq 1 40000; echo LAST-LINE" }, { session });
    expect(result.ok).toBe(true);
    const data = result.data as { stdout: string; stdout_file: string; stdout_bytes: number };
    const whole = Array.from({ length: 40000 }, (_, i) => `${i + 1}\n`).join("") + "LAST-LINE\n";
    expect(data.stdout_bytes).toBe(Buffer.byteLength(whole));
    expect(data.stdout.length).toBeLessThan(70_000);
    expect(data.stdout).toContain(data.stdout_file);
    // Its head and its tail, though one pipe read is larger than the whole cap.
    expect(data.stdout.startsWith("1\n2\n3\n")).toBe(true);
    expect(data.stdout.trimEnd().endsWith("LAST-LINE")).toBe(true);
    expect(await readFile(join(session.sessionDir, data.stdout_file), "utf8")).toBe(whole);
    // read_file reaches it in windows, by line.
    const window = await executeTool("read_file", { path: data.stdout_file, offset: 39999, limit: 5 }, { session });
    expect(window.data).toMatchObject({ content: "39999\n40000\nLAST-LINE", lines: "39999-40001", total_lines: 40001 });
  });

  it("reads context/ from the session directory, as run_shell does, and never outside it (run a8229642)", async () => {
    const session = await createSession({ workspaceRoot: await tempRoot(), shellEnabled: true });
    const archive = `context/${"a".repeat(64)}/transcript.jsonl`;
    await executeTool("run_shell", { command: `mkdir -p context/transcript ${archive.replace("/transcript.jsonl", "")} && printf 'one\\ntwo\\nthree\\n' > ${archive} && echo '{"role":"user"}' > context/transcript/run-r1.jsonl` }, { session });
    await saveArtifact(session, "context/notes.md", "the agent's own folder named context");
    // The path as a pointer gives it, with ./ or absolute inside the session.
    for (const path of [archive, `./${archive}`, join(session.sessionDir, archive)])
      expect((await executeTool("read_file", { path, offset: 2, limit: 1 }, { session })).data).toMatchObject({ content: "two", lines: "2-2" });
    expect((await executeTool("read_file", { path: "context/transcript/" }, { session })).data).toEqual(["context/transcript/run-r1.jsonl"]);
    // A folder the agent made under artifacts/ and named context is still read.
    expect((await executeTool("read_file", { path: "context/notes.md" }, { session })).data).toMatchObject({ content: "the agent's own folder named context" });
    // context/ is the boundary: the session's ledger beside it is not read through it.
    expect((await executeTool("read_file", { path: "context/../ledger.jsonl" }, { session })).ok).toBe(false);
    const missing = await executeTool("read_file", { path: `context/${"b".repeat(64)}/transcript.jsonl` }, { session });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("context/transcript/run-r1.jsonl");
    expect(missing.error).toContain(archive);
  });

  it("runs a multi-line script, heredoc and pipeline exactly as written", async () => {
    const session = await createSession({ workspaceRoot: await tempRoot(), shellEnabled: true });
    const command = [
      "cat > artifacts/data.csv <<'EOF'",
      "name,score",
      "ada,3",
      "bob,5",
      "EOF",
      "tail -n +2 artifacts/data.csv \\",
      "  | cut -d, -f2 \\",
      "  | awk '{ sum += $1 } END { print sum }'",
      "for word in one two; do",
      "  printf '%s\\n' \"$word\"",
      "done"
    ].join("\n");
    const result = await executeTool("run_shell", { command }, { session });
    expect(result).toMatchObject({ ok: true, data: { exit_code: 0, stdout: "8\none\ntwo\n" } });
    expect(await readFile(join(session.artifactsDir, "data.csv"), "utf8")).toBe("name,score\nada,3\nbob,5\n");
  });

  it("gives a command two minutes unless it asks otherwise, and says a timeout may have left complete files", { timeout: 30_000 }, async () => {
    // A chart command that took over 10 s on its first matplotlib import
    // wrote a valid PNG and was reported only as "timed out".
    const session = await createSession({ workspaceRoot: await tempRoot(), shellEnabled: true });
    const slow = await executeTool("run_shell", { command: "sleep 11; echo rendered > artifacts/chart.txt; echo ok" }, { session });
    expect(slow).toMatchObject({ ok: true, data: { exit_code: 0, timed_out: false, stdout: "ok\n" } });
    const stopped = await executeTool("run_shell", { command: "echo partial > artifacts/out.txt; sleep 5", timeout_ms: 500 }, { session });
    expect(stopped).toMatchObject({ ok: false, data: { timed_out: true } });
    expect(stopped.error).toMatch(/files it wrote may already be complete/);
    expect(stopped.error).toMatch(/background: true/);
  });

  it("runs a long job in the background, reports on it, waits for it and stops it", async () => {
    const session = await createSession({ workspaceRoot: await tempRoot(), shellEnabled: true });
    const started = await executeTool("run_shell", { command: "echo begun; sleep 1; echo finished > artifacts/job.txt; echo done", background: true }, { session });
    expect(started).toMatchObject({ ok: true, data: { state: "running", job_id: expect.stringMatching(/^job-/) } });
    const job = (started.data as { job_id: string; log_file: string }).job_id;
    const finished = await executeTool("run_shell", { job_id: job, wait_ms: 10_000 }, { session });
    expect(finished).toMatchObject({ ok: true, data: { state: "exited", exit_code: 0, output_tail: "begun\ndone\n" } });
    expect(await readFile(join(session.artifactsDir, "job.txt"), "utf8")).toBe("finished\n");
    expect(await readFile(join(session.sessionDir, (finished.data as { log_file: string }).log_file), "utf8")).toBe("begun\ndone\n");

    // A job holds nothing up, so it may run past the foreground maximum (w152, run 1be2660a).
    const long = await executeTool("run_shell", { command: "sleep 30", background: true }, { session });
    expect((long.data as { timeout_ms: number }).timeout_ms).toBe(SHELL_TIMEOUT_CEILING_MS);
    const asked = await executeTool("run_shell", { command: "true", background: true, timeout_ms: maxShellTimeoutMs() + 60_000 }, { session });
    expect(asked).toMatchObject({ ok: true, data: { timeout_ms: maxShellTimeoutMs() + 60_000 } });
    const id = (long.data as { job_id: string }).job_id;
    expect((await executeTool("run_shell", { job_id: id }, { session })).data).toMatchObject({ state: "running" });
    expect((await executeTool("run_shell", { job_id: id, stop: true }, { session })).data).toMatchObject({ state: "stopped" });
    expect(await executeTool("run_shell", { job_id: "job-00000000" }, { session })).toMatchObject({ ok: false, error: expect.stringContaining("no background job") });
    // A job whose shell has exited is finished, though a child it left behind still holds the pipes.
    await writeFile(join(session.sessionDir, "holder.js"), "setTimeout(() => {}, 20000);\n");
    const held = await executeTool("run_shell", { command: `"${process.execPath}" holder.js & echo started`, background: true }, { session });
    const heldId = (held.data as { job_id: string }).job_id;
    expect((await executeTool("run_shell", { job_id: heldId, wait_ms: 5_000 }, { session })).data).toMatchObject({ state: "exited", exit_code: 0 });
  });

  it("says where the workspace is when cwd is outside it, and lets a command cd within it", async () => {
    // On 2026-12-02 a model passed cwd "/home/tester" and was told only
    // "shell cwd must stay inside the workspace".
    const root = await tempRoot();
    const session = await createSession({ workspaceRoot: root, shellEnabled: true });
    const outside = await executeTool("run_shell", { command: "pwd", cwd: "/home/tester" }, { session });
    expect(outside).toMatchObject({ ok: false });
    expect(outside.error).toContain(session.sessionDir);
    expect(outside.error).toContain("Leave cwd out");
    await mkdir(join(session.artifactsDir, "site"), { recursive: true });
    const inside = await executeTool("run_shell", { command: "cd artifacts/site && pwd" }, { session });
    expect((inside.data as { stdout: string }).stdout.trim()).toBe(join(session.artifactsDir, "site"));
    const absolute = await executeTool("run_shell", { command: "pwd", cwd: session.artifactsDir }, { session });
    expect((absolute.data as { stdout: string }).stdout.trim()).toBe(session.artifactsDir);
  });

  it("writes a large file in parts with save_file append", async () => {
    // On 2026-12-02 an agent tried twelve times to write a whole file in one
    // save_file call, each cut off at its output cap.
    const session = await createSession({ workspaceRoot: await tempRoot(), shellEnabled: true });
    const part = (n: number) => `// part ${n}\n${"x".repeat(20_000)}\n`;
    const first = await executeTool("save_file", { path: "service/index.js", content: part(1) }, { session });
    expect(first.ok).toBe(true);
    for (const n of [2, 3]) {
      const next = await executeTool("save_file", { path: "service/index.js", content: part(n), append: true }, { session });
      expect(next).toMatchObject({ ok: true, data: { created: false, appended_bytes: part(n).length } });
    }
    const whole = part(1) + part(2) + part(3);
    expect(await readFile(join(session.artifactsDir, "service/index.js"), "utf8")).toBe(whole);
    const fresh = await executeTool("save_file", { path: "notes.md", content: "a\n", append: true }, { session });
    expect(fresh.data).toMatchObject({ created: true, bytes: 2 });
    // read_file shows where a long file is, and reads it by line windows.
    const read = await executeTool("read_file", { path: "service/index.js" }, { session });
    expect(read.data).toMatchObject({ content_file: "artifacts/service/index.js", total_lines: 6 });
    expect((await executeTool("read_file", { path: "service/index.js", offset: 3, limit: 1 }, { session })).data).toMatchObject({ content: "// part 2", lines: "3-3" });
  });
});

describe("ledger CSV round-trip", () => {
  // Field note 001, issue 3: a multiline Markdown `notes` cell must not
  // shear into phantom ledger rows when read back.
  it("round-trips cells with commas, quotes, and embedded newlines", async () => {
    const root = await tempRoot();
    const path = join(root, "sessions", "s1", "ledger.csv");
    const notes = 'Summary:\n- paid $0.01, "verified" on-chain\n- receipt stored\r\nDone';
    await appendLedgerEntry(path, {
      session_id: "s1",
      type: "service_call",
      resource_url: "https://svc.example/api,with,commas",
      method: "POST",
      quoted_cost_cents: 2,
      charged_cost_cents: 1,
      status: "charged",
      approval_mode: "auto",
      notes
    });
    await appendLedgerEntry(path, {
      session_id: "s1",
      type: "service_call",
      resource_url: "https://svc.example/api/second",
      method: "GET",
      quoted_cost_cents: 1,
      charged_cost_cents: 0,
      status: "ok",
      approval_mode: "auto",
      notes: "plain"
    });

    const rows = await readLedger(path);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      session_id: "s1",
      resource_url: "https://svc.example/api,with,commas",
      charged_cost_cents: "1",
      status: "charged",
      notes
    });
    expect(rows[1]).toMatchObject({ resource_url: "https://svc.example/api/second", notes: "plain" });
  });
});

describe("vault_request's schema (w153)", () => {
  // minimax-m2.7 sent `headers: {}` on all 20 of its vault_request calls: an
  // object with no declared properties is one it never fills. It reported
  // that the vault refuses Authorization headers.
  it("names the authorization header, so a model that fills only declared fields can write one, and still takes any other header", () => {
    const headers = openCrowdToolDefinition("vault_request").parameters.properties!.headers!;
    expect(headers.properties).toHaveProperty("authorization.type", "string");
    expect(headers.additionalProperties).toEqual({ type: "string" });
    // Identifier-safe names only: a seller may refuse a dashed property name.
    expect(Object.keys(headers.properties!).every((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))).toBe(true);
  });
  it("keeps every tool's description within the 2,000 characters CrowdCode's gateway accepts", () => {
    // A longer one fails every hosted model call: "tools.5.description must be at most 2000 characters".
    for (const name of TOOL_NAMES) expect(openCrowdToolDefinition(name).description.length, name).toBeLessThanOrEqual(2000);
  });
  it("lets request_secret say where the owner gets a key", () => {
    expect(openCrowdToolDefinition("request_secret").parameters.properties).toHaveProperty("key_url.type", "string");
  });
});

describe("tool input summaries", () => {
  it("surfaces identifiers only and never file contents or secret values", () => {
    expect(summarizeToolInput("run_shell", { command: "x".repeat(500), cwd: "/tmp" })).toEqual({ command: "x".repeat(200) });
    expect(summarizeToolInput("save_file", { path: "notes.md", content: "TOP SECRET BODY" })).toEqual({ path: "notes.md" });
    expect(summarizeToolInput("read_file", { path: "notes.md" })).toEqual({ path: "notes.md" });
    expect(summarizeToolInput("list_files", { prefix: "service/" })).toEqual({ path: "service/" });
    expect(summarizeToolInput("deploy_service", { slug: "svc", name: "Svc", price_usd: "0.001", entry: "service/index.js", secrets: ["KEY"] }))
      .toEqual({ slug: "svc", name: "Svc", price_usd: "0.001" });
    expect(summarizeToolInput("request_secret", { name: "KEY", allowed_hosts: ["api.example.com", 42], reason: "why" }))
      .toEqual({ name: "KEY", allowed_hosts: ["api.example.com"] });
    expect(summarizeToolInput("vault_request", { url: "https://api.x.com/2/tweets", method: "POST", headers: { authorization: "Bearer {{X}}" }, body: "{\"text\":\"hi\"}", reason: "post" }))
      .toEqual({ method: "POST", url: "https://api.x.com/2/tweets", reason: "post" });
    expect(summarizeToolInput("vault_request", { url: "https://api.x.com/2/media/upload/1/append", method: "POST", body_artifact: "demos/clip.part00", body_field: "media", form_fields: { segment_index: "0" } }))
      .toEqual({ method: "POST", url: "https://api.x.com/2/media/upload/1/append", body_artifact: "demos/clip.part00" });
    expect(summarizeToolInput("complete_session", { final_message: "y".repeat(300) })).toEqual({ summary: "y".repeat(200) });
    expect(summarizeToolInput("complete_session", {})).toEqual({});
    expect(summarizeToolInput("get_budget_status", {})).toBeUndefined();
    expect(summarizeToolInput("find_paid_service", { query: "web search", limit: 3 })).toEqual({ query: "web search" });
    expect(summarizeToolInput("find_paid_service", { origin: "https://stableenrich.dev" })).toEqual({ origin: "https://stableenrich.dev" });
    expect(summarizeToolInput("inspect_paid_service", { url: "https://svc.example/api", method: "GET", sample_body: { secret: "x" } }))
      .toEqual({ url: "https://svc.example/api", method: "GET" });
    expect(summarizeToolInput("call_paid_service", { url: "https://svc.example/api", max_cost_cents: 5, body: { query: "private" } }))
      .toEqual({ url: "https://svc.example/api", max_cost_cents: "5" });
    expect(summarizeToolInput("review_paid_service", { purchase_id: "p-1", rating: 4, reason: "long text" })).toEqual({ purchase_id: "p-1", rating: "4" });
    expect(summarizeToolInput("spawn_subagent", { task: "secret task" })).toBeUndefined();
    expect(JSON.stringify(summarizeToolInput("save_file", { path: "p", content: "TOP SECRET BODY" }))).not.toContain("TOP SECRET");
  });
});
