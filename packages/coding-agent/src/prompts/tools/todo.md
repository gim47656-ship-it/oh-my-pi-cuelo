`todo` NEVER alone: init + first action; done/start + next action.
Params: `op` plus `list`, `items`, `task`, `phase`, `after` only (no `tasks` field). Examples:
- `{"op":"init","list":[{"phase":"Investigate","items":["Read config","Reproduce bug"]},{"phase":"Fix","items":["Patch parser"]}]}`
- `{"op":"init","items":["Read config","Patch parser"]}`
- `{"op":"done","task":"Read config"}`
Verbatim task text (or array), NEVER a list index (1) or generated ID (task-1). Stable unique names. Lost text: view, NEVER guess.
append: items; phase active>pending>last>Tasks; nonempty override.
Init before 3+ steps/task sets/new instructions; EVERY user item, NEVER omit.
Start earliest pending if inactive (phase order); only earliest stays. Done out of order may rewind pointer but NEVER reopen completed. Mark done immediately; follow phase order.
depend(task,after): [] clears; ALL done, else waits (also missing/renamed/abandoned). Auto-start skips waits; reopening waits. Display NOT permission.
