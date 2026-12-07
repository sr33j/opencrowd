- **A hosted run keeps the output cap its host starts it with, so a reasoning model is not raised from 4,096 to the cap it already had.**
  CrowdCode now starts a reasoning model's run (GLM 5.3 Flash, GPT-6 Luna, Gemini 4 Neon) at
  16,384 output tokens, or the model's own maximum if lower, because its thinking counts
  against the cap and 4,096 cut it off (SRI-244). The runtime clamped the run's
  `modelPolicy.maxOutputTokens` to 4,096, so a cut-off turn was "raised" to the 16,384 it had
  just been bought with and the note named the wrong cap. Now the host's cap is every turn's,
  within an eighth of the window, and a cut-off turn is raised fourfold from it.
  - `runAgentTask`'s `maxOutputTokens` is passed to `contextLimits` as the requested output.
    A run without it (the CLI) still asks for 4,096 or the model's maximum, whichever is lower.
