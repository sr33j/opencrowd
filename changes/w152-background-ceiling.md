- **A background shell job may run up to the shell's 45-minute ceiling.** It holds nothing up
  while it runs, but it was stopped at the foreground maximum (300 s on the standard tier): on
  production a 750-million-step simulation started as a job was stopped at 300 s (w152). Its
  status now says when it will be stopped (`timeout_ms`). Jobs still end with their run.
