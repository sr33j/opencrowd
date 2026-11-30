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
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = resolve(process.argv[2] ?? join(root, "apps", "cli", "dist", "index.js"));
const DOCTOR_TIMEOUT_MS = 240_000;

function doctor(home, configDir) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [cli, "doctor"], {
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home, OPENCROWD_CONFIG_DIR: configDir, XDG_CONFIG_HOME: join(home, ".config") },
    encoding: "utf8",
    timeout: DOCTOR_TIMEOUT_MS,
  });
  const seconds = Math.round((Date.now() - started) / 1000);
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  assert.notEqual(result.error?.code, "ETIMEDOUT", `doctor did not exit within ${DOCTOR_TIMEOUT_MS / 1000}s:\n${output}`);
  const line = (name) => output.split("\n").find((entry) => entry.includes(` ${name} `)) ?? `(no "${name}" line)`;
  return { output, seconds, line };
}

const temporary = await realpath(await mkdtemp(join(tmpdir(), "opencrowd-vendors-")));
try {
  // 1. Defaults, clean machine: both vendors connect.
  const fresh = join(temporary, "fresh");
  await mkdir(fresh);
  const defaults = doctor(fresh, join(fresh, "config"));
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
  const failing = doctor(broken, join(broken, "config"));
  assert.match(failing.line("crowdcode vendor"), /FAIL.*crowdcode vendor could not start/, failing.output);
  console.log(`smoke: a vendor that cannot start is named and doctor exits (${failing.seconds}s)`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
