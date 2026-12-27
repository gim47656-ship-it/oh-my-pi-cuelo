Core helpers (persistent kernel):
Python kwargs; JS camelCase positional or ONE trailing options object. Async calls use await.
print(value, ...), log(message), phase(title), env(key?, value?).
read(path, offset?, limit?), write(path, content), output(*ids, format?, query?, offset?, limit?): sync Python, async JS.
wait(handles, timeout?=None, raise_errors?=True): ordered agent/completion barrier; JS await wait(handles, {timeout?, raiseErrors?}); false retains failures.
await tool.<name>(args): session tool with its parameter object.
Python: sh(command, timeout?, *, cwd?). JS: await sh(command, cwd?, timeout?), await sh(command, {cwd?, timeout?}) or await sh`cmd ${arg}`; interpolations shell-quoted. Embedded bash, stdout+stderr, nonzero raises ShellError (.exit_code/.exitCode, .output); session cwd unless overridden. Never backgrounded.

<setup>
Reusable setup: write a script, run `%load <path>` in a standalone `code` cell.
- Quoted paths (e.g. `%load "scripts/my setup.py"`) and `local://` work; source is not echoed.
- Definitions persist; edited files require another `%load`.
{% if py %}
Missing Python dependency: `%pip install <distribution>` (e.g. `PIL` comes from `pillow`).
{% endif %}
{% if js %}
Missing JS dependency: `%bun add <pkg>` installs into a managed per-project environment; `%environment project` selects project dependencies.
{% if not autoProvision %}
Automatic provisioning disabled: use an existing environment or `%environment project`.
{% endif %}
{% endif %}
Percent commands are standalone cells. Install preserves kernel state; retry only the failed step.
</setup>
{% if toolNames %}
Session tools: {% for name in toolNames sep ", " %}{{ name }}{% endfor %}.
{% endif %}
{% for prelude in preludeSummaries %}
{{ prelude.name }}: {{ prelude.summary }}
{% endfor %}
```
budget →
{% if py %}
  budget.total, budget.spent(), budget.remaining()
{% endif %}
{% if js %}
  {% if py %}JS: {% endif %}await budget.total(), await budget.spent(), await budget.remaining()
{% endif %}
  Ceiling +Nk advisory; +Nk! hard.
{% if evalTools %}
{% if py %}
@tool / tool(fn, name=None, description=None)
{% endif %}
{% if js %}
{% if py %}JS: {% endif %}tool(fn, { name?, description?, parameters? })
{% endif %}
  → kernel-hosted tool{% if py %} (schema inferred from type hints){% endif %}.
  Pass its name in task item `tools`{% if spawns %}, `agent(tools=…)`, or `workpool(tools=…)`{% endif %}; `tool.defined()`, `tool.undefine(name)`.
{% endif %}
```
