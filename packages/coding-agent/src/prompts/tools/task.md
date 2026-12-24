{% if batchEnabled %}
Spawn concurrent tasks[]; IDs now.
{% else %}
Spawn one agent; ID returns immediately.
{% endif %}
{% if hasBlockingAgents %}
BLOCKING agents return inline.
{% endif %}
{% if structured or hasStructuredAgents %}

# Results
{% if structured %}outputSchema{% else %}STRUCTURED{% endif %}: agent://<id>[/field/index]; invalid kept/previewed.
{% endif %}

{{asyncGuidance}}

# Inputs
- agent: specific;{% if batchEnabled %} per tasks[], NEVER top-level.{% endif %} {{defaultAgent}}: omit, NEVER name.
{% if scoutAvailable %}
  - Read-only research MUST use `scout` only when files unknown.
{% endif %}
- One agent investigates AND edits.
{% if batchEnabled %}
- `context`: shared (`# Goal`, `# Contract` interfaces); NEVER repeat per task.
{% if asyncEnabled %}
- `wake`: `"each"` (default) delivers results as they land; `"all"` holds each briefly for its siblings (a slow one never holds the rest), then delivers them as one follow-up, and `wait` returns the batch.
  - `"each"`: each result actionable alone (integrate a slice while others run; act on the first finisher).
  - `"all"`: you act only on the set (merge scout or reviewer findings, compare designs, verify slices at the join). One result alone would get only "noted, waiting on the others" → `"all"`.
  - Top level: call default; a `tasks[]` item's `wake` overrides it (e.g. `"each"` for the result that unblocks you).
{% endif %}
{% endif %}
{% if steps %}
- `steps`: ordered stages for one agent; each is sent only after it finishes the previous one. Earlier stages' reports arrive as progress messages; the last stage's result is returned.
  - First step carries `# Target` files/non-goals{% if batchEnabled %} beyond `context`{% endif %}.
  - Each step: one `# Change` stage.
  - Last step adds `# Acceptance` observable result.
  - Children start blank;{% if ircEnabled %} parent IRC steers immediately;{% endif %} large payloads via local://<path>, NEVER inline.
  - Independent work → separate tasks.
{% else %}
- task: child starts blank. # Target files/non-goals; # Change steps/APIs; # Acceptance observable.{% if ircEnabled %} IRC.{% endif %} Large local://<path>, NEVER inline.
{% endif %}
- name CamelCase<=32(auto).{% if structured %} outputSchema overrides agent/session.{% endif %}
- solutionSpace: open causes/designs; NEVER size/siblings/coordination.
{% if evalToolsEnabled %}
- tools=eval-defined (your kernel).
{% endif %}
{% if effortEnabled %}
- `effort`: `"lo"`|`"med"`|`"hi"` by how open-ended the problem is.
{% endif %}
{% if perCallModelEnabled %}
- `model`: one exact `provider/model-id[@upstream][:level]` string for this spawn only{% if batchEnabled %}; per `tasks[]` item{% endif %}.
  - `@upstream` pins an aggregator route and is part of the model identity.
  - Only operator-approved models; no roles, arrays, globs or partial IDs.
  - Approved:
{% for modelRole in perCallModelAdvertisement.roles %}
    - {{ modelRole.patterns | join("`, `") | wrap("`", "`") }} ({{ modelRole.role }})
{% endfor %}
{% if not perCallModelAdvertisement.parentModelWithheld %}
    - your own current model
{% endif %}
    - the selected bundled/user agent's own configured model
  - A listed glob approves matching exact IDs; write the exact ID, NEVER the glob.
{% if perCallModelAdvertisement.allowlist %}
  - Allowlist: {{ perCallModelAdvertisement.allowlist | join("`, `") | wrap("`", "`") }} (must also be approved).
{% endif %}
  - An agent's `task.agentModelOverrides` entry or user-chosen effort conflicts with `model`.
  - Omit unless needed.
  - Requested model unavailable → stop and report; NEVER substitute another.
  - Every request requires an approved model; retry fallback, context promotion and prewalk are off.
{% endif %}
{% if structured %}
- `schemaMode`: default {% if strictSchemaDefault %}strict fails after retries; permissive warns{% else %}permissive warns after retries; strict fails{% endif %}.
{% endif %}
{% if isolationEnabled %}
{% if applyIsolatedChanges %}
- isolated=worktree, success applies.
{% else %}
- `isolated`: worktree; changes retained, not applied.
- `isolated: "capture"`: worktree; keeps the candidate patch without applying it; the caller applies the chosen one.
{% endif %}
{% endif %}

Assign files{% if not batchEnabled %} and interfaces{% endif %}; ONE integration owner.
Validation ownership: MUST check own; ONLY unfinished-dependency/shared build/cache/DB/profile checks defer to ONE owner after convergence; Main reuses.

# Agents
{% if spawningDisabled %}Agent spawning is currently disabled.
{% else %}{% if hasModelMentions %}`m<N>` = user-tagged model (`<MDL id="<N>" agent="m<N>" name="…"/>`), not specialist; spawn only when user names it.
{% endif %}{% for agent in agents %}- `{{ agent.name }}`{% if agent.models %} (configured models: {% if agent.modelRole %}`{{ agent.modelRole }}` = {% endif %}{{ agent.models | join("`, else `") | wrap("`", "`") }}; {% if agent.pinned %}spawn fails if it is unusable{% else %}your model if none is usable{% endif %}){% endif %}{% if agent.readOnly %} (read-only, no edits){% endif %}{% if agent.tools %} (tools: {{ agent.tools | join(", ") }}){% endif %}{% if agent.blocking %} (BLOCKING; inline result){% endif %}{% if agent.structured %} (STRUCTURED; schema result){% endif %}: {{ agent.description }}
{% endfor %}{% endif %}
