import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSession, executeTool } from "@opencrowd/core";
import { atomicUsdc, stripReasoning, type Command, type Event, type FinancialState } from "@opencrowd/protocol";
import { appendPurchase, type EconomyGateway } from "@opencrowd/economy";
import { economyTools } from "../src/economy-tools.js";
import type { CompletionSignals } from "../src/index.js";
import { isNonAnswer, runAgentTaskDetailed, type LlmMessage, type LlmProvider, type LlmResponse, type ToolExecutor } from "../src/index.js";
import { MachineWorker, RuntimePause } from "../src/worker.js";
import { heldStopNudge } from "../src/unresolved-holds.js";
import { modelLabel } from "../src/model-fallback.js";

/**
 * A finished answer has to reach the owner. These are the four ways the
 * SRI-60 reliability sweep found production losing or garbling one on the
 * very turn that had succeeded.
 */

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
async function tempRoot() { const dir = await mkdtemp(join(tmpdir(), "answers-")); roots.push(dir); return dir; }
async function session() { return createSession({ workspaceRoot: await tempRoot(), budgetCents: 1000, approvalMode: "auto", shellEnabled: true }); }
const runId = randomUUID();
const financial = (): FinancialState => ({
  status: "available", run_id: runId, currency: "USDC", observed_at: new Date().toISOString(),
  wallet: { balance_status: "available", balance_usdc: atomicUsdc(1_010_000n), reserved_usdc: "0.000000", available_usdc: atomicUsdc(1_010_000n) },
  current_run: { inference_spent_usdc: "0.005698", service_spent_usdc: "0.000000", total_spent_usdc: "0.005698",
    reserved_usdc: "0.000000", budget_limit_usdc: "1.000000", remaining_budget_usdc: "0.994302",
    per_call_approval_threshold_usdc: "0.100000", approval_mode: "auto" } });
const answer = "The SHA-256 of `hello` begins 2cf24dba5fb0.";
const complete = (text: string, content = ""): LlmResponse => ({ content, toolCalls: [{ id: `done-${text.length}`, name: "complete_session", arguments: { final_message: text } }] });
/**
 * The CrowdCode completion gate, as hosted runs have it, on a run whose gate
 * asks for a housekeeping turn: since SRI-245 only one that ended short of its
 * task is asked (SHORT_RUN_NUDGE), so the gate is shown the answer as such.
 */
function reflection(extra: Partial<EconomyGateway> = {}) {
  const tools = economyTools({
    definitions: () => [{ name: "request_service", description: "Request a missing service", parameters: { type: "object" } }],
    execute: async () => ({ ok: true, data: { enabled: true } }),
    ...extra,
  });
  return { ...tools, completionGate: (nudged?: boolean, run?: CompletionSignals) =>
    tools.completionGate(nudged, run ? { ...run, paidCalls: Math.max(run.paidCalls, 1), finalMessage: ENDED_SHORT } : run) };
}
const ENDED_SHORT = "I could not finish all of it.";

describe("SRI-65: the financial snapshot is not the owner's turn", () => {
  /**
   * A model that, like gpt-5.6-luna, gpt-4.1-nano and glm-5.3-flash did in
   * production, answers whatever user-role text it read last.
   */
  const suggestible: LlmProvider = { complete: async messages => {
    const last = messages.at(-1)!;
    if (last.role === "tool") return complete(answer);
    if (last.content.startsWith("Money: "))
      return complete("Snapshot received and noted as authoritative. No additional action taken.");
    return { content: "", toolCalls: [{ id: "sh", name: "run_shell", arguments: { command: "printf hello | sha256sum" } }] };
  } };

  it("answers the owner after a tool call, not the snapshot", async () => {
    const requests: LlmMessage[][] = [];
    const result = await runAgentTaskDetailed(await session(), "Use the shell to compute the SHA-256 of 'hello'.", {
      hosted: true, runId, knowledge: false, financialState: async () => financial(),
      toolExecutor: shell(async () => ({ ok: true, data: { stdout: "2cf24dba5fb0a30e  -\n", exit_code: 0 } })),
      provider: { complete: async (messages, context) => { requests.push(structuredClone(messages)); return suggestible.complete(messages, context); } },
    });
    expect(result.outcome).toBe("completed");
    expect(result.summary.final_message).toBe(answer);
    expect(String(result.summary.final_message)).not.toMatch(/financial snapshot|snapshot received|hosted financial/i);
    // The owner's words are the last thing in every request that has them.
    expect(requests[0].at(-1)!.content.endsWith("Use the shell to compute the SHA-256 of 'hello'.")).toBe(true);
    expect(requests[1].at(-1)!.role).toBe("tool");
  });

  it("keeps the note off a tool result and on the latest user message after a steering message", async () => {
    const requests: LlmMessage[][] = [];
    let turn = 0;
    const result = await runAgentTaskDetailed(await session(), "Start", {
      hosted: true, runId, knowledge: false, financialState: async () => financial(),
      inbox: { pending: async () => turn === 1 ? [{ id: "m", prompt: "Also say hi." }] : [], delivered: async () => { turn = 2; } },
      provider: { complete: async messages => {
        requests.push(structuredClone(messages)); turn += 1;
        return turn === 1 ? { content: "", toolCalls: [{ id: "b", name: "get_budget_status", arguments: {} }] } : complete("Hi.");
      } },
    });
    expect(result.summary.final_message).toBe("Hi.");
    const last = requests[1].at(-1)!;
    expect(last).toMatchObject({ role: "user" });
    expect(last.content).toMatch(/^\[Automatic note from CrowdCode[\s\S]*\]\n\nAlso say hi\.$/);
    // The first note stays on "Start" exactly as it was sent (SRI-241); none rides on a tool result.
    expect(requests[1].slice(0, requests[0].length)).toEqual(requests[0]);
    expect(requests[1].filter(m => m.role !== "user" && m.content.startsWith("[Automatic note"))).toHaveLength(0);
  });
});

describe("SRI-62: housekeeping that fails does not throw the answer away", () => {
  it.each([
    ["a lost gateway reply", () => new RuntimePause("payment_unknown", "op", "Model request interrupted; payment status needs reconciliation.")],
    ["a gateway 503", () => new Error("Hosted bridge request failed (503)")],
  ])("delivers the held answer when the housekeeping model call hits %s", async (_label, failure) => {
    const tools = reflection();
    const provider = { complete: vi.fn().mockResolvedValueOnce(complete(answer)).mockRejectedValueOnce(failure()) };
    const result = await runAgentTaskDetailed(await session(), "hash it", { provider, dynamicTools: tools, completionGate: tools.completionGate, knowledge: false });
    expect(result.outcome).toBe("completed");
    expect(result.summary.final_message).toBe(answer);
    expect(String(result.summary.housekeeping_error)).toContain("housekeeping model call failed");
    expect(provider.complete).toHaveBeenCalledTimes(2);
  });

  it("delivers the held answer when a housekeeping tool throws", async () => {
    const tools = reflection({ execute: async (name: string) => {
      if (name === "request_service") throw new RuntimePause("waiting_for_approval", "op", "Spending approval required.");
      return { ok: true, data: { enabled: true } };
    } });
    const provider = { complete: vi.fn().mockResolvedValueOnce(complete(answer))
      .mockResolvedValueOnce({ content: "", toolCalls: [{ id: "r", name: "request_service", arguments: { input: "x" } }] }) };
    const result = await runAgentTaskDetailed(await session(), "hash it", { provider, dynamicTools: tools, completionGate: tools.completionGate, knowledge: false });
    expect(result).toMatchObject({ outcome: "completed", summary: { final_message: answer } });
  });

  it("still fails a run whose model call fails before any answer exists", async () => {
    const provider = { complete: vi.fn().mockRejectedValue(new Error("Hosted bridge request failed (503)")) };
    await expect(runAgentTaskDetailed(await session(), "hash it", { provider })).rejects.toThrow("503");
  });

  it("still stops a run the gate blocks twice before any answer exists", async () => {
    const provider = { complete: vi.fn().mockResolvedValue({ content: " ", toolCalls: [] }) };
    const result = await runAgentTaskDetailed(await session(), "hash it", { provider, completionGate: async () => "a review is owed" });
    expect(result.outcome).toBe("stopped");
  });

  it("still honours a cancellation during housekeeping", async () => {
    const controller = new AbortController();
    const tools = reflection();
    const provider = { complete: vi.fn().mockResolvedValueOnce(complete(answer))
      .mockImplementationOnce(async () => { controller.abort(); throw new Error("aborted"); }) };
    await expect(runAgentTaskDetailed(await session(), "hash it", { provider, signal: controller.signal, completionGate: tools.completionGate }))
      .rejects.toThrow();
  });

  it("finishes the hosted run completed, with the answer, when the housekeeping call pauses", async () => {
    // An answer that says it fell short earns the one housekeeping turn left (SHORT_RUN_NUDGE).
    const short = `I could not check it twice. ${answer}`;
    const { events } = await hostedRun([
      async () => ({ content: "", toolCalls: [{ id: "bad", name: "complete_session", arguments: { final_message: 42 } }] }),
      async () => complete(short),
      async (_m, context) => { throw new RuntimePause("payment_unknown", context!.operationId!, "Model request interrupted; payment status needs reconciliation."); },
    ]);
    const finished = events.filter(e => e.type === "run.finished").at(-1)!;
    expect(finished.payload).toMatchObject({ outcome: "completed", summary: short });
    // The failed call is still on the record for whoever investigates it.
    expect(events.some(e => e.type === "model.finished" && e.payload.status === "blocked")).toBe(true);
  });
});

describe("SRI-245: the reflection is not the owner's turn", () => {
  it("ends a hosted run that earned a reflection on its answer, and reports the reflection for CrowdCode to run", async () => {
    let calls = 0;
    // A failed tool earns the reflection (C6). It used to cost one more model call, billed to the owner.
    const { events } = await hostedRun([
      async () => { calls += 1; return { content: "", toolCalls: [{ id: "bad", name: "complete_session", arguments: { final_message: 42 } }] }; },
      async () => { calls += 1; return complete(answer); },
      async () => { calls += 1; return complete("Reflection: nothing worth requesting."); },
    ]);
    expect(calls).toBe(2);
    const finished = events.filter(e => e.type === "run.finished").at(-1)!;
    expect(finished.payload).toMatchObject({ outcome: "completed", summary: answer, reflection: { trigger: "a tool failed" } });
    expect(events.filter(e => e.type === "model.started")).toHaveLength(2);
  });

  it("reports no reflection for a run that did not earn one", async () => {
    const { events } = await hostedRun([async () => complete(answer)]);
    const finished = events.filter(e => e.type === "run.finished").at(-1)!;
    expect(finished.payload).toMatchObject({ outcome: "completed", summary: answer });
    expect(finished.payload.reflection).toBeUndefined();
  });
});

describe("SRI-66: owners read the answer, not our bookkeeping", () => {
  it("does not show the housekeeping turn's words as part of the reply", async () => {
    const { events } = await hostedRun([
      async () => complete(answer, "Computing done."),
      async () => complete("Acknowledged.", "</think>\n\nEverything worked well and cheaply with local text scanning at $0 cost — no paid service would have improved the outcome."),
    ]);
    const said = events.filter(e => e.type === "assistant.message").map(e => e.payload.content);
    expect(said).toEqual(["Computing done."]);
    expect(events.filter(e => e.type === "run.finished").at(-1)!.payload).toMatchObject({ outcome: "completed", summary: answer });
  });

  it("strips a model's leftover reasoning from what the owner reads", async () => {
    const { events } = await hostedRun([
      async () => ({ content: "Let me think about the hash.</think>\n\nIt is 2cf24dba5fb0.", toolCalls: [] }),
    ], { gate: false });
    expect(events.filter(e => e.type === "assistant.message").map(e => e.payload.content)).toEqual(["It is 2cf24dba5fb0."]);
    expect(events.filter(e => e.type === "run.finished").at(-1)!.payload.summary).toBe("It is 2cf24dba5fb0.");
  });

  it.each([
    ["<think>plan</think>\n\nAnswer.", "Answer."],
    ["reasoning\n</think>\nAnswer.", "Answer."],
    ["</think>", ""],
    ["Answer only.", "Answer only."],
    ["Explain what <think> and </think> tags do.", "Explain what <think> and </think> tags do."],
  ])("stripReasoning(%j) is %j", (input, expected) => {
    expect(stripReasoning(input)).toBe(expected);
  });
});

describe("SRI-63: a malformed tool call is a tool error, not a failed run", () => {
  it("tells the model its arguments were not JSON and lets it call again", async () => {
    const requests: LlmMessage[][] = [];
    const provider = { complete: vi.fn(async (messages: LlmMessage[]) => {
      requests.push(structuredClone(messages));
      if (requests.length === 1) return { content: "", toolCalls: [{ id: "bad", name: "run_shell", arguments: {}, invalidArguments: '{"command": "echo }' }] };
      if (requests.length === 2) return { content: "", toolCalls: [{ id: "ok", name: "run_shell", arguments: { command: "echo hi" } }] };
      return complete("hi");
    }) };
    const executed: unknown[] = [];
    const result = await runAgentTaskDetailed(await session(), "say hi", { provider, toolExecutor: shell(async args => { executed.push(args); return { ok: true, data: { stdout: "hi" } }; }) });
    expect(result).toMatchObject({ outcome: "completed", summary: { final_message: "hi" } });
    expect(executed).toEqual([{ command: "echo hi" }]);
    const error = JSON.parse(requests[1].at(-1)!.content).result.error;
    expect(error).toContain("not a valid JSON object");
    // The raw text is for the error; the history a provider is sent keeps the call's shape.
    expect(requests[1].find(m => m.role === "assistant")!.toolCalls![0]).not.toHaveProperty("invalidArguments");
  });

  it("finishes with the reply's own text when complete_session's arguments are broken", async () => {
    const provider = { complete: vi.fn().mockResolvedValueOnce({ content: "A stock represents an ownership share in a company.",
      toolCalls: [{ id: "c", name: "complete_session", arguments: {}, invalidArguments: '{"final_message": "}"Acknowledged.' }] }) };
    const result = await runAgentTaskDetailed(await session(), "What is a stock?", { provider });
    expect(result).toMatchObject({ outcome: "completed", summary: { final_message: "A stock represents an ownership share in a company." } });
  });

  it("finishes with the held answer when the housekeeping complete_session is broken (venice/qwen-3-7-plus)", async () => {
    const tools = reflection();
    const provider = { complete: vi.fn().mockResolvedValueOnce({ content: "A stock represents an ownership share in a company.", toolCalls: [] })
      .mockResolvedValueOnce({ content: "", finishReason: "tool_calls",
        toolCalls: [{ id: "c", name: "complete_session", arguments: {}, invalidArguments: '{"final_message": "}"Acknowledged.' }] }) };
    const result = await runAgentTaskDetailed(await session(), "What is a stock?", { provider, dynamicTools: tools, completionGate: tools.completionGate, knowledge: false });
    expect(result).toMatchObject({ outcome: "completed", summary: { final_message: "A stock represents an ownership share in a company." } });
    expect(provider.complete).toHaveBeenCalledTimes(2);
  });
});

describe("SRI-79: a placeholder or an acknowledgement is not the answer", () => {
  const search = { id: "s", name: "call_paid_service", arguments: { url: "https://api.exa.ai/search", method: "POST", body: { query: "US stablecoin regulation" } } };
  const sourced = "The two biggest developments were the GENIUS Act (https://www.congress.gov/bill/119th-congress/senate-bill/1582) and the OCC's interpretive letter 1183 (https://www.occ.gov/news-issuances/news-releases/2025/nr-occ-2025-16.html).";
  /** Hosted economy tools: a paid search that returns sources, an optional review, and the reflection gate. */
  function economy() {
    return reflection({
      definitions: () => ["request_service", "call_paid_service", "review_paid_service"].map(name => ({ name, description: name, parameters: { type: "object" } })),
      execute: async (name: string) => {
        if (name === "call_paid_service") return { ok: true, data: { status: 200, body: { results: [{ url: "https://www.congress.gov/bill/119th-congress/senate-bill/1582" }] } } };
        return { ok: true, data: { enabled: true } };
      },
    });
  }

  it("does not lock in a placeholder when the reflection gate blocks (run 0a28c67b)", async () => {
    const tools = economy();
    const requests: LlmMessage[][] = [];
    const replies: LlmResponse[] = [
      { content: "", toolCalls: [search] },
      { content: "", toolCalls: [{ id: "rv", name: "review_paid_service", arguments: { rating: 5 } }] },
      complete("I’m preparing the current, source-cited answer now."),
      complete(sourced),
    ];
    const provider = { complete: vi.fn(async (messages: LlmMessage[]) => { requests.push(structuredClone(messages)); return replies[requests.length - 1]; }) };
    const result = await runAgentTaskDetailed(await session(), "What were the two biggest developments in US stablecoin regulation in the last 12 months? Use a paid web search and cite source URLs.",
      { provider, dynamicTools: tools, completionGate: tools.completionGate, knowledge: false });
    expect(result.outcome).toBe("completed");
    expect(result.summary.final_message).toBe(sourced);
    const nudge = requests[3].at(-1)!.content;
    expect(nudge).toContain("is not an answer");
    expect(nudge).not.toContain("nothing you write now can replace it");
  });

  it("asks once for the answer when the model ends with a bare acknowledgement (run 4a309106)", async () => {
    const url = "https://crowdcode.app/x402/services/sweep2-wordcount";
    const requests: LlmMessage[][] = [];
    const replies: LlmResponse[] = [
      { content: "", toolCalls: [{ id: "sh", name: "run_shell", arguments: { command: "deploy" } }] },
      complete("Acknowledged."),
      complete(`Deployed sweep2-wordcount at ${url}. The self-test call failed in transport.`),
    ];
    const provider = { complete: vi.fn(async (messages: LlmMessage[]) => { requests.push(structuredClone(messages)); return replies[requests.length - 1]; }) };
    const result = await runAgentTaskDetailed(await session(), "Deploy a paid service with slug sweep2-wordcount. Test it once and give me its URL.",
      { provider, toolExecutor: shell(async () => ({ ok: true, data: { stdout: url, exit_code: 0 } })) });
    expect(result.outcome).toBe("completed");
    expect(String(result.summary.final_message)).toContain(url);
    expect(requests[2].at(-1)!.content).toContain('("Acknowledged.") is not an answer');
  });

  it("delivers what the model says after one reminder, rather than looping", async () => {
    const provider = { complete: vi.fn()
      .mockResolvedValueOnce({ content: "", toolCalls: [{ id: "sh", name: "run_shell", arguments: { command: "true" } }] })
      .mockResolvedValue(complete("Done.")) };
    const result = await runAgentTaskDetailed(await session(), "Touch the file.", { provider, toolExecutor: shell(async () => ({ ok: true, data: { exit_code: 0 } })) });
    expect(result).toMatchObject({ outcome: "completed", summary: { final_message: "Done." } });
    expect(provider.complete).toHaveBeenCalledTimes(3);
  });

  it("leaves a short reply alone when the run did no work", async () => {
    const provider = { complete: vi.fn().mockResolvedValue(complete("OK.")) };
    const result = await runAgentTaskDetailed(await session(), "Reply with just OK.", { provider });
    expect(result).toMatchObject({ outcome: "completed", summary: { final_message: "OK." } });
    expect(provider.complete).toHaveBeenCalledTimes(1);
  });

  it("still holds a real answer, and the reflection's acknowledgement does not replace it", async () => {
    const tools = economy();
    const provider = { complete: vi.fn()
      .mockResolvedValueOnce({ content: "", toolCalls: [search] })
      .mockResolvedValueOnce(complete(sourced))
      .mockResolvedValueOnce(complete("Acknowledged.")) };
    const result = await runAgentTaskDetailed(await session(), "stablecoin news", { provider, dynamicTools: tools, completionGate: tools.completionGate, knowledge: false });
    expect(result).toMatchObject({ outcome: "completed", summary: { final_message: sourced } });
    expect(provider.complete).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["Acknowledged.", true], ["Done.", true], ["OK", true], ["Got it!", true], ["Noted.", true],
    ["I’m preparing the current, source-cited answer now.", true], ["I'll now compile the results.", true],
    ["Let me summarize what I found.", true], ["One moment while I format the answer.", true], ["I am now putting together your report.", true],
    ["Done. The service is live at https://crowdcode.app/x402/services/wc.", false],
    ["Done: deleted 3 files.", false],
    ["I'm sorry, the search service is down, so I couldn't find sources.", false],
    ["I'll need your API key to continue.", false],
    ["The answer is 42.", false],
    ["", false],
  ])("isNonAnswer(%j) is %s", (text, expected) => {
    expect(isNonAnswer(text)).toBe(expected);
  });
});

/** A fake run_shell; every other built-in tool is the real one. */
const shell = (run: (args: Record<string, unknown>) => ReturnType<ToolExecutor>): ToolExecutor =>
  async (name, args, context) => name === "run_shell" ? run(args) : executeTool(name, args, context);

type Step = (messages: LlmMessage[], context?: { operationId?: string }) => Promise<LlmResponse>;
/** One hosted run through the real worker, with the reflection gate on unless told otherwise. */
async function hostedRun(steps: Step[], options: { gate?: boolean } = {}) {
  const events: Event[] = [];
  let call = 0;
  const economy = {
    definitions: () => [{ name: "request_service", description: "Request a missing service", parameters: { type: "object" } }],
    execute: async () => ({ ok: true, data: { enabled: true } }),
  } as unknown as EconomyGateway;
  const worker = new MachineWorker({ agentHome: await tempRoot(), output: (line: string) => { events.push(JSON.parse(line)); },
    provider: () => ({ complete: async (messages, context) => steps[Math.min(call++, steps.length - 1)](messages, context) }),
    ...(options.gate === false ? {} : { economy: () => economy }) });
  await worker.initialize();
  const start: Command = { protocolVersion: 1, id: "command-1", runId: "run-1", seq: 1, emittedAt: "2026-11-02T00:00:00Z", type: "run.start",
    payload: { session: { kind: "create", sessionId: "session-1" }, prompt: "Compute the hash", modelPolicy: {}, budget: { limit: "1000000" }, approvalMode: "auto" } };
  await worker.handleLine(JSON.stringify(start));
  await worker.drain();
  return { events };
}

describe("a paid call still resolving is in the answer (SRI-96)", () => {
  it("adds the hold to the final answer whatever the model wrote, and only this run's", async () => {
    const s = await session();
    const old = { purchase_id: "p_old", session_id: s.sessionId, created_at: new Date(Date.now() - 3_600_000).toISOString(), endpoint: "https://old.example/x",
      method: "POST", quoted_cost_cents: 50, charged_cost_cents: 50, outcome: "unknown" as const };
    await appendPurchase(s, old);
    const result = await runAgentTaskDetailed(s, "Buy the Arteche post, total spend at most $1.00.", {
      hosted: true, runId, knowledge: false, financialState: async () => financial(),
      provider: { complete: async () => {
        await appendPurchase(s, { ...old, purchase_id: "p_new", created_at: new Date().toISOString(), endpoint: "https://drip.example/posts/arteche", charged_cost_cents: 100, quoted_cost_cents: 100 });
        return complete("Bought the Arteche post for $1.00, within the $1.00 limit.");
      } },
    });
    expect(result.outcome).toBe("completed");
    const text = String(result.summary.final_message);
    expect(text.startsWith("Bought the Arteche post for $1.00, within the $1.00 limit.\n\nPayment still resolving: $1.00 for https://drip.example/posts/arteche.")).toBe(true);
    expect(text).not.toContain("old.example");
  });
});

describe("stopping for money that is only held (SRI-96 follow-up)", () => {
  const held = (reserved: string): FinancialState => {
    const state = financial();
    return { ...state, wallet: { ...(state as any).wallet, reserved_usdc: reserved }, current_run: { ...(state as any).current_run, reserved_usdc: reserved } } as FinancialState;
  };
  const comedy = "Clip 1 is done. Clips 2 to 6 were sent but not collected yet. About $3.01 is on hold until roughly 09:44 UTC. About $0.51 is free; new money will wake me.";
  it("asks once, saying the held money is not spent and that CrowdCode wakes the run", () => {
    const nudge = heldStopNudge(held("3.012000"), comedy);
    expect(nudge).toContain("$3.01 of this wallet is only held");
    expect(nudge).toContain("CrowdCode wakes you once");
    expect(heldStopNudge(held("0.000000"), comedy)).toBeUndefined();
    expect(heldStopNudge(held("3.012000"), "Here is the finished one-minute cartoon: artifacts/cartoon.mp4.")).toBeUndefined();
  });
  it("holds the run's completion once, then lets it finish", async () => {
    let turn = 0;
    const requests: LlmMessage[][] = [];
    const result = await runAgentTaskDetailed(await session(), "Make a one-minute cartoon.", {
      hosted: true, runId, knowledge: false, financialState: async () => held("3.012000"),
      provider: { complete: async (messages) => { requests.push(structuredClone(messages)); turn += 1;
        return turn === 1 ? complete(comedy) : complete("Waited; the money came back and all six clips are stitched: artifacts/cartoon.mp4."); } },
    });
    expect(result.outcome).toBe("completed");
    expect(String(result.summary.final_message)).toContain("all six clips are stitched");
    expect(requests[1].at(-1)!.content).toContain("only held by payments still resolving");
    expect(turn).toBe(2);
  });
});

describe("a step another model answered is said once (SRI-166)", () => {
  it("names the models the way an owner does", () => {
    expect(modelLabel("venice/claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(modelLabel("openai/gpt-5.6-sol")).toBe("GPT-5.6 Sol");
    expect(modelLabel("venice/openai-gpt-56-luna")).toBe("GPT-5.6 Luna");
    expect(modelLabel("qwen/qwen3.7-flash")).toBe("qwen/qwen3.7-flash");
  });
  it("ends the answer with one line when the gateway fell back, and with nothing when it did not", async () => {
    let turn = 0;
    const result = await runAgentTaskDetailed(await session(), "Summarize the plan.", {
      hosted: true, runId, knowledge: false, financialState: async () => financial(),
      provider: { complete: async () => { turn += 1;
        return { ...complete("Here is the plan."), fallback: { from: "venice/claude-opus-5-5", to: "openai/gpt-5.6-sol", reason: "the seller answered HTTP 503: Payment required" } }; } },
    });
    expect(String(result.summary.final_message)).toBe("Here is the plan.\n\nClaude Opus 5.5 was unavailable, so one step used GPT-5.6 Sol instead.");
    const plain = await runAgentTaskDetailed(await session(), "Summarize the plan.", {
      hosted: true, runId, knowledge: false, financialState: async () => financial(), provider: { complete: async () => complete("Here is the plan.") } });
    expect(plain.summary.final_message).toBe("Here is the plan.");
  });
});
