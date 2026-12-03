import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { BaseServiceDiscovery } from "../src/discovery.js";

/**
 * What inspect_paid_service says when it finds no offer (w150). Production
 * reports: Gondola's and Trezalabs' image endpoints, which check the body
 * before quoting, were "The endpoint does not advertise this method"; two
 * hosts with no DNS address were "Endpoint inspection failed". Neither said
 * what happened, whether anything was paid, or that call_paid_service gets
 * the quote from the real request.
 */
let server: Server;
let base: string;
beforeAll(async () => {
  // A seller that validates the body first: 400 without one, 402 only for a real request.
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (req.method === "POST" && body.includes("prompt")) {
        res.writeHead(402, { "content-type": "application/json" });
        res.end(JSON.stringify({ x402Version: 1, accepts: [] }));
        return;
      }
      res.writeHead(req.method === "POST" ? 400 : 405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: req.method === "POST" ? "prompt is required" : "method not allowed" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const discovery = () => new BaseServiceDiscovery(async () => ({ ok: true, data: { results: [] } }));

it("says a body-checking seller gave no offer without a body, and that call_paid_service quotes the real request", async () => {
  const result = await discovery().inspect({ url: `${base}/v1/images/generations`, method: "POST" });
  expect(result.ok).toBe(false);
  expect(result.error).toContain("gave no payment offer for POST to a request without a body");
  expect(result.error).toContain("call_paid_service with your real request gets the price itself");
  expect(result.error).toContain("Nothing was paid");
  expect(result.error).not.toContain("does not advertise");
});

it("says a host that cannot be reached is unavailable and that nothing was sent or paid", async () => {
  const result = await discovery().inspect({ url: "https://no-such-seller.invalid/api/search", method: "GET" });
  expect(result.ok).toBe(false);
  expect(result.error).toMatch(/is unavailable: (its host has no DNS address|it could not be reached|it did not answer)/);
  expect(result.error).toContain("Nothing was sent to the seller or paid");
});
