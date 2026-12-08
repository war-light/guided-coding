// Live smoke test against the running OpenCode service (plays the VS Code extension's role).
// usage: node scripts/smoke.mjs
import { readFileSync } from "node:fs"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Guide } from "../plugin/rpc.ts"

const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const guideFile = `${root}/fixtures/demo.guide.json`
const repo = `${root}/fixtures/demo-repo`
const opts = { location: { directory: root }, signal: AbortSignal.timeout(120_000) }

const endpoint = await Service.discover()
if (!endpoint) throw new Error("no OpenCode service")
const guide = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) }).rpc(Guide)

const events = []
const unsubscribe = [
  guide.events.on("stepChanged", (e) => events.push(`stepChanged ${e.data.stepId} (${e.data.phase})`)),
  guide.events.on("feedback", (e) => events.push(`feedback ${e.data.kind} ${e.data.stepId}`)),
  guide.events.on("stateChanged", (e) => events.push(`stateChanged`)),
]
const show = (label, v) => console.log(`\n== ${label}\n${JSON.stringify(v, null, 2)}`)
const ok = (cond, msg) => { if (!cond) { console.error(`FAIL: ${msg}`); process.exitCode = 1 } else console.log(`ok: ${msg}`) }

const stub = readFileSync(`${repo}/orders.py`, "utf8")
const ids = ["tests/test_orders.py::test_creates_order", "tests/test_orders.py::test_rejects_anonymous", "tests/test_orders.py::test_rejects_missing_items"]
const failing = { ran: true, passed: [], failed: ids.map((id) => ({ id, message: "NotImplementedError" })) }

// 1. start
const started = await guide.start({ file: guideFile, reset: true }, opts)
ok(started.ok && started.runtime.active === "s1", "start activates s1")

// 2. check the untouched stub
const c1 = await guide.check({ context: { file: "orders.py", content: stub, tests: failing } }, opts)
show(`check on stub (${c1.ms} ms)`, c1)
ok(c1.passed === false && c1.testsGreen === false, "stub does not pass")

// 3. hint at TODO 1
const h = await guide.hint({ context: { file: "orders.py", content: stub, cursorLine: 19 } }, opts)
show(`hint (${h.ms} ms)`, h.hint)
ok(h.hint.do.length > 0, "hint returned")

// 4. advance with failing tests: blocked without a model call
const a0 = await guide.advance({ context: { file: "orders.py", content: stub, tests: failing } }, opts)
ok(a0.advanced === false, "advance blocked by failing tests (no model call)")

// 5. "the developer" writes an MVP: happy path + auth + missing items. Ignores None payload, qty<=0, ids.
const mvp = stub.replace(
  "    raise NotImplementedError",
  `    if user is None:
        raise Unauthorized()
    if not payload.get("items"):
        raise BadRequest("items required")
    order = {"user_id": user["id"], "items": payload["items"], "total_qty": sum(i["qty"] for i in payload["items"])}
    ORDERS.append(order)
    return order`,
)
const green = { ran: true, passed: ids, failed: [] }
const a1 = await guide.advance({ context: { file: "orders.py", content: mvp, tests: green } }, opts)
show("advance with MVP", a1)
ok(a1.advanced === true && a1.next === "s2", "MVP passes the gate and moves to s2")
const deferredIds = a1.deferred.map((d) => d.id)
ok(deferredIds.includes("p1") && deferredIds.includes("p2"), `open polish items deferred (${deferredIds.join(", ")})`)

// 6. state
const st = await guide.state({}, opts)
ok(st.runtime.steps.s1.status === "mvp_done" && st.runtime.active === "s2", "state persisted")
show("usage", st.runtime.usage)

await new Promise((r) => setTimeout(r, 300))
for (const u of unsubscribe) u()
show("events received", events)
ok(events.some((e) => e.startsWith("stepChanged s2")), "stepChanged event for s2 received")
process.exit()
