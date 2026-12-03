# Security

OpenCrowd is a local agent that spends real USDC. Read this before pointing
it at funds you care about.

## Reporting a vulnerability

Please report vulnerabilities privately via
[GitHub Security Advisories](https://github.com/sr33j/opencrowd/security/advisories/new)
with a description and reproduction steps. Do not open a public issue for
anything that could put user funds at risk. You should receive a response
within 72 hours.

## Security model: enforcement in code, not prompt trust

Economic safety never depends on the model following instructions. Every
guardrail below runs in ordinary code on every paid call, regardless of what
the model asks for:

- **A stable gateway is the only paid surface.** The model sees six tools
  (`get_wallet_status`, `find_paid_service`, `inspect_paid_service`,
  `call_paid_service`, `review_paid_service`, `bridge_usdc`). Raw vendor
  tools are never exposed to it.
- **The enforced purchase lifecycle** runs for every potentially paid call:
  quote of the real request (an inspection is optional) → CrowdCode reputation pre-check → approval policy → local budget
  reservation → AgentCash execution → outcome reconciliation → immutable
  receipt → audit entry. A review is optional and never blocks. A CrowdCode
  outage blocks new payments. Only rails CrowdCode verifies end-to-end (x402
  USDC on Base, MPP USDC on Tempo) may pay automatically.
- **Spending approval** permits up to $1 per model/paid-tool call and $10 per
  query by default. Calls above either threshold pause before payment for
  approval, a query-only budget increase, or decline. Wallet settings change
  defaults. Saved checkpoints and operation-bound approvals support resume.
- **Service policy** retains explicit blocks, method restrictions, reputation
  checks and the payment lifecycle. `auto` is the default but still asks above
  spending limits; `ask` adds service confirmation and `off` prohibits external
  service purchases. New queries replace old monetary service/session caps.
- **Query accounting** uses locked reserve/finalize accounting shared by model
  and tool calls and subagents. A budget change never moves money. Unknown
  payment outcomes remain accounted for and must not be retried automatically.
- **Payment evidence is quarantined.** Payment proofs, payer identity, and
  transaction hashes are captured by adapters into immutable receipts; they
  never enter prompts, model-visible tool results, or normal CLI output. The
  model cannot supply or forge review evidence — reviews are built from the
  stored receipt.
- **Ambiguous outcomes are never retried.** A transport failure on a
  state-changing call is recorded as `unknown`, conservatively charged at
  the quoted ceiling, and requires human attention before any retry.
- **Subagents structurally cannot pay**: they get local read/write tools
  only, cannot approve anything, and cannot spawn deeper subagents.

### Untrusted marketplace content (prompt injection)

Service listings, schemas, and responses are untrusted input to an LLM. A
malicious listing can try to talk the agent into paying for it — which is
why approval, reputation, caps, and budgets are enforced in code, not left
to the model's judgment.

### The wallet

AgentCash owns wallet creation and custody (`~/.agentcash/wallet.json`).
OpenCrowd reads the key at signing time for Venice SIWX authentication and
never copies, exports, or stores it elsewhere. There is no OpenCrowd wallet
registry, no seed-phrase export, and no key material under
`~/.config/opencrowd/`. Treat the AgentCash wallet as a dedicated, low-value
agent wallet: budgets are local policy, and a compromised machine exposes
whatever the wallet holds.

### Shell access

The agent has a gated shell tool (enabled by default in the interactive
CLI). Commands run with your user's privileges in the workspace. Disable it
with `--disable-shell` or `OPENCROWD_SHELL_ENABLED=0`.

Every `run_shell` command runs in a sandbox (bubblewrap on Linux,
`sandbox-exec` on macOS) that

- writes only inside the workspace and a private temporary directory, with
  the session's budget, ledger and conversation read-only, and the
  workspace's `.git/hooks` and `.git/config` read-only so nothing is planted
  for a later `git` to run;
- cannot read the places credentials live (`~/.agentcash`, `~/.ssh`,
  `~/.aws`, `~/.config/gh`, … the list is `CREDENTIAL_PATHS` in
  `packages/core/src/local-sandbox.ts`);
- on Linux, sees only its own processes and none of the sockets under `/run`;
- has the network `OPENCROWD_SHELL_NETWORK=open` (the default), `off`, or a
  comma-separated allowlist of hosts (`example.com,*.github.com`). An
  allowlist is enforced by a proxy inside OpenCrowd: the command has no
  network or DNS of its own, only `HTTP(S)_PROXY`, and the proxy refuses any
  host not on the list. CONNECT is passed through untouched, so TLS is
  end to end.

Where the sandbox cannot run (bubblewrap is not installed, or the system
does not allow unprivileged namespaces), a command runs unconfined as before,
the session ledger records why, and `opencrowd doctor` reports it: install
bubblewrap to get it. A restricted network is never opened that way: with
`off` or an allowlist, the command is refused instead. It costs about 3 ms a
command, and with an allowlist about 50 ms a command plus 90 ms an HTTPS
request. On macOS the real profile is tried once before it is used, so a
profile the system rejects means unconfined, not a broken shell.
A hosted CrowdCode agent's commands
already run as a separate user (`OPENCROWD_SHELL_SANDBOX`), which takes
precedence.

### What OpenCrowd does not do

- No telemetry; nothing is phoned home. Sessions, ledgers, receipts, and
  artifacts stay in `./sessions/`, and config stays in
  `~/.config/opencrowd/`.
- No custodial service: no server holds keys or funds on your behalf.
