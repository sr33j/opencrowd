- **A hosted agent is told what persists between runs: the workspace and
  `$HOME`, not `/tmp`.** The prompt said installs "persist on this machine",
  but a hosted run may start in a new sandbox. A chief of staff that could not
  use its Taskmarket CLI's home kept a private copy of its keystore in `/tmp`,
  and every scheduled run found it gone (harness feedback, 2026-11-30 to
  12-02). The hosted `Tooling` line now names the two places that persist,
  says a CLI's state in its default place under `$HOME` keeps its permissions,
  and says `/tmp` is emptied (w149).
