- **A run stops moving funds after three refused moves, and says so.** A
  hosted run told "The amount exceeds the available USDC on Base" tried 57
  moves in one run, 27 amounts and three directions, every one refused the
  same way. From the third refusal in a run, `bridge_usdc` answers without
  asking again: nothing moved, carry on with the funds where they are, and
  tell the owner what the refusal said. An unreachable relay does not count.
- **`call_paid_service` reads a URL with a query string and no body with GET.**
  With no method named and none known from a search or inspection, such a
  call was sent as POST; a seller's GET-only search answered HTTP 405 and the
  agent bought a paid search elsewhere for a free one. A body, a named method
  or a known method still decides as before.
