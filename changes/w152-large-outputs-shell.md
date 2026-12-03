- **Nothing a tool returns is lost to a cut, and the shell is easier to use for long work (w152).**
  Agents reported a `sed -n` of a 100 kB chunk cut at 58 kB with the rest nowhere, a paid
  service's large HTML body cut, a chart command reported as timed out at 10 s after it had
  written a valid PNG, and twelve `save_file` attempts on one large file all refused.
  - A tool string longer than the model is shown (6,000 characters of a shell stream,
    12,000 of anything else) is written whole to `context/outputs/` in the session, and the
    model gets its head, its tail and the file's path (`output_files`). `run_shell` itself
    streams a stream past 64 kB into such a file (`stdout_file`, `stdout_bytes`), up to 16 MB.
    The folder keeps its newest 256 MB. `complete_session`'s answer is never cut.
  - `read_file` reads a long file in line windows (`offset`, `limit`), says where a long file
    is (`content_file`, `total_lines`), and reads `context/outputs/` and `context/jobs/`.
  - A paid call's receipt (`service-calls/*.json`) keeps the whole text answer; it used to be
    capped at 128k characters like the result.
  - `save_file` with `append: true` writes a file in parts; its description and the
    output-limit nudge say to write a long file that way.
  - `run_shell`'s default timeout is 120 s (was 10 s). A timeout says files may be complete
    and how to run longer. `background: true` starts a job and returns its `job_id`;
    `{job_id, wait_ms}` reports its state, exit code and log tail (`context/jobs/<id>.log`),
    waiting for it to finish; `{job_id, stop: true}` stops it. A run's jobs end with the run.
  - A `cwd` outside the workspace or one that does not exist is refused with the workspace
    and session paths and what to do, instead of "shell cwd must stay inside the workspace"
    or a spawn error. Multi-line commands, heredocs and pipelines run as written (now tested).
