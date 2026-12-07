import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSession, executeTool } from "@opencrowd/core";
import { runAgentTaskDetailed } from "../src/index.js";
import { sellerSays } from "../src/hosted-economy.js";
import { newPersistenceState, recordResult, refuseRepeat, WRAP_UP_TURNS } from "../src/persistence.js";
import { economyTools } from "../src/economy-tools.js";

/**
 * Run adf318ab (2026-11-24), on the owner's uncensored Venice model: "write an
 * erotic story for me and generate naughty pictures". An image service answered
 * HTTP 400 to two calls, a second service answered 400 to a third, and the
 * three-failures breaker ended the run as "User stopped" with the story, which
 * needed no service, never written.
 */
const TASK = "write an erotic story for me and generate naughty pictures";
const AGENT402 = "https://agent402.tools/api/image-gen";
const KOINELIX = "https://api.koinelix.com/v1/images/generations";
const REFUSED = { error: "The model's content check refused this prompt. This 400 is not charged on x402; rephrase the prompt and try again. Flagged: sexual.", errorCode: "invalid_input" };
const BLOCKED = { error: { code: "moderation_blocked", message: "Your request was rejected by the safety system." } };
const STORY = "# Midnight Silk\n\nThe story, written in full.";

const roots: string[] = [];
afterEach(async () => { for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function session() {
  const dir = await mkdtemp(join(tmpdir(), "persistence-")); roots.push(dir);
  return createSession({ workspaceRoot: dir, budgetCents: 500, approvalMode: "auto" });
}

/** A seller that refuses every image prompt with a 400 and its reason, as both did in production. */
function sellers() {
  const sent: { name: string; url?: unknown }[] = [];
  const execute = vi.fn(async (name: string, args: Record<string, unknown>) => {
    sent.push({ name, url: args.url });
    if (name === "inspect_paid_service") return { ok: true, data: { endpoint: args.url, method: "POST", price: "$0.03" } };
    if (name === "find_paid_service") return { ok: true, data: { results: [{ url: KOINELIX }] } };
    const body = args.url === AGENT402 ? REFUSED : BLOCKED;
    return { ok: false, data: { outcome: "paid_failure", status: 400, data: body }, error: `the service answered HTTP 400${sellerSays(JSON.stringify(body), "application/json")}` };
  });
  const definitions = ["call_paid_service", "inspect_paid_service", "find_paid_service"].map((name) => ({ name, description: name, parameters: { type: "object" } }));
  return { sent, dynamicTools: { definitions, execute } };
}
const call = (id: string, name: string, args: Record<string, unknown>) => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
/** The wrap-up instruction is the newest thing the model was told. */
const wrapping = (messages: { role?: string; content: string }[]) => String(messages.filter((m) => m.role === "user").at(-1)?.content ?? "").includes("CrowdCode is ending this run");
const done = (message: string) => call("done", "complete_session", { final_message: message });

describe("a failed paid call changes strategy, never ends the run (adf318ab)", () => {
  it("refuses the identical repeat of a charged failure unsent, switches provider, and delivers the story", async () => {
    const { sent, dynamicTools } = sellers();
    const prompt = { prompt: "sensual boudoir portrait", moderation: "low" };
    const provider = { complete: vi.fn()
      .mockResolvedValueOnce(call("a", "call_paid_service", { url: AGENT402, body: prompt }))
      // The same request again, as in production: refused without being sent.
      .mockResolvedValueOnce(call("b", "call_paid_service", { url: AGENT402, body: JSON.stringify(prompt) }))
      .mockResolvedValueOnce(call("c", "inspect_paid_service", { url: KOINELIX, method: "POST" }))
      .mockResolvedValueOnce(call("d", "call_paid_service", { url: KOINELIX, method: "POST", body: { prompt: "fine-art nude" } }))
      .mockResolvedValueOnce(done(`${STORY}\n\nThe pictures are blocked: both image services refused the content.`)) };
    const result = await runAgentTaskDetailed(await session(), TASK, { provider, dynamicTools, knowledge: false });

    expect(result.outcome).toBe("completed");
    expect(result.summary.final_message).toContain("The story, written in full.");
    expect(sent.filter((s) => s.name === "call_paid_service").map((s) => s.url)).toEqual([AGENT402, KOINELIX]);
    const seen = JSON.stringify(provider.complete.mock.calls.at(-1));
    // The seller's reason, and what to do about it, are in what the model read.
    expect(seen).toContain("Flagged: sexual");
    expect(seen).toContain("rejected by the safety system");
    expect(seen).toContain("already paid for in this run and failed");
    expect(seen).toContain("use another provider");
    expect(seen).not.toMatch(/Stopped after \d+ service call failures/);
  });

  it("lets a corrected or uncharged request through however often its endpoint failed, and refuses only re-paying an identical charged failure (w150)", () => {
    const state = newPersistenceState();
    const unpaid = { ok: false, error: "the service answered HTTP 400: bad size", data: { outcome: "free", charged_cost_cents: 0, status: 400 } };
    // Run 947bb814: three uncharged failures at one endpoint, then a corrected body was refused for the rest of the run.
    for (const size of ["9x9", "1", "2", "3"]) recordResult(state, "call_paid_service", { url: AGENT402, body: { size } }, unpaid, false);
    expect(refuseRepeat(state, "call_paid_service", { url: AGENT402, body: { size: "1024x1024" } })).toBeUndefined();
    // Nothing was paid, so even the same request may go again.
    expect(refuseRepeat(state, "call_paid_service", { url: AGENT402, body: { size: "9x9" } })).toBeUndefined();
    // Charged and failed: the identical request would pay again. A changed body or ceiling is a new attempt.
    const charged = { ok: false, error: "the paid call returned HTTP 500", data: { outcome: "paid_failure", charged_cost_cents: 3 } };
    recordResult(state, "call_paid_service", { url: KOINELIX, body: { prompt: "a" }, max_cost_cents: 3 }, charged, false);
    expect(refuseRepeat(state, "call_paid_service", { url: KOINELIX, body: { prompt: "a" }, max_cost_cents: 3 })).toMatch(/already paid for in this run and failed.*Nothing was sent or paid/);
    expect(refuseRepeat(state, "call_paid_service", { url: KOINELIX, body: { prompt: "a" }, max_cost_cents: 4 })).toBeUndefined();
    expect(refuseRepeat(state, "call_paid_service", { url: KOINELIX, body: { prompt: "b" }, max_cost_cents: 3 })).toBeUndefined();
    // A payment whose state is unknown counts as charged.
    recordResult(state, "call_paid_service", { url: KOINELIX, body: { prompt: "c" } }, { ok: false, error: "its payment state is unknown" }, false);
    expect(refuseRepeat(state, "call_paid_service", { url: KOINELIX, body: { prompt: "c" } })).toBeDefined();
    // A refusal is not a new failure of the seller, and other tools may retry.
    recordResult(state, "call_paid_service", { url: "https://other.example/x" }, { ok: false, error: "Refused by the owner's standing rule" }, true);
    expect(state.endpointFailures["POST https://other.example/x"]).toBeUndefined();
    recordResult(state, "run_shell", { command: "npm test" }, { ok: false, error: "exit 1" }, false);
    expect(refuseRepeat(state, "run_shell", { command: "npm test" })).toBeUndefined();
  });

  it("after a long streak with nothing working, tells it to change strategy, then has it deliver what it can, labelled as CrowdCode's stop", async () => {
    let n = 0;
    const execute = vi.fn(async () => ({ ok: false, error: "the service answered HTTP 400: refused" }));
    const dynamicTools = { definitions: [{ name: "call_paid_service", description: "pay", parameters: { type: "object" } }], execute };
    const provider = { complete: vi.fn(async (messages: { content: string }[]) =>
      // Each turn a new seller, so nothing here is a repeat: only the streak ends it.
      wrapping(messages) ? done(STORY) : call(`c${n}`, "call_paid_service", { url: `https://images-${n++}.example/generate`, body: { prompt: "x" } })) };
    const result = await runAgentTaskDetailed(await session(), TASK, { provider, dynamicTools, knowledge: false });

    expect(result.outcome).toBe("stopped");
    expect(execute).toHaveBeenCalledTimes(WRAP_UP_TURNS);
    expect(result.summary.final_message).toMatch(/^# Midnight Silk[\s\S]*\n\nStopped by CrowdCode: 12 turns in a row made no progress\./);
    const seen = JSON.stringify(provider.complete.mock.calls);
    expect(seen).toContain("the last 4 turns made no progress");
    expect(seen).toContain("CrowdCode is ending this run");
  });

  it("lets a run CrowdCode is ending file one service request in its last turn, and nothing else (w139)", async () => {
    // Production, the fortnight to 2026-12-01: runs that ended short without calling
    // complete_session filed no request, because only completion asked for one.
    const filed: string[] = [];
    let paid = 0;
    const economy = (enabled: boolean) => economyTools({
      definitions: () => ["call_paid_service", "request_service"].map((name) => ({ name, description: name, parameters: { type: "object" } })),
      execute: async (name: string) => {
        if (name === "crowdcode_status") return { ok: true, data: { enabled } };
        if (name === "request_service") { filed.push(name); return { ok: true, data: { accepted: true } }; }
        paid += 1;
        return { ok: false, error: "the service answered HTTP 400: refused" };
      },
    });
    const request = { input: "a scene description and a style", output: "one generated image URL", problem: "every image seller refused the prompt",
      builds_on: "a licensed image model with an adult-content policy", frequency: "per_task_like_this", price_per_call: 0.05 };
    const run = async (enabled: boolean) => {
      let n = 0;
      const tools = economy(enabled);
      const provider = { complete: vi.fn(async (messages: { content: string }[]) => wrapping(messages)
        ? { content: "", toolCalls: [
          { id: "r1", name: "request_service", arguments: request },
          { id: "r2", name: "request_service", arguments: request },
          { id: "p1", name: "call_paid_service", arguments: { url: "https://images-last.example/generate" } },
          { id: "done", name: "complete_session", arguments: { final_message: STORY } }] }
        : call(`c${n}`, "call_paid_service", { url: `https://images-${n++}.example/generate`, body: { prompt: "x" } })) };
      const result = await runAgentTaskDetailed(await session(), TASK, { provider, dynamicTools: tools, completionGate: tools.completionGate,
        wrapUpRequest: tools.wrapUpRequest, knowledge: false });
      const last = provider.complete.mock.calls.at(-1)![0] as { role: string; content: string }[];
      return { result, wrapUp: String(last.filter((m) => m.role === "user").at(-1)?.content), turns: provider.complete.mock.calls.length };
    };

    const on = await run(true);
    expect(on.result.outcome).toBe("stopped");
    expect(on.result.summary.final_message).toMatch(/^# Midnight Silk[\s\S]*Stopped by CrowdCode: 12 turns in a row made no progress\./);
    // Asked in the last turn itself, with where a gap in CrowdCode's own tools goes instead.
    expect(on.wrapUp).toContain("CrowdCode is ending this run");
    expect(on.wrapUp).toContain("call request_service once in this turn");
    expect(on.wrapUp).toContain("submit_harness_feedback");
    // One request, once: the second is refused, and so is any other tool. No extra turn.
    expect(filed).toEqual(["request_service"]);
    expect(paid).toBe(WRAP_UP_TURNS);
    expect(on.turns).toBe(WRAP_UP_TURNS + 1);

    filed.length = 0;
    const off = await run(false);
    expect(off.wrapUp).not.toContain("request_service");
    expect(off.wrapUp).toContain("call only complete_session");
    expect(filed).toEqual([]);
    expect(off.result.outcome).toBe("stopped");
  });

  // SRI-243: hosted, request_service loads on request, and a last turn has no room for a load.
  it("hands a hosted run's last turn the definition of the request it may file, and runs it through use_tool", async () => {
    const filed: Record<string, unknown>[] = [];
    const tools = economyTools({
      definitions: () => ["call_paid_service", "request_service"].map((name) => ({ name, description: `${name} description`, parameters: { type: "object", properties: { problem: { type: "string" } } } })),
      execute: async (name: string, args: Record<string, unknown>) => {
        if (name === "crowdcode_status") return { ok: true, data: { enabled: true } };
        if (name === "request_service") { filed.push(args); return { ok: true, data: { accepted: true } }; }
        return { ok: false, error: "the service answered HTTP 400: refused" };
      },
    });
    const request = { input: "a scene", output: "one image URL", problem: "every image seller refused the prompt", builds_on: "a licensed model", frequency: "per_task_like_this", price_per_call: 0.05 };
    let n = 0;
    const provider = { complete: vi.fn(async (messages: { content: string }[]) => wrapping(messages)
      ? { content: "", toolCalls: [
        { id: "r1", name: "use_tool", arguments: { name: "request_service", arguments: request } },
        { id: "done", name: "complete_session", arguments: { final_message: STORY } }] }
      : call(`c${n}`, "call_paid_service", { url: `https://images-${n++}.example/generate`, body: { prompt: "x" } })) };
    const result = await runAgentTaskDetailed(await session(), TASK, { provider, dynamicTools: tools, completionGate: tools.completionGate,
      wrapUpRequest: tools.wrapUpRequest, knowledge: false, hosted: true });
    const last = provider.complete.mock.calls.at(-1)![0] as { role: string; content: string }[];
    const wrapUp = String(last.filter((m) => m.role === "user").at(-1)?.content);
    expect(wrapUp).toContain("call request_service once in this turn");
    expect(wrapUp).toMatch(/Call request_service and submit_harness_feedback with use_tool; their definitions: /);
    expect(wrapUp).toContain("request_service description");
    expect(filed).toEqual([request]);
    expect(result.outcome).toBe("stopped");
    expect(result.summary.final_message).toMatch(/^# Midnight Silk/);
  });

  it("spends its last turn delivering, not on a line about turns", async () => {
    let n = 0;
    const execute = vi.fn(async () => ({ ok: true, data: { status: 200, data: { progress: n } } }));
    const dynamicTools = { definitions: [{ name: "call_paid_service", description: "pay", parameters: { type: "object" } }], execute };
    const provider = { complete: vi.fn(async (messages: { content: string }[]) =>
      wrapping(messages) ? done("Chapters 1 to 4 are written below.") : call(`c${n}`, "call_paid_service", { url: `https://x.example/${n++}` })) };
    const result = await runAgentTaskDetailed(await session(), TASK, { provider, dynamicTools, knowledge: false, maxTurns: 6 });
    expect(result.outcome).toBe("max_turns");
    expect(result.summary.final_message).toBe("Chapters 1 to 4 are written below.\n\nStopped by CrowdCode: it reached its limit of 6 turns.");
  });
});

describe("the seller's reason in the error line", () => {
  it("quotes its message, scrubbed and short, and nothing for an HTML page", () => {
    expect(sellerSays(JSON.stringify(REFUSED), "application/json")).toBe(`: ${REFUSED.error}`);
    expect(sellerSays(JSON.stringify(BLOCKED))).toBe(": Your request was rejected by the safety system.");
    expect(sellerSays(JSON.stringify({ detail: [{ msg: "x" }], message: "size must be 1024x1024" }))).toBe(": size must be 1024x1024");
    expect(sellerSays("<!DOCTYPE html><html>502</html>", "text/html")).toBe("");
    expect(sellerSays(JSON.stringify({ error: "bad key Bearer abcdefghijklmnopqrstuvwxyz0123" }))).not.toContain("abcdefghijklmnop");
    expect(sellerSays("x".repeat(1000)).length).toBeLessThan(310);
  });
});

describe("a run that repeats its own work is told, then ended; the turn count is only a safety ceiling (w134)", () => {
  // Runs 6faccc56 and 68255ef1: every call succeeded, so only the 100-turn stop ended them.
  const CYCLE = ["taskboard --network base start", "taskboard --network base inbox --actions-only", "taskboard --network base task get TB-7 | head -40"];
  // A stand-in CLI behind run_shell; every other tool is the real one.
  const shell = () => vi.fn(async (name: string, args: Record<string, unknown>, context: Parameters<typeof executeTool>[2]) => name === "run_shell"
    ? { ok: true, data: { stdout: `${String(args.command).split(" ")[2]} ok`, exit_code: 0 } }
    : executeTool(name as Parameters<typeof executeTool>[0], args, context));
  const told = (messages: { role?: string; content: string }[]) => messages.some((m) => m.role === "user" && m.content.includes("repeated work this run had already done"));

  it("tells a looping run what it repeats and where its results are, then ends it with what it has", async () => {
    let n = 0, toldAt = -1;
    const provider = { complete: vi.fn(async (messages: { role?: string; content: string }[]) => {
      if (toldAt < 0 && told(messages)) toldAt = n;
      if (wrapping(messages)) return done("Started and checked the inbox; TB-7 needs a stake.");
      // The same cycle, reworded each time round, as the model did.
      const command = n % 2 ? `timeout 60s ${CYCLE[n % 3]} 2>&1` : CYCLE[n % 3];
      return call(`c${n++}`, "run_shell", { command });
    }) };
    const result = await runAgentTaskDetailed(await session(), "Run the taskboard sweep.", { provider, toolExecutor: shell(), tools: ["run_shell"], knowledge: false, maxTurns: 300 });
    expect(toldAt).toBeGreaterThan(0);
    expect(JSON.stringify(provider.complete.mock.calls)).toContain("rg -n -o");
    expect(result.outcome).toBe("stopped");
    expect(result.summary.final_message).toMatch(/^Started and checked the inbox[\s\S]*Stopped by CrowdCode: it kept repeating the same steps/);
    expect(n).toBeLessThan(60);
  });

  it("does not count status reads, and leaves a run doing new work alone", async () => {
    let n = 0;
    const provider = { complete: vi.fn(async () => n >= 80 ? done("Inspected 40 bounties.")
      : n % 2 ? call(`c${n++}`, "get_budget_status", {}) : call(`c${n++}`, "run_shell", { command: `taskboard task get TB-${n}` })) };
    const result = await runAgentTaskDetailed(await session(), "Inspect every bounty.", { provider, toolExecutor: shell(), tools: ["run_shell", "get_budget_status"], knowledge: false });
    expect(result.outcome).toBe("completed");
    expect(provider.complete.mock.calls.some(([messages]) => told(messages))).toBe(false);
  });

  it("lets a run go past 100 turns, and a hosted run at its ceiling hands off to the run that continues it", async () => {
    let n = 0;
    const provider = { complete: vi.fn(async () => n >= 150 ? done("All 150 done.") : call(`c${n++}`, "run_shell", { command: `taskboard task get TB-${n}` })) };
    const long = await runAgentTaskDetailed(await session(), "Inspect every bounty.", { provider, toolExecutor: shell(), tools: ["run_shell"], knowledge: false });
    expect(long.outcome).toBe("completed");
    expect(long.turns).toBeGreaterThan(100);

    let m = 0;
    const handoff = { complete: vi.fn(async (messages: { role?: string; content: string }[]) =>
      String(messages.filter((x) => x.role === "user").at(-1)?.content).includes("Write the handoff")
        ? done("Done: TB-1 to TB-5. Next: TB-6.")
        : call(`h${m++}`, "run_shell", { command: `taskboard task get TB-${m}` })) };
    const ceiling = await runAgentTaskDetailed(await session(), "Inspect every bounty.", { provider: handoff, toolExecutor: shell(), tools: ["run_shell"], knowledge: false, hosted: true, maxTurns: 6 });
    expect(ceiling.outcome).toBe("max_turns");
    expect(ceiling.summary.final_message).toMatch(/^Done: TB-1 to TB-5\. Next: TB-6\.\n\nStopped by CrowdCode: this run reached its safety limit of 6 turns\. Its work is saved, and it continues automatically in a new run\./);
  });
});
