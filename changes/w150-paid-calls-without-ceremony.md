- **Paying for a service takes one call: no inspect step, no run-long blacklist.**
  Agents reported about twenty ways the paid-call harness made their job
  harder (harness feedback w150): `call_paid_service` refused anything not
  inspected first, inspection refused endpoints that check the body before
  quoting, retries were blocked as duplicates, and an endpoint was barred for
  the run after three failures.
  - `call_paid_service` no longer needs `inspect_paid_service` first. Hosted,
    CrowdCode's gateway quotes the real request; locally the call gets its own
    quote with its body. `inspect_paid_service` is optional, for a schema or
    an exact quote.
  - Without `max_cost_cents`, the owner's spending rules decide (per-call
    limit, budgets, approvals) instead of a body-less probe's price. A stated
    `max_cost_cents` pays any quote at or below it.
  - An earlier inspection or search result matches the same endpoint with
    another query string or a trailing slash.
  - Only an identical request that was charged (or may have been) and failed
    is refused again; any change, including a higher ceiling, is a new
    attempt. No endpoint is barred for the run after failures; the
    no-progress streak and loop checks still end a run going nowhere.
  - Inspection errors say what happened: a host with no DNS address or that
    refused the connection, or a seller that gave no offer without a body
    (and that `call_paid_service` gets the quote from the real request).
  - Hosted calls with a method other than GET or POST are refused up front
    with a clear reason; a funding hint uses the amount the gateway said the
    call needs.
  - Prompts and tool descriptions drop the inspect-first and "results come
    back inspected" ceremony.
