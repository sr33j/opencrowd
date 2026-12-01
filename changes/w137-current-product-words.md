- **Hosted prompts and tool descriptions name today's CrowdCode, and point the owner at links, not tabs.**
  A chief of staff told its owner to "Open the Services tab" a week after that
  page became Deployed, because deploy_service's description and the hosting
  prompt still said "services tab".
  - deploy_service and publish_site: the owner approves a service's signers,
    top-ups, raw secrets and upstream payments, and changes a site's
    visibility, on its page in Deployed, which the result links as `owner_url`;
    agents give the owner that link instead of directions.
  - "Vault" is "Secrets" in what agents read and relay (request_secret,
    vault_request, deploy_service), and "the user's own UI" is their Secrets page.
  - A hosted agent is a CrowdCode agent paying from the wallet CrowdCode gives
    it (in a mission, the mission's one wallet); the Money line no longer says
    the wallet is "sized for the task".
  - publish_site's prompt no longer says a new site is public: it starts internal.
