- **`deploy_service` tells an agent how buyers find a service, and takes
  `tags`.** Coinbase's x402 directory ranks a listing by its title,
  description and URL, and best when all three name the same product in the
  words a buyer searches for. The tool now asks for:
  - a `name` buyers would search for, at most 32 plain ASCII characters,
    which is all x402 allows for a title;
  - a `description` whose first sentence says what the buyer gets;
  - a `slug` and route paths in the same words;
  - an example for every input property, and an output example for every
    route.

  The new `tags` argument takes up to five discovery tags. CrowdCode lists the
  service under them.
