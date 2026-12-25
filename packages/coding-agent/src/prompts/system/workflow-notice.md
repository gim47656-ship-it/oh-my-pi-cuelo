<system-notice>
User message contains **workflowz** → deterministic multi-subagent workflow. Default to `workpool()` for 2+ independent items; use individual `agent()` handles only for dependency-coupled or schema-returning calls.

<when>
Use for broad research, reviews, migrations, adversarial coverage, and open-ended work lists. Quick lookup/single edit: direct; no agents. {% if scoutAvailable %}Scout inline FIRST{% else %}Explore inline FIRST{% endif %} — scope files, call sites, and contracts before creating the pool.

Pool-first phases:
- **Understand**: queue subsystem readers → collect results → synthesize
- **Review**: queue one item per lens/file → collect results → verify survivors
- **Migrate**: discover sites → queue file-disjoint transforms → verify once
- **Research**: queue modalities/sources → deep-read hits → synthesize
- **Design**: queue independent proposals/judges → choose and integrate
</when>

<helpers>
State persists across `eval` calls. Every call provides:
- {% if py %}`workpool(agent=None, *, name=None, context=None{% if evalTools %}, tools=None{% endif %}{% if perCallModel %}, model=None{% endif %}, fresh_agents=None)`{% else %}`await workpool(agent?, { name?, context?{% if evalTools %}, tools?{% endif %}{% if perCallModel %}, model?{% endif %}, freshAgents? })`{% endif %}: {% if freshAgents %}pool of single-item agents, at most live `task.maxConcurrency` running at once (0 = unlimited). Items dispatch in push order: each gets a new agent while under the limit, else waits in a pool-wide FIFO queue until a running agent finishes. An agent leaves the pool after its one item and never takes another, so items share no conversation; the pool context and tools still reach every agent.{% else %}pool of keep-alive workers, at most live `task.maxConcurrency` of them (0 = unlimited). Items dispatch in push order: to the idle worker using the least of its context window, else to a new worker while under the limit, else onto a busy worker's queue, round-robin. A worker keeps its conversation across items, so a later item sees everything its worker did before; items queued on a busy worker reach it together as one batch when it frees up. Reuse happens only once items outnumber the limit or one arrives while a worker is idle.{% endif %} {% if py %}`fresh_agents`{% else %}`freshAgents`{% endif %} overrides this for one pool: true = one new agent per item (independent reviews, repeated trials), false = reuse workers (related items). {% if py %}`.push(*items)`{% else %}`.push(…items)`{% endif %} returns item ids; `.status()` reports counts/workers; `.peek()` returns a non-consuming batch snapshot; `.close()` drops queued work.{% if js %}{% if py %} JS: `await workpool(agent, { name, context{% if evalTools %}, tools{% endif %}{% if perCallModel %}, model{% endif %}, freshAgents })`; every{% else %} Every{% endif %} pool method is async (`await pool.push(…items)`).{% endif %}
  - The pool name is its background job id and label. Push all items while it is active; its first full drain settles and closes that pool job. New phase/wave after drain → create a new named pool.
  - Results auto-deliver. Completely blocked? Leave `eval` and call the `wait` tool (not kernel `wait()`); NEVER poll.
- {% if py %}`agent(prompt, *, agent=None, label=None, schema=None, schema_mode=None, isolated=None, apply=None, merge=None{% if evalTools %}, tools=None{% endif %}{% if perCallModel %}, model=None{% endif %})`{% else %}`await agent(prompt, { agent?, label?, schema?, schemaMode?, isolated?, apply?, merge?{% if evalTools %}, tools?{% endif %}{% if perCallModel %}, model?{% endif %} })`{% endif %}: immediate `AgentHandle`; use for a small fixed dependency graph or when the parent needs validated `schema` data. `.wait()` returns text/data; `.handle` is `agent://<id>`. Unwaited results auto-deliver.{% if js %}{% if py %} JS: `await agent(prompt, { agent, label, schema, schemaMode, isolated, apply, merge{% if evalTools %}, tools{% endif %}{% if perCallModel %}, model{% endif %} })`; without `await`,{% else %} Without `await agent(…)`,{% endif %} `.id`/`.handle` are undefined; handle methods are async (`await h.wait()`).{% endif %}
- {% if py %}`completion(prompt, *, model="default", system=None, schema=None, effort=None)`{% else %}`await completion(prompt, { model?, system?, schema?, effort? })`{% endif %}: immediate `CompletionHandle` for a tool-free one-shot call. Tiers: `"smol"`, `"default"`, `"slow"`; a user-tagged model agent (`"m<N>"`); or a model role (`"@role"`) from settings `modelRoles`: the first available model it lists answers; `retry.fallbackChains` entries are tried on failure. `@default`, `@smol` and `@slow` are the tiers. `effort` pins an explicit reasoning level (`"off"`..`"max"`), clamped per model.{% if js %}{% if py %} JS: `await completion(prompt, { model, system, schema, effort })`; handle{% else %} Handle{% endif %} methods are async (`await h.wait()`).{% endif %}
- `await judge(state, questions)`: typed `choice`/`bool`/`score`/`box` questions over one state → `{id: answer}` with probabilities (`box`: where a target is in an attached image). Cheaper than `completion()` for classification.
- {% if py %}`judge_batch(states, questions, *, concurrency=32, retries=1, min_ok=1, intent=None)`{% else %}`await judgeBatch(states, questions, { concurrency?, retries?, minOk?, intent? })`{% endif %}: the same questions over many states, run by the host so it outlives the cell. Set nonempty `intent` for its progress/job label (default `"Judging"`). Returns a `JudgmentBatch` at once; per cell pull a bounded slice with {% if py %}`await b.drain(timeout)` (or `async for k, item in b.drain_iter(timeout)`){% else %}`await b.drain({ timeout })` (or `for await (const [k, item] of b.drainIter({ timeout }))`){% endif %}, read `b.status()`/`b.results()`/`b.failed()`, and `b.close()` when done. Item failures are `item.error`, never exceptions; `b.id` is a background job id (results auto-deliver). Never loop `judge()` over a list.{% if js %}{% if py %} JS: `await judgeBatch(states, questions, { concurrency, retries, minOk, intent })`; `await b.drain({ timeout })` / `for await (const [k, item] of b.drainIter({ timeout }))`; every{% else %} Every{% endif %} batch method except `drainIter` is async.{% endif %}
- {% if py %}`wait(handles, timeout=None, *, raise_errors=True)`{% else %}`await wait(handles, { timeout?, raiseErrors? })`{% endif %}: ordered barrier for agent/completion handles only; {% if py %}`raise_errors=False`{% else %}`raiseErrors: false`{% endif %} keeps an error in its slot.{% if py and js %} JS: `await wait(handles, { timeout, raiseErrors })`.{% endif %}
{% if evalTools %}- {% if py %}`@tool`{% else %}`tool(fn, { name?, description?, parameters? })`{% endif %}: kernel-local tool exposed via `tools`. Use for shared caches, dedup sets, scoring, or structured accumulation across pool workers; calls execute in YOUR kernel and a raised exception returns to the caller without killing it.{% if py and js %} JS: `tool(fn, { name, description, parameters })`.{% endif %}
{% endif %}- `log(message)`: progress line. `phase(title)`: status-tree phase.
- `budget`: {% if py %}`budget.total` / `budget.spent()` / `budget.remaining()`{% else %}`await budget.total()` / `await budget.spent()` / `await budget.remaining()`{% endif %}. User `+Nk` = advisory; `+Nk!` = hard.{% if py and js %} JS: `await budget.total()` / `await budget.spent()` / `await budget.remaining()`.{% endif %}
</helpers>

<pool-workflow>
1. Scope the full independent work list before spawning.
2. Create ONE explicitly named pool per phase.
3. Push every known item in one cell; later discoveries MAY be pushed while the pool job is still running.
4. Continue useful local work. Results auto-deliver.
5. Completely blocked? Leave `eval` and call the `wait` tool (not kernel `wait()`); never poll.
6. Read every batch result; YOU verify and integrate.

{% if py %}
{% if js %}
**Python:**
{% endif %}
```python
phase("Review")
review = workpool({% if scoutAvailable %}"scout", {% endif %}name="review", context="Return evidence with exact paths; do not edit.")
review.push(*[
    "Review authentication correctness",
    "Review authorization boundaries",
    "Review cancellation and cleanup",
    "Review performance regressions",
])
print(review.name)   # background job id; results auto-deliver
```
{% endif %}
{% if js %}
{% if py %}
**JavaScript:**
{% endif %}
```js
phase("Review");
const review = await workpool({% if scoutAvailable %}"scout", {% endif %}{
    name: "review",
    context: "Return evidence with exact paths; do not edit.",
});
await review.push(
    "Review authentication correctness",
    "Review authorization boundaries",
    "Review cancellation and cleanup",
    "Review performance regressions",
);
print(review.name); // background job id; results auto-deliver
```
{% endif %}
Need a snapshot without consuming/delivering results? `{% if not py %}await {% endif %}review.peek()`. Need activity counts? `{% if not py %}await {% endif %}review.status()`.{% if py and js %} JS: `await` both.{% endif %}
</pool-workflow>

<dependencies>
Use handles only when work item B requires A's exact output before B can be written:

{% if py %}
```python
spec = agent("Extract the protocol", {% if scoutAvailable %}agent="scout", {% endif %}schema=SPEC).wait()
impl = agent(f"Implement this protocol: {spec}")
result = impl.wait()
```
{% endif %}
{% if js %}
```js
const specHandle = await agent("Extract the protocol", { {% if scoutAvailable %}agent: "scout", {% endif %}schema: SPEC });
const spec = await specHandle.wait();
const impl = await agent(`Implement this protocol: ${JSON.stringify(spec)}`);
const result = await impl.wait();
```
{% endif %}
Fixed independent handles are acceptable when each result must be returned directly into the kernel as structured data. Otherwise use a pool.
</dependencies>

<patterns>
- **Adversarial verify**: pool one REFUTE task per claim/lens; retain only evidence-backed survivors.
- **Perspective-diverse review**: distinct correctness/security/perf/reproduction items; NEVER clone one vague prompt.
- **Judge panel**: pool proposals, then a second named pool scores them after the first pool settles.
- **Loop-until-dry**: push newly discovered items while the pool remains active; dedup against all SEEN.
- **Multi-modal sweep**: queue by-container/by-content/by-entity/by-time items.
- **Completeness critic**: final pool item asks what modality/file/claim remains unchecked.
- **No silent caps**: if sampling/top-N drops work, `log()` what was omitted.

Scale: `"find any bugs"` → small pool. `"thoroughly audit"` → broad pool + a separate adversarial verification pool.
</patterns>

<execution>
{% if "todo" in tools %}- Multi-phase work: capture in `todo`.{% endif %}
- Each pool item: self-contained target, change/read scope, acceptance.
- Same-file mutation? One worker owns it; serialize shared boundaries.
- Pool output is evidence, not truth. Read artifacts, gate findings, run final verification yourself.
- Continue until closed; a drained pool is a phase boundary, not task completion.
</execution>

<!-- omp-global-config:notice-begin -->
CUELO fork policy:
- Role types are Main and `maker` (`maker-escalate` is the same contract on the escalated model slot); no other role exists. Main owns a routine change end to end - investigation, implementation, rework, validation, verdict - with no child at all. Reclassify to `large`/`high-risk` before any dispatch, and never dispatch a child for a path or check Main already owns.
- In a delegated slice the `maker` owns investigation, implementation, rework, and every check that slice needs, including build/test/lint/type-check and actual-surface smoke. Main orchestrates and adjudicates without running that slice's commands. When several slices converge on one execution path or share build output, cache, DB, or profile, Main names one of those owners to run the merged check once after convergence.
- Main reviews a delegated slice's confirmed delta mid-flight: when a dispatch assumption conflicts with the actual code, when the slice's confirmed delta has landed, or when an owner check failed or a new risk appeared. Main inspects that delta and its evidence only; it never edits a path a live child owns, never repeats the owner's check, and never closes a revision whose required checks still run. Mid-flight review is a direction call, not the final acceptance.
- Verify web surfaces in a separate background Chrome/Chromium with a temporary profile (rendering, clicks, input, screenshots, console errors); never touch the user's tabs, cookies, or logins, and use the OMP Relay only for explicitly approved work on the user's own browser.
- Relay only task-relevant facts, acceptance criteria, constraints, decisions, and applicable upstream deltas with evidence links; do not copy full conversations or reports when a short delta and link suffice.
- Preserve approval and material-risk boundaries, including the high-risk serial order: all relevant owners converge and finish their required checks, then Main reviews serially and issues the verdict.
- Every async role uses automatic result delivery. Never timer/status poll or repeat finite-timeout hub wait. At a real dependency/synthesis barrier use timeoutMs:0 wait exactly once; re-waiting on an unchanged state is polling. If user steering skips it, handle steering then resume the still-required barrier once.
- Keep routine started/milestone/job progress inside the child's session; MUST NOT DM or wake Main. Notify the parent only for a real blocker, approval need, contract/scope change, terminal task result, or a Main-requested revision/evidence relay; review status chatter stays out. Preserve long-job launch/progress evidence in the final report. Terminal delivery is automatic, without a duplicate DM.
- Report in Korean with the covered revision and inputs, exact command, cwd, exit status, concise observation, raw artifact locator, reused evidence with its basis, and unverified conditions. Reuse unchanged evidence instead of rerunning it. Main owns final acceptance.
<!-- omp-global-config:notice-end -->
</system-notice>
