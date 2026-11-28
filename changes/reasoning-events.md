- **A hosted run shows the model's reasoning between its steps.** Where the
  model's provider returns its reasoning readable (OpenAI summaries and Claude
  thinking through OpenRouter, Venice's readable part, open models'
  `reasoning_content`), the runtime emits it as `assistant.reasoning` events
  under the model call's id, as it arrives or whole for an answer that came in
  one body, before the steps the call led to. Housekeeping turns show none.
  - Protocol: `assistant.reasoning` `{ reasoningId, delta, turn }`;
    `MAX_REASONING_CHARS` bounds one call's reasoning.
  - Hosted provider: reads the bridge's `reasoning` NDJSON lines
    (`onReasoningDelta`) and an answer's `reasoning` field.
