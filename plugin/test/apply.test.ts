import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { applyHintPrompt, applyStepPrompt, modelName, parseModel } from "../apply.ts"
import { loadGuide } from "../guide.ts"

const guide = () => loadGuide(join(import.meta.dirname, "../../fixtures/demo.guide.json"))

test("model refs", () => {
  assert.deepEqual(parseModel("claude-agent/opus#high"), { providerID: "claude-agent", id: "opus", variant: "high" })
  assert.deepEqual(parseModel("openai/gpt-x"), { providerID: "openai", id: "gpt-x" })
  assert.equal(modelName({ providerID: "claude-agent", id: "sonnet", variant: "high" }), "claude-agent/sonnet#high")
  assert.equal(modelName(undefined), "the model selected in OpenCode")
})

test("apply step: this step's TODOs, its tests, nothing else", () => {
  const g = guide()
  const p = applyStepPrompt(g, g.steps[0])
  assert.match(p, /Apply step 1\/2 of "demo-orders"/)
  assert.match(p, /which start at orders.py :: create_order:/)
  assert.match(p, /1\. reject anonymous users with Unauthorized\n {3}How: compare `user` with None/)
  assert.match(p, /Leave other steps' TODO\(human\) blocks \(list_orders for the current user\)/)
  assert.match(p, /`python3 -m pytest tests\/test_orders.py::test_creates_order tests\/test_orders.py::test_rejects_anonymous tests\/test_orders.py::test_rejects_missing_items -q -p no:cacheprovider`/)
  assert.match(p, /Orders live in the in-memory ORDERS list/)
  assert.match(p, /Do not commit/)
})

test("apply hint: only that change, no tests", () => {
  const g = guide()
  const p = applyHintPrompt(g, g.steps[0], { problem: "Anonymous users get through.", do: "Raise Unauthorized when user is None.", code: "if user is None:\n    raise Unauthorized()" }, [{ file: "orders.py", line: 20 }])
  assert.match(p, /What's wrong: Anonymous users get through\.\nDo this: Raise Unauthorized when user is None\./)
  assert.match(p, /```\nif user is None:\n {4}raise Unauthorized\(\)\n```/)
  assert.match(p, /Where: orders.py:20/)
  assert.match(p, /Make only this change/)
  assert.match(p, /Do not run tests/)
})
