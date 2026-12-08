import assert from "node:assert/strict"
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { findLeftovers, requiredTests } from "../finish.ts"
import { type Guide, loadGuide } from "../guide.ts"
import { checkPrompt, normalizeCheck, polishPrompt } from "../llm.ts"
import { type Deferred, type Runtime, completeMvp, initRuntime, integrate, openElsewhere, openItems, settleItem, startDetour } from "../state.ts"

const FILE = join(import.meta.dirname, "../../fixtures/demo.guide.json")
const guide = () => loadGuide(FILE)
const item = (id: string, stepId: string, severity: Deferred["severity"], extra: Partial<Deferred> = {}): Deferred => ({
  id, stepId, severity, text: `${id} text`, line: null, file: "orders.py", kind: "check", status: "open", ...extra,
})

/** s1 and s2 both MVP-done; s1 left p1 (test, must), p2 (must), p3 (should), x (nit-ish should) open. */
function afterMvp(g: Guide): Runtime {
  let rt = initRuntime(g, FILE)
  rt = completeMvp(rt, g, "s1", [
    item("p3", "s1", "should"),
    item("p1", "s1", "must", { kind: "test", ref: "tests/test_orders.py::test_rejects_non_positive_qty" }),
    item("p2", "s1", "must"),
  ])
  rt = completeMvp(rt, g, "s2", [item("q1", "s2", "nit")])
  return rt
}

test("all steps done → integrate; failing MVP test reopens its step", () => {
  const g = guide()
  const rt = afterMvp(g)
  assert.equal(rt.phase, "integrate")
  const reopened = integrate(rt, g, ["tests/test_orders.py::test_rejects_anonymous"])
  assert.equal(reopened.phase, "mvp")
  assert.equal(reopened.active, "s1")
  assert.equal(reopened.steps.s1.status, "active")
  // Finishing it again goes back to integrate and keeps the deferred list.
  const again = completeMvp(reopened, g, "s1", [item("p2", "s1", "must"), item("p3", "s1", "should")])
  assert.equal(again.phase, "integrate")
  assert.deepEqual(again.deferred.map((d) => d.id).sort(), ["p2", "p3", "q1"])
})

test("polish walk: must → should → nit, test refs kept, steps marked polished, then done", () => {
  const g = guide()
  let rt = integrate(afterMvp(g), g, [])
  assert.equal(rt.phase, "polish")
  assert.deepEqual(openItems(rt, g).map((d) => d.id), ["p1", "p2", "p3", "q1"])
  assert.equal(rt.polishActive, "p1")
  assert.equal(rt.active, "s1")
  assert.equal(rt.steps.s1.status, "polishing")
  assert.equal(rt.steps.s2.status, "mvp_done")

  rt = settleItem(rt, g, "p1", "resolved")
  assert.equal(rt.polishActive, "p2")
  rt = settleItem(rt, g, "p2", "resolved")
  rt = settleItem(rt, g, "p3", "skipped")
  assert.equal(rt.steps.s1.status, "polished")
  assert.equal(rt.polishActive, "q1")
  assert.equal(rt.active, "s2")
  rt = settleItem(rt, g, "q1", "resolved")
  assert.equal(rt.phase, "done")
  assert.equal(rt.active, null)
  assert.equal(rt.steps.s2.status, "polished")
})

test("resolved items survive a reopen", () => {
  const g = guide()
  let rt = integrate(afterMvp(g), g, [])
  rt = settleItem(rt, g, "p1", "resolved")
  rt = integrate({ ...rt, phase: "integrate" }, g, ["tests/test_orders.py::test_creates_order"])
  rt = completeMvp(rt, g, "s1", [item("p1", "s1", "must", { kind: "test" }), item("p2", "s1", "must")])
  assert.equal(rt.deferred.find((d) => d.id === "p1")?.status, "resolved")
})

test("detour: an earlier item blocks the current step → fix it → come back", () => {
  const g = guide()
  let rt = initRuntime(g, FILE)
  rt = completeMvp(rt, g, "s1", [item("p2", "s1", "must")])
  assert.equal(rt.active, "s2")
  assert.deepEqual(openElsewhere(rt, "s2").map((d) => d.id), ["p2"])
  rt = startDetour(rt, "p2")
  assert.equal(rt.active, "s1")
  assert.equal(rt.polishActive, "p2")
  assert.deepEqual(rt.detour, { from: "s2", item: "p2" })
  rt = settleItem(rt, g, "p2", "resolved")
  assert.equal(rt.active, "s2")
  assert.equal(rt.polishActive, null)
  assert.equal(rt.detour, null)
  assert.equal(rt.phase, "mvp")
  assert.equal(startDetour(rt, "p2"), rt, "resolved items cannot start a detour")
})

test("prompts: earlier open items + blocked_by field only when given; polish prompt judges one item", () => {
  const g = guide()
  const ctx = { file: "orders.py", content: "x = 1\n" }
  assert.doesNotMatch(checkPrompt(g, g.steps[1], ctx, 1000), /blocked_by|SAVED FOR LATER/)
  const p = checkPrompt(g, g.steps[1], ctx, 1000, [item("p2", "s1", "must")])
  assert.match(p, /SAVED FOR LATER IN EARLIER STEPS[\s\S]*- p2 \(orders\.py\): p2 text/)
  assert.match(p, /"blocked_by"/)
  const pp = polishPrompt(g, g.steps[0], item("p1", "s1", "must", { kind: "test", ref: "t::x" }), ctx, 1000)
  assert.match(pp, /POLISH ITEM to judge now[^\n]*p1 \[must\]/)
  assert.match(pp, /Its test t::x decides it/)
  assert.equal(normalizeCheck({ passed_mvp: false, findings: [], nudge: "", blocked_by: "null" } as never).blocked_by, null)
  assert.equal(normalizeCheck({ passed_mvp: false, findings: [], nudge: "", blocked_by: "p2" } as never).blocked_by, "p2")
})

test("leftovers: TODO(human) and skip markers block, markers of skipped items are allowed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guide-left-"))
  cpSync(join(import.meta.dirname, "../../fixtures/demo-repo"), dir, { recursive: true })
  const g = { ...guide(), repo: dir }
  let rt = initRuntime(g, FILE)
  let r = await findLeftovers(g, rt)
  assert.ok(r.blocking.some((l) => l.file === "orders.py" && /TODO\(human\) 1/.test(l.text)))
  assert.ok(r.blocking.some((l) => l.item === "p1"))
  // Developer finishes: removes TODO comments; skips p1 (its marker may stay).
  const src = readFileSync(join(dir, "orders.py"), "utf8").split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n")
  writeFileSync(join(dir, "orders.py"), src)
  rt = { ...rt, deferred: [item("p1", "s1", "must", { kind: "test", ref: "tests/test_orders.py::test_rejects_non_positive_qty", status: "skipped" })] }
  r = await findLeftovers(g, rt)
  assert.deepEqual(r.blocking, [])
  assert.equal(r.allowed[0].item, "p1")
  assert.ok(!requiredTests(g, rt).includes("tests/test_orders.py::test_rejects_non_positive_qty"))
})
