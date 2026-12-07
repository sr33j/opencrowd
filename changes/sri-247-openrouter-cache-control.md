- **Claude through OpenRouter is cached from the second call on.** The `openrouter` provider
  sent no `cache_control`, and Anthropic caches only where asked, so every call of a CLI run
  on an `anthropic/*` model paid full input price (SRI-247).
  - A Claude call now carries a top-level `cache_control`, which caches the conversation so
    far on every turn, and a cache point at the end of the system message (or at each of its
    `cachePoints`), so a new session's first call reads the tools and system prompt from the
    last one. This is what the hosted gateway sends.
  - Every other model caches by itself and gets the body it always got.
