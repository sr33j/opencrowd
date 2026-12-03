import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { it, expect } from 'vitest';
import { createHostedProvider, postHostedTool } from '../src/hosted-provider.js';
import { HOSTED_CONTROL_TOOL_TIMEOUT_MS, HOSTED_TOOL_BRIDGE_TIMEOUT_MS, SERVICE_BRIDGE_TIMEOUT_MS } from '@opencrowd/protocol';

it('uses a credential-free socket and preserves approval operation identity', async () => {
  const home = await mkdtemp(join(tmpdir(), 'oc-bridge-')), socketPath = join(home, 'bridge.sock');
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const input = JSON.parse(Buffer.concat(chunks).toString());
    expect(req.headers.authorization).toBeUndefined();
    expect(input.tools.some((tool: {name:string}) => tool.name === 'save_file')).toBe(true);
    expect(input.tools.some((tool: {name:string}) => tool.name === 'spawn_subagent')).toBe(false);
    res.end(JSON.stringify({status:'paused',outcome:'waiting_for_approval',operationId:input.operationId,message:'Approve model call'}));
  });
  await new Promise<void>(resolve => server.listen(socketPath,resolve));
  try {
    await expect(createHostedProvider({socketPath,runId:'run-1',sessionId:'session-1'}).complete(
      [{role:'user',content:'hello'}],{operationId:'run-1:llm:0'}
    )).rejects.toMatchObject({name:'RuntimePause',outcome:'waiting_for_approval',operationId:'run-1:llm:0'});
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(()=>resolve())); await rm(home,{recursive:true,force:true}); }
});

it('survives SIGKILL after a completed tool and resumes the same model operation without duplicating the prompt', async () => {
  const home = await mkdtemp(join(tmpdir(), 'oc-kill-')), socketPath = join(home,'bridge.sock');
  let wake!:()=>void; const reachedSecond = new Promise<void>(resolve => {wake=resolve;});
  const operations: string[] = []; let restarting = false;
  const server = createServer(async (req,res) => {
    const chunks:Buffer[]=[]; for await(const chunk of req) chunks.push(Buffer.from(chunk));
    const input = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === '/tool') { res.end(JSON.stringify({ok:false,error:'Financial read unavailable in restart fixture'})); return; }
    operations.push(input.operationId);
    if(input.operationId.endsWith(':0')) res.end(JSON.stringify({status:'complete',response:{content:'Saving',toolCalls:[{id:'save',name:'save_file',arguments:{path:'result.md',content:'durable artifact'}}]}}));
    else if(!restarting) wake();
    else res.end(JSON.stringify({status:'complete',response:{content:'Restored successfully',toolCalls:[]}}));
  });
  await new Promise<void>(resolve => server.listen(socketPath,resolve));
  const command = {protocolVersion:1,id:'start',seq:1,emittedAt:'2026-09-05T00:00:00Z',type:'run.start',runId:'kill-run',payload:{session:{kind:'create',sessionId:'kill-session'},prompt:'Write once',modelPolicy:{},budget:{limit:'1000000'},approvalMode:'ask'}};
  const start = () => spawn(process.execPath,[resolve('apps/cli/dist/index.js'),'worker','--protocol','jsonl','--agent-home',join(home,'data'),'--bridge-socket',socketPath],{stdio:['pipe','pipe','pipe'],env:{PATH:process.env.PATH,HOME:home}});
  let child = start();
  try {
    child.stdout.resume(); child.stdin.write(JSON.stringify(command)+'\n');
    await reachedSecond;
    const before = await readFile(join(home,'data/workspace/sessions/kill-session/artifacts/result.md'),'utf8');
    const exited=once(child,'exit'); child.kill('SIGKILL'); await exited;
    restarting=true; child=start();
    const lines:string[]=[]; child.stdout.on('data',b=>lines.push(b.toString()));
    child.stdin.end(JSON.stringify(command)+'\n');
    const [code]=await once(child,'exit'); expect(code).toBe(0);
    const events=lines.join('').trim().split('\n').map(line=>JSON.parse(line));
    expect(events.filter(e=>e.type==='run.finished').at(-1).payload.outcome).toBe('completed');
    expect(events.filter(e=>e.type==='tool.started')).toHaveLength(0);
    // The resumed call is the same operation; a two-turn run that bought nothing
    // and failed nothing ends there, with no reflection turn (SRI-115 C6).
    expect(operations).toEqual(['kill-run:llm:0','kill-run:llm:1','kill-run:llm:1']);
    expect(await readFile(join(home,'data/workspace/sessions/kill-session/artifacts/result.md'),'utf8')).toBe(before);
    // The finished run's checkpoint is compacted away (worker.ts compactWorkerState);
    // the session log is the durable conversation, and it holds the prompt once.
    const log=(await readFile(join(home,'data/workspace/sessions/kill-session/messages.jsonl'),'utf8')).split('\n').filter(Boolean).map(l=>JSON.parse(l).message);
    expect(log.filter((m:{role:string;content:string})=>m.role==='user' && !m.content.includes('reflect once'))).toHaveLength(1);
  } finally {
    child.kill('SIGKILL'); server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve())); await rm(home,{recursive:true,force:true});
  }
},15000);

it('gives up on a hosted tool whose reply trickles forever, and sizes unpaid waits below the paid one', async () => {
  // `setTimeout` on a request is an idle timer, so a supervisor that keeps the
  // socket warm without finishing never trips it. The total deadline does.
  const home = await mkdtemp(join(tmpdir(), 'oc-trickle-')), socketPath = join(home, 'bridge.sock');
  const drips: NodeJS.Timeout[] = [];
  const server = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"ok":tr');
    drips.push(setInterval(() => res.write(' '), 20));
  });
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  try {
    await expect(postHostedTool({ socketPath, runId: 'run-1', sessionId: 'session-1' }, 'economy.balance', {}, { timeoutMs: 400 }))
      .rejects.toMatchObject({ name: 'HostedToolTimeout', code: 'hosted_tool_timeout' });
  } finally {
    for (const drip of drips) clearInterval(drip);
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

it('waits thirteen minutes only on calls that can already have moved money', () => {
  // A wallet read used to inherit the payment ceiling. Nothing that cannot be
  // charged deserves to hold a run for that long.
  expect(HOSTED_TOOL_BRIDGE_TIMEOUT_MS).toBeLessThan(SERVICE_BRIDGE_TIMEOUT_MS);
  expect(HOSTED_TOOL_BRIDGE_TIMEOUT_MS).toBeGreaterThan(60_000); // The supervisor's own cap on these.
  expect(HOSTED_CONTROL_TOOL_TIMEOUT_MS).toBeGreaterThan(170_000); // Control's own cap on a deploy.
  expect(HOSTED_CONTROL_TOOL_TIMEOUT_MS).toBeLessThan(SERVICE_BRIDGE_TIMEOUT_MS);
});

it('streams the reply text from an NDJSON bridge and returns the final answer (FAST_START)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'oc-stream-')), socketPath = join(home, 'bridge.sock');
  let asked: Record<string, unknown> = {};
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    asked = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    // Split mid-line, as a socket does.
    res.write('{"type":"delta","text":"Bitcoin "}\n{"type":"del');
    res.write('ta","text":"is $97,000."}\n');
    res.end(JSON.stringify({ type: 'final', httpStatus: 200, status: 'complete', response: { content: 'Bitcoin is $97,000.', toolCalls: [] } }) + '\n');
  });
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  try {
    const seen: string[] = [];
    const response = await createHostedProvider({ socketPath, runId: 'run-1', sessionId: 'session-1' })
      .complete([{ role: 'user', content: 'price?' }], { operationId: 'run-1:llm:0', onTextDelta: text => seen.push(text) });
    expect(asked.stream).toBe(true);
    expect(seen).toEqual(['Bitcoin ', 'is $97,000.']);
    expect(response.content).toBe('Bitcoin is $97,000.');
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(home, { recursive: true, force: true }); }
});

it('reads a refusal that arrives after the text started streaming as the refusal it is', async () => {
  const home = await mkdtemp(join(tmpdir(), 'oc-stream-')), socketPath = join(home, 'bridge.sock');
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write('{"type":"delta","text":"Bit"}\n');
    res.end(JSON.stringify({ type: 'final', httpStatus: 502, error: 'model_failed', paid: true, message: 'The paid model returned an error; its receipt is saved' }) + '\n');
  });
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  try {
    await expect(createHostedProvider({ socketPath, runId: 'run-1', sessionId: 'session-1' })
      .complete([{ role: 'user', content: 'price?' }], { operationId: 'run-1:llm:0', onTextDelta: () => undefined }))
      .rejects.toMatchObject({ name: 'HostedRequestError', code: 'model_failed' });
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(home, { recursive: true, force: true }); }
});

it('takes a plain JSON answer from a bridge that does not stream', async () => {
  const home = await mkdtemp(join(tmpdir(), 'oc-stream-')), socketPath = join(home, 'bridge.sock');
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    res.end(JSON.stringify({ status: 'complete', response: { content: 'hi', toolCalls: [] } }));
  });
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  try {
    const seen: string[] = [];
    const response = await createHostedProvider({ socketPath, runId: 'run-1', sessionId: 'session-1' })
      .complete([{ role: 'user', content: 'hi' }], { operationId: 'run-1:llm:0', onTextDelta: text => seen.push(text) });
    expect(response.content).toBe('hi');
    expect(seen).toEqual([]);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(home, { recursive: true, force: true }); }
});

it('passes on the reasoning the bridge streams, and keeps the reasoning of a one-body answer (w133)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'oc-stream-')), socketPath = join(home, 'bridge.sock');
  let streamed = true;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    if (!streamed) { res.end(JSON.stringify({ status: 'complete', response: { content: 'hi', toolCalls: [], reasoning: 'Greeting back.' } })); return; }
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write('{"type":"reasoning","text":"**Checking prices**"}\n{"type":"delta","text":"Bitcoin"}\n');
    res.end(JSON.stringify({ type: 'final', httpStatus: 200, status: 'complete', response: { content: 'Bitcoin', toolCalls: [], reasoning: '**Checking prices**' } }) + '\n');
  });
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  try {
    const provider = createHostedProvider({ socketPath, runId: 'run-1', sessionId: 'session-1' });
    const thought: string[] = [];
    const first = await provider.complete([{ role: 'user', content: 'price?' }], { operationId: 'run-1:llm:0', onTextDelta: () => undefined, onReasoningDelta: text => thought.push(text) });
    expect(thought).toEqual(['**Checking prices**']);
    expect(first.reasoning).toBe('**Checking prices**');
    streamed = false;
    const second = await provider.complete([{ role: 'user', content: 'hi' }], { operationId: 'run-1:llm:1' });
    expect(second.reasoning).toBe('Greeting back.');
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(home, { recursive: true, force: true }); }
});

/**
 * A hosted run near the end of its wallet whose last answer is cut off
 * (2026-12-03, reproduced with a stand-in). The supervisor below prices a call
 * the way the gateway did for that run: a fixed part for a 124,000-token
 * history and the rest for the output cap, $0.524 at the ordinary 4,096 tokens
 * and $0.854 at the raised 16,384. A call the wallet cannot reserve is answered
 * with the funding pause the gateway and supervisor send, nothing paid. A call
 * it can is settled from the wallet: $0.091 for a reply cut off at 4,096
 * tokens, as that run paid, and $0.002 for a short one.
 */
async function nearlyEmptyWallet(startUsd: number) {
  let spendableUsd = startUsd;
  const home = await mkdtemp(join(tmpdir(), 'oc-fit-')), socketPath = join(home, 'bridge.sock');
  const quote = (cap: number) => 0.414 + cap * 26.86e-6;
  const asked: Array<{ operationId: string; cap: number | undefined }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const input = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === '/tool') { res.end(JSON.stringify({ ok: false, error: 'Financial read unavailable in this fixture' })); return; }
    asked.push({ operationId: input.operationId, cap: input.maxOutputTokens });
    const cap = input.maxOutputTokens ?? 4096;
    if (quote(cap) > spendableUsd) {
      res.end(JSON.stringify({ status: 'paused', outcome: 'waiting_for_funds', operationId: input.operationId, message: 'Add USDC on Base, then resume.',
        funding: { needs: [{ network: 'base', atomicAmount: String(Math.ceil(quote(cap) * 1e6)) }], held: [{ network: 'base', atomicAmount: String(Math.round(spendableUsd * 1e6)) }] } }));
      return;
    }
    const messages = input.messages as Array<{ role: string; content: string; toolCalls?: Array<{ name: string }> }>;
    const last = messages.at(-1)!;
    const said = (name: string) => messages.some(m => m.toolCalls?.some(call => call.name === name));
    const answer = (toolCalls: unknown[], content = '') => (spendableUsd -= 0.002, res.end(JSON.stringify({ status: 'complete', response: { content, toolCalls, finishReason: 'tool_calls' } })));
    // Like that run's model, it writes its report as one answer of about 6,000 tokens whenever the cap allows,
    // and a cap below that cuts it off before any of it arrives. Told where a long reply goes, it writes a file.
    const steered = messages.some(m => m.role === 'user' && /append: true/.test(m.content));
    if (said('complete_session')) answer([], 'Done.');
    else if (said('save_file')) answer([{ id: 'done', name: 'complete_session', arguments: { final_message: 'The report is in report.md: margins rose in all three segments.' } }]);
    else if (cap >= 6000) answer([{ id: 'done', name: 'complete_session', arguments: { final_message: 'The whole report, written in one answer.' } }]);
    else if (steered && last.role === 'user') answer([{ id: 'part1', name: 'save_file', arguments: { path: 'report.md', content: '# Report\n\nPart one.' } }]);
    else { spendableUsd -= 0.091; res.end(JSON.stringify({ status: 'complete', response: { content: '', toolCalls: [], finishReason: 'length', usage: { inputTokens: 124_243, outputTokens: cap } } })); }
  });
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  const command = { protocolVersion: 1, id: 'start', seq: 1, emittedAt: '2026-12-03T19:31:00Z', type: 'run.start', runId: 'fit-run',
    payload: { session: { kind: 'create', sessionId: 'fit-session' }, prompt: 'Research the three segments and report',
      modelPolicy: { contextWindowTokens: 1_048_576, maxOutputTokens: 4096, maxOutputCeilingTokens: 33_333 },
      budget: { limit: '5000000' }, approvalMode: 'auto' } };
  const child = spawn(process.execPath, [resolve('apps/cli/dist/index.js'), 'worker', '--protocol', 'jsonl', '--agent-home', join(home, 'data'), '--bridge-socket', socketPath],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: home } });
  try {
    const lines: string[] = []; child.stdout.on('data', b => lines.push(b.toString()));
    child.stdin.end(JSON.stringify(command) + '\n');
    const [code] = await once(child, 'exit'); expect(code).toBe(0);
    const events = lines.join('').trim().split('\n').map(line => JSON.parse(line));
    const finished = events.filter(e => e.type === 'run.finished').at(-1).payload;
    const report = await readFile(join(home, 'data/workspace/sessions/fit-session/artifacts/report.md'), 'utf8').catch(() => undefined);
    return { finished, caps: asked.map(a => a.cap), report, quote };
  } finally {
    child.kill('SIGKILL'); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(home, { recursive: true, force: true });
  }
}

it('raises a cut-off turn only as far as the wallet can pay, and the run ends with its answer (2026-12-03)', async () => {
  // $0.717 spendable after the cut-off reply: four times the cap does not fit, about 11,000 tokens would.
  const { finished, caps, quote } = await nearlyEmptyWallet(0.808);
  expect(finished.outcome).toBe('completed');
  expect(finished.summary).toContain('The whole report');
  expect(caps.slice(0, 2)).toEqual([undefined, 16_384]);
  // Asked again, nothing paid, until a raise the wallet holds: at most two refits.
  const answered = caps.at(-1)!;
  expect(caps.length).toBeLessThanOrEqual(4);
  expect(answered).toBeGreaterThan(8_584); // that run's answer, when it was finally written
  expect(quote(answered)).toBeLessThanOrEqual(0.717);
}, 20000);

it('asks for the answer in parts at the ordinary cap when no raise fits, and pauses only when even that does not', async () => {
  // $0.53 after the cut-off reply: the ordinary cap's $0.524 fits, no raise does.
  const parts = await nearlyEmptyWallet(0.621);
  expect(parts.finished.outcome).toBe('completed');
  expect(parts.finished.summary).toContain('report.md');
  expect(parts.report).toContain('Part one');
  expect(parts.caps.slice(0, 2)).toEqual([undefined, 16_384]);
  expect(parts.caps.slice(-2)).toEqual([undefined, undefined]);
  // $0.50 after the cut-off reply: not even an ordinary turn fits. That is a funds pause, as before, after one ordinary ask.
  const broke = await nearlyEmptyWallet(0.591);
  expect(broke.finished.outcome).toBe('waiting_for_funds');
  expect(broke.caps.slice(0, 2)).toEqual([undefined, 16_384]);
  expect(broke.caps.at(-1)).toBeUndefined();
  expect(broke.caps.length).toBeLessThanOrEqual(4);
}, 40000);
