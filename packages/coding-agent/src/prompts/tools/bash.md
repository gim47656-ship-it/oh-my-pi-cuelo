Persistent bash 5.3.
Each call starts in the session cwd with `set -e` off; use `cwd`, not `cd`{% if hasPty %}; `pty` = interactive{% endif %}.
Internal URIs work as paths for builtins/coreutils, redirects, globs.
{% if isWindows %}PowerShell logic: `write` a `.ps1`, then `powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:/abs/path.ps1`; never `-Command` with PowerShell variables (this shell rewrites them). Windows paths: forward slashes.{% endif %}
{% if hasRead %}Builtins override PATH: help://bash/builtins.{% else %}In-process builtins override PATH: {{ builtins | join(", ") }}.{% endif %}
Run finite commands directly (default deadline {{defaultTimeoutSec}}s).
{% if scopedWorker %}A scoped worker without a job bridge refuses `cmd &`. Run the command normally; a long call can still return a job ID.{% else %}Need the foreground back immediately? Use `cmd &`. Surviving jobs get `proc://` IDs; `nohup` and `disown` do not hide them.{% endif %}
{% if strictJobScope %}Unnamed work needs a finite deadline here; set `timeout` for long jobs.{% else %}An omitted `timeout` limits the foreground command, not its background children. Set a positive `timeout` to bound them; `0` removes the deadline unless `tools.maxTimeout` caps it.{% endif %}
`notify` reports matching output once the command is backgrounded; it does not background the call. Match only lines you'd act on: too many matches switch it off.
Don't truncate output by habit; it is summarized and saved.
{% if approvalPatternsActive %}
`bash.patterns` allow rules auto-approve only one plain, parseable command. These force a prompt: unquoted `|`, `;`, `&`, `<`, `>`, `(`, `)`, `{a,b}`, `#` comments or line breaks; `$` expansions (`$VAR`, `${…}`, `$(…)`, `$((…))`) or backticks outside single quotes; a `!`/`time` prefix; a glob in the command name{% if allowCompoundCommands %}. Exception: a one-line `&&` chain of literal commands that each match an allow rule (no globs, leading `~`, `cd`/`export`/other shell-state builtins, or `sh`/`env`/`sudo`-style wrappers){% endif %}. `$'…'` counts as literal. Prefer separate or parallel calls over pipes, loops and redirects; pass multi-line text single-quoted, not via heredoc or `$(…)`.
{% endif %}
{% if hasLaunch %}
Services:
- Use a unique `name`. No command `timeout`; `pty` defaults to true. `env` supplies per-call variables.
- `ready` needs `name` and a log regex or port (both if given). Host defaults to localhost; `ready.timeout` defaults to 30s.
- `notify` (regex) sends each matching output line as a follow-up while the service runs.
{% if canManageServices %}
- `o2ctl services add <name> <pid|%job>` adopts a job you intentionally backgrounded. NEVER adopt another tool's self-managed daemon.
- `o2ctl services list`, `status <name>`, `logs <name> [--lines N]`, `restart <name>`, `stop <name>`, `detach <name>` (unregisters an adopted service without stopping it).
{% endif %}
{% endif %}
{% if hasMcpMount %}
MCP servers (ephemeral, this session):
- `o2ctl mcp mount <name> -- <cmd> [args]` (stdio; `--cwd`, `--env K=V`) or `--url <url> [--header 'K: V'] [--token T]`; `--replace` swaps a mount. Its tools are announced once mounted. An OAuth server opens its login page for the user; the call waits for the login.
- `o2ctl mcp mount <name>` connects a configured but disabled server; `o2ctl mcp unmount|status|reconnect <name>`, `o2ctl mcp list`.
{% endif %}
{% if timedPromotion %}
Bash and eval share a {{foregroundSeconds}}s foreground window. A non-`pty` command still running then (or just before an earlier deadline) returns a job ID unless the cap is full; its deadline still applies.
{% endif %}
Need a job's outcome? Use `wait`, not `sleep; tail` or `while pgrep`. A build lock? Run the build; let it wait on the lock.
