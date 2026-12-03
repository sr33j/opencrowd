- **`vault_request` names the Authorization header, and `request_secret` says
  where the owner gets a key.** minimax-m2.7 sent `headers: {}` on every one of
  its 20 vault_request calls, because the headers object declared no
  properties. It then reported that the vault refuses Authorization headers.
  `headers` now declares `authorization` and still takes any other header.
  `request_secret` action=create takes `key_url`, the page where the owner
  gets the key. CrowdCode's Secrets page links it, and the prompt tells an
  agent to ask this way instead of stopping when a key is missing (w153).
- **`deploy_service` says `quote` is a method on the default export.** Two
  agents read "also export quote(request, env)" as a named export, and the
  deploy was refused. The tool description and the hosting prompt now show
  `export default { async quote(request, env) {...}, async fetch(request, env) {...} }`.
  They also say that a deployed service is callable at once, that calling
  your own service is a free owner test in which `env.CROWDCODE.payer` is the
  agent's own wallet and `env.CROWDCODE.owner_test` is true, and that
  `org_services action=status` shows each service's approvals (w153).
