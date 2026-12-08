// Prototype of the editor loop (Phase 2 does this in VS Code):
// run the active step's MVP tests, then call guide.check / guide.advance / guide.hint with the anchor file.
//   node scripts/coach.mjs <repo> check|advance|hint [cursorLine]
import { readFileSync } from "node:fs"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Guide } from "../plugin/rpc.ts"
import { runTests } from "../shared/pytest.ts"

const [repo, action, cursor] = process.argv.slice(2)
const ep = await Service.discover()
const guide = OpenCode.make({ baseUrl: ep.url, headers: Service.headers(ep) }).rpc(Guide)
const opts = { location: { directory: repo }, signal: AbortSignal.timeout(180_000) }

const { guide: g, runtime: rt } = await guide.state({}, opts)
const step = g.steps.find((s) => s.id === rt.active)
console.log(`step ${step.id}: ${step.title}`)

const tests = action === "hint" || !g.test_cmd ? undefined : await runTests(g.test_cmd, step.mvp.tests, repo)
if (tests) delete tests.output
if (tests) console.log(`tests: ${tests.passed.length} passed, ${tests.failed.length} failed`)
const context = { file: step.anchor.file, content: readFileSync(`${repo}/${step.anchor.file}`, "utf8"), ...(tests ? { tests } : {}), ...(cursor ? { cursorLine: Number(cursor) } : {}) }

const t0 = Date.now()
// Retry once on a transport error (stale keep-alive socket after a long test run).
const call = () => guide[action]({ context }, opts)
const r = await call().catch((e) => (e?.reason === "Transport" ? call() : Promise.reject(e)))
console.log(`${action} in ${Date.now() - t0} ms`)
console.log(JSON.stringify(r, null, 2))
process.exit(0)
