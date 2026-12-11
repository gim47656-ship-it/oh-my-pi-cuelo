One cell/call; state survives compaction.{% if spawns %} Children separate.{% endif %}
A cell without `timeout` stops after {{timeoutDefault}}s{% if timeoutRaisable %}; pass a larger `timeout` for slow subprocesses, network calls or large scans{% endif %}.
{% if spawns %}
{% if eagerDelegation %}
For 2+ independent items, use a named `workpool()`; results auto-deliver.
{% if waitTool %}
If blocked, leave `eval` and call `wait`.
{% endif %}
{% endif %}
{% endif %}
{% if py %}
Python (NOT IPython); magics/!cmd rewritten; await yes; asyncio.run yes, on a worker thread (no signal handlers).
{% endif %}
{% if js %}JS=Bun; top-level await/return.{% endif %}
Error: retry ONLY failed step (earlier effects persist). Print image{% if py %}/figure{% endif %} attaches.

{% if not inlineTopics %}
Helpers: read help://eval/helpers FIRST.
{% else %}
{% if py and js %}
Python helpers take kwargs; JS helpers take the same parameters (camelCase) as positional args or ONE trailing options object.
`await` marks async helpers; the rest are sync.
```
print(value, ...)  log(message)  phase(title)  env(key?, value?)
read(path, offset?, limit?)  write(path, content)  output(*ids, format?, query?, offset?, limit?); JS: await read(…)  await write(…)  await output(…)
wait(handles, timeout?=None, raise_errors?=True); JS: await wait(…) — agent/completion barrier, ordered results; raise_errors=False retains failures
await tool.<name>(args) — session tool; `args` is its parameter object
sh(command, timeout?, *, cwd?); JS: await sh(…) or await sh`cmd ${arg}` — embedded shell; waits for the launched command, not any `&` jobs it leaves
  returns stdout+stderr; non-zero exit raises ShellError (.exit_code/.exitCode, .output)
  JS interpolations are shell-quoted; each call starts in the session cwd
```
{% else %}
`await` marks async helpers; the rest are sync.
{% if py %}
Python (kwargs):
```py
print(value, ...)  log(message)  phase(title)  env(key?, value?)
read(path, offset?, limit?)  write(path, content)  output(*ids, format?, query?, offset?, limit?)
wait(handles, timeout?=None, raise_errors?=True) — agent/completion barrier, ordered results; `raise_errors=False` retains failures.
await tool.<name>(args) — session tool; `args` is its parameter object
sh(command, timeout?, *, cwd?) — embedded shell; waits for the launched command, not any `&` jobs it leaves
  returns stdout+stderr; non-zero exit raises ShellError (`.exit_code`, `.output`); each call starts in the session cwd
```
{% endif %}
{% if js %}
JS (positional args or ONE trailing options object):
```js
print(value, ...)  log(message)  phase(title)  env(key?, value?)
await read(path, offset?, limit?)  await write(path, content)  await output(...ids, { format?, query?, offset?, limit? })
await wait(handles, { timeout?, raiseErrors? }) — agent/completion barrier, ordered results; `raiseErrors: false` retains failures.
await tool.<name>(args) — session tool; `args` is its parameter object
await sh(command, { cwd?, timeout? })  await sh`cmd ${arg}` — embedded shell; waits for the launched command, not any `&` jobs it leaves
  resolves to stdout+stderr; non-zero exit throws ShellError (`.exitCode`, `.output`)
  interpolations are shell-quoted; each call starts in the session cwd
```
{% endif %}
{% endif %}
{% endif %}

{% if inlineTopics %}
{% slot inlineTopics %}
{% else %}
Read docs FIRST:
- judge/{% if py and js %}`judge_batch` (Py) / `judgeBatch` (JS){% else %}{% if py %}`judge_batch`{% else %}`judgeBatch`{% endif %}{% endif %}/completion: help://eval/judge
- setup/budget{% if evalTools %}/tool(fn){% endif %}: help://eval/helpers
{% if spawns %}
- agent/workpool: help://eval/agents
{% endif %}
{% for prelude in preludes %}
{{ prelude.name }}=help://eval/{{ prelude.name }}{% if prelude.summary %}: {{ prelude.summary }}{% endif %}
{% endfor %}
{% for firstCallPrelude in firstCallPreludes ?? [] %}
{{ firstCallPrelude.name }}=help://eval/{{ firstCallPrelude.name }} (guide follows first call)
{% endfor %}
</namespaces>
{% for inlinePrelude in inlinePreludes %}

<{{ inlinePrelude.name }}>
Global `{{ inlinePrelude.name }}`, documented here in full (no `read` needed):
{{ inlinePrelude.documentation }}
</{{ inlinePrelude.name }}>
{% endfor %}
{% endif %}

<critical>
NEVER repeat successful setup. Kernel loss: reload.
</critical>

{% if timedPromotion %}
Bash and eval share a {{foregroundSeconds}}s foreground window. A long cell may return a job ID; the kernel stays busy until it finishes. `timeout: 0` removes the cell deadline, not the foreground window.
{% endif %}
