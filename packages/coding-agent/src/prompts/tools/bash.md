Persistent bash 5.3.
Each call starts in the session cwd with `set -e` off; use `cwd`, not `cd`{% if hasPty %}; `pty` = interactive{% endif %}.
Internal URIs work as paths for builtins/coreutils, redirects, globs.
{% if isWindows %}PowerShell logic: `write` a `.ps1`, then `powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:/abs/path.ps1`; never `-Command` with PowerShell variables (this shell rewrites them). Windows paths: forward slashes.{% endif %}
{% if hasRead %}Builtins override PATH: help://bash/builtins.{% else %}In-process builtins override PATH: {{ builtins | join(", ") }}.{% endif %}
{% if asyncEnabled %}
async defers results, NOT deadline ({{defaultTimeoutSec}}s); timeout:0 long jobs unless `tools.maxTimeout` caps it; watchers SHOULD set a finite timeout.
`notify` (regex; implies `async`) sends each matching output line as a follow-up while the job runs, ahead of its result. Match only lines you'd act on: too many matches switch it off.
{% endif %}
NEVER habitually truncate; output saved/summarized.
{% if approvalPatternsActive %}
`bash.patterns` allow rules auto-approve only one plain, parseable command. These force a prompt: unquoted `|`, `;`, `&`, `<`, `>`, `(`, `)`, `{a,b}`, `#` comments or line breaks; `$` expansions (`$VAR`, `${…}`, `$(…)`, `$((…))`) or backticks outside single quotes; a `!`/`time` prefix; a glob in the command name{% if allowCompoundCommands %}. Exception: a one-line `&&` chain of literal commands that each match an allow rule (no globs, leading `~`, `cd`/`export`/other shell-state builtins, or `sh`/`env`/`sudo`-style wrappers){% endif %}. `$'…'` counts as literal. Prefer separate or parallel calls over pipes, loops and redirects; pass multi-line text single-quoted, not via heredoc or `$(…)`.
{% endif %}
{% if hasLaunch %}
Services:
- unique name; ready needs name, no async/timeout; env exported; pty=true.
- ready: log regex/port (both if given); host localhost, timeout 30s.
- `notify` (regex) sends each matching output line as a follow-up while the service runs.
- `o2ctl services add <name> <pid|%job>` adopts a job you intentionally backgrounded. NEVER adopt another tool's self-managed daemon.
- `o2ctl services list`, `status <name>`, `logs <name> [--lines N]`, `restart <name>`, `stop <name>`, `detach <name>` (unregisters an adopted service without stopping it).
{% endif %}
{% if hasMcpMount %}
MCP servers (ephemeral, this session):
- `o2ctl mcp mount <name> -- <cmd> [args]` (stdio; `--cwd`, `--env K=V`) or `--url <url> [--header 'K: V'] [--token T]`; `--replace` swaps a mount. Its tools are announced once mounted. An OAuth server opens its login page for the user; the call waits for the login.
- `o2ctl mcp mount <name>` connects a configured but disabled server; `o2ctl mcp unmount|status|reconnect <name>`, `o2ctl mcp list`.
{% endif %}
{% if autoBackgroundEnabled %}
Non-pty: named background job after {{autoBackgroundSeconds}}s or timeout-1s; keeps deadline. Except client-terminal/job-cap. Auto-delivery; NEVER poll.
{% endif %}
