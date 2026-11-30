- **Paid services work on Linux again, and the CLI exits when it is done.**
  opencrowd pinned `crowdcode-mcp@0.9.1`, whose install fails on Linux x64
  (onnxruntime-node's CUDA download 404s). The CrowdCode vendor never started,
  which took AgentCash down with it: every paid call was unavailable, a task
  answered "paid external-service access is unavailable", `doctor` failed both
  vendors, and the AgentCash process left running kept `doctor`, headless runs
  and `/quit` from exiting.
  - The default CrowdCode vendor is `crowdcode-mcp@0.13.11`, which also exits
    when opencrowd closes it instead of running on as an orphan. A config that
    still holds the shipped `0.9.1` pin follows the new default; custom pins
    are kept.
  - When one vendor cannot start, the other is closed and the error names the
    one that failed and its command.
  - A missing global `agentcash` no longer prints `which: no agentcash in …`
    into the TUI.
  - `doctor` requires Node.js 22, as the package does.
  - Closing a vendor lets go of its pipes, so a vendor that outlives `npx`
    (npm's `sh -c` on Debian and Ubuntu does not pass the signal on) cannot
    keep the CLI alive.
  - CI and `smoke:pack` run `npm run smoke:vendors`: `doctor` on a clean HOME
    must start both pinned vendors from npm, exit, and leave no vendor
    process running.
