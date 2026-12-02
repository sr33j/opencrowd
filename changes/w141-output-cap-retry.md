- **A tool call cut off by the model's output limit is asked again whole with a larger cap, instead of stopping the run.**
  Every turn asks for 4,096 output tokens. A turn that writes a whole file in one call (a
  service's `index.js` in `save_file`) was cut off at that limit every time, told to "issue a
  shorter tool call", and stopped after four tries with "the model hit its output limit 4
  times in a row" (w141). Now the runtime asks that turn again with four times the cap, up to
  the model's ceiling, and goes back to 4,096 on the next turn.
  - `outputCeilingTokens(window, maxOutput, outputPrice)` in `@opencrowd/protocol`: the
    model's own maximum, an eighth of its window, and what `OUTPUT_RETRY_COST_BUDGET_USD`
    ($0.50) of output buys at its price. Never below the ordinary cap; a model whose output
    price is unknown is never raised. `raisedOutputTokens` grows a cap fourfold to it.
  - The hosted `run.start` model policy carries `maxOutputCeilingTokens`; the hosted provider
    sends `maxOutputTokens` on a raised turn only, and the gateway bounds it. A local run
    derives the ceiling from its model catalogue.
  - The raised cap is part of the checkpointed request (`ContextState.outputTokens`), so a
    paused payment replays with the cap it was bought with. Prose cut off is continued as before.
