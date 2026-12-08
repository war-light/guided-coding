// Runs inside the VS Code extension host.
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const { readFileSync, writeFileSync } = require("node:fs")
const vscode = require("vscode")

const repo = process.env.GUIDE_E2E_REPO
const guideFile = process.env.GUIDE_E2E_GUIDE
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ui = () => vscode.commands.executeCommand("guide._debugUi")
const steps = []
const record = (name, data) => steps.push({ name, ...data })

async function until(what, pred, ms = 30_000) {
  const t0 = Date.now()
  let s
  while (Date.now() - t0 < ms) {
    s = await ui()
    if (pred(s)) return s
    await sleep(300)
  }
  throw new Error(`timeout waiting for ${what}: ${JSON.stringify(s).slice(0, 800)}`)
}

exports.run = async function run() {
  try {
    const ext = vscode.extensions.getExtension("local.guided-coding")
    assert.ok(ext, "extension present")
    await ext.activate()

    // 1. guide_start from "OpenCode" → the card appears by itself (stepChanged event).
    execFileSync("opencode", ["api", "post", `/api/rpc/guide/start?location[directory]=${repo}`, "--data", JSON.stringify({ input: { file: guideFile, reset: true } })])
    let s = await until("card on s1", (s) => s.active === "s1" && s.card)
    assert.equal(s.card.file, "orders.py")
    assert.equal(s.card.line, 12, "card sits on `def create_order`")
    assert.match(s.card.label, /^Step 1\/2 · create_order/)
    assert.equal(s.card.status, "Not checked yet")
    assert.doesNotMatch(s.card.body, /Your TODOs|Done enough|Polish later|Step 1\/2|TODO\(human\)/, "card only shows what the code doesn't")
    assert.match(s.status, /s1 1\/2/)
    record("start", { card: s.card, status: s.status })

    // 2. Check on the untouched stub: 0/3 tests, not passed, findings as warnings.
    let t0 = Date.now()
    await vscode.commands.executeCommand("guide.check")
    s = await ui()
    assert.equal(s.card.status, "Not there yet · 0/3 MVP tests")
    record("check stub", { ms: Date.now() - t0, warnings: s.diagnostics.filter((d) => d.severity === "Warning").length, card: s.card })

    // 3. Hint with the cursor on TODO 1 → a hint thread near the cursor.
    const doc = await vscode.workspace.openTextDocument(`${repo}/orders.py`)
    const editor = await vscode.window.showTextDocument(doc)
    editor.selection = new vscode.Selection(19, 4, 19, 4)
    // Hint never changes the card: findings and Next stay put before, during and after.
    await sleep(1000)
    const cardBefore = (await ui()).card.body
    assert.match(cardBefore, /\*\*Next:\*\*/)
    t0 = Date.now()
    let hinting = true
    const during = []
    const pending = vscode.commands.executeCommand("guide.hint").then(() => (hinting = false))
    while (hinting) {
      during.push((await ui()).card.body)
      await sleep(200)
    }
    await pending
    await sleep(1000)
    s = await ui()
    for (const body of [...during, s.card.body]) assert.equal(body, cardBefore, "card unchanged by Hint")
    const hint = s.notes.find((n) => n.kind === "hint")
    assert.ok(hint, "hint note shown")
    assert.equal(hint.file, "orders.py")
    assert.match(hint.body, /^\*\*What's wrong:\*\* .+\n\n\*\*Do this:\*\* /)

    // One place: the hint already sits on it, so no "Go to" buttons.
    assert.doesNotMatch(hint.body, /Go to:|guide\.takeMeThere/)

    // Several places: a "Go to" row; each link puts the cursor on its line's first character and moves the hint there.
    const go = async (body, label) => {
      const m = new RegExp(`\\[${label.replace(/[.]/g, "\\.")}\\]\\(command:guide\\.takeMeThere\\?([^)]+)\\)`).exec(body)
      assert.ok(m, `link ${label} in ${body}`)
      const [f, l] = JSON.parse(decodeURIComponent(m[1]))
      await vscode.commands.executeCommand("guide.takeMeThere", f, l)
      const ed = vscode.window.activeTextEditor
      assert.equal(ed.document.uri.fsPath, `${repo}/${f}`)
      assert.equal(ed.selection.active.line, l - 1)
      assert.equal(ed.selection.active.character, ed.document.lineAt(l - 1).firstNonWhitespaceCharacterIndex)
      const n = (await ui()).notes.find((x) => x.kind === "hint")
      assert.equal(`${n.file}:${n.line}`, `${f}:${l}`, "hint moved with the cursor")
      return n
    }
    const planted = { problem: "p", do: "d", code: "" }
    await vscode.commands.executeCommand("guide._showHint", { ...planted, places: [{ file: "orders.py", line: 20 }, { file: "orders.py", line: 26 }], file: "orders.py", line: 20 }, "orders.py")
    let n = (await ui()).notes.find((x) => x.kind === "hint")
    assert.equal(n.line, 20)
    assert.match(n.body, /^Go to: \[L20\]\(command:guide\.takeMeThere\?[^)]+\) · \[L26\]/)
    n = await go(n.body, "L26")
    await go(n.body, "L20")
    const defLine = readFileSync(`${repo}/tests/test_orders.py`, "utf8").split("\n").findIndex((l) => l.startsWith("def test_creates_order")) + 1
    await vscode.commands.executeCommand(
      "guide._showHint",
      { ...planted, places: [{ file: "orders.py", line: 20 }, { file: "tests/test_orders.py", line: null, symbol: "test_creates_order" }], file: "orders.py", line: 20 },
      "orders.py",
    )
    n = (await ui()).notes.find((x) => x.kind === "hint")
    assert.match(n.body, new RegExp(`^Go to: \\[orders\\.py:20\\]\\([^)]+\\) · \\[test_orders\\.py:${defLine}\\]`))
    n = await go(n.body, `test_orders.py:${defLine}`)
    await go(n.body, "orders.py:20")
    record("go to places", { sameFile: "L20 · L26", acrossFiles: `orders.py:20 · test_orders.py:${defLine}` })
    await vscode.commands.executeCommand("guide.dismissHint")
    await vscode.window.showTextDocument(doc)
    record("hint", { ms: Date.now() - t0, line: hint.line, socratic: /think about|consider whether|ask yourself/i.test(hint.body), body: hint.body })

    // 4. Developer writes an MVP (ignores None payload, qty<=0, ids) → Next advances to s2, polish deferred.
    const src = readFileSync(`${repo}/orders.py`, "utf8").replace(
      "    raise NotImplementedError",
      [
        "    if user is None:",
        "        raise Unauthorized()",
        '    if not payload.get("items"):',
        '        raise BadRequest("items required")',
        '    order = {"user_id": user["id"], "items": payload["items"], "total_qty": sum(i["qty"] for i in payload["items"])}',
        "    ORDERS.append(order)",
        "    return order",
      ].join("\n"),
    )
    writeFileSync(`${repo}/orders.py`, src)
    // …and the planner's test has a bug of its own: a helper calls create_order with a keyword it doesn't take.
    const testsPath = `${repo}/tests/test_orders.py`
    const origTests = readFileSync(testsPath, "utf8")
    const brokenTests = origTests.replace(
      'def test_creates_order():\n    order = create_order({"items": [{"sku": "a", "qty": 2}]}, USER)',
      'def place(payload, user):\n    return create_order(payload=payload, current_user=user)\n\n\ndef test_creates_order():\n    order = place({"items": [{"sku": "a", "qty": 2}]}, USER)',
    )
    assert.notEqual(brokenTests, origTests, "test helper planted")
    writeFileSync(testsPath, brokenTests)
    await sleep(500)
    t0 = Date.now()
    await vscode.commands.executeCommand("guide.next")
    s = await until("s2 active", (s) => s.active === "s2" && s.card, 180_000)
    const repaired = readFileSync(testsPath, "utf8")
    const checks = (src) => src.split("\n").filter((l) => /^\s*assert\b|pytest\.raises\(|pytest\.mark\./.test(l)).map((l) => l.trim())
    assert.doesNotMatch(repaired, /current_user=/, "broken helper repaired")
    assert.deepEqual(checks(repaired), checks(brokenTests), "asserts untouched")
    record("test repaired", { ms: Date.now() - t0, helper: repaired.split("\n").filter((l) => /create_order\(/.test(l) && /def place|return/.test(l)).join(" | ") })
    const info = s.diagnostics.filter((d) => d.severity === "Information")
    assert.ok(info.length >= 2, `deferred polish shown as info diagnostics (${info.length})`)
    assert.ok(info.some((d) => /p1|positive/i.test(d.message)), "test-backed p1 deferred")
    assert.match(s.status, /s2 2\/2 · mvp · \d+ polish/)
    record("next", { ms: Date.now() - t0, status: s.status, deferred: info.map((d) => `L${d.line} ${d.message.slice(0, 80)}`) })

    // 5. s2: list the user's orders → Next → every step done → integrate.
    const edit = (fn) => writeFileSync(`${repo}/orders.py`, fn(readFileSync(`${repo}/orders.py`, "utf8")))
    edit((src) => `${src}\n\ndef list_orders(user: dict) -> list[dict]:\n    """The current user's orders."""\n    return [o for o in ORDERS if o["user_id"] == user["id"]]\n`)
    await vscode.commands.executeCommand("guide.next")
    s = await until("integrate phase", (s) => s.phase === "integrate", 60_000)
    record("s2 next", { phase: s.phase, status: s.status })

    // 6. Next in integrate: all MVP tests together → polish walk starts with p1 (must, test-backed), its skip marker removed.
    await vscode.commands.executeCommand("guide.next")
    s = await until("polish p1", (s) => s.phase === "polish" && s.polishActive === "p1" && s.card)
    await sleep(500)
    assert.doesNotMatch(readFileSync(`${repo}/tests/test_orders.py`, "utf8"), /guide:polish p1/, "p1's skip marker removed")
    assert.match(s.card.label, /^Polish · p1 · /)
    record("integrate", { polishActive: s.polishActive, card: s.card, status: s.status })

    // 7. Check p1 while qty <= 0 is still accepted: its test fails.
    await vscode.commands.executeCommand("guide.check")
    s = await ui()
    assert.match(s.card.status, /^must · Not done yet/)
    record("check p1", { card: s.card })

    // 8. Fix qty → Next: the test alone resolves p1 → p2 (payload None).
    edit((src) => src.replace('        raise BadRequest("items required")\n', '        raise BadRequest("items required")\n    if any(not isinstance(i.get("qty"), int) or i["qty"] <= 0 for i in payload["items"]):\n        raise BadRequest("qty must be a positive int")\n'))
    t0 = Date.now()
    await vscode.commands.executeCommand("guide.next")
    s = await until("p2 active", (s) => s.polishActive === "p2")
    record("p1 resolved", { ms: Date.now() - t0, card: s.card })

    // 9. Fix payload None → Next: judged by the gate model.
    edit((src) => src.replace('    if not payload.get("items"):', '    if not payload or not payload.get("items"):'))
    t0 = Date.now()
    await vscode.commands.executeCommand("guide.next")
    s = await ui()
    if (s.polishActive === "p2") {
      record("p2 not resolved on first try", { card: s.card })
      await vscode.commands.executeCommand("guide.next")
      s = await ui()
    }
    assert.notEqual(s.polishActive, "p2", "p2 resolved")
    record("p2 resolved", { ms: Date.now() - t0, polishActive: s.polishActive, phase: s.phase })

    // 10. Skip what's left (should / nit) → done.
    for (let i = 0; i < 10 && s.phase === "polish"; i++) {
      await vscode.commands.executeCommand("guide.skipPolish")
      s = await ui()
    }
    assert.equal(s.phase, "done")
    record("skipped rest", { status: s.status })

    // 11. Finish is blocked by leftover TODO(human) comments → remove them → finish.
    await vscode.commands.executeCommand("guide.finish", false)
    s = await ui()
    const left = s.diagnostics.filter((d) => /Left over/.test(d.message))
    assert.ok(left.length >= 3, `leftover TODO(human) markers flagged (${left.length})`)
    record("finish blocked", { leftovers: left.map((d) => `L${d.line}`) })
    edit((src) => src.split("\n").filter((l) => !/^\s+#/.test(l)).join("\n")) // the fixture's only indented comments are the TODO blocks
    await vscode.commands.executeCommand("guide.finish", false)
    s = await ui()
    assert.ok(!s.diagnostics.some((d) => /Left over/.test(d.message)), "no leftovers")
    assert.match(s.status, /finished/)
    record("finished", { status: s.status })
  } catch (e) {
    record("FAILED", { error: String(e && e.stack ? e.stack : e) })
    throw e
  } finally {
    writeFileSync(process.env.GUIDE_E2E_RESULT, JSON.stringify(steps, null, 2))
  }
}
