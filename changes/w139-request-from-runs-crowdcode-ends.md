- **A run CrowdCode ends after a long streak of failures may still ask for the service it lacked.**
  Runs that never reached complete_session never met the request reflection: in the fortnight
  to 2026-12-01, completed runs filed 136 service requests and every other ending filed 4.
  - When CrowdCode wraps a run up (12 turns in a row with nothing working, or a loop), the
    last-turn instruction also asks, once, for one `request_service` for a paid external
    service that would have let it finish, and sends a gap in CrowdCode's own tools to
    `submit_harness_feedback`. Only those two run then, once each, beside `complete_session`;
    the wrap-up takes no extra turn.
  - Asked only of a run that earned it (it bought something, a tool failed or it took many
    turns), only when CrowdCode is on, and never when the run has already filed one.
  - A hosted run at its turn ceiling hands off and is asked nothing. Failures, spent budgets
    and cancels cannot take a turn and are not asked.
