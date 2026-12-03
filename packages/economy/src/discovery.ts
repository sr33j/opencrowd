import { checkEndpointSchema, discoverOriginSchema } from "@agentcash/discovery";
import type { PaymentNetwork } from "@opencrowd/core";
import { deadline, DeadlineExceeded, withDeadline } from "@opencrowd/protocol";
import type { PaymentRail } from "./agentcash.js";
import type { ServiceSearch } from "./crowdcode.js";
import type { McpCallResult } from "./mcp.js";
import { BASE_NETWORK, classifyOffer, describeRails, localRails, NETWORK_CAIP2, networkLabel, payableNetworks, RAIL_NETWORK, selectOffer, type OfferNetwork, type ServiceOffer, quotedPrices } from "./offers.js";

/**
 * One unauthenticated probe of a stranger's endpoint. The abort signal below
 * asks for the same thing; this is what holds when the signal cannot be
 * honoured, which is the case that cost run 47a629fc its nine minutes.
 */
export const PROBE_DEADLINE_MS = 15_000;
/**
 * The whole probe sweep behind one search or origin listing. Candidates come
 * from third-party catalogs, so the count is not ours to choose: without a
 * shared budget a search costs as much as the slowest endpoints in a
 * directory, multiplied by however many of them a catalog happens to list.
 */
export const VERIFY_SWEEP_DEADLINE_MS = 60_000;
/** One catalog query (AgentCash) or one ranking call (CrowdCode). */
export const CATALOG_DEADLINE_MS = 45_000;

/** CrowdCode's cross-chain ranking of a search (`find_service`), supplied by the gateway when CrowdCode is on. */
export type ServiceRanker = (search: ServiceSearch) => Promise<McpCallResult>;

export interface SearchOptions {
  limit?: number;
  broad?: boolean;
  /** Rank across chains with CrowdCode; without it AgentCash's order stands. */
  rank?: ServiceRanker;
  /**
   * The owner's need in a sentence (w107 phase 1): CrowdCode rewrites it into
   * capability queries and picks the endpoints that fit, or says none does.
   */
  task?: string;
}

/** Where a search result keeps the probe it was verified with (see EconomyGateway.adoptProbed). */
export const PROBE = Symbol.for("opencrowd.discovery.probe");

export const NONE_FIT_NOTE = "CrowdCode read the task and found no paid service that does it. Don't guess at endpoints: do what you can with free tools, tell the owner what is missing, and record the need with request_service.";

export const RANKED_NOTE = "Ranked by CrowdCode across Base, Solana and Tempo (AgentCash, Coinbase's x402 catalog, MPP catalog and CrowdCode reviews): quality, then effective price on best_network (about $0.03 more when USDC must move there first), then your balance. `networks` are where each can be paid; between equal fits, prefer one you already hold USDC on. transfer_needed: move USDC between your own networks first if you can, else say which network needs funds. Each result was probed just now: call it directly with call_paid_service and the fields in `input`.";

export interface DiscoveryOptions {
  /** Preferred settlement network when a service offers several (default base). */
  paymentNetwork?: PaymentNetwork;
  /** Rails the payer settles (default: the CLI's, see localRails). */
  rails?: readonly PaymentRail[];
  /** The payer picks the network at payment time (the hosted gateway), so the quote is the ceiling across payable offers. */
  negotiated?: boolean;
  /** Spendable USDC per network: chooses among a service's offers and informs search ranking. */
  balances?: () => Promise<Partial<Record<OfferNetwork, number>>>;
}

const NO_OFFER_NEXT = "Many sellers check the body before they quote: call_paid_service with your real request gets the price itself (the owner's spending rules still apply), or inspect again with sample_body for an exact quote.";

/**
 * What an inspection that found nothing should say: the host could not be
 * reached (DNS, refused connection, timeout), or it answered and asked for no
 * payment. "Endpoint inspection failed" said neither (w150).
 */
export async function whyNoOffer(url: string, method: string, withBody: boolean, message?: string): Promise<string> {
  let reached: string;
  try {
    const response = await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(8_000) });
    await response.body?.cancel().catch(() => undefined);
    reached = `it answered HTTP ${response.status}${message ? ` (${message})` : ""}`;
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    const code = cause?.code ?? (error as Error).name;
    const unreachable = code === "ENOTFOUND" || code === "EAI_AGAIN" ? "its host has no DNS address"
      : code === "ECONNREFUSED" ? "its host refused the connection"
      : code === "TimeoutError" || code === "UND_ERR_CONNECT_TIMEOUT" ? "it did not answer within 8 seconds"
      : `it could not be reached (${cause?.message ?? (error as Error).message})`;
    return `${url} is unavailable: ${unreachable}. Nothing was sent to the seller or paid; check the URL, or use another service.`;
  }
  return `${url} gave no payment offer for ${method}${withBody ? " with this sample_body" : " to a request without a body"} (${reached}). ${NO_OFFER_NEXT} Nothing was paid.`;
}

/** One discovery implementation for both homes. Search ranking comes from
 * AgentCash; actual endpoint offers determine eligibility, never URL keywords. */
export class BaseServiceDiscovery {
  private cache = new Map<string, { until: number; data: Record<string, any> }>();
  private readonly rails: readonly PaymentRail[];
  constructor(
    private readonly searchApi: (query: string, options: { limit?: number; broad?: boolean; page?: number }) => Promise<McpCallResult>,
    private readonly options: DiscoveryOptions = {}
  ) {
    this.rails = options.rails ?? localRails(options.paymentNetwork);
  }

  async inspect(input: { url: string; method?: string; body?: unknown }, budgetMs = PROBE_DEADLINE_MS): Promise<McpCallResult> {
    const key = `${input.method ?? "POST"} ${input.url}`;
    const cached = this.cache.get(key);
    if (input.body === undefined && cached && cached.until > Date.now()) return { ok: true, data: cached.data };
    if (budgetMs <= 0) return { ok: false, error: "Endpoint inspection ran out of time before it started" };
    let result;
    try {
      result = await withDeadline(() => checkEndpointSchema({ url: input.url, probe: true,
        sampleInputBody: input.body && typeof input.body === "object" ? input.body as Record<string, unknown> : undefined,
        signal: AbortSignal.timeout(Math.min(10000, budgetMs)) }), budgetMs, `probe of ${originOf(input.url)}`);
    } catch (error) {
      if (!(error instanceof DeadlineExceeded)) throw error;
      return { ok: false, error: `${originOf(input.url)} did not answer the inspection probe within ${Math.round(budgetMs / 1000)}s` };
    }
    const method = (input.method ?? "POST").toUpperCase();
    if (!result.found) return { ok: false, error: await whyNoOffer(input.url, method, input.body !== undefined, result.message) };
    const advisory = result.advisories.find(a => a.method === method);
    if (!advisory) {
      // Not a refusal to call it (w150): many sellers check the body before
      // they quote, so a probe without one sees no offer for their method.
      const paid = result.advisories.filter((a) => (a.paymentOptions ?? []).length > 0).map((a) => a.method);
      const others = result.advisories.map((a) => a.method);
      return { ok: false, error: `${input.url} gave no payment offer for ${method}${input.body === undefined ? " to a request without a body" : " with this sample_body"}`
        + `${paid.length ? `; it offers payment for ${paid.join(", ")}` : others.length ? `; it answers ${others.join(", ")} without asking for payment` : ""}. `
        + `${NO_OFFER_NEXT} Nothing was paid.` };
    }
    // x402 `accepts` and MPP `WWW-Authenticate: Payment` challenges arrive as one list.
    const offers = (advisory.paymentOptions ?? []).map((option) => classifyOffer(option as Record<string, any>));
    const offer = await this.select(offers);
    const payable = offers.filter((candidate) => candidate.rail !== "unsupported" && this.rails.includes(candidate.rail));
    const ceiling = this.options.negotiated && offer ? Math.max(...payable.map((candidate) => candidate.price_usd ?? 0)) : offer?.price_usd;
    const read = ["siwx", "unprotected"].includes(advisory.authMode ?? "");
    const data = { endpoint: input.url, method: advisory.method, rail: offer ? offer.rail : read ? "x402-base" : "unsupported",
      payable: !!offer, authMode: advisory.authMode, network: offer?.network_name ? NETWORK_CAIP2[offer.network_name] : undefined,
      // The payee of the selected offer: receipts on some rails (x402 Solana) omit it, and reviews need it.
      ...(offer?.pay_to ? { pay_to: offer.pay_to } : {}),
      price_usd: offer ? ceiling ?? 0 : read ? 0 : undefined,
      // price_usd is the most the gateway may pay; tell the owner the cheapest offer (SRI-163).
      ...(offer && payable.length > 1 && quotedPrices(payable).max_usd !== undefined ? { price_from_usd: quotedPrices(payable).from_usd } : {}),
      ...(offers.length ? { offers: offers.map((candidate) => ({ network: candidate.network_name ?? candidate.network, protocol: candidate.protocol,
        price_usd: candidate.price_usd, ...(candidate.scheme ? { scheme: candidate.scheme } : {}), payable: payable.includes(candidate),
        ...(candidate.free ? { free: true } : {}) })) } : {}),
      ...(offer?.free ? { free: true } : {}),
      input_schema: advisory.inputSchema, output_schema: advisory.outputSchema, description: advisory.summary,
      note: read ? "Read with read_service; wallet authentication is automatic. Never resubmit a pending generation job." : this.note(offers, offer) };
    if (input.body === undefined) this.cache.set(key, { until: Date.now() + 60000, data });
    return { ok: true, data };
  }

  /** Balances are read only when they can change the choice: several networks are payable. */
  private async select(offers: ServiceOffer[]): Promise<ServiceOffer | undefined> {
    const selection = { preferred: this.options.paymentNetwork, rails: this.rails };
    const networks = payableNetworks(offers, this.rails);
    const needsBalances = !this.options.negotiated && this.options.balances && networks.length > 1;
    const balances = needsBalances ? await this.options.balances!().catch(() => undefined) : undefined;
    return selectOffer(offers, { ...selection, balances });
  }

  private note(offers: ServiceOffer[], offer: ServiceOffer | undefined): string {
    const quote = "Inspect with sample_body for the exact quote.";
    // Said first and flatly: on 2026-11-04 an agent read "tempo, $0, payable"
    // as "needs money on Tempo" and moved a dollar there for a free call.
    if (offer?.free)
      return `Free: this endpoint asks only for proof of which wallet is calling (a zero-amount MPP challenge on ${offer.network_name ?? "Tempo"}). Calling it signs that proof; nothing is paid and no balance is needed on ${offer.network_name ?? "that network"} or anywhere else, so never move funds for it. Call it with call_paid_service.`;
    if (!offer) {
      const offered = [...new Set(offers.map(networkLabel))];
      return `${offered.length ? `This service offers ${offered.join(", ")}` : "This service advertises no recognised payment option"}; payable here: ${describeRails(this.rails)}. ${quote}`;
    }
    if (this.options.negotiated) {
      const payable = offers.filter((candidate) => candidate.rail !== "unsupported" && this.rails.includes(candidate.rail));
      const networks = payableNetworks(offers, this.rails).map((name) => {
        const price = payable.filter((candidate) => candidate.network_name === name).map((candidate) => candidate.price_usd ?? 0).sort((a, b) => a - b)[0];
        return `${networkLabel({ ...offer, network_name: name, rail: "x402-base" })}${price !== undefined ? ` ($${price.toFixed(price < 0.01 ? 4 : 2)})` : ""}`;
      });
      const one = networks.length > 1 ? " Any one of these networks covering the price is enough: no move is needed while one of them does." : "";
      return `Payable on ${networks.join(", ")}. The hosted gateway pays the cheapest of them that your spendable balance on that network covers, Base first on a tie; price_usd is the ceiling across them.${one} ${quote}`;
    }
    const preferred = this.options.paymentNetwork ?? "base";
    const reason = payableNetworks(offers, this.rails).includes(preferred) ? `your ${preferred} balance does not cover it` : `${preferred} is not offered`;
    return `Pays ${networkLabel(offer)}${offer.network_name === preferred ? "" : ` (${reason})`}. ${quote}`;
  }

  /**
   * Probe candidates in order and keep the first `limit` this payer can
   * settle, within one shared time budget.
   *
   * `incomplete` is true when the budget ran out with candidates left. The
   * caller says so in the note: a short list of real, payable services is a
   * usable answer, and far better than the nine-minute silence this sweep used
   * to be capable of. Returning nothing at all would not be.
   */
  private async verified(candidates: any[], limit: number, budgetMs = VERIFY_SWEEP_DEADLINE_MS) {
    const services: any[] = [];
    const budget = deadline(budgetMs);
    let incomplete = false;
    // Small batches bound probes without serializing a whole provider catalog.
    for (let i = 0; i < candidates.length && services.length < limit; i += 4) {
      if (budget.expired()) { incomplete = true; break; }
      const batch = await Promise.all(candidates.slice(i, i + 4).map(async c => {
        try {
          const endpoint = c.endpoint ?? new URL(c.path, typeof c.origin === "string" ? c.origin : c.origin?.url).href;
          // Catalogs do not always name the method: try POST, then GET.
          let method = c.method ?? "POST";
          let inspection = await this.inspect({ url: endpoint, method }, budget.slice(PROBE_DEADLINE_MS));
          if (!inspection.ok && !c.method) inspection = await this.inspect({ url: endpoint, method: method = "GET" }, budget.slice(PROBE_DEADLINE_MS));
          const schema = inspection.data as any;
          if (!inspection.ok || !schema?.payable) return undefined;
          // Every network this service can be paid on, so a caller short on
          // one can prefer an equal service it already funds over a transfer.
          const networks = Array.isArray(schema.offers)
            ? [...new Set(schema.offers.filter((offer: any) => offer.payable).map((offer: any) => String(offer.network)))]
            : [];
          const service: Record<string, unknown> = { endpoint, method, name: c.summary ?? c.name,
            price_usd: schema.price_usd, payment_provider: schema.rail === "mppx" ? "mppx" : "x402", network: schema.network ?? BASE_NETWORK,
            ...(networks.length ? { networks } : {}), payable: true };
          // The probe itself rides along (non-enumerable, never shown as is): the
          // gateway records it as this endpoint's inspection and shows its
          // input fields, so the agent can call a result without inspecting it
          // again (w107 phase 0).
          const result = c.ranking ? { ...service, ...ranked(c.ranking, schema) } : service;
          Object.defineProperty(result, PROBE, { value: schema, enumerable: false });
          return result;
        } catch { return undefined; }
      }));
      services.push(...batch.filter(Boolean));
    }
    // A budget that ran out inside the last batch leaves probes unanswered too.
    if (budget.expired() && services.length < limit) incomplete = true;
    return { services: services.slice(0, limit), incomplete };
  }

  /** What the model is told when the probe budget cut a candidate list short. */
  private partialNote(incomplete: boolean): string {
    return incomplete
      ? " Some candidates were still being probed when the search's time budget ran out, so this list is partial; search again or narrow the query if nothing here fits."
      : "";
  }

  /** The networks this payer settles, as CrowdCode names them. */
  private networks(): string[] {
    return [...new Set(this.rails.filter((rail) => rail !== "unsupported").map((rail) => RAIL_NETWORK[rail as Exclude<PaymentRail, "unsupported">]))];
  }

  /**
   * AgentCash search, ranked across chains by CrowdCode when a ranker is
   * supplied: CrowdCode adds Coinbase's x402 catalog, the MPP catalog and its
   * reviewed services, then orders everything by quality, effective price and
   * balance. Without a ranker, or if ranking fails, AgentCash's order stands.
   */
  async search(query: string, options: SearchOptions = {}): Promise<McpCallResult> {
    const limit = Math.min(20, Math.max(1, options.limit ?? 8));
    const { rank, task, ...searchOptions } = options;
    // Each leg is bounded on its own: a catalog that stops answering must cost
    // this search one wait, not the whole tool call.
    const [result, balances] = await Promise.all([
      bounded(() => this.searchApi(query, { ...searchOptions, limit: Math.min(50, limit * 3) }), CATALOG_DEADLINE_MS, "AgentCash search"),
      rank && this.options.balances
        ? withDeadline(() => this.options.balances!(), CATALOG_DEADLINE_MS, "wallet balance read").catch(() => undefined)
        : Promise.resolve(undefined)
    ]);
    const candidates = result.ok ? searchResults(result.data) : [];
    if (rank) {
      const ranking = await bounded(() => rank({ query, ...(task ? { task } : {}), networks: this.networks(), ...(balances ? { balances } : {}),
        candidates: candidates.map(agentCashCandidate).filter((candidate): candidate is Record<string, unknown> => candidate !== undefined),
        limit: Math.min(25, limit * 2) }), CATALOG_DEADLINE_MS, "CrowdCode ranking");
      const ranked = ranking.data as { services?: unknown; none_fit?: unknown; queries?: unknown } | undefined;
      const services = ranked?.services;
      // CrowdCode's model read the task and found nothing that does it: say so instead of offering near misses.
      if (ranking.ok && ranked?.none_fit === true && Array.isArray(services) && !services.length)
        return { ok: true, data: { services: [], none_fit: true, ...(Array.isArray(ranked.queries) ? { searched: ranked.queries } : {}), note: NONE_FIT_NOTE } };
      if (ranking.ok && Array.isArray(services)) {
        const ordered = services.filter((service: any) => typeof service?.endpoint === "string")
          .map((service: any) => ({ endpoint: service.endpoint, method: service.method ?? undefined, name: service.name, ranking: service }));
        const verified = await this.verified(ordered, limit);
        return { ok: true, data: { services: verified.services, note: `${RANKED_NOTE}${this.partialNote(verified.incomplete)}` } };
      }
    }
    if (!result.ok) return result;
    const verified = await this.verified(candidates, limit);
    return { ok: true, data: { services: verified.services,
      note: `AgentCash discovery${rank ? " (CrowdCode ranking unavailable)" : ""}, verified ${describeRails(this.rails)}. New/unreviewed services are allowed. Each result was probed just now: call it directly with the fields its input lists.${this.partialNote(verified.incomplete)}` } };
  }

  async discoverEndpoints(origin: string): Promise<McpCallResult> {
    let result;
    try {
      result = await withDeadline(() => discoverOriginSchema({ target: origin, signal: AbortSignal.timeout(10000) }),
        PROBE_DEADLINE_MS, `discovery of ${origin}`);
    } catch (error) {
      if (!(error instanceof DeadlineExceeded)) throw error;
      return { ok: false, error: `${origin} did not answer its discovery document within ${Math.round(PROBE_DEADLINE_MS / 1000)}s` };
    }
    if (!result.found) return { ok: false, error: result.message ?? "Provider discovery failed" };
    const candidates = result.endpoints.filter(e => e.protocols?.some(protocol => protocol === "x402" || protocol === "mpp")).map(e => ({ ...e, origin: result.origin }));
    const verified = await this.verified(candidates, 50);
    return { ok: true, data: { services: verified.services, guidance: result.guidance,
      reads: result.endpoints.filter(e => ["siwx", "unprotected"].includes(e.authMode ?? "")),
      note: "Use read_service to poll job URLs. Do not buy the same generation twice." } };
  }
}

/**
 * One catalog call as a result rather than an exception: a directory that is
 * slow, down or rude is an ordinary condition of discovery, and the search
 * still has the other catalog's answer to offer.
 */
function bounded(work: () => Promise<McpCallResult>, timeoutMs: number, stage: string): Promise<McpCallResult> {
  return withDeadline(work, timeoutMs, stage).catch((error: Error): McpCallResult => ({ ok: false, error: error.message }));
}

/** The origin of a URL, for an error message that names the slow party. */
function originOf(url: string): string {
  try { return new URL(url).origin; } catch { return url; }
}

function searchResults(raw: any): any[] {
  const body = raw?.results?.results ? raw.results : raw?.data?.results ? raw.data : raw;
  return Array.isArray(body?.results) ? body.results : Array.isArray(body?.services) ? body.services : [];
}

/** An AgentCash search result as a CrowdCode ranking candidate. */
function agentCashCandidate(result: any): Record<string, unknown> | undefined {
  try {
    const endpoint = result.endpoint ?? new URL(result.path, typeof result.origin === "string" ? result.origin : result.origin?.url).href;
    const usage = result.signals?.originUsage?.uniqueUserCount;
    return { endpoint, method: result.method, name: result.summary ?? result.name, source: "agentcash",
      ...(result.price !== undefined ? { price_usd: Number.parseFloat(String(result.price)) || undefined } : {}),
      ...(Array.isArray(result.origin?.protocols) ? { protocols: result.origin.protocols } : {}),
      ...(typeof usage === "number" ? { unique_payers: usage } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * CrowdCode's ranking fields for a verified service. `network` stays what this
 * payer would pay on; `best_network` is CrowdCode's choice when the endpoint offers it.
 */
function ranked(ranking: any, schema: any): Record<string, unknown> {
  const best = ranking.best ?? {};
  const offered = Array.isArray(schema.offers) && schema.offers.some((offer: any) => offer.payable && offer.network === best.network);
  const quality = ranking.quality ?? {};
  return {
    rank: ranking.rank,
    ...(offered ? { best_network: best.network } : {}),
    ...(typeof best.effective_price_usd === "number" ? { effective_price_usd: best.effective_price_usd } : {}),
    ...(best.transfer_needed ? { transfer_needed: true } : {}),
    quality: { score: quality.score, n_eff: quality.n_eff, reviews: quality.num_reviews, verified_reviews: quality.num_verified_reviews,
      ...(quality.unique_payers_30d != null ? { payers_30d: quality.unique_payers_30d } : {}),
      ...(quality.below_floor ? { below_floor: true } : {}) },
    sources: ranking.sources,
    // Search over CrowdCode's index (C13): the tier and why, the model and capability, and whether the draw is exploring.
    ...(typeof ranking.tier === "string" ? { tier: ranking.tier } : {}),
    ...(typeof ranking.why === "string" ? { why: ranking.why } : {}),
    // Why CrowdCode's model picked it for this task (w107 phase 1).
    ...(typeof ranking.fit === "string" && ranking.fit ? { fit: ranking.fit } : {}),
    ...(ranking.explore === true ? { explore: true } : {}),
    ...(typeof ranking.model === "string" ? { model: ranking.model } : {}),
    ...(typeof ranking.capability === "string" ? { capability: ranking.capability } : {})
  };
}
