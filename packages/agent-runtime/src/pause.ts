import type { RunOutcome } from "@opencrowd/protocol";

/**
 * What a funds pause says about the call it refused: what the seller wanted
 * for it, and what the wallet can spend, per network, in atomic USDC. The
 * gateway sends it with every `waiting_for_funds` it can price (`fundingPause`
 * in CrowdCode's capability gateway); `held` is null where it is unreadable.
 */
export interface PauseFunding {
  needs: Array<{ network: string; atomicAmount: string }>;
  held: Array<{ network: string; atomicAmount: string | null }>;
}

export class RuntimePause extends Error {
  constructor(readonly outcome: RunOutcome, readonly operationId: string, message: string,
    /** A funds pause's amounts, when the host sent them. */
    readonly funding?: PauseFunding) {
    super(message);
    this.name = "RuntimePause";
  }
}

const atomic = (value: unknown): value is string => typeof value === "string" && /^[0-9]{1,19}$/.test(value);

/** The host's funding detail, or undefined unless every row of it is well formed. */
export function pauseFunding(raw: unknown): PauseFunding | undefined {
  const value = raw as { needs?: unknown; held?: unknown } | undefined;
  if (!value || !Array.isArray(value.needs) || !Array.isArray(value.held) || !value.needs.length || value.needs.length > 8 || value.held.length > 8) return undefined;
  const needs = value.needs.filter((n: any) => typeof n?.network === "string" && atomic(n.atomicAmount))
    .map((n: any) => ({ network: String(n.network), atomicAmount: String(n.atomicAmount) }));
  const held = value.held.filter((h: any) => typeof h?.network === "string" && (h.atomicAmount === null || atomic(h.atomicAmount)))
    .map((h: any) => ({ network: String(h.network), atomicAmount: h.atomicAmount === null ? null : String(h.atomicAmount) }));
  return needs.length === value.needs.length && held.length === value.held.length ? { needs, held } : undefined;
}

/**
 * The refused call's price and what the wallet holds where it is closest to
 * paying it, in US dollars; undefined when no network's holding is known.
 */
export function refusedQuote(funding: PauseFunding | undefined): { needUsd: number; heldUsd: number } | undefined {
  let best: { needUsd: number; heldUsd: number } | undefined;
  for (const need of funding?.needs ?? []) {
    const held = funding!.held.find(h => h.network === need.network)?.atomicAmount;
    if (held === null || held === undefined) continue;
    const quote = { needUsd: Number(need.atomicAmount) / 1e6, heldUsd: Number(held) / 1e6 };
    if (!best || quote.needUsd - quote.heldUsd < best.needUsd - best.heldUsd) best = quote;
  }
  return best;
}
