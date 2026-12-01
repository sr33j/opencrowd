- **A run whose work outgrows its price allowance gets room instead of
  compacting the same reads away.** On 2026-12-01 an owner's run on
  `google/gemini-4-neon` compacted for price seven times in ten minutes. Each
  time it lost the saved search results it was checking and read them again,
  and it never wrote its answer. Each compaction made for price alone now
  doubles the history the next one may leave, up to four times the allowance
  (`PRICE_BACKOFF_MAX`, `ContextState.priceCompactions`). A compaction the
  window, the transport or a seller's refusal requires is unchanged (w140).
