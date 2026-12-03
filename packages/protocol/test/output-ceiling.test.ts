import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { OUTPUT_RETRY_COST_BUDGET_USD, contextLimits, fittedOutputTokens, outputCeilingTokens, raisedOutputTokens, type UnaffordableOutputQuote } from "../src/index.js";

/**
 * The output cap a cut-off tool call is asked again with (w141). It is what a
 * seller reserves for the turn and, on BlockRun, half of what it charges
 * whatever is written, so its bounds are money.
 */
const windows = fc.oneof(fc.constant(undefined), fc.integer({ min: 0, max: 5_000_000 }));
const maxOutputs = fc.oneof(fc.constant(undefined), fc.integer({ min: 0, max: 1_000_000 }));
const prices = fc.oneof(fc.constant(undefined), fc.constant(0), fc.constant(Number.NaN),
  fc.double({ min: 0.01, max: 1_000, noNaN: true }));

describe("outputCeilingTokens", () => {
  it("is never below the ordinary cap, and above it only within the model's maximum, an eighth of its window and the cost budget", () => {
    fc.assert(fc.property(windows, maxOutputs, prices, (window, maxOutput, price) => {
      const ordinary = contextLimits(window, maxOutput).outputTokens;
      const ceiling = outputCeilingTokens(window, maxOutput, price);
      expect(Number.isInteger(ceiling)).toBe(true);
      expect(ceiling).toBeGreaterThanOrEqual(ordinary);
      if (ceiling > ordinary) {
        expect(ceiling).toBeLessThanOrEqual(maxOutput!);
        expect(ceiling).toBeLessThanOrEqual(Math.floor(contextLimits(window).contextWindow / 8));
        expect(ceiling * price! / 1_000_000).toBeLessThanOrEqual(OUTPUT_RETRY_COST_BUDGET_USD + 1e-9);
      }
    }));
  });

  it("never raises a model whose output price or maximum is unknown", () => {
    fc.assert(fc.property(windows, maxOutputs, (window, maxOutput) => {
      expect(outputCeilingTokens(window, maxOutput, undefined)).toBe(contextLimits(window, maxOutput).outputTokens);
      expect(outputCeilingTokens(window, undefined, 1)).toBe(contextLimits(window).outputTokens);
    }));
  });

  it("names the ceilings of the models in the incident and the catalogue's extremes", () => {
    // google/gemini-4-neon: $15 a million, 65,536 maximum, a 1,048,576 window.
    expect(outputCeilingTokens(1_048_576, 65_536, 15)).toBe(33_333);
    // openai/gpt-5.6-luna: cheap enough that its own maximum binds.
    expect(outputCeilingTokens(1_050_000, 128_000, 1.2)).toBe(128_000);
    // A $180-a-million model is not raised at all.
    expect(outputCeilingTokens(1_050_000, 128_000, 180)).toBe(4096);
    // A 64,000-token window allows an eighth of itself.
    expect(outputCeilingTokens(64_000, 65_536, 0.5)).toBe(8_000);
  });
});

describe("raisedOutputTokens", () => {
  it("grows fourfold up to the ceiling, never past it, and stays put at it", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 200_000 }), fc.oneof(fc.constant(undefined), fc.integer({ min: 0, max: 1_000_000 })), (current, ceiling) => {
      const raised = raisedOutputTokens(current, ceiling);
      expect(raised).toBeGreaterThanOrEqual(current);
      expect(raised).toBeLessThanOrEqual(current * 4);
      if (raised > current) expect(raised).toBeLessThanOrEqual(ceiling!);
      if (ceiling === undefined || ceiling <= current) expect(raised).toBe(current);
    }));
  });

  it("reaches any ceiling from the ordinary cap in a few turns", () => {
    fc.assert(fc.property(fc.integer({ min: 4096, max: 1_000_000 }), (ceiling) => {
      let cap = 4096, steps = 0;
      while (raisedOutputTokens(cap, ceiling) > cap) { cap = raisedOutputTokens(cap, ceiling); steps += 1; }
      expect(cap).toBe(ceiling);
      expect(steps).toBeLessThanOrEqual(5);
    }));
  });
});

describe("fittedOutputTokens", () => {
  /** A seller's quote: a fixed part for the input, and a price per output token. */
  const sellers = fc.record({
    fixedUsd: fc.double({ min: 0, max: 5, noNaN: true }),
    perMillionUsd: fc.double({ min: 0.05, max: 200, noNaN: true }),
  });
  /** What the runtime does: ask, and while the wallet cannot reserve a raised cap, refit. */
  const askUntilItFits = (quote: (cap: number) => number, heldUsd: number, raised: number, ordinary = 4096) => {
    const pauses: UnaffordableOutputQuote[] = [];
    let cap = raised;
    while (cap > ordinary && quote(cap) > heldUsd) {
      pauses.push({ cap, needUsd: quote(cap) });
      cap = fittedOutputTokens(pauses, heldUsd, ordinary);
    }
    return { cap, asks: pauses.length + 1 };
  };

  it("asks a raised turn again within what the wallet holds, in three asks at most, and keeps most of the raise that fits", () => {
    fc.assert(fc.property(sellers, fc.integer({ min: 8192, max: 128_000 }), fc.double({ min: 0.001, max: 1, noNaN: true }),
      ({ fixedUsd, perMillionUsd }, raised, share) => {
        const quote = (cap: number) => fixedUsd + cap * perMillionUsd / 1e6;
        // A wallet that holds less than the raise needs: anywhere from nearly nothing to nearly all of it.
        const heldUsd = quote(raised) * share;
        fc.pre(heldUsd > 0 && quote(raised) > heldUsd);
        const { cap, asks } = askUntilItFits(quote, heldUsd, raised);
        expect(asks).toBeLessThanOrEqual(3);
        expect(Number.isInteger(cap)).toBe(true);
        expect(cap).toBeGreaterThanOrEqual(4096);
        expect(cap).toBeLessThan(raised);
        // A raise is only ever asked for where it fits; otherwise it is the ordinary cap, which may pause as before.
        if (cap > 4096) expect(quote(cap)).toBeLessThanOrEqual(heldUsd + 1e-12);
        // The largest cap the wallet holds, and what the runtime gives up of it: 2% and a rounding.
        const largest = Math.min(raised - 1, (heldUsd - fixedUsd) / (perMillionUsd / 1e6));
        if (largest * 0.98 - 256 > 4096) expect(cap).toBeGreaterThanOrEqual(Math.min(raised - 256, largest * 0.98 - 256));
      }));
  });

  it("stays below every cap that did not fit, and gives up a raise after two refits or on quotes it cannot read", () => {
    const quotes = fc.array(fc.record({ cap: fc.integer({ min: 1, max: 200_000 }), needUsd: fc.double({ min: 0, max: 10, noNaN: true }) }), { minLength: 0, maxLength: 4 });
    fc.assert(fc.property(quotes, fc.oneof(fc.double({ min: 0, max: 10, noNaN: true }), fc.constant(Number.NaN)), fc.integer({ min: 1, max: 8192 }), (paused, heldUsd, ordinary) => {
      const cap = fittedOutputTokens(paused, heldUsd, ordinary);
      expect(Number.isInteger(cap)).toBe(true);
      if (cap === ordinary) return;
      expect(cap).toBeGreaterThan(ordinary);
      expect(paused.length).toBeGreaterThan(0);
      expect(paused.length).toBeLessThanOrEqual(2);
      for (const q of paused) expect(cap).toBeLessThan(q.cap);
    }));
  });

  it("names the 2026-12-03 run: 16,384 tokens quoted $0.854 against $0.717, and the 8,584-token answer fits", () => {
    // That run's quotes: $0.524 at 4,096 tokens and $0.854 at 16,384.
    const quote = (cap: number) => 0.414 + cap * 26.86e-6;
    const first = fittedOutputTokens([{ cap: 16_384, needUsd: 0.854 }], 0.717, 4096);
    expect(first).toBe(13_568);
    const second = fittedOutputTokens([{ cap: 16_384, needUsd: 0.854 }, { cap: first, needUsd: quote(first) }], 0.717, 4096);
    expect(second).toBe(11_008);
    expect(quote(second)).toBeLessThanOrEqual(0.717);
    expect(second).toBeGreaterThan(8_584);
    // Not even the ordinary cap's $0.524: no raise, and the ordinary cap is asked (and pauses as before).
    expect(fittedOutputTokens([{ cap: 16_384, needUsd: 0.854 }, { cap: 9_472, needUsd: quote(9_472) }], 0.5, 4096)).toBe(4096);
  });
});
