- **A new session's first model call reads the start of its prompt from cache.** Every hosted
  session started with an uncached call, a third of a short Opus run's cost, because nothing
  marked the part of the prompt that is the same from one session to the next (SRI-242).
  - The system message is ordered from most-shared to least-shared: the fixed text, then the
    capability index (rebuilt nightly) and any install-specific prompt sections, then the
    org's instructions. The index used to sit mid-paragraph, which broke the shared prefix for
    everything after it.
  - `LlmMessage.cachePoints` marks where to cache: after the fixed text, which every agent with
    the same tools shares, and at the end of the system message. The hosted provider sends them
    to the gateway, which places Claude's cache points there; local adapters ignore them.
