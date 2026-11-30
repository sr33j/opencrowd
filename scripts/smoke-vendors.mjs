// The default vendors start from a clean machine, and `doctor` finishes.
//
//   node scripts/smoke-vendors.mjs [path/to/opencrowd.js]
//
// Runs `opencrowd doctor` in a throwaway HOME, so AgentCash creates a fresh,
// empty wallet and npx installs the pinned vendors the way a new user's
// machine does. Needs the network; spends nothing (a balance read and a
// reputation lookup).
//
// opencrowd 0.16.52 pinned crowdcode-mcp@0.9.1, whose install fails on Linux
// x64 (onnxruntime-node's CUDA download 404s). The CrowdCode vendor never
// started, which took AgentCash down with it, and the AgentCash process that
// had started kept `doctor` and headless runs from exiting. Nothing ran the
// default vendors from a clean machine, so nothing saw it.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = resolve(process.argv[2] ?? join(root, "apps", "cli", "dist", "index.js"));
const DOCTOR_TIMEOUT_MS = 240_000;

// Waits for the doctor process itself to exit (not for every descendant to
// close its pipes), with output in a file. On a timeout it prints the process
// tree, so CI shows what kept the CLI alive.
async function doctor(home, configDir) {
  const started = Date.now();
  const log = join(home, "doctor.log");
  const out = openSync(log, "w");
  const child = spawn(process.execPath, [cli, "doctor"], {
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home, OPENCROWD_CONFIG_DIR: configDir, XDG_CONFIG_HOME: join(home, ".config") },
    stdio: ["ignore", out, out],
  });
  closeSync(out);
  const exited = await new Promise((resolveExit) => {
    const timer = setTimeout(() => resolveExit(false), DOCTOR_TIMEOUT_MS);
    child.on("exit", () => { clearTimeout(timer); resolveExit(true); });
  });
  const output = readFileSync(log, "utf8");
  if (!exited) {
    const tree = spawnSync("ps", ["-ef", "--forest"], { encoding: "utf8" }).stdout ?? "";
    child.kill("SIGKILL");
    assert.fail(`doctor did not exit within ${DOCTOR_TIMEOUT_MS / 1000}s:\n${output}\nprocesses:\n${tree}`);
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  // Nothing doctor started may outlive it: a vendor left behind (orphaned
  // when npx did not pass the SDK's SIGTERM on) runs until reboot.
  const survivors = await vendorsOf(home);
  assert.equal(survivors, "", `vendor processes outlived doctor:\n${survivors}`);
  const line = (name) => output.split("\n").find((entry) => entry.includes(` ${name} `)) ?? `(no "${name}" line)`;
  return { output, seconds, line };
}

/** Processes still running from this HOME's npx cache (Linux and macOS). */
async function vendorsOf(home) {
  if (process.platform === "win32") return "";
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const listed = (spawnSync("ps", ["-eo", "pid,ppid,args"], { encoding: "utf8" }).stdout ?? "")
      .split("\n").filter((row) => row.includes(join(home, ".npm"))).join("\n");
    if (!listed) return "";
    // A vendor that is shutting down gets a few seconds to finish.
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
    if (attempt === 9) return listed;
  }
  return "";
}

const temporary = await realpath(await mkdtemp(join(tmpdir(), "opencrowd-vendors-")));
try {
  // 1. Defaults, clean machine: both vendors connect.
  const fresh = join(temporary, "fresh");
  await mkdir(fresh);
  const defaults = await doctor(fresh, join(fresh, "config"));
  assert.match(defaults.line("agentcash vendor"), /^\s+ok\s/, `AgentCash vendor did not start:\n${defaults.output}`);
  assert.match(defaults.line("crowdcode vendor"), /^\s+ok\s/, `CrowdCode vendor did not start:\n${defaults.output}`);
  console.log(`smoke: default vendors start on a clean machine (${defaults.seconds}s)`);

  // 2. A vendor that cannot start: doctor still exits and names it.
  const broken = join(temporary, "broken");
  await mkdir(join(broken, "config"), { recursive: true });
  await writeFile(join(broken, "config", "config.json"), JSON.stringify({
    configVersion: 3,
    mcpServers: { crowdcode: { command: process.execPath, args: ["-e", "process.exit(1)"] } },
  }));
  const failing = await doctor(broken, join(broken, "config"));
  assert.match(failing.line("crowdcode vendor"), /FAIL.*crowdcode vendor could not start/, failing.output);
  console.log(`smoke: a vendor that cannot start is named and doctor exits (${failing.seconds}s)`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
