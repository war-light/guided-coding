// Optional E2E with real agent runs (Apply this / Apply step): npm run test:e2e:apply. Creates an OpenCode session.
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const { readFileSync, writeFileSync } = require("node:fs")
const vscode = require("vscode")
const repo = process.env.GUIDE_E2E_REPO
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ui = () => vscode.commands.executeCommand("guide._debugUi")
async function until(what, pred, ms = 240_000) {
  const t0 = Date.now(); let s
  while (Date.now() - t0 < ms) { s = await ui(); if (await pred(s)) return s; await sleep(500) }
  throw new Error(`timeout: ${what}: ${JSON.stringify(s).slice(0, 600)}`)
}
exports.run = async function () {
  const out = []
  try {
    const ext = vscode.extensions.getExtension("local.guided-coding"); await ext.activate()
    execFileSync("opencode", ["api", "post", `/api/rpc/guide/start?location[directory]=${repo}`, "--data", JSON.stringify({ input: { file: process.env.GUIDE_E2E_GUIDE, reset: true } })])
    await until("card", (s) => s.card, 30_000)
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(`${repo}/orders.py`))
    // Apply this (hint): only that change; the hint closes; the card is untouched.
    await vscode.commands.executeCommand("guide._showHint", { problem: "Anonymous users get through.", do: "At the top of create_order, raise Unauthorized when user is None.", code: "if user is None:\n    raise Unauthorized()", places: [{ file: "orders.py", line: 20 }], file: "orders.py", line: 20 }, "orders.py")
    const cardBefore = (await ui()).card.body
    let t0 = Date.now()
    await vscode.commands.executeCommand("guide.applyHint")
    let s = await until("busy (hint)", (s) => /applying the hint/.test(s.status), 15_000)
    out.push({ step: "hint started", status: s.status, card: s.card.body === cardBefore ? "unchanged" : s.card.body })
    s = await until("hint applied", (s) => !s.notes.some((n) => n.kind === "hint") && !/applying/.test(s.status))
    const src = readFileSync(`${repo}/orders.py`, "utf8")
    assert.match(src, /if user is None:\n\s+raise Unauthorized\(\)/)
    assert.match(src, /TODO\(human\) 2/)
    assert.equal(s.card.body, cardBefore, "card unchanged by Apply this")
    out.push({ step: "hint applied", ms: Date.now() - t0 })
    // Apply step: busy on the card, then a Check runs by itself and the step is done.
    t0 = Date.now()
    await vscode.commands.executeCommand("guide.applyStep", true)
    s = await until("busy (step)", (s) => /agent is writing this step/.test(s.card.body), 15_000)
    out.push({ step: "step started", card: s.card.body.split("\n").pop() })
    s = await until("checked after apply", (s) => /Ready to move on|Not there yet/.test(s.card.status) && !/writing/.test(s.card.body))
    out.push({ step: "step applied + checked", ms: Date.now() - t0, status: s.card.status })
    assert.match(s.card.status, /Ready to move on · 3\/3 MVP tests/)
    assert.doesNotMatch(readFileSync(`${repo}/orders.py`, "utf8"), /TODO\(human\)|NotImplementedError/)
  } catch (e) { out.push({ FAILED: String(e.stack ?? e) }) }
  writeFileSync(process.env.GUIDE_E2E_RESULT, JSON.stringify(out, null, 1))
  if (out.some((o) => o.FAILED)) throw new Error("apply suite failed")
}
