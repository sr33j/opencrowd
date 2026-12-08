- **A hosted model call offers eight core tools; the rest load on request (SRI-243).**
  Every hosted call used to carry every tool and the prompt text about each: a
  chief of staff sent 31 tools in about 22.8k tokens before the task said a
  word, a Personal agent 23 in about 16.7k. Now each call offers `run_shell`,
  `read_file`, `save_file`, `complete_session`, `find_paid_service`,
  `call_paid_service`, `inspect_paid_service` and `browse_services`, plus
  `load_tools` and `use_tool`: about 10.1k and 8.1k tokens.
  - The system prompt lists the other tools by name with a few words each.
    `load_tools` returns a tool's description, parameters and the rules that
    used to sit in the system prompt (deploy_service, publish_site, secrets,
    vault_request, bridge_usdc, plan_funding, automations, harness feedback,
    request_service); `use_tool` calls it.
  - The tools array is the same on every call of a session and for every role,
    so loading a tool never moves the start of the request or loses its
    prompt cache.
  - A `use_tool` call is unwrapped into the call it stands for before anything
    else sees it: standing rules, the spending guard, wrap-up and the trace see
    the real tool. A `use_tool` call to a tool not loaded yet is not run; its
    definition comes back instead. A wrap-up that lets the run file a request
    carries that tool's definition, since its last turn has no room to load it.
  - The hosted prompt now says free first up front: a fact the public web gives
    away comes from a free API with one curl before any paid search. With the
    paid-service tools four of ten on every call, the release gate's free
    weather task bought a forecast twice without it.
  - Local runs are unchanged.
