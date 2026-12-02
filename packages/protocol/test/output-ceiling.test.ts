import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { OUTPUT_RETRY_COST_BUDGET_USD, contextLimits, outputCeilingTokens, raisedOutputTokens } from "../src/index.js";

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
