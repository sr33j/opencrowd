- **`read_file` on a binary file answers with its size and the shell path that
  reaches it, not its bytes.** On 2026-11-27 and 2026-12-01 an agent read a
  `.tgz` with `read_file`. The archive's NUL bytes went to the model as
  thousands of tokens of noise, and into the run's events, where CrowdCode's
  database refused them. A file with a NUL byte in its first 8,000 bytes now
  returns `{ binary: true, bytes, shell_path, note }`, and the note points to
  `run_shell` at `artifacts/<path>` (`file`, `tar -tzf`, `unzip -l`, `xxd`).
  Text files, UTF-8 included, read as before (`readArtifactForModel`, w141).
