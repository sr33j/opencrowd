- **A run near the end of its wallet ends with its answer, not a funds pause, when a cut-off reply is asked again with a larger cap.**
  On 2026-12-03 an owner's chief of staff finished seven minutes of research and wrote its
  report as one reply. It was cut off at 4,096 tokens with nothing kept; the turn was asked
  again with 16,384 (w141), quoted $0.854 against the $0.717 the wallet could spend, and the
  run paused with "Add USDC on Base, then resume" and no answer at all. Now a raised turn the
  wallet cannot reserve is asked again within what it holds, and only a turn at the ordinary
  cap pauses for funds.
  - `fittedOutputTokens(pauses, heldUsd, ordinary)` in `@opencrowd/protocol`: from one funds
    pause, the cap cut in proportion to what the wallet holds; from two, the cap the line
    through them (the quote's fixed part and per-token price) puts within the wallet, less 2%
    and rounded down to 256 tokens. Two refits at most, then the ordinary cap. That run's
    numbers give 13,568, then 11,008; its answer, written after the owner added funds, was
    8,584 tokens.
  - A funds pause from the hosted bridge keeps its `funding` amounts (`RuntimePause.funding`,
    now in `pause.ts`; `worker.ts` still exports it). Nothing is paid for a refused call.
  - A reply cut off with nothing kept is asked again with a note on where a long reply goes:
    a long report in a file with `save_file`, in parts, and a short `complete_session`
    final message that names it. When no larger cap fits, the note says so and the turn is
    asked at the ordinary cap. A later cut-off is not raised past what the wallet refused
    (`ContextState.affordableOutputTokens`) until a turn is not cut off.
