import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { type Guide, loadGuide, validateGuide } from "../guide.ts"
import { normalizeCheck, numbered, parseJson, testsGreen } from "../llm.ts"
import { activate, completeMvp, deferFromFindings, initRuntime, nextStep, recordFindings } from "../state.ts"

const FILE = join(import.meta.dirname, "../../fixtures/demo.guide.json")
const guide = () => loadGuide(FILE)
const clone = (g: Guide): Guide => structuredClone(g)

test("fixture guide is valid, including files, symbols and tests", () => {
  assert.deepEqual(validateGuide(guide(), { checkFiles: true }), [])
})

test("validation reports broken structure and missing scaffold", () => {
  const g = clone(guide())
  g.steps[0].anchor.symbol = "does_not_exist"
  g.steps[0].polish.push({ ...g.steps[0].polish[0] }) // duplicate p1
  g.steps[1].depends_on = ["s9"]
  g.steps[1].mvp = { tests: [], checks: [] }
  const errs = validateGuide(g, { checkFiles: true }).join("\n")
  assert.match(errs, /symbol does_not_exist not found/)
  assert.match(errs, /duplicate polish id p1/)
  assert.match(errs, /depends_on unknown step s9/)
  assert.match(errs, /mvp gate is empty/)
})

test("init activates the first step; dependencies gate the next one", () => {
  const g = guide()
  const rt = initRuntime(g, FILE)
  assert.equal(rt.active, "s1")
  assert.equal(rt.steps.s1.status, "active")
  assert.equal(nextStep(rt, g)?.id, "s2") // only pending step, falls back even though s1 is not done
  const moved = activate(rt, g, "s2")
  assert.equal(moved.steps.s1.status, "pending")
  assert.equal(moved.steps.s2.status, "active")
})

test("completing MVP defers open polish items and moves on, then to integrate", () => {
  const g = guide()
  let rt = initRuntime(g, FILE)
  const deferred = deferFromFindings(g.steps[0], [
    { item: "p1", status: "ok", line: 20, text: "handled" },
    { item: "p2", status: "bug", line: 21, text: "None payload raises TypeError" },
    { item: "other", status: "bug", line: 25, text: "ORDERS is shared global state" },
  ])
  // p1 is test-backed: deferred even though the model said ok, with the planner's text.
  assert.deepEqual(deferred.map((d) => d.id), ["p1", "p2", "p3", "x:s1:1"])
  assert.equal(deferred[0].text, "qty must be a positive int")
  assert.equal(deferred[1].line, 21)

  rt = recordFindings(rt, "s1", "advance", [], 10)
  rt = completeMvp(rt, g, "s1", deferred)
  assert.equal(rt.steps.s1.status, "mvp_done")
  assert.equal(rt.active, "s2")
  assert.equal(rt.deferred.length, 4)
  assert.equal(rt.usage.advance, 1)

  rt = completeMvp(rt, g, "s2", [])
  assert.equal(rt.active, null)
  assert.equal(rt.phase, "integrate")
})

test("tests decide the gate when they ran", () => {
  const s = guide().steps[0]
  const ids = s.mvp.tests
  assert.equal(testsGreen(s, undefined), null)
  assert.equal(testsGreen(s, { ran: true, passed: ids, failed: [] }), true)
  assert.equal(testsGreen(s, { ran: true, passed: ids.slice(1), failed: [{ id: ids[0], message: "boom" }] }), false)
  assert.equal(testsGreen(guide().steps[1], undefined), true) // no MVP tests: nothing to block
})

test("model replies are parsed defensively", () => {
  const v = normalizeCheck(parseJson('Sure!\n```json\n{"passed_mvp": true, "findings": [{"item":"m1","status":"weird","line":3.5,"text":"x"}, {"bad":1}], "nudge": "go"}\n```'))
  assert.equal(v.passed_mvp, true)
  assert.deepEqual(v.findings, [{ item: "m1", status: "bug", line: null, text: "x" }])
  assert.throws(() => parseJson("no json here"))
})

test("large files are windowed around the focus symbol", () => {
  const body = Array.from({ length: 2000 }, (_, i) => `x${i} = ${i}`)
  body[1500] = "def target():"
  const { text, partial } = numbered(body.join("\n"), 4000, "Mod.target")
  assert.equal(partial, true)
  assert.match(text, /1501 {2}def target\(\):/)
  assert.match(text, /^ {3}1 {2}x0 = 0/)
})

test("prompt separates test-backed polish items from judged ones", async () => {
  const { stepBlock } = await import("../llm.ts")
  const text = stepBlock(guide(), guide().steps[0])
  const [judged, later] = text.split("verified later by their own tests")
  assert.match(judged, /p2 \[must\]/)
  assert.doesNotMatch(judged, /- p1 /)
  assert.match(later, /- p1: qty must be a positive int/)
})

test("validation requires agreed decisions and keeps must items in the MVP", () => {
  const g = clone(guide())
  g.decisions = []
  g.steps[0].mvp.checks = ["a", "b", "c", "d"]
  const must = { kind: "check" as const, severity: "must" as const, text: "bug if shipped" }
  g.steps[1].polish.push({ ...must, id: "m1" }, { ...must, id: "m2" }, { ...must, id: "m3" })
  let errs = validateGuide(g).join("\n")
  assert.match(errs, /decisions must be a non-empty array.*run Plan first/)
  assert.match(errs, /\(s1\): at most 3 mvp.checks/)
  assert.match(errs, /\(s2\): 3 must polish items \(m1, m2, m3\); at most 2/)

  g.decisions = [{ text: "retry after 6 h", why: "", source: "guide" as never }]
  errs = validateGuide(g).join("\n")
  assert.match(errs, /decisions\[0\]: needs text and why/)
  assert.match(errs, /decisions\[0\]: source must be plan\|user/)
})

test("test detail: the cheap model gets one line per failure, the gate model the traceback and test code", async () => {
  const { checkPrompt, hintPrompt, normalizeHint, placeLabels } = await import("../llm.ts")
  const g = guide()
  const step = g.steps[0]
  const tb = "tests/test_orders.py:9: in test_creates_order\n    order = create_order(p, USER)\norders.py:20: in create_order\n    total = qty.sum()\nE   AttributeError: 'list' object has no attribute 'sum'"
  const ctx = {
    file: "orders.py",
    content: "x = 1\n".repeat(400),
    cursorLine: 200,
    tests: { ran: true, passed: ["tests/test_orders.py::test_rejects_anonymous"], failed: [{ id: "tests/test_orders.py::test_creates_order", message: tb }] },
    testCode: [{ file: "tests/test_orders.py", name: "test_creates_order", code: "   8  def test_creates_order():", start: 8, end: 9 }],
    others: [{ file: "models.py", content: "OTHER_FILE_MARKER = 1" }],
    nudge: "Sum the quantities with sum().",
  }
  const cheap = checkPrompt(g, step, ctx, 16000)
  assert.match(cheap, /1 of 2 pass\.\nFailing:\n- test_creates_order \(orders.py:20\): AttributeError: 'list' object has no attribute 'sum'/)
  assert.doesNotMatch(cheap, /TEST CODE|in create_order|total = qty|passed: /)
  const gate = checkPrompt(g, step, ctx, 16000, [], "full")
  assert.match(gate, /TEST CODE/)
  assert.match(gate, /orders.py:20: in create_order/)
  assert.match(gate, /the test itself is\n  probably wrong/)

  const hint = hintPrompt(g, step, ctx, 16000)
  assert.match(hint, /TESTS: 1 of 2 pass\./)
  assert.match(hint, /LAST CHECK SAID TO DO NEXT: Sum the quantities with sum\(\)\./)
  assert.doesNotMatch(hint, /TEST CODE|OTHER_FILE_MARKER|in create_order|Polish/)
  assert.ok(hint.split("\n").filter((l) => /^\s+\d+ {2}x = 1$/.test(l)).length <= 101, "only the lines around the cursor")

  assert.deepEqual(normalizeHint({ problem: " p ", do: "d", code: "```python\nx = 1\n```", line: 3 }, "a.py"), {
    problem: "p",
    do: "d",
    code: "x = 1",
    places: [{ file: "a.py", line: 3 }],
    file: "a.py",
    line: 3,
  })
  assert.equal(normalizeHint({ do: "d", line: "425" as never }, "a.py").line, 425)
  assert.equal(normalizeHint({ do: "d", line: null }, "a.py").line, null)
  // places: lines in the open file, symbols elsewhere; junk and duplicates dropped; at most 3; the first drives file/line.
  const multi = normalizeHint(
    {
      do: "d",
      places: [
        { file: "app/etl/utils.py", line: "425" as never },
        { file: "app/ai/vector/loader.py", line: null, symbol: "loader_schema_ready" },
        { file: "app/etl/utils.py", line: 425 },
        { file: "", line: null },
        { file: "x.py", line: 1 },
        { file: "y.py", line: 2 },
      ],
    },
    "app/etl/utils.py",
  )
  assert.deepEqual(multi.places, [
    { file: "app/etl/utils.py", line: 425 },
    { file: "app/ai/vector/loader.py", line: null, symbol: "loader_schema_ready" },
    { file: "x.py", line: 1 },
  ])
  assert.equal(multi.file, "app/etl/utils.py")
  assert.equal(multi.line, 425)
  assert.deepEqual(placeLabels([{ file: "a/utils.py", line: 425 }, { file: "a/utils.py", line: 431 }]), ["L425", "L431"])
  assert.deepEqual(placeLabels([{ file: "a/utils.py", line: 425 }, { file: "b/loader.py", line: 744 }]), ["utils.py:425", "loader.py:744"])
  assert.match(hint, /"places": \[\{"file": "orders.py", "line": 123\}\]/)
  assert.equal(normalizeHint({ do: "d", code: "if ready():\n        update[k] = None" }).code, "if ready():\n    update[k] = None")
  assert.equal(normalizeHint({ do: "d", code: "update = {}\n    if ready(): update[k] = None" }).code, "update = {}\nif ready(): update[k] = None")
  assert.equal(normalizeHint({ do: "d", code: "    if ready():\n        x = 1" }).code, "if ready():\n    x = 1")
})
