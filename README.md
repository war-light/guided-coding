# guided-coding

You write the code; OpenCode plans it, scaffolds it, and coaches you through it: MVP first, polish later.

## Pieces

| Path | What |
|---|---|
| `commands/guide.md` | `/guide`: turns the plan in the current session into `~/.opencode/plan/<slug>.guide.json`, scaffolds `TODO(human)` stubs, writes MVP + skipped polish tests, calls `guide_start` |
| `plugin/` | OpenCode server plugin `guide`: RPC (`state`, `start`, `check`, `hint`, `advance`, `goto`), events (`stepChanged`, `feedback`, `goto`, `stateChanged`), tools (`guide_start`, `guide_goto`) |
| `vscode/` | VS Code extension: step card, hints, CodeLens, diagnostics, status bar (see below) |
| `shared/pytest.ts` | async test runner + pytest parser shared by the extension and `scripts/coach.mjs` |
| `fixtures/` | demo repo + guide used by tests and the smoke script |

## Install

```jsonc
// ~/.config/opencode/opencode.json
"plugins": [{ "package": "/absolute/path/to/guided-coding/plugin",
              "options": { "models": { "check": "claude-agent/haiku#low", "gate": "claude-agent/sonnet#medium" } } }]
```

```sh
ln -s "$PWD/commands/guide.md" ~/.config/opencode/commands/guide.md   # from the repo root
```

Plugin source changes hot-reload in the OpenCode service; no restart needed.
To uninstall: remove the `plugins` entry and the symlink.

## Dev

```sh
npm install
npm run typecheck
npm test                      # unit tests (node --test)
node scripts/smoke.mjs        # live: start → check → hint → advance against the running service (~15 s of model calls)
```

Calling the RPC by hand:

```sh
opencode api post '/api/rpc/guide/state?location[directory]=<repo>' --data '{"input":{}}'
```

## How a step passes

- `check` (Haiku low): judges the step's `mvp.checks` and reports every polish item's status. Tests decide the
  testable part: `passed = model says MVP ok AND no MVP test failed`.
- `advance` (Sonnet medium): the gate. Failing MVP tests block it with no model call. On pass, open polish
  items (plus up to 3 extra issues the model found) become `deferred` with line hints, and the next step
  whose dependencies are done becomes active. When no steps remain, the phase becomes `integrate`.

## VS Code extension

Install: `cd vscode && npm run package && code --install-extension guided-coding.vsix`
(uninstall: `code --uninstall-extension local.guided-coding`). It connects to the local OpenCode service by itself.

| What you see | Where |
|---|---|
| Step card: title, why, TODOs, gate, last result, Check / Hint / Next | comment thread on the step's symbol |
| Hint, and anything the agent points at with `guide_goto` | a note thread at that line |
| Check findings | warning squiggles at their lines |
| Deferred polish items | info diagnostics (warnings in the polish phase) |
| Step progress | CodeLens on every step's symbol; status bar (click = go to step) |

Keys: `Ctrl+Alt+Enter` Check · `Ctrl+Alt+H` Hint · `Ctrl+Alt+]` Next (does whatever comes next in the phase). Check and Next save all files, run the step's MVP
tests with the guide's `test_cmd` (asynchronously), then send the anchor file plus the other changed files
(`git diff HEAD` + untracked, tests excluded) to the coach. Logs: Output panel → "Guided Coding".

E2E (opens a VS Code window for ~1 min, 3 model calls): `cd vscode && npm run test:e2e`.

## The flow

0. **Plan first.** Work out the design with the Plan agent (issue in, plan out), then run `/guide` in the same
   session. `/guide` refuses without an agreed plan, asks about any choice the plan leaves open, and records the
   choices as `decisions` in the guide: the coach never flags them as wrong and the final review checks them.
   The validator also rejects guides with more than 3 MVP checks or 2 `must` polish items in a step.
1. **MVP** (`mvp`): one step at a time. Next = the gate: MVP tests must pass (free, deterministic), then the gate model
   confirms the checks and saves open polish items for later.
   - **Detour**: if Next is blocked by failing tests *and* an item saved for later in an earlier step is the cause
     (`blocked_by`), the card jumps to that item; resolving it brings you back.
2. **Integrate** (`integrate`): every step works on its own. Next runs all MVP tests together; a failure reopens the step
   that owns the test.
3. **Polish** (`polish`): open items one by one, `must` → `should` → `nit`. Test-backed items: the extension deletes
   the item's `guide:polish` skip marker and the test decides (no model call). Others: the gate model judges.
   Skip (header button, or "Guide: Skip this polish item") asks first for `must` items.
4. **Finish** (`done`): blocks on leftover `TODO(human)` / skip markers (shown as squiggles; markers of skipped items are
   allowed), failing guide tests, or open items. Then it queues a summary in the OpenCode session that ran `/guide`
   (delivered with its next run) and, with "Finish + final review", switches that session to Plan and asks for the review.

## Failing tests

- Tests run with `--tb=short` (pytest's one-line summary drops the message when the test id is wider than the
  terminal). The cheap model (Check, Hint) gets **one line per failing test** (name, where, error); the gate model
  (Next, test repair) gets the tracebacks and the source of the test functions they ran through.
- **Hint** is slim: the file around the cursor, that test summary and the last Check's "Next". It picks one thing
  (a real test failure, else the TODO at the cursor, else what Check said next) and answers in plain words:
  **What's wrong** / **Do this** / at most 2 lines of code. If files changed since the last Check, it re-runs only the
  failing tests first. Hint never changes the card: findings and Next only change on Check / Next.
  A hint opens on the line where you start typing. When the fix touches several places (at most 3; a place in another
  file is named by function and resolved to its line), a **Go to** row on top links each one: `L425 · L431` in one
  file, `utils.py:425 · loader.py:744` across files. A link puts the cursor on that line and moves the hint there.
- **Broken tests are repaired** (`guide.autoFixTests`, on by default): when a traceback ends in test code with a
  non-assertion error, the gate model decides whether the test or the code is wrong. A repair may only edit the
  failing tests, their helpers and fixtures, never an `assert` / `pytest.raises` / mark line; it is applied as an
  undoable edit and **kept only if the repaired tests pass**, else rolled back (two attempts). Repairs are listed in
  the finish summary and the final review re-checks them.

## Apply (the agent writes it)

- **Apply step** (✨ in the step card header, asks first): the OpenCode agent fills this step's `TODO(human)` blocks,
  runs its MVP tests, then a Check runs here.
- **Apply this** (✨ in the hint header): the agent makes only that hint's change; the hint closes, the card stays as
  it was until you Check.
- It runs in the OpenCode session that ran `/guide`, with **the model selected there**, switched to the Build agent
  for the run and back afterwards. Without that session it uses a session of its own with
  `options.models.applyStep` (default `claude-agent/opus#high`) or `options.models.applyHint`
  (`claude-agent/sonnet#high`).
- Every Apply is logged; the finish summary lists what the agent wrote and the final review checks it like the rest.
- `npm run test:e2e:apply` (in `vscode/`) runs both buttons against real agent runs.
