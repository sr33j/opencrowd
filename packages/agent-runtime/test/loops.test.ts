import fc from "fast-check";
import { expect, it } from "vitest";
import { shellSteps } from "../src/loops.js";

/**
 * How loops.ts reads a shell command: which steps it takes. A repeat is a call
 * whose every step the run already made, so a step must be the whole command
 * a quoted script belongs to, never a fragment that another script shares.
 */
const script = fc.string({ unit: fc.constantFrom("a", "b", "x", "=", "(", ")", " ", ";", "&&", "|", "\n", "[", "\"", "$") , minLength: 1, maxLength: 40 })
  .map((text) => text.replaceAll("'", ""));

it("a single-quoted script is one step, whatever separators it holds, and two different scripts are two steps", () => {
  fc.assert(fc.property(script, script, (a, b) => {
    const one = shellSteps(`python3 -c '${a}'`);
    expect(one).toHaveLength(1);
    if (a !== b) expect(shellSteps(`python3 -c '${b}'`)).not.toEqual(one);
  }));
});

it("a step is the same however it is wrapped: timeout, redirections, flag order and a filter after a pipe", () => {
  fc.assert(fc.property(fc.constantFrom("start", "inbox --actions-only", "task get TSK-7"), fc.integer({ min: 1, max: 120 }), (sub, seconds) => {
    const plain = shellSteps(`taskmarket --network base ${sub}`);
    expect(shellSteps(`timeout ${seconds}s taskmarket ${sub} --network base 2>&1 | head -40`)).toEqual(plain);
  }));
});

it("named cases from production (runs 68255ef1, a3adc073)", () => {
  // Two extractors of the same task: the same fetch, two scripts.
  const fetch = "taskmarket --network base task get TSK-DZXDQ4GA";
  expect(shellSteps(`${fetch} | python3 -c 'import json,sys; d=json.load(sys.stdin)["data"]; print(d["id"])'`)).toEqual(shellSteps(fetch));
  expect(shellSteps(`python3 -c 'import json; print(1)'`)).not.toEqual(shellSteps(`python3 -c 'import json; print(2)'`));
  // Echoes and checks are not steps; a heredoc is its body.
  expect(shellSteps("command -v taskmarket && echo '--- x; y ---' && taskmarket --help")).toEqual(shellSteps("taskmarket --help"));
  expect(shellSteps("python3 - <<'PY'\nimport json; print(1)\nPY")).not.toEqual(shellSteps("python3 - <<'PY'\nimport json; print(2)\nPY"));
});
