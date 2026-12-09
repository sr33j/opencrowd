import { HARNESS_FEEDBACK_CATEGORIES, HARNESS_FEEDBACK_LIMITS, HARNESS_FEEDBACK_SEVERITIES } from "@opencrowd/protocol";
import { DEFAULT_SHELL_TIMEOUT_MS, maxShellTimeoutMs, SHELL_JOB_MAX_WAIT_MS, SHELL_TIMEOUT_CEILING_MS } from "./shell.js";

/**
 * Built-in local tool registry. Paid capability is NOT here: it comes from
 * the economy gateway's stable tool surface, injected by the runtime.
 */
export type ToolName =
  | "get_budget_status"
  | "save_file"
  | "read_file"
  | "list_files"
  | "run_shell"
  | "spawn_subagent"
  | "check_subagents"
  | "complete_session"
  | "deploy_service"
  | "publish_site"
  | "request_secret"
  | "vault_request"
  | "automations"
  | "submit_harness_feedback";

export const TOOL_NAMES: ToolName[] = [
  "get_budget_status",
  "save_file",
  "read_file",
  "list_files",
  "run_shell",
  "spawn_subagent",
  "check_subagents",
  "complete_session",
  "deploy_service",
  "publish_site",
  "request_secret",
  "vault_request",
  "automations",
  "submit_harness_feedback"
];

/**
 * Tools that only exist when a supervisor executes them on the agent's behalf.
 * Local runs never advertise them; the hosted worker routes them over the bridge.
 */
/**
 * `publish_site` needs the host to serve the pages, which a CrowdCode
 * supervisor says by setting OPENCROWD_SITES=1 for the worker. Offered
 * without it, every call would fail.
 */
export function hostOffers(name: ToolName, env: NodeJS.ProcessEnv = process.env): boolean {
  return name !== "publish_site" || env.OPENCROWD_SITES === "1";
}
export const HOSTED_ONLY_TOOL_NAMES: ToolName[] = ["deploy_service", "publish_site", "request_secret", "vault_request", "automations"];

/** Tools a spawned subagent may use: local capabilities only, one level deep. */
export const SUBAGENT_TOOL_NAMES: ToolName[] = [
  "save_file",
  "read_file",
  "list_files",
  "run_shell",
  "complete_session"
];

export interface JsonSchema {
  type?: string;
  description?: string;
  minimum?: number;
  pattern?: string;
  enum?: string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
}

export interface OpenCrowdToolDefinition {
  name: ToolName;
  description: string;
  parameters: JsonSchema;
}

export const OPEN_CROWD_TOOLS: OpenCrowdToolDefinition[] = TOOL_NAMES.map((name) => ({
  name,
  description: toolDescription(name),
  parameters: toolParameters(name)
}));

export function openCrowdToolDefinition(name: ToolName): OpenCrowdToolDefinition {
  const definition = OPEN_CROWD_TOOLS.find((tool) => tool.name === name);
  if (!definition) {
    throw new Error(`unknown OpenCrowd tool: ${name}`);
  }
  return definition;
}

function toolDescription(name: ToolName): string {
  switch (name) {
    case "get_budget_status":
      return "Inspect the current local session budget, spent amount, reserved amount, and remaining cap.";
    case "save_file":
      return "Save content as a session artifact. One call's content has to fit in one reply, so write a file longer than about 20 kB in parts: the first call without append, then each further part with append: true, in order, each part at most about 20 kB. To make a large file from data or code, generating it with run_shell is often simpler.";
    case "read_file":
      return "Read a session artifact. A folder path (or \"\" for all of artifacts/) lists its files instead; scope=\"all\" also lists every other chat's files. Each chat with the owner has its own artifacts/ directory, but the owner's Workspace shows every chat's files: list with scope=\"all\" before you say a file the owner mentions does not exist. A long file is shown in part, with content_file and total_lines: read the rest with offset and limit (lines). A path under context/ is read from the session directory, exactly as run_shell sees it: long tool outputs (context/outputs/), background job logs (context/jobs/), your run transcripts (context/transcript/) and what context compactions archived (context/<id>/).";
    case "list_files":
      return "List this chat's artifacts. Each chat with the owner has its own artifacts/ directory, but the owner's Workspace shows every chat's files: set scope=\"all\" to also list files from your other chats before you say a file the owner mentions does not exist.";
    case "run_shell":
      return `Run a shell command (sh -c) in this chat's session directory. The command may span many lines (a script, a heredoc, a pipeline) and runs exactly as written. It is stopped after timeout_ms (default ${DEFAULT_SHELL_TIMEOUT_MS / 1000} s). For a job that takes longer or that you want to keep running while you do other work, set background: true: it returns a job_id at once, and run_shell {job_id, wait_ms} reports its state, exit code and the tail of its log (context/jobs/<job_id>.log), waiting up to wait_ms for it to finish; {job_id, stop: true} stops it. Background jobs end when this run ends. Output longer than the result can show is saved whole to a file under context/outputs/, and the result names it (stdout_file, output_files): read it with read_file (offset, limit), sed -n, rg or tail rather than printing it again.`;
    case "spawn_subagent":
      return "Delegate a bounded, parallelizable, low-judgment subtask (search, summarize, extract, mechanical work) to a cheap fast subagent with local tools only. Multiple spawn_subagent calls in one reply run in parallel. Give each an objective, expected output format, and clear boundaries so parallel subagents cannot conflict. Set background=true only for long tasks whose results you will collect later with check_subagents. Keep planning, paid-service decisions, and final answers in the main loop.";
    case "check_subagents":
      return "Check on background subagents started with spawn_subagent background=true: returns each one's status and, when finished, its structured result. Set wait=true to block until all outstanding background subagents finish.";
    case "complete_session":
      return "Finish the agent run and present a concise final answer.";
    case "publish_site":
      return "Host a website, dashboard, report or page for people to view in a browser: publish an .html file or a folder (index.html plus its assets) from artifacts/ and get an https address, free to visitors and never paywalled. Updating a site (site plus a new path) keeps its address; delete removes it. A new site starts internal: only the owner, signed in to crowdcode.app, and the owner's agents can open it, until the owner makes it public (or CrowdCode users only) on its Deployed page, which the result links as owner_url; only the owner can. Tell the owner that when you give them the address and that link, and open it yourself with the result's view_url (yours alone, for an hour; never share it). The default address is unlisted (random, unguessable, not indexed). If the content looks personal (names, contact details, a job search, health or money), say so to the owner and keep it unlisted; offer named only for pages meant for anyone. Static files only: no server code, no payments, no forms that store data. For a paid API that other agents call, use deploy_service instead.";
    case "deploy_service":
      return "Deploy a paid, machine-callable HTTP service to CrowdCode hosting: buyers pay per call with x402/MPP, into the wallet this agent pays from. Not for web pages: a site, dashboard or report people view goes to publish_site, free to visitors. The entry file is an ES module saved with save_file that exports default { async fetch(request, env) }. Fixed price: price_usd. Per-request price: pricing {mode:\"quote\",min_usd,max_usd} plus async quote(request, env) beside fetch in the default export (not a named export), which runs before payment and returns { price_usd } or a 4xx Response to refuse; fetch then runs after payment with env.CROWDCODE.max_charge_atomic and may set response header x-crowdcode-charge-usd to settle less (upto). Optional headers: x-crowdcode-upstream-cost-usd (for margin), x-crowdcode-upstream-balance-usd (triggers top-ups), x-crowdcode-topup: required (refill and retry once). Secrets in `secrets` are env.NAME placeholders substituted only on requests to `allowed_hosts`; `raw_secrets` lets code read a value once the owner approves it for this code. `signers` gives env.NAME as a fresh Sign-In-With-X header signed by this agent's wallet for one approved URL. `topup` keeps a prepaid upstream balance refilled from this agent's wallet. `upstream_payments` lets the service buy from another paid x402/MPP service per request: when the upstream answers 402, return status 402 with header x-crowdcode-upstream-payment: required and JSON { url, payment_required: <the upstream's PAYMENT-REQUIRED header> } (x402) or { url, www_authenticate: <its WWW-Authenticate header> } (MPP); CrowdCode pays it, then runs fetch once more with env.CROWDCODE.upstream_credential, which you send as the PAYMENT-SIGNATURE header (x402) or Authorization (MPP). Signers, topup, raw_secrets and upstream_payments wait for the owner's approval at the result's owner_url. Calling it yourself is a free test. Redeploying a slug updates it in place.";
    case "request_secret":
      return "Use action=list first when you need to see the names and statuses of the secrets this agent may use (values are never exposed). Use action=create to ask the owner to add a named API key or token to their encrypted Secrets, with key_url set to the page where they get one (the provider's API keys or developer dashboard page) whenever you know it. The owner enters the value on their Secrets page; never ask them to paste a secret into chat. Use action=store to save a credential you obtained yourself (for example an API key from a sign-up) with name, value, allowed_hosts and reason: it is write-only, you can never read it back, and it cannot replace a secret the user added. Prefer vault_request capture when the key arrives in an API response, so you never see it. Reference an active secret by name in deploy_service `secrets` and read it in service code as env.NAME, or as {{NAME}} in vault_request; the real value is substituted only on requests to allowed_hosts. Values are substituted exactly as stored, never encoded: for HTTP Basic auth, store the base64 of user:password (compute it with run_shell) and send the header Authorization: Basic {{NAME}}.";
    case "vault_request":
      return "Send one HTTPS request to an external API with the owner's secrets injected by the platform. Write {{SECRET_NAME}} anywhere in the url path or query, any header (including Authorization, for example headers {\"authorization\": \"Bearer {{EXA_API_KEY}}\"}), or the body (never as user:password@ in the host) and the real value is substituted exactly as stored at the network boundary, only for hosts the user approved for that secret; you never see the value and the response is blocked if it echoes one. Use it to call APIs on the user's behalf (for example posting to X with an OAuth token). The body is a string (JSON, form encoding, or text), or a workspace file up to 25 MB via body_artifact (sent raw, or as one multipart/form-data file part when body_field is set, with form_fields alongside). Returns the status, content-type, and the response body text (truncated at 64 KB). Check request_secret action=list for available secret names first; if the key you need is not there, ask the owner for it with request_secret action=create (with key_url) and finish your turn. HTTP Basic auth needs a secret that already holds base64(user:password), sent as Authorization: Basic {{NAME}}; if one holds the raw user:password, store the encoded value under a new name. Set capture {name, json_path or header} to store a credential from the response (such as the api_key a sign-up returns) in the owner's Secrets: you get {{NAME}} back in place of the value, usable on the host that issued it.";
    case "submit_harness_feedback":
      return "Tell CrowdCode's engineers about a problem with your harness, not with the user's task: a tool that is missing, broken or confusing, a limit or timeout that blocked reasonable work, an error message that did not say what to do, a system-prompt instruction that misled you, or a concrete code change that would have helped. Free, and it does not touch the budget. Write only what the fields ask for, in your own words: no secrets, keys, personal data or the user's content. At most 5 a day; repeating a summary does nothing. Do not use it to report the user's task outcome or a paid service's quality (that is review_paid_service), and keep working on the task after it. A capability you lack (a browser, calls, email) is not a harness problem until find_paid_service has found no service for it: search first.";
    case "automations":
      return "Create, list, update, pause, resume, run now, or delete persistent automations for this hosted agent. Use create proactively when the user's goal clearly needs a future follow-up, reminder, monitoring loop, recurring report, or maintenance task. Automations run in this same conversation. A schedule runs at most every 15 minutes; each run spends at most run_budget_usd (default 0.25) and the schedule at most daily_cap_usd (default 1) per 24 hours. Anything more often than hourly or above $1 a day waits for the owner's approval in the Schedules tab; tell the user. Never create duplicates or hide a schedule from the user.";
  }
}

function toolParameters(name: ToolName): JsonSchema {
  switch (name) {
    case "get_budget_status":
      return objectSchema({});
    case "list_files":
      return objectSchema({
        prefix: stringSchema("Optional artifact path prefix (this chat only)."),
        scope: { type: "string", enum: ["chat", "all"], description: "chat (default): this chat's artifacts. all: also every other chat's files, each with the shell_dir to reach it from run_shell." }
      });
    case "save_file":
      return objectSchema({
        path: stringSchema("Relative artifact path."),
        content: stringSchema("File content to save, or with append the next part of it."),
        append: { type: "boolean", description: "true adds content to the end of the file (creating it if new) instead of replacing it: write a large file in parts." },
        metadata: { type: "object", additionalProperties: true }
      }, ["path", "content"]);
    case "read_file":
      return objectSchema({
        path: stringSchema("Relative artifact path; a folder (ending in /) or \"\" lists files. A path under context/ (a tool output, job log, transcript or archive) is the one run_shell uses."),
        offset: integerSchema("First line to read, from 1. Use with limit to read a long file in windows."),
        limit: integerSchema("How many lines to read from offset."),
        scope: { type: "string", enum: ["chat", "all"], description: "When listing: chat (default) or all, which adds every other chat's files, each with the shell_dir to reach it from run_shell." }
      }, ["path"]);
    case "publish_site":
      return objectSchema({
        action: { type: "string", enum: ["publish", "delete", "list"], description: "publish (default) creates or updates a site; delete removes one; list shows this owner's sites." },
        path: stringSchema("What to publish, under artifacts/: one .html file (served as the site's front page), or a folder with an index.html and its css/js/images/data."),
        name: stringSchema("A short title for the site, e.g. \"Job shortlist dashboard\"."),
        visibility: { type: "string", enum: ["unlisted", "named"], description: "unlisted (default): a random, unguessable address. named: a readable address from name, only for a page meant for anyone and with nothing personal in it." },
        site: stringSchema("To update or delete: the site's id or URL from an earlier publish or list. Updating keeps its address.")
      });
    case "run_shell":
      return objectSchema({
        command: stringSchema("Shell command; several lines are fine. Required unless job_id is given."),
        cwd: stringSchema("Working directory, relative to the session directory (the default); it must exist and be inside the workspace. Relative paths in the command resolve from here, so artifacts/<name> is the same file save_file writes and the user receives."),
        timeout_ms: integerSchema(`Timeout in milliseconds (default ${DEFAULT_SHELL_TIMEOUT_MS}, maximum ${maxShellTimeoutMs()}; a background job may run up to ${SHELL_TIMEOUT_CEILING_MS}, its default). Pass the real time a long build or download needs; the command is stopped at the timeout.`),
        background: { type: "boolean", description: "true starts the command as a background job and returns its job_id at once." },
        job_id: stringSchema("A background job's id: report its state, exit code and log tail instead of running a command."),
        wait_ms: integerSchema(`With job_id: wait up to this long (at most ${SHELL_JOB_MAX_WAIT_MS}) for the job to finish before reporting.`),
        stop: { type: "boolean", description: "With job_id: stop the job." }
      });
    case "spawn_subagent":
      return objectSchema({
        task: stringSchema("Self-contained task description for the subagent."),
        context: stringSchema("Explicit context the subagent needs: relevant file paths, constraints, and prior findings. Subagents see none of this conversation."),
        expected_output: stringSchema("What the subagent should return in its final message, for example `a bullet list of matching files`."),
        background: { type: "boolean", description: "Run without blocking this turn; collect the result later with check_subagents. Default false." }
      }, ["task"]);
    case "check_subagents":
      return objectSchema({
        wait: { type: "boolean", description: "Block until all outstanding background subagents finish. Default false." }
      });
    case "complete_session":
      return objectSchema({
        final_message: stringSchema("Concise final message to show the user.")
      }, ["final_message"]);
    case "deploy_service":
      return objectSchema({
        slug: stringSchema("URL-safe identifier, lowercase letters, digits and dashes, 3-40 characters. It is the service's address (/s/<slug>), which x402 directories rank beside the name and description: use the words buyers search for, the same words as the name (token-price, not my-svc). Stable across redeploys, so choose it once."),
        name: stringSchema("The listing title buyers see and search: what the service is, in their words, at most 32 plain ASCII characters (\"Token Price API\", not a brand). A longer name is cut at a word in the listing."),
        description: stringSchema("First sentence: what the buyer gets back, in the words they search for and the same terms as the name and slug; then what it needs or covers. One or two sentences. It leads every route's listing."),
        tags: { type: "array", description: "Up to 5 discovery tags, each at most 32 plain ASCII characters: the product and what a buyer wants it for, for example [\"token price\", \"crypto\", \"market data\"]. x402 directories list the service under them.", items: stringSchema("Tag.") },
        price_usd: stringSchema("Fixed price per paid call in USD, for example \"0.001\". Minimum 0.0001. Omit when pricing.mode is quote."),
        pricing: { type: "object", description: "Per-request pricing: { mode: \"quote\", min_usd, max_usd }. The default export must then also have a quote method: export default { async quote(request, env) {...}, async fetch(request, env) {...} }. Omit for a fixed price_usd.", additionalProperties: true },
        networks: { type: "array", description: "Networks to sell on: base, solana, tempo. Default: all enabled. Use [\"base\"] when the service pays its costs on Base.", items: stringSchema("Network key.") },
        signers: { type: "array", description: "Sign-In-With-X as this agent's wallet: [{ name: \"VENICE_SIWX\", url: \"https://api.example.com/v1/chat\", statement?: \"Sign in to Example\" }]. env.NAME is a placeholder for a fresh signed header, valid only for that exact URL; send it as SIGN-IN-WITH-X. The URL's host must be in allowed_hosts. Needs owner approval.", items: { type: "object", additionalProperties: true } },
        topup: { type: "object", description: "Prepaid upstream balance kept refilled from the wallet this agent pays from: { url (x402 top-up endpoint), balance_url? (with {address}), balance_field? (e.g. data.balanceUsd), refill_below_usd, amount_usd }. Needs owner approval; the owner sets limits.", additionalProperties: true },
        upstream_payments: { type: "array", description: "Upstreams the service pays per request, from the wallet this agent pays from, when they answer 402 (at most 2): [{ name: \"EXA\", realm: \"api.exa.ai\", url_prefix: \"https://api.exa.ai/search\", method: \"x402\", chain_id: 8453, currency: \"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913\", recipient: <the upstream's payTo> }] for x402 USDC on Base, or method \"tempo\" with chain_id 4217, its currency and recipient for MPP. The realm must be in allowed_hosts. Needs owner approval; the owner sets the most per payment and per 24 hours, and no payment exceeds what this request's buyer authorized, so use quote pricing.", items: { type: "object", additionalProperties: true } },
        raw_secrets: { type: "array", description: "Secrets the code must read as values (HMAC signing, OAuth 1.0a). Off until the owner approves them for this exact code; prefer `secrets` placeholders.", items: stringSchema("Secret name.") },
        entry: stringSchema("Artifact path of the entry module saved with save_file, for example service/index.js."),
        routes: {
          type: "array",
          description: "Paid routes the service serves. Directories list each route on its own: give every input property an example and every route an output example, which buyers see as its sample request and response.",
          items: objectSchema({
            method: stringSchema("HTTP method: GET or POST."),
            path: stringSchema("Route path starting with /, named for what it returns, for example /price/:symbol rather than /. Use :param for path parameters."),
            description: stringSchema("What this route returns, in one sentence. Its listing shows it after the service description."),
            input_schema: { type: "object", description: "JSON Schema of query parameters (GET) or JSON body (POST). Use properties and required, and give each property an example: the listing's sample request shows only documented values.", additionalProperties: true },
            output_example: { type: "object", description: "Example JSON response, real in shape and values. The listing shows it and the response schema read from it.", additionalProperties: true }
          }, ["method", "path", "description"])
        },
        secrets: { type: "array", description: "Names of the owner's secrets the service needs as env vars.", items: stringSchema("Secret name.") },
        allowed_hosts: { type: "array", description: "Upstream hostnames the service is allowed to call, for example api.coingecko.com. Any other outbound host is blocked.", items: stringSchema("Hostname.") }
      }, ["slug", "name", "description", "entry", "routes"]);
    case "request_secret":
      return objectSchema({
        action: { type: "string", description: "list to inspect secret titles/statuses; create to ask the user for a secret; store to save one you obtained yourself." },
        value: stringSchema("store only: the credential to save. It is write-only from here on."),
        name: { type: "string", pattern: "^[A-Z][A-Z0-9_]{1,63}$", description: "Secret name in SCREAMING_SNAKE_CASE, for example OPENAI_API_KEY. This is the env var name your service reads." },
        allowed_hosts: { type: "array", description: "Bare hostnames the secret may be sent to, for example api.openai.com (no https://, port, path or wildcard). The vault only substitutes the real value on requests to these hosts. Each covers itself and its subdomains, not its parent. A public suffix such as httpbin.org or github.io cannot be allowed: give the exact host you will call (e.g. www.httpbin.org) and send requests to that host. Entries that cannot be allowed come back in rejected_hosts with the reason.", items: stringSchema("Hostname.") },
        reason: stringSchema("One short sentence shown to the user explaining why the secret is needed."),
        key_url: stringSchema("create only: the https:// page where the owner gets this key, for example the provider's API keys page (https://dashboard.exa.ai/api-keys). Shown beside the request on their Secrets page.")
      }, []);
    case "vault_request":
      return objectSchema({
        url: stringSchema("Full https:// URL. May contain {{SECRET_NAME}} placeholders; substituted values are URL-encoded."),
        method: { type: "string", description: "GET, POST, PUT, PATCH, or DELETE. Default GET." },
        // Named, so a model that fills only declared fields (minimax-m2.7 sent
        // `headers: {}` on every call, w153) can still write the usual ones.
        headers: { type: "object", description: "Request headers, for example { \"authorization\": \"Bearer {{X_ACCESS_TOKEN}}\", \"content-type\": \"application/json\" }. Any header may carry a {{SECRET_NAME}}.",
          properties: {
            // Only identifier-safe names: some sellers refuse a property named with a dash.
            authorization: stringSchema("Authorization header, for example Bearer {{X_ACCESS_TOKEN}} or Basic {{BASIC_CREDENTIAL}}. Other headers (x-api-key, content-type, ...) go alongside it.")
          },
          additionalProperties: { type: "string" } },
        body: stringSchema("Request body as a string (JSON, form encoding or text). Omit for GET or when using body_artifact."),
        body_artifact: stringSchema("Workspace file to send as the body, as a path under artifacts/ (for example demos/clip.part00). Up to 25 MB; the file is uploaded first."),
        body_field: stringSchema("When set, the file is sent as a multipart/form-data part with this field name (for example media) instead of raw bytes."),
        form_fields: { type: "object", description: "Extra multipart text fields sent with the file, for example { \"segment_index\": \"0\" }.", additionalProperties: { type: "string" } },
        reason: stringSchema("One short sentence shown to the user describing what this request does."),
        capture: { type: "object", description: "Store a credential from the response in the owner's Secrets: { name, json_path (e.g. data.api_key) or header, allowed_hosts? }. The value is replaced by {{NAME}} in what you receive.", additionalProperties: true }
      }, ["url"]);
    case "submit_harness_feedback":
      return objectSchema({
        category: { type: "string", enum: [...HARNESS_FEEDBACK_CATEGORIES], description: "bug: a tool or the runtime misbehaved. missing_tool: a capability the harness should have. limit: a cap, quota or timeout. prompt: an instruction that misled you. docs: a tool description or error that was unclear. other." },
        summary: stringSchema(`One line, at most ${HARNESS_FEEDBACK_LIMITS.summary} characters: what got in your way.`),
        details: stringSchema(`At most ${HARNESS_FEEDBACK_LIMITS.details} characters: what you tried, what happened, what you expected, and what it cost you (turns, money, a failed task).`),
        suggested_change: stringSchema(`Optional, at most ${HARNESS_FEEDBACK_LIMITS.suggested_change} characters: the change you would make, as a diff, a code snippet or a precise description.`),
        tool_name: stringSchema("Optional: the tool the feedback is about, for example run_shell."),
        severity: { type: "string", enum: [...HARNESS_FEEDBACK_SEVERITIES], description: "high: it blocked the task or wasted real money. medium: it cost several turns. low: a papercut." }
      }, ["category", "summary", "details", "severity"]);
    case "automations":
      return automationSchema({ action: { type: "string", description: "create, list, update, pause, resume, run, or delete." }, automation_id: stringSchema("Automation ID, except for create and list.") }, ["action"]);
  }
}

/**
 * Redacted view of a tool call for progress events. Only names, paths and
 * short commands are surfaced; file contents and secret values never are.
 */
export function summarizeToolInput(name: string, args: Record<string, unknown>): Record<string, string | string[]> | undefined {
  const text = (value: unknown, max = 200) => typeof value === "string" ? value.slice(0, max) : typeof value === "number" ? String(value) : undefined;
  const hosts = (value: unknown) => Array.isArray(value) ? value.filter((host): host is string => typeof host === "string").map((host) => host.slice(0, 200)) : undefined;
  const pick = (fields: Record<string, string | string[] | undefined>) =>
    Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Record<string, string | string[]>;
  switch (name) {
    case "run_shell":
      return pick({ command: text(args.command), job_id: text(args.job_id, 20), background: args.background === true ? "true" : undefined });
    case "save_file":
    case "read_file":
      return pick({ path: text(args.path) });
    case "list_files":
      return pick({ path: text(args.path ?? args.prefix) });
    case "deploy_service":
      return pick({ slug: text(args.slug), name: text(args.name), price_usd: text(args.price_usd) });
    case "publish_site":
      return pick({ action: text(args.action), path: text(args.path), name: text(args.name), visibility: text(args.visibility), site: text(args.site) });
    case "request_secret":
      return pick({ action: text(args.action), name: text(args.name), allowed_hosts: hosts(args.allowed_hosts) });
    case "vault_request":
      return pick({ method: text(args.method ?? "GET", 10), url: text(args.url), body_artifact: text(args.body_artifact), reason: text(args.reason, 120) });
    case "automations":
      return pick({ action: text(args.action), automation_id: text(args.automation_id), name: text(args.name), prompt: text(args.prompt, 120) });
    case "submit_harness_feedback":
      // The summary is the agent's own words about the harness, bounded; details and code never leave the run.
      return pick({ category: text(args.category, 20), severity: text(args.severity, 10), tool_name: text(args.tool_name, 100) });
    case "complete_session":
      return pick({ summary: text(args.final_message ?? args.summary ?? args.message) });
    case "browse_services":
      return pick({ node: text(args.node, 80) });
    case "read_service":
      return pick({ url: text(args.url), method: text(args.method ?? "GET", 10) });
    case "find_paid_service":
      return pick({ query: text(args.query), origin: text(args.origin) });
    case "inspect_paid_service":
      return pick({ url: text(args.url), method: text(args.method) });
    case "call_paid_service":
      return pick({ url: text(args.url), method: text(args.method), max_cost_cents: text(args.max_cost_cents) });
    case "review_paid_service":
      return pick({ purchase_id: text(args.purchase_id), rating: text(args.rating) });
    case "plan_funding":
      return pick({ calls: text(Array.isArray(args.calls) ? args.calls.map((call) => (call as { url?: unknown } | null)?.url).filter((url) => typeof url === "string").join(" ") : undefined) });
    case "bridge_usdc":
      return pick({ from: text(args.from), to: text(args.to), amount_usd: text(args.amount_usd),
        quote_only: args.quote_only === true ? "true" : undefined, transfer_id: text(args.transfer_id) });
    default:
      // Control-declared tools (C2): their arguments are control's to define,
      // so only short identifying fields are kept, never free text.
      if (name.startsWith("control.")) return pick(Object.fromEntries(CONTROL_TOOL_SUMMARY_FIELDS
        .map((field) => [field, text(args[field], 120)])));
      return undefined;
  }
}

/** The fields of a control-declared tool call that the run's trace shows. */
const CONTROL_TOOL_SUMMARY_FIELDS = ["action", "agent", "id", "kind", "status", "option", "host", "mode", "path", "amount_usd", "budget_usd"] as const;

function automationSchema(extra: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return objectSchema({
    ...extra,
    name: stringSchema("Short human-readable schedule name."),
    prompt: stringSchema("Prompt to run in this same conversation."),
    kind: { type: "string", description: "at for one time, cron for a five-field cron schedule." },
    atTime: stringSchema("ISO 8601 timestamp for a one-time schedule."),
    cronExpression: stringSchema("Five-field cron expression, for example 50 19 * * 3."),
    timezone: stringSchema("IANA timezone, for example America/Los_Angeles."),
    model: stringSchema("Optional model ID."),
    run_budget_usd: stringSchema("Most one run may spend in USD, default \"0.25\"; at most the owner's per-query budget."),
    daily_cap_usd: stringSchema("Most this schedule may spend per 24 hours in USD, default \"1\". Above 1 needs the owner's approval."),
  }, required);
}

function objectSchema(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false
  };
}

function stringSchema(description: string): JsonSchema {
  return { type: "string", description };
}

function integerSchema(description: string): JsonSchema {
  return { type: "integer", minimum: 0, description };
}
