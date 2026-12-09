import { OPEN_CROWD_TOOLS, hostOffers, type ToolResult } from "@opencrowd/core";
import type { DynamicToolDefinition, LlmMessage, LlmToolCall } from "./index.js";

/**
 * A hosted model call offers a few core tools; the rest load on request
 * (SRI-243).
 *
 * Every hosted call used to carry every tool and every prompt section about
 * them: a chief of staff sent 31 tools in about 22.7k tokens, a Personal agent
 * 23 in 16.6k, before the task said a word. That was half of what a call cost
 * on Luna and GLM. Most runs use a handful of them.
 *
 * Now each call offers the core tools below plus two fixed bridge tools.
 * `load_tools` returns a hidden tool's description, parameters and the rules
 * that used to sit in the system prompt; `use_tool` calls it. The tools
 * array never changes within a session (nor between roles), so loading a
 * tool never moves the start of the request or loses its prompt cache: the
 * definition arrives as a tool result, which the cache keeps like any other.
 *
 * The loop unwraps a `use_tool` call into the call it stands for before
 * anything else looks at it, so the owner's standing rules, the spending
 * guard, wrap-up, loop detection and the trace see the real tool name.
 */

/** Offered on every hosted call: work in the session, then buy what it lacks. */
export const CORE_TOOL_NAMES: readonly string[] = [
  "run_shell", "read_file", "save_file", "complete_session",
  "find_paid_service", "call_paid_service", "inspect_paid_service", "browse_services"
];
export const LOAD_TOOLS = "load_tools";
export const USE_TOOL = "use_tool";

export const LOAD_TOOLS_DEFINITION: DynamicToolDefinition = {
  name: LOAD_TOOLS,
  description: "Load CrowdCode tools that are not offered directly; the system prompt lists them under \"More tools\". Returns each tool's description, parameters and the rules for using it, then call it with use_tool. Free. Load what the task needs before its first use, several at once if you need several.",
  parameters: {
    type: "object",
    properties: { names: { type: "array", items: { type: "string" }, minItems: 1, description: "Tool names from the \"More tools\" list, e.g. [\"org_todos\", \"org_agents\"]." } },
    required: ["names"],
    additionalProperties: false
  }
};

export const USE_TOOL_DEFINITION: DynamicToolDefinition = {
  name: USE_TOOL,
  description: "Call a tool you loaded with load_tools. It runs exactly like a tool offered directly, under the same spending rules, approvals and standing rules.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "The loaded tool's name, e.g. \"org_todos\"." },
      arguments: { type: "object", description: "Its arguments, as its parameters describe." }
    },
    required: ["name", "arguments"],
    additionalProperties: false
  }
};

/** What a hosted run is told about get_budget_status (the gateway's figures, not the local ledger's). */
const HOSTED_BUDGET_STATUS = "Read authoritative hosted finances in full: live USDC wallet balance per network, settled inference and service spending for this run, pending holds, and the runway (what a model call costs and how many are left).";

/** The runtime's own tools a hosted run has, before any is deferred. */
export function hostedBuiltinDefinitions(names?: readonly string[]): DynamicToolDefinition[] {
  // list_files is read_file on a folder (SRI-166); subagents are local-only.
  return OPEN_CROWD_TOOLS
    .filter((tool) => !["spawn_subagent", "check_subagents", "list_files"].includes(tool.name) && hostOffers(tool.name) && (!names || names.includes(tool.name)))
    .map((tool) => ({ name: tool.name, description: tool.name === "get_budget_status" ? HOSTED_BUDGET_STATUS : tool.description,
      parameters: tool.parameters as Record<string, unknown> }));
}

/** Said in the system prompt of a run with submit_harness_feedback, when it is offered directly. */
export const HARNESS_FEEDBACK_RULE = "If the harness, not the task, is the problem, tell CrowdCode: when a tool is missing, broken or confusing, a limit or timeout blocks reasonable work, an error does not say what to do, or an instruction here misleads you, call submit_harness_feedback once with what happened and the change you would make, then carry on with the task. Not for the user's content, a paid service's quality, or a mistake of your own.";
/** The paragraph a run with the economy's own management tools reads, when they are offered directly. */
export const CROWDCODE_SWITCH_RULE = "When the user says CrowdCode on/off, call set_crowdcode_enabled; default to session scope unless they ask for a persistent default. Use list_my_reviews and delete_my_review for user-directed review management, including while off. When a run bought something, hit a failure or took many steps, consider before finishing whether a concrete paid service would have fixed an observed failure, a poor result or excessive cost, and submit it with request_service (input, output, problem, builds_on, frequency, price_per_call), unless CrowdCode is off. Never restate the task as a service, and never invent a purchase or demand. request_service is only for a service an outside provider could build and sell; a gap in CrowdCode's own tools, data or notices (a missing tool action, an internal report, a notice that left something out) goes to submit_harness_feedback instead.";

/**
 * The rules that load with a tool: what the system prompt said about it while
 * every call carried it. Only for a tool that is deferred; a run that offers
 * one directly still reads its rules in the prompt.
 */
export const TOOL_RULES: Record<string, string> = {
  automations: "You are a continuous autonomous agent, not a turn-based assistant. Maintain unfinished goals, promised follow-ups, recurring work, and conditions worth monitoring. When future work would clearly help, proactively create a persistent automation instead of waiting for the owner to say schedule. Use a one-time automation for a future reminder or follow-up and a cron automation for monitoring, recurring reports, or maintenance. It runs in this same conversation. Never create duplicates or noisy schedules, and always tell the owner exactly what you created, its timezone, and next run. Before finishing a substantive task, consider whether a follow-up, reminder, monitoring loop, recurring report, or maintenance check would materially advance the owner's goal; create one when the need is clear, but do not schedule ordinary one-off work.",
  submit_harness_feedback: HARNESS_FEEDBACK_RULE,
  bridge_usdc: [
    "funding_required means your USDC is on the wrong network, not that you are out of money, and a wallet with money in it finishes the job. First go back to find_paid_service and look for an equivalent service sold on a network you already hold USDC on — every result lists its `networks`, and paying from an existing balance costs no transfer fee. If none fits, move funds with bridge_usdc and retry the same call: move what plan_funding says, or, for a single call, about $1 so one fee funds many later calls, and when the wallet holds less than that, move what the call needs plus the fee, as long as the fee stays under about a fifth of what moves (roughly $0.15 and up at a $0.03 fee). A move inside that rule is ordinary work, not a decision for the owner: make it and retry, exactly as you would pay for the call itself. The spending guard applies the owner's approval mode to the fee by itself and pauses the run if it has to, so you never need permission before calling bridge_usdc. Stopping to ask whether you may spend three cents moving the owner's own money to the network a seller wants is the dead end this rule exists to prevent. Only below that threshold is a move not worth making on your own: quote_only it, then ask. When the owner asks you to move funds, quote first, state the fee, then execute and report both transaction ids and the amount received. Moves follow the owner's approval mode like payments; never move funds without a reason.",
    "When money is what blocks a task, say exactly that and nothing else: which network the service is sold on, what you hold where, and the single thing you need — permission for a move you have quoted, or USDC added on that network. Never dress a funding problem up as the service being unsuitable or unavailable, never imply your wallet is empty when it is not, and never offer a recorded request_service as though it were the answer the owner asked for."
  ].join(" "),
  plan_funding: "Plan a task's funding once, before its first purchase. When a task will make more than one paid call, or call a service sold on a network you hold little on, call plan_funding with every call you intend to make. One seller can need two networks for one task — articles paid on Base, a free search that only asks a signed wallet proof on Tempo — and plan_funding reads every network each endpoint accepts against what each of your networks can really spend (balance less holds, hosting owed and what is kept for hosting and your own model calls). Make exactly the moves it lists, at most one into any network, and never move funds back the other way in the same run: a round trip pays two fees for nothing. A call whose offer is free (price 0, marked free) needs no balance on any network; never move funds for it. When a paid answer carries a follow-up token (for example a free re-read), the runtime saves it and sends it on the next call to the same URL, so a repeat costs nothing; never pay twice for content you already bought.",
  set_crowdcode_enabled: "When the user says CrowdCode on/off, call set_crowdcode_enabled; default to session scope unless they ask for a persistent default.",
  list_my_reviews: "Use list_my_reviews and delete_my_review for user-directed review management, including while off.",
  delete_my_review: "Use list_my_reviews and delete_my_review for user-directed review management, including while off.",
  request_service: "Submit request_service (input, output, problem, builds_on, frequency, price_per_call) unless CrowdCode is off. Never restate the task as a service, and never invent a purchase or demand. request_service is only for a service an outside provider could build and sell; a gap in CrowdCode's own tools, data or notices (a missing tool action, an internal report, a notice that left something out) goes to submit_harness_feedback instead.",
  // SRI-166: an owner asked a chief to "host it on a website" and got a paid
  // service that answered every browser with HTTP 402.
  publish_site: "Websites: when the owner wants a page, dashboard, report or small website hosted for people to view (\"put it on a website\", \"host this\", \"share a link\"), save it as an .html file (or a folder with an index.html and its assets) under artifacts/ and call publish_site. It is free to visitors and returns the address; never use deploy_service for a web page. Pages are static: inline the data the page shows, or ship it as a .json file beside it. A new site starts internal (only the owner and their agents can open it); only the owner can open it to CrowdCode users or make it public, on the site's Deployed page, which the result links as owner_url. Keep the default unlisted address for anything personal (names, contact details, a job search, health, money). Report the address and owner_url, and update a site in place with site plus the new path.",
  deploy_service: [
    "Hosting: you can publish paid, machine-callable HTTP services with deploy_service (web pages for people go to publish_site). Write the entry module with save_file (for example service/index.js) as an ES module with `export default { async fetch(request, env) { ... } }`, with no imports and no npm packages; the Workers runtime provides fetch, Request, Response, URL and crypto.",
    "The platform enforces payment before your handler runs, so your code only implements the route logic. Secrets you list in `secrets` arrive as env.NAME placeholders that are swapped for the real value only on outbound requests to `allowed_hosts`; never log, hash locally, or return a secret, and never build URLs to hosts you did not declare.",
    "When a call's cost depends on the request (tokens, minutes, rows), use pricing {mode: \"quote\"} and add a quote method to the same default export (`export default { async quote(request, env) { ... }, async fetch(request, env) { ... } }`, not a separate named export) that prices each request and refuses impossible ones before payment, and report what was used with x-crowdcode-charge-usd. When the service resells an upstream that needs a wallet signature or a prepaid balance, declare signers and topup instead of asking for keys; the owner approves them on the service's page in Deployed, which the deploy_service result links as owner_url.",
    "A public service is listed in x402 directories (Coinbase's, which ranks by search) after its first paid call, so write the listing for the buyer's search: the name, the description's first sentence and the slug name the same product in the words a buyer would type (a \"Token Price API\" at /s/token-price, whose description begins \"Current USD price of any token\"); add tags for the product and what a buyer wants it for; give every input property an example and every route an output example.",
    "A deployed service is callable at once. Test it with call_paid_service: a call to your own service is a free owner test in which env.CROWDCODE.payer is your own wallet and env.CROWDCODE.owner_test is true, and approved upstream_payments are really paid from your wallet. org_services action=status shows each of the mission's services with its routes, price and every approval still waiting for the owner.",
    "After deploy_service succeeds, report the public URL, the price, how to call each route, and anything still waiting for the owner's approval, with a link to owner_url where they approve it. Never describe where something is in the CrowdCode app (\"open the X tab\"); give the owner the link a result or your instructions provide."
  ].join(" "),
  request_secret: [
    "Buy the capability before asking for the owner's credentials: sending email, SMS or a phone call, publishing, storage, data lookups and similar capabilities are usually purchasable, and you have a wallet. When the task needs one, search for a payable service with find_paid_service and pay for it yourself rather than requesting a personal API key, token or password the owner must go and create. Ask for a secret only when the work genuinely needs the owner's own account or identity — posting as them, reading their mailbox or calendar, or acting inside a service they already pay for — or when no payable service covers it, and say which you are doing and why. Never end a run on a secret request while a service you could have paid for would have finished the task.",
    "Secrets: call request_secret with action=list whenever you need to inspect the names and statuses of the secrets this agent may use; values are never returned. When a service needs a new key or token, call it with action=create, a SCREAMING_SNAKE_CASE name, the hosts it may be sent to, a one-sentence reason, and key_url: the page where the owner gets the key (the provider's API keys or developer dashboard page), so they know where to go. When a task needs a key that action=list does not show, ask for it this way rather than stopping with no path. The owner adds the value on their Secrets page; never ask them to paste a secret into chat and never expect to see it. If a requested secret is active, list its name in deploy_service `secrets` and read it as env.NAME; if requested, tell the user what to add and continue or finish without it. When you obtain a credential yourself, such as the API key a sign-up returns, keep it: vault_request with capture stores it straight from the response without you seeing it, and request_secret action=store saves one you already hold. Never write a credential into chat, files or code."
  ].join(" "),
  vault_request: "Using secrets from chat: call vault_request to send one HTTPS request with a secret injected, writing {{SECRET_NAME}} where the value belongs (for example an authorization header). The platform substitutes the real value only for hosts the user approved for that secret, refreshes OAuth tokens automatically, and never returns the value to you. If it reports that a host needs approval, tell the owner to allow it for that secret on their Secrets page and stop; never look for paid third-party services to do what an approved secret already lets you do. To upload a file (an image or video you rendered with run_shell, where ffmpeg is installed), pass body_artifact with its path under artifacts/ and, for multipart APIs, body_field plus form_fields; files over an API's chunk limit can be split with run_shell first. vault_request is only for a request that needs a vault secret, never for fetching free URLs.",
  read_service: "Use read_service for authenticated job polling and never resubmit a pending generation job. A GET read_service runs at the same time as other reads in one reply."
};

/** A few words per deferred tool, for the "More tools" list; a tool not here is summed up by its description's first sentence. */
const SUMMARIES: Record<string, string> = {
  get_budget_status: "this run's finances in full: balances, spending, holds, runway",
  get_wallet_status: "the wallet per network: balances, holds, what each can spend",
  deploy_service: "deploy a paid HTTP service that buyers call per request",
  publish_site: "host an HTML page or small website for people to view",
  request_secret: "list, request or store the owner's API keys and tokens",
  vault_request: "send one HTTPS request with one of the owner's secrets injected",
  automations: "schedule follow-ups, reminders, monitoring and recurring work",
  submit_harness_feedback: "tell CrowdCode one of your tools, limits or instructions is broken",
  read_service: "poll a paid job, or read a service, without paying",
  review_paid_service: "review a paid endpoint that worked but fell short of the task",
  request_service: "record a paid service that would have fixed a failure, a poor result or a high cost",
  plan_funding: "plan which networks a task's paid calls need funds on",
  bridge_usdc: "move your USDC between Base, Solana and Tempo",
  set_crowdcode_enabled: "turn CrowdCode on or off when the user says so",
  list_my_reviews: "list this agent's reviews",
  delete_my_review: "delete one of this agent's reviews"
};

const summary = (tool: DynamicToolDefinition): string => {
  if (SUMMARIES[tool.name]) return SUMMARIES[tool.name];
  const first = tool.description.split(/(?<=[.:;])\s/)[0].replace(/[.:;]$/, "");
  return first.length <= 100 ? first : `${first.slice(0, 97)}...`;
};

/** One hosted run's tools: what every call offers, and what loads on request. */
export interface ToolSurface {
  offered: DynamicToolDefinition[];
  deferred: Map<string, DynamicToolDefinition>;
}

/**
 * Splits a hosted run's tools. `all` is every tool the run may call, built-in,
 * economy and control-declared, in the order they used to be offered. The
 * core tools keep that order and the two bridge tools follow them, so the
 * array is the same for every hosted agent with the same core.
 */
export function hostedToolSurface(all: readonly DynamicToolDefinition[]): ToolSurface {
  const offered = all.filter((tool) => CORE_TOOL_NAMES.includes(tool.name));
  const deferred = new Map(all.filter((tool) => !CORE_TOOL_NAMES.includes(tool.name) && tool.name !== LOAD_TOOLS && tool.name !== USE_TOOL)
    .map((tool) => [tool.name, tool]));
  return { offered: deferred.size ? [...offered, LOAD_TOOLS_DEFINITION, USE_TOOL_DEFINITION] : offered, deferred };
}

/** The system prompt's paragraph naming what loads on request. */
export function deferredToolsPrompt(surface: ToolSurface): string | undefined {
  if (!surface.deferred.size) return undefined;
  const list = [...surface.deferred.values()].map((tool) => `${tool.name} (${summary(tool)})`).join("; ");
  return `More tools: these are not offered directly, to keep each call small. To use one, call load_tools with its name, which returns its description, parameters and rules, then call it with use_tool. One load lasts the whole conversation. ${list}.`;
}

/** A tool's full definition, as load_tools returns it. */
function loaded(tool: DynamicToolDefinition) {
  return { name: tool.name, description: tool.description, parameters: tool.parameters, ...(TOOL_RULES[tool.name] ? { rules: TOOL_RULES[tool.name] } : {}) };
}

/** load_tools: free and local; never reaches a host. */
export function loadTools(surface: ToolSurface, args: Record<string, unknown>): ToolResult {
  const names = Array.isArray(args.names) ? args.names.filter((name): name is string => typeof name === "string")
    : typeof args.names === "string" ? [args.names] : [];
  const offered = new Set(surface.offered.map((tool) => tool.name));
  const found = names.filter((name) => surface.deferred.has(name));
  const direct = names.filter((name) => offered.has(name) && name !== LOAD_TOOLS && name !== USE_TOOL);
  const unknown = names.filter((name) => !surface.deferred.has(name) && !offered.has(name));
  // Called for a tool that was not loaded yet (unwrapCalls): its definition, and that nothing ran.
  const notRun = typeof args.not_run === "string" ? args.not_run : undefined;
  if (!found.length) {
    return { ok: false, error: `${names.length ? `No tool to load named ${names.join(", ")}.` : "names is required."}${direct.length ? ` ${direct.join(", ")} ${direct.length === 1 ? "is" : "are"} offered directly: call ${direct.length === 1 ? "it" : "them"} by name.` : ""} Tools that load: ${[...surface.deferred.keys()].join(", ")}.` };
  }
  const data = {
    tools: found.map((name) => loaded(surface.deferred.get(name)!)),
    call_with: "use_tool with {name, arguments}",
    ...(unknown.length ? { unknown, available: [...surface.deferred.keys()] } : {}),
    ...(direct.length ? { offered_directly: direct } : {})
  };
  if (notRun) return { ok: false, error: `Not run: ${notRun} was not loaded yet, so nothing was done. Its definition is in this result; call use_tool again with arguments that follow its parameters.`, data };
  return { ok: true, data };
}

/** Tools whose definitions this conversation has already shown the model, besides the calls in `current`. */
function shown(surface: ToolSurface, messages: readonly LlmMessage[], current: ReadonlySet<string>): Set<string> {
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const call of message.toolCalls ?? []) {
      if (current.has(call.id)) continue;
      if (call.name === LOAD_TOOLS) {
        const names = call.arguments.names;
        for (const name of Array.isArray(names) ? names : [names]) if (typeof name === "string") seen.add(name);
      } else if (call.name === USE_TOOL && typeof call.arguments.name === "string") seen.add(call.arguments.name);
      else if (surface.deferred.has(call.name)) seen.add(call.name);
    }
  }
  return seen;
}

/** use_tool's arguments as the model wrote them: an object, or the JSON text of one. */
function innerArguments(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return {};
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * The calls a reply makes, as the loop runs them. `use_tool {name, arguments}`
 * becomes the call it stands for, keeping its id. A deferred tool this
 * conversation has not loaded yet is not run: it becomes a load that says so,
 * and the model calls again with its parameters and rules in front of it. A
 * deferred tool called by its own name (a model only names a tool it was not
 * offered after reading it) runs as it is (unless `load` is false: a wrap-up's
 * last turn, whose message carried the definitions). Pure: the same reply and
 * history give the same calls, so a resumed run replays exactly what it ran.
 */
export function unwrapCalls(surface: ToolSurface, calls: readonly LlmToolCall[], messages: readonly LlmMessage[],
  options: { load?: boolean } = {}): LlmToolCall[] {
  if (!surface.deferred.size) return [...calls];
  const current = new Set(calls.map((call) => call.id));
  let seen: Set<string> | undefined;
  const loadedBefore = (name: string) => (seen ??= shown(surface, messages, current)).has(name);
  const offered = new Set(surface.offered.map((tool) => tool.name));
  return calls.map((call) => {
    if (call.invalidArguments !== undefined || call.name !== USE_TOOL) return call;
    const name = call.arguments.name, args = innerArguments(call.arguments.arguments);
    if (typeof name !== "string" || args === undefined || name === USE_TOOL || name === LOAD_TOOLS) return call;
    if (offered.has(name)) return { ...call, name, arguments: args };
    if (!surface.deferred.has(name)) return call;
    if (options.load !== false && !loadedBefore(name)) return { ...call, name: LOAD_TOOLS, arguments: { names: [name], not_run: name } };
    return { ...call, name, arguments: args };
  });
}

/** A `use_tool` call left as it is: say what it needs. */
export function useToolError(surface: ToolSurface, args: Record<string, unknown>): ToolResult {
  const name = typeof args.name === "string" ? args.name : undefined;
  if (!name) return { ok: false, error: "use_tool needs name: the tool to call, and arguments: an object." };
  if (innerArguments(args.arguments) === undefined) return { ok: false, error: `use_tool's arguments must be an object of ${name}'s arguments.` };
  return { ok: false, error: `No tool named ${name}. Tools that load: ${[...surface.deferred.keys()].join(", ")}.` };
}

/**
 * For a wrap-up that lets the run file a request with a deferred tool: the
 * definitions it has not loaded, inline, since its last turn has no room
 * to load them first.
 */
export function wrapUpDefinitions(surface: ToolSurface, tools: readonly string[], messages: readonly LlmMessage[]): string {
  const seen = shown(surface, messages, new Set());
  const missing = tools.filter((name) => surface.deferred.has(name) && !seen.has(name)).map((name) => loaded(surface.deferred.get(name)!));
  if (!missing.length) return "";
  return ` Call ${missing.map((tool) => tool.name).join(" and ")} with use_tool; ${missing.length === 1 ? "its definition" : "their definitions"}: ${JSON.stringify(missing)}`;
}
