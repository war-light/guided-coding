import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { applyTestEdits, brokenTest, buildTestCommand, parsePytest, summarizeFailure, testCode } from "../../shared/pytest.ts"

const dir = join(import.meta.dirname, "fixtures")
const out = readFileSync(join(dir, "pytest-q.txt"), "utf8")

test("tests run with short tracebacks", () => {
  assert.match(buildTestCommand("pytest {targets} -q", ["a::b"]), /'a::b' -rA --tb=short -q$/)
})

test("each failure carries its traceback, not pytest's trimmed summary line", () => {
  const r = parsePytest(out)
  assert.equal(r.passed.length, 1)
  const [cols, rollback, setup] = r.failed
  // -q + an id longer than the terminal: the summary line has no message at all.
  assert.match(cols.message, /tests\/test_migration.py:12: in operations\n    if op.method != method:/)
  assert.match(cols.message, /E   AttributeError: 'object' object has no attribute 'method'/)
  assert.doesNotMatch(cols.message, /Captured log|OAuth/)
  assert.match(rollback.message, /Right contains one more item: 'c'/)
  assert.doesNotMatch(rollback.message, /warnings summary|MonkeyPatch/)
  assert.match(setup.message, /E   RuntimeError: database is down/)
})

test("test code: the failing tests and the test-file functions their tracebacks pass through", () => {
  const code = testCode(join(dir, "pytest-repo"), parsePytest(out).failed)
  assert.deepEqual(
    code.map((c) => c.name),
    ["test_migrate_adds_the_three_columns_nullable_without_default", "operations", "test_rollback_drops", "test_uses_db", "migration"],
  )
  const ops = code.find((c) => c.name === "operations")!
  assert.match(ops.code, /^ {3}9 {2}def operations\(run, method\):/)
  assert.match(ops.code, /12 {10}if op.method != method:/)
  assert.doesNotMatch(ops.code, /class TestMigration/)
  assert.match(code.find((c) => c.name === "migration")!.code, /^ {3}4 {2}@pytest.fixture/)
})

test("broken test: the traceback ends in test code with a non-assertion error", () => {
  const [cols, rollback, setup] = parsePytest(out).failed
  assert.equal(brokenTest(cols), true) // AttributeError in the operations() helper
  assert.equal(brokenTest(rollback), false) // AssertionError: the code's fault
  assert.equal(brokenTest(setup), true) // fixture error
  const stub = "tests/test_x.py:5: in test_a\n    f()\norders.py:30: in f\n    raise NotImplementedError\nE   NotImplementedError"
  assert.equal(brokenTest({ message: stub }), false)
  assert.equal(brokenTest({ message: "tests/test_x.py:5: in test_a\n    with pytest.raises(X):\nE   Failed: DID NOT RAISE <class 'X'>" }), false)
})

test("test edits: only inside the failing functions, never touching what the test checks", () => {
  const repo = join(dir, "pytest-repo")
  const file = "tests/test_migration.py"
  const content = readFileSync(join(repo, file), "utf8")
  const allowed = testCode(repo, parsePytest(out).failed)
  const fix = { file, start: 12, end: 12, code: "        if op.fn.__name__ != method:" }
  const ok = applyTestEdits(content, file, [fix], allowed)
  assert.ok(ok.ok)
  assert.match(ok.content, /^ {8}if op.fn.__name__ != method:$/m)
  assert.doesNotMatch(ok.content, /op\.method/)

  const weaken = { file, start: 21, end: 21, code: "        assert len(added) >= 0" }
  assert.deepEqual(applyTestEdits(content, file, [weaken], allowed), { ok: false, error: "the fix changes an assert, pytest.raises or pytest mark" })
  const drop = { file, start: 20, end: 21, code: "        added = []" }
  assert.match((applyTestEdits(content, file, [drop], allowed) as { error: string }).error, /changes an assert/)
  const outside = { file, start: 1, end: 1, code: "import os" }
  assert.match((applyTestEdits(content, file, [outside], allowed) as { error: string }).error, /outside the failing tests' functions/)
  const overlap = [fix, { ...fix, start: 11, end: 12 }]
  assert.match((applyTestEdits(content, file, overlap, allowed) as { error: string }).error, /overlap/)
})

test("summary: one line per failing test, no traceback", () => {
  const [cols, rollback, setup] = parsePytest(out).failed.map(summarizeFailure)
  assert.equal(cols, "test_migrate_adds_the_three_columns_nullable_without_default (test_migration.py:12): AttributeError: 'object' object has no attribute 'method'")
  assert.equal(rollback, "test_rollback_drops (test_migration.py:24): AssertionError: assert ['a', 'b'] == ['a', 'b', 'c'] Right contains one more item: 'c'")
  assert.equal(setup, "test_uses_db (test_migration.py:6): RuntimeError: database is down")
  assert.equal(summarizeFailure({ id: "t.py::test_x", message: "failed (no traceback in the output)" }), "test_x: failed (no traceback in the output)")
})
