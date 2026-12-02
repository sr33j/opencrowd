import { it, expect } from "vitest";
import { mkdtemp, rm, readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineWorker } from "../src/worker.js";
import type { LlmMessage } from "../src/index.js";

/**
 * CrowdCode's `/clear` (w143): the host names a new conversation on the
 * session directive, and the next run in that session starts with no earlier
 * turns, while the session's files and the run's standing instructions stay.
 */
it("a run under a new conversation context starts without earlier turns, keeps files and instructions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "clear-context-"));
  const events: any[] = [], requests: LlmMessage[][] = [];
  const worker = new MachineWorker({ agentHome: dir, output: line => { events.push(JSON.parse(line)); }, provider: () => ({
    complete: async messages => { requests.push(structuredClone(messages)); return { content: `answer ${requests.length}`, toolCalls: [] }; }
  }) });
  let seq = 0;
  const start = async (runId: string, prompt: string, context?: string) => {
    await worker.handleLine(JSON.stringify({ protocolVersion: 1, id: `cmd-${runId}`, seq: ++seq, emittedAt: new Date().toISOString(), runId, type: "run.start",
      payload: { session: { kind: "create", sessionId: "chat", ...(context ? { context } : {}) }, prompt, modelPolicy: {}, budget: { limit: "0" }, approvalMode: "off",
        instructions: ["Standing rule: answer in English. Mission: keep the garden watered."] } }));
    await worker.drain();
  };
  const text = (messages: LlmMessage[]) => messages.map(m => String(m.content)).join("\n");
  try {
    await worker.initialize();
    await start("run-1", "Remember the code word PELICAN.");
    // A file the agent made, in the session directory where run_shell starts.
    await mkdir(join(dir, "workspace/sessions/chat/artifacts"), { recursive: true });
    await writeFile(join(dir, "workspace/sessions/chat/artifacts/notes.md"), "garden notes\n");
    await start("run-2", "What was the code word?");
    expect(text(requests[1])).toContain("PELICAN");

    await start("run-3", "Hello again.", "context-1");
    const fresh = requests[2];
    expect(text(fresh)).not.toContain("PELICAN");
    expect(fresh.filter(m => m.role === "user" || m.role === "assistant").map(m => m.content)).toEqual(["Hello again."]);
    expect(text(fresh.filter(m => m.role === "system"))).toContain("Mission: keep the garden watered.");
    expect(await readFile(join(dir, "workspace/sessions/chat/artifacts/notes.md"), "utf8")).toBe("garden notes\n");
    // The earlier turns are set aside, not deleted.
    const archived = (await readdir(join(dir, "workspace/sessions/chat/context"))).filter(name => name.startsWith("cleared-"));
    expect(archived).toHaveLength(1);
    expect(await readFile(join(dir, "workspace/sessions/chat/context", archived[0]), "utf8")).toContain("PELICAN");
    const running = events.filter(e => e.type === "run.state" && e.payload.state === "running");
    expect(running.find(e => e.runId === "run-3").payload.context).toMatchObject({ id: "context-1", cleared: true, messages: 4 });
    expect(running.find(e => e.runId === "run-2").payload.context).toBeUndefined();

    // The same context again carries on from the fresh start, and clears nothing.
    await start("run-4", "And now?", "context-1");
    expect(requests[3].filter(m => m.role === "user").map(m => m.content)).toEqual(["Hello again.", "And now?"]);
    expect(running.length < events.filter(e => e.type === "run.state" && e.payload.state === "running").length).toBe(true);
    expect(events.filter(e => e.type === "run.state" && e.payload.state === "running").find(e => e.runId === "run-4").payload.context).toBeUndefined();
  } finally { await worker.drain(); await rm(dir, { recursive: true, force: true }); }
});

it("a new session under a context has nothing to set aside", async () => {
  const dir = await mkdtemp(join(tmpdir(), "clear-context-new-"));
  const events: any[] = [];
  const worker = new MachineWorker({ agentHome: dir, output: line => { events.push(JSON.parse(line)); }, provider: () => ({
    complete: async () => ({ content: "ok", toolCalls: [] })
  }) });
  try {
    await worker.initialize();
    await worker.handleLine(JSON.stringify({ protocolVersion: 1, id: "cmd", seq: 1, emittedAt: new Date().toISOString(), runId: "run-1", type: "run.start",
      payload: { session: { kind: "create", sessionId: "fresh", context: "context-9" }, prompt: "hi", modelPolicy: {}, budget: { limit: "0" }, approvalMode: "off" } }));
    await worker.drain();
    const running = events.find(e => e.type === "run.state" && e.payload.state === "running");
    expect(running.payload.context).toEqual({ id: "context-9", cleared: false, messages: 0 });
    expect(JSON.parse(await readFile(join(dir, "workspace/sessions/fresh/session.json"), "utf8")).context).toBe("context-9");
  } finally { await worker.drain(); await rm(dir, { recursive: true, force: true }); }
});
