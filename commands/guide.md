---
description: Turn the agreed plan in this session into a guided-coding guide (steps, checklists, scaffold, tests) and open step 1 in the editor
agent: build
model: claude-agent/opus#high
subagent: false
---
Turn the implementation plan into a **guided-coding guide**. The developer will write the business logic
by hand, step by step, while a cheap coach model checks their code against the checklists you write now.
You are doing the thinking a Build agent does on its first pass, but you write it down instead of the code.

Plan source: the plan agreed in this session. $ARGUMENTS

## 0. Plan check (before anything else)

You turn an **agreed plan** into steps; you do not design the feature. A plan is one the developer worked
out with the Plan agent in this session, or a plan file named in the arguments (`~/.opencode/plan/*.md`).
A bug report, issue, ticket or feature request is **not** a plan, however detailed.

- **No plan**: write nothing and read no code. Reply in one line, "No agreed plan in this session: run Plan
  with the issue first, then /guide.", and stop.
- **Truncated input** (a table, sentence or code block cut off in the plan or the pasted issue): say what
  looks missing and stop.
- **Decisions**: collect the plan's design choices with their values (constants, timeouts, retry policy,
  data shape, backfill rules, error handling, what is logged where). If designing the steps needs a choice
  the plan does not make, ask the developer with the question tool **before scaffolding** (one batch,
  recommended option first) and record the answer with `source: "user"`. Never pick one silently.

## 1. Steps

Split the work into 3–8 steps. Each step:
- fits in one sitting (≤ ~1 hour) and has a visible result; a step under ~15 minutes merges into a
  neighbour;
- is ordered so its MVP unblocks the next step (`depends_on`); the last step usually wires everything
  together end to end;
- is anchored to one file + symbol that will exist after you scaffold (`Class.method` for methods; omit
  `symbol` only for file-level work).

## 2. Checklists (the important part)

For every step, think like a senior engineer reviewing a finished PR, then split what you would expect into:

- **`mvp.tests`**: test ids (`path::test_name`) for the happy path and the obvious failures: auth,
  permission, bad/missing input, not found. "It works and fails sanely." These gate moving on. Anything
  the feature's purpose depends on (the fix does not fix without it) is MVP, not polish.
- **`mvp.checks`**: at most 3 must-haves that a test can't express (e.g. "migration does not import
  live models", "response uses api_response"). Concrete and verifiable by reading the code.
- **`polish`**: everything else a careful Build agent would have handled in its first pass but that does
  not block the next step: edge cases, validation details, error mapping, N+1 / big-O, transactions and
  concurrency, logging/audit, security hardening, naming. Each item gets a `severity`
  (`must` = bug if shipped, `should`, `nit`) and is `kind: "test"` with a `ref` when it can be tested,
  else `kind: "check"`. Be thorough here: a missing polish item is a bug nobody will look for.
  A `must` belongs in the MVP; at most 2 per step may stay in polish, and only when they truly do not
  block the next step. Polish that needs code in a file no step scaffolds gets a TODO block there too.

## 3. Scaffold (in the repo)

**Existing code keeps working.** Never put `raise NotImplementedError` in an existing function or in a
new one that existing code already calls. Put new logic in new functions, and make *calling* them a TODO
inside the existing function, so the code path stays as it was until the developer wires it in. The
scaffold carries no behavior: signatures, imports, wiring, model fields and the constants the decisions
name are fine; helpers with logic, changed conditions or new branches in existing code are not.

For every step's anchor, create the symbol with:
- the real signature, decorators and wiring (imports, route/blueprint registration, schema shells,
  `__init__` imports). Boilerplate the developer would copy anyway is fine;
- a docstring contract: what it does, inputs/outputs, and **why** it exists in this feature;
- one numbered TODO block per `todos` entry, at the place in the body where that code goes, in the
  language's comment syntax, wrapped at ~100 characters:
  ```python
  # TODO(human) 1: <what, one short sentence>.
  #   How: <the concrete approach: the exact function/method to call and its key arguments, the model
  #        fields or query to use, the data structure, or "same pattern as <symbol> in <file>">.
  #   Why: <one short sentence>.
  ```
  The **How** line is an instruction, not a riddle: name real symbols from this repo
  (e.g. "call `order_totals_by_customer(store, customer_ids, statuses=[…])`", "collect the ids in a set,
  then one `Order.select().where(Order.customer.in_(ids))`"). It must not be the finished code: no complete
  statements or expressions to copy, the developer types them. If the only honest How is the code itself,
  the TODO is too small: merge it into its neighbour;
- for a new symbol, a body that ends with `raise NotImplementedError` (or the language's equivalent).

**Never write the business logic** itself. Follow the repo's conventions (AGENTS.md / CLAUDE.md) for
where code and tests go.

## 4. Tests

Write the MVP tests (they must fail now with NotImplementedError, not with import errors) and the
polish tests, each marked skipped with the reason `guide:polish <polish id>`
(pytest: `@pytest.mark.skip(reason="guide:polish p3")`). Use the repo's fixtures and conventions. Assert on
observable effects (rows, the SQL executed, return values, calls into the repo's own code), never on the
internals of third-party objects: a stub that raises NotImplementedError never runs your test helpers, so a
wrong guess about a library's attributes only shows up after the developer has written correct code. Run
the new test files and the existing test files of every module you touched, once, with the repo's test
command: new MVP tests fail with NotImplementedError, existing tests pass. An existing test you changed
on purpose for the new behavior goes in the mvp.tests of the step that makes it pass again.

## 5. guide.json

Write `~/.opencode/plan/<slug>.guide.json` (`slug` = kebab-case feature name):

```ts
{
  version: 1,
  slug: string,
  plan_file?: string,            // absolute path, if the plan is in a file
  repo: string,                  // absolute repo root
  test_cmd?: string,             // repo test command with {targets} = space-separated test ids
  lint_cmd?: string,             // with {files}
  decisions: { text: string /* the choice with its value */, why: string, source: "plan" | "user" }[],
  steps: {
    id: string,                  // "s1", "s2", …
    title: string,
    anchor: { file: string /* repo-relative */, symbol?: string },
    why: string,                 // 1–2 sentences: the step's role in the feature
    depends_on: string[],
    todos: { n: number, text: string /* what */, how: string /* same as the How line */, why: string }[],  // 2–6, match the TODO(human) blocks
    mvp: { tests: string[], checks: string[] },
    polish: { id: string /* unique across the guide: p1, p2, … */, kind: "test" | "check",
              ref?: string, text: string, severity: "must" | "should" | "nit" }[]
  }[]
}
```

## 6. Start

Call the `guide_start` tool with the absolute path of the file. If it returns problems, fix the JSON or
the scaffold and call it again until it succeeds.

## 7. Reply

At most 12 lines: one line per step (`s1 · title · N tests, M polish`), one line with the number of
decisions (and how many you asked about), then where to start (`file :: symbol`) and the first TODO. No
other commentary.
