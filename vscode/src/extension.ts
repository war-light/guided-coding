import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { promisify } from "node:util"
import * as vscode from "vscode"
import { requiredTests } from "../../plugin/finish"
import { type TestEdit, type TestResult, applyTestEdits, brokenTest, runTests, testCode } from "../../shared/pytest"
import { resolveAnchor } from "./anchors"
import {
  type AdvanceResult,
  type Deferred,
  type CheckResult,
  Connection,
  type EditorContext,
  type Feedback,
  type GotoEvent,
  type Guide,
  type HintVerdict,
  type Runtime,
  type Applied,
  type StateChanged,
  type StepChanged,
} from "./connection"
import { type LastResult, type Model, Ui } from "./ui"

const exec = promisify(execFile)
const TEST_PATH = /(^|\/)(tests?|__tests__)\/|(^|\/)test_[^/]*\.py$|_test\.py$|\.(test|spec)\.[jt]sx?$/

let conn: Connection
let ui: Ui
let out: vscode.OutputChannel
let loc: string | undefined // OpenCode location (workspace folder) that owns the guide
const last: Record<string, LastResult | undefined> = {}
/** Test results of the last Check/Next per step (or step/item), for Hint. */
const lastTests: Record<string, { tests: TestResult; at: number } | undefined> = {}
/** When a file of the guide's repo last changed in the editor: older test results are stale. */
let editedAt = 0
const inFlight = new Set<string>() // kinds of local calls running (to skip our own echo events)

const log = (m: string) => out.appendLine(`[${new Date().toISOString().slice(11, 19)}] ${m}`)
const folders = () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)
const ownsRepo = (repo: string) => folders().some((f) => repo === f || repo.startsWith(`${f}/`))

// ---- loading -----------------------------------------------------------------------
// The plugin loads lazily per location: the first call at a fresh location can fail with "RPC is unavailable".
async function state(dir: string): Promise<{ guide: Guide | null; runtime: Runtime | null }> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await conn.call("state", {}, dir, 15_000)
    } catch (e) {
      if (attempt >= 4 || !/unavailable/i.test(String((e as Error).message ?? e))) throw e
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)))
    }
  }
}

async function load(reveal = false): Promise<void> {
  const prevActive = ui.current?.runtime.active
  const candidates = loc ? [loc, ...folders().filter((f) => f !== loc)] : folders()
  for (const dir of candidates) {
    try {
      const st = await state(dir)
      if (st.guide && st.runtime && ownsRepo(st.guide.repo)) {
        loc = dir
        const model: Model = { repo: st.guide.repo, guide: st.guide, runtime: st.runtime, last }
        await ui.render(model)
        await unskip(model)
        phaseNotice(model)
        if (reveal && st.runtime.active && st.runtime.active !== prevActive) await openStep()
        return
      }
    } catch (e) {
      log(`state at ${dir} failed: ${(e as Error).message ?? e}`)
    }
  }
  await ui.render(undefined)
}

// ---- context for the coach ----------------------------------------------------------------
async function changedFiles(repo: string): Promise<string[]> {
  try {
    const [diff, untracked] = await Promise.all([
      exec("git", ["-C", repo, "diff", "--name-only", "HEAD"]),
      exec("git", ["-C", repo, "ls-files", "--others", "--exclude-standard"]),
    ])
    return [...diff.stdout.split("\n"), ...untracked.stdout.split("\n")].map((s) => s.trim()).filter(Boolean)
  } catch {
    return []
  }
}

async function gather(model: Model, main: string, cursorLine?: number, withOthers = true): Promise<EditorContext> {
  const repo = model.repo
  const read = (f: string) => readFile(`${repo}/${f}`, "utf8")
  const others: { file: string; content: string }[] = []
  for (const f of withOthers ? (await changedFiles(repo)).filter((f) => f !== main && !TEST_PATH.test(f)).slice(0, 4) : []) {
    const content = await read(f).catch(() => undefined)
    if (content !== undefined && content.length < 200_000 && !content.includes("\u0000")) others.push({ file: f, content })
  }
  const diagLines: string[] = []
  for (const f of [main, ...others.map((o) => o.file)]) {
    for (const d of vscode.languages.getDiagnostics(vscode.Uri.file(`${repo}/${f}`))) {
      if (d.source === "guide" || d.severity > vscode.DiagnosticSeverity.Warning) continue
      diagLines.push(`${f}:L${d.range.start.line + 1} [${d.source ?? "?"}] ${d.message.split("\n")[0]}`)
    }
  }
  return {
    file: main,
    content: await read(main),
    ...(cursorLine ? { cursorLine } : {}),
    ...(diagLines.length ? { diagnostics: diagLines.slice(0, 15).join("\n") } : {}),
    ...(others.length ? { others } : {}),
  }
}

const summary = (step: Guide["steps"][number], t?: { ran: boolean; passed: string[]; failed: unknown[] }) => {
  const ids = testsFor(step, ui.activeItem())
  if (!ids.length) return "no tests"
  if (!t?.ran) return "tests did not run"
  const label = ui.activeItem() ? "tests" : "MVP tests"
  return `${ids.filter((id) => t.passed.includes(id)).length}/${ids.length} ${label}`
}

// ---- commands ----------------------------------------------------------------------
function ready(): { model: Model; step: Guide["steps"][number] } | undefined {
  const model = ui.current
  const step = ui.activeStep()
  if (!model || !step) {
    void vscode.window.showInformationMessage("No active guide step. Run /guide in OpenCode first.")
    return undefined
  }
  if (model.busy) return undefined
  return { model, step }
}

/** Tests for the current target: a polish item's own test plus the step's MVP tests (no regressions). */
function testsFor(step: Guide["steps"][number], item?: Deferred): string[] {
  return [...new Set([...(item?.kind === "test" && item.ref ? [item.ref] : []), ...step.mvp.tests])]
}

async function run(model: Model, ids: string[], label: string, quiet = false) {
  if (!model.guide.test_cmd || !ids.length) return undefined
  ui.setBusy(label, quiet)
  const timeoutMs = vscode.workspace.getConfiguration("guide").get<number>("testTimeoutSeconds", 300) * 1000
  const tests = await runTests(model.guide.test_cmd, ids, model.repo, { timeoutMs })
  log(`tests: ${tests.passed.length} passed, ${tests.failed.length} failed${tests.ran ? "" : `\n${tests.output?.slice(-2000)}`}`)
  return tests
}

// ---- broken tests ---------------------------------------------------------------------------
/** Original content of files the coach repaired, for "Show diff" (guide-orig:/<repo-relative path>). */
const originals = new Map<string, string>()

async function writeFile(uri: vscode.Uri, content: string): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(uri)
  const edit = new vscode.WorkspaceEdit()
  edit.replace(uri, new vscode.Range(0, 0, doc.lineCount, 0), content) // undoable, unlike a disk write
  await vscode.workspace.applyEdit(edit)
  await doc.save()
}

/**
 * Failing tests whose traceback ends in test code with a non-assertion error: ask the gate model whether the test
 * is wrong; if so, apply its edits (only inside the failing functions and their fixtures, asserts untouched),
 * re-run, and keep the repair only when every repaired test passes. A repair that merely turns the error into an
 * assertion failure is not trusted (it may be the repair that is wrong). Two attempts, then everything is rolled back.
 */
async function repairTests(model: Model, step: Guide["steps"][number], ids: string[], tests: TestResult): Promise<TestResult> {
  if (!vscode.workspace.getConfiguration("guide").get<boolean>("autoFixTests", true)) return tests
  const before = new Map<string, string>()
  let current = tests
  let previous: string | undefined
  let reason = ""
  const target = new Set<string>()
  for (let attempt = 1; attempt <= 2; attempt++) {
    const broken = attempt === 1 ? current.failed.filter(brokenTest) : current.failed.filter((f) => target.has(f.id))
    if (attempt === 1) for (const f of broken) target.add(f.id)
    if (!broken.length) break
    ui.setBusy(attempt === 1 ? `${broken.length === 1 ? "A test looks" : `${broken.length} tests look`} broken: repairing…` : "Repairing the test, second try…")
    const context = await gather(model, step.anchor.file)
    const allowed = testCode(model.repo, broken)
    context.tests = { ran: true, passed: current.passed, failed: broken }
    context.testCode = allowed
    const { fix } = await conn.call<{ fix: { verdict: string; reason: string; edits: TestEdit[] } }>("fixTest", { stepId: step.id, context, ...(previous ? { previous } : {}) }, loc!)
    log(`fixTest (attempt ${attempt}): ${fix.verdict}: ${fix.reason} [${fix.edits.length} edits]`)
    if (fix.verdict !== "test" || !fix.edits.length) break
    let applied = true
    for (const file of new Set(fix.edits.map((e) => e.file))) {
      const uri = vscode.Uri.file(`${model.repo}/${file}`)
      const content = (await vscode.workspace.openTextDocument(uri)).getText()
      const res = applyTestEdits(content, file, fix.edits, allowed)
      if (!res.ok) {
        log(`fixTest rejected for ${file}: ${res.error}`)
        applied = false
        break
      }
      if (!before.has(file)) before.set(file, content)
      await writeFile(uri, res.content)
    }
    if (!applied) break
    reason = fix.reason
    const rerun = await run(model, ids, "Re-running the repaired test…")
    if (!rerun?.ran) break
    current = rerun
    if (!current.failed.some((f) => target.has(f.id))) {
      for (const [file, content] of before) {
        originals.set(file, content)
        await conn.call("testFixed", { stepId: step.id, file, reason }, loc!).catch(() => undefined)
        void vscode.window.showInformationMessage(`Repaired a broken test in ${file}: ${reason}`, "Show diff").then((pick) => {
          if (pick) void vscode.commands.executeCommand("vscode.diff", vscode.Uri.parse(`guide-orig:/${file}`), vscode.Uri.file(`${model.repo}/${file}`), `${file} (coach's repair)`)
        })
      }
      return current
    }
    previous = current.failed.filter((f) => target.has(f.id)).map((f) => `${f.id}\n${f.message}`).join("\n\n")
  }
  if (before.size) {
    for (const [file, content] of before) await writeFile(vscode.Uri.file(`${model.repo}/${file}`), content)
    log(`fixTest: rolled back ${[...before.keys()].join(", ")}`)
    void vscode.window.showWarningMessage("A test looks broken, and the coach's repair didn't work, so it was rolled back. The check below explains the failure.")
  }
  return tests
}

async function next(): Promise<void> {
  const phase = ui.current?.runtime.phase
  if (phase === "integrate" && !ui.current?.runtime.active) return integrateAll()
  if (phase === "done") return finish()
  return gate("advance")
}

async function gate(kind: "check" | "advance"): Promise<void> {
  const r = ready()
  if (!r) return
  const { model, step } = r
  const item = ui.activeItem()
  const key = item ? `${step.id}/${item.id}` : step.id
  inFlight.add(kind)
  try {
    await vscode.workspace.saveAll(false)
    const ids = testsFor(step, item)
    let tests = await run(model, ids, `Running ${ids.length} test${ids.length === 1 ? "" : "s"}…`)
    if (tests?.ran) tests = await repairTests(model, step, ids, tests)
    ui.setBusy(kind === "check" ? "Coach is reading your code…" : "Checking the gate…")
    const context = await gather(model, step.anchor.file)
    if (tests) {
      context.tests = { ran: tests.ran, passed: tests.passed, failed: tests.failed }
      context.testCode = testCode(model.repo, tests.failed)
      lastTests[key] = { tests, at: Date.now() }
    }

    if (kind === "check") {
      const res = await conn.call<CheckResult>("check", { stepId: step.id, context }, loc!)
      last[key] = { kind, at: Date.now(), passed: res.passed, testsGreen: res.testsGreen, testsSummary: summary(step, tests), verdict: res.verdict }
      ui.setFindings(step.id, res.verdict)
      log(`check ${step.id}: passed=${res.passed} in ${res.ms} ms`)
    } else {
      const res = await conn.call<AdvanceResult>("advance", { stepId: step.id, context }, loc!)
      last[key] = { kind, at: Date.now(), passed: res.advanced, testsGreen: null, testsSummary: summary(step, tests), verdict: res.verdict }
      ui.setFindings(step.id, res.advanced ? null : res.verdict)
      log(`advance ${key}: advanced=${res.advanced} next=${res.next} deferred=${res.deferred.length} detour=${res.detour}`)
      if (res.detour) {
        const d = (model.runtime.deferred as Deferred[]).find((x) => x.id === res.detour)
        void vscode.window.showWarningMessage(`This step is blocked by something saved for later: ${d?.text ?? res.detour}. Fix that first; Next brings you back.`)
      } else if (res.settled) {
        void vscode.window.showInformationMessage(`${res.settled} done.`)
      } else if (res.advanced) {
        const msg = res.next
          ? `${step.id} works. ${res.deferred.length} polish item${res.deferred.length === 1 ? "" : "s"} saved for later — on to ${res.next}.`
          : `All steps work. Phase: ${res.phase}. ${res.deferred.length} polish items are waiting.`
        void vscode.window.showInformationMessage(msg)
      }
    }
    ui.setBusy(undefined)
    await load(kind === "advance")
  } catch (e) {
    const msg = (e as { message?: string })?.message ?? String(e)
    log(`${kind} failed: ${msg}`)
    if (ui.current) {
      ui.current.busy = undefined
      ui.current.error = `${kind} failed: ${msg}`
      await ui.render(ui.current)
    }
  } finally {
    inFlight.delete(kind)
  }
}

async function integrateAll(): Promise<void> {
  const model = ui.current
  if (!model || model.busy) return
  try {
    await vscode.workspace.saveAll(false)
    const ids = model.guide.steps.flatMap((s) => s.mvp.tests)
    const tests = await run(model, ids, `Running all ${ids.length} MVP tests together…`)
    ui.setBusy(undefined)
    if (!tests?.ran) throw new Error("the tests did not run (see Output → Guided Coding)")
    const res = await conn.call<{ phase: string; active: string | null; failed: string[] }>("integrate", { tests: { ran: tests.ran, passed: tests.passed, failed: tests.failed } }, loc!)
    if (res.failed.length) void vscode.window.showWarningMessage(`${res.failed.length} MVP test(s) fail together: back to ${res.active} to fix it.`)
    else void vscode.window.showInformationMessage("Everything works together. Now the polish items, most important first.")
    await load(true)
  } catch (e) {
    ui.setBusy(undefined)
    void vscode.window.showErrorMessage(`Integrate failed: ${(e as Error).message ?? e}`)
  }
}

async function skip(): Promise<void> {
  const item = ui.activeItem()
  if (!item || ui.current?.busy) return
  if (item.severity === "must") {
    const ok = await vscode.window.showWarningMessage(`"${item.text}" is marked must (a bug if shipped). Skip it anyway?`, { modal: true }, "Skip")
    if (ok !== "Skip") return
  }
  await conn.call("skip", { itemId: item.id }, loc!)
  await load(true)
}

async function finish(review?: boolean): Promise<void> {
  const model = ui.current
  if (!model || model.busy) return
  if (review === undefined) {
    const pick = await vscode.window.showInformationMessage(
      "Finish: check for leftover TODO(human) and skip markers, run every guide test, and send the summary to the OpenCode session.",
      "Finish",
      "Finish + final review",
    )
    if (!pick) return
    review = pick !== "Finish"
  }
  try {
    await vscode.workspace.saveAll(false)
    const ids = requiredTests(model.guide, model.runtime)
    const tests = await run(model, ids, `Running all ${ids.length} guide tests…`)
    ui.setBusy("Finishing…")
    const res = await conn.call<{ ok: boolean; leftovers: { file: string; line: number; text: string }[]; failed: string[]; open: string[]; review: boolean }>(
      "finish",
      { tests: tests ? { ran: tests.ran, passed: tests.passed, failed: tests.failed } : { ran: false, passed: [], failed: [] }, review },
      loc!,
    )
    ui.setBusy(undefined)
    ui.setLeftovers(res.leftovers)
    await load()
    if (res.ok) {
      void vscode.window.showInformationMessage(res.review ? "Done. The summary is in your OpenCode session and the final review is running there." : "Done. The summary is in your OpenCode session.")
      return
    }
    const parts = [
      res.leftovers.length ? `${res.leftovers.length} leftover marker(s) (squiggles)` : "",
      res.failed.length ? `${res.failed.length} failing test(s)` : "",
      res.open.length ? `${res.open.length} open polish item(s)` : "",
    ].filter(Boolean)
    log(`finish blocked:\n${[...res.failed.map((f) => `failed: ${f}`), ...res.open.map((o) => `open: ${o}`)].join("\n")}`)
    void vscode.window.showWarningMessage(`Not finished yet: ${parts.join(", ")}.`)
  } catch (e) {
    ui.setBusy(undefined)
    void vscode.window.showErrorMessage(`Finish failed: ${(e as Error).message ?? e}`)
  }
}

/** Entering a test-backed polish item: delete its skip marker so the test runs (an undoable edit, saved). */
const unskipped = new Set<string>()
async function unskip(model: Model): Promise<void> {
  const item = ui.activeItem()
  if (!item || item.kind !== "test" || !item.ref || unskipped.has(item.id)) return
  unskipped.add(item.id)
  const uri = vscode.Uri.file(`${model.repo}/${item.ref.split("::")[0]}`)
  const doc = await vscode.workspace.openTextDocument(uri).then(undefined, () => undefined)
  if (!doc) return
  const marker = new RegExp(`guide:polish\\s+${item.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`)
  for (let i = 0; i < doc.lineCount; i++) {
    const text = doc.lineAt(i).text
    if (!marker.test(text)) continue
    const edit = new vscode.WorkspaceEdit()
    if (/^\s*@pytest\.mark\.skip\(/.test(text)) edit.delete(uri, doc.lineAt(i).rangeIncludingLineBreak)
    else edit.replace(uri, doc.lineAt(i).range, text.replace(/,?\s*reason=["']guide:polish[^"']*["']/, ""))
    await vscode.workspace.applyEdit(edit)
    await doc.save()
    log(`enabled ${item.ref} (removed its guide:polish skip marker)`)
    return
  }
}

let lastPhase: string | undefined
function phaseNotice(model: Model | undefined): void {
  const phase = model?.runtime.phase
  if (!model || phase === lastPhase) return
  const first = lastPhase === undefined
  lastPhase = phase
  if (first) return
  if (phase === "integrate" && !model.runtime.active) {
    void vscode.window.showInformationMessage("Every step works on its own. Next runs all MVP tests together.", "Run them").then((p) => p && next())
  } else if (phase === "done" && !model.runtime.finished) {
    void finish()
  }
}

async function hint(): Promise<void> {
  const r = ready()
  if (!r) return
  const { model, step } = r
  const editor = vscode.window.activeTextEditor
  const inRepo = editor && editor.document.uri.fsPath.startsWith(`${model.repo}/`)
  const main = inRepo ? editor.document.uri.fsPath.slice(model.repo.length + 1) : step.anchor.file
  const cursorLine = inRepo ? editor.selection.active.line + 1 : undefined
  const item = ui.activeItem()
  const key = item ? `${step.id}/${item.id}` : step.id
  inFlight.add("hint")
  try {
    await vscode.workspace.saveAll(false)
    // What the last Check found: its failing tests (re-run if the code changed since) and open findings.
    let prev = lastTests[key]
    if (prev?.tests.failed.length && editedAt > prev.at) {
      const ids = prev.tests.failed.map((f) => f.id)
      const tests = await run(model, ids, `Re-running ${ids.length} failing test${ids.length === 1 ? "" : "s"}…`, true)
      if (tests?.ran) prev = lastTests[key] = { tests, at: Date.now() }
    }
    // Hint never changes the card: busy shows in its header and the status bar only.
    ui.setBusy("Thinking of a hint…", true)
    // Slim context for the cheap model: the file at the cursor, a one-line-per-failure summary, the last "Next".
    const context = await gather(model, main, cursorLine, false)
    if (prev?.tests.ran) context.tests = { ran: true, passed: prev.tests.passed, failed: prev.tests.failed }
    const nudge = last[key]?.verdict?.nudge
    if (nudge) context.nudge = nudge
    const res = await conn.call<{ hint: HintVerdict; ms: number }>("hint", { stepId: step.id, context }, loc!)
    ui.setBusy(undefined)
    const file = res.hint.file && !res.hint.file.startsWith("/") ? res.hint.file : main
    await showHint(model, res.hint, main, cursorLine)
    log(`hint ${step.id} in ${res.ms} ms`)
  } catch (e) {
    ui.setBusy(undefined)
    void vscode.window.showErrorMessage(`Hint failed: ${(e as Error).message ?? e}`)
  } finally {
    inFlight.delete("hint")
  }
}

/** Lines for the hint's places: given ones as is, a function in another file through the symbol lookup. */
async function resolvePlaces(model: Model, h: HintVerdict): Promise<{ file: string; line: number }[]> {
  const out: { file: string; line: number }[] = []
  for (const p of h.places ?? []) {
    if (p.line) out.push({ file: p.file, line: p.line })
    else if (p.symbol) {
      const r = await resolveAnchor(vscode.Uri.file(`${model.repo}/${p.file}`), p.symbol).catch(() => undefined)
      if (r && r.start.line > 0) out.push({ file: p.file, line: r.start.line + 1 })
      else log(`hint place not found: ${p.file} :: ${p.symbol}`)
    }
  }
  return out
}

/** The hint on screen, for "Apply this". */
let shownHint: { stepId: string; hint: HintVerdict; places: { file: string; line: number }[] } | undefined

/** The hint opens at its first place (else the cursor); several places get a "Go to" row. */
async function showHint(model: Model, h: HintVerdict, main: string, cursorLine?: number): Promise<void> {
  const places = await resolvePlaces(model, h)
  const at = places[0] ?? { file: h.file && !h.file.startsWith("/") ? h.file : main, line: cursorLine ?? null }
  await ui.note("hint", at.file, at.line, ui.hintBody(h, places), at.file !== main)
  const step = ui.activeStep()
  if (step) shownHint = { stepId: step.id, hint: h, places: places.length ? places : at.line ? [{ file: at.file, line: at.line }] : [] }
}

// ---- Apply: the OpenCode agent writes it -------------------------------------------------------
let applyingScope: "step" | "hint" | undefined

async function applyStep(confirmed?: unknown): Promise<void> {
  const r = ready()
  if (!r || applyingScope) return
  const { model, step } = r
  const n = model.guide.steps.indexOf(step) + 1
  // The header button passes its comment thread; `true` (tests) skips the question.
  const ok = confirmed === true ? "Apply step" : await vscode.window.showWarningMessage(
    `Let the agent write all of step ${n} ("${step.title}")?`,
    { modal: true, detail: "It runs in your OpenCode session with the model selected there, fills this step's TODO(human) blocks and runs its tests. Then a Check runs here. The finish summary will say the agent wrote this step." },
    "Apply step",
  )
  if (ok !== "Apply step") return
  await startApply(model, step, "step")
}

async function applyHint(): Promise<void> {
  const model = ui.current
  const step = ui.activeStep()
  if (!model || !step || !shownHint || applyingScope || model.busy) return
  await startApply(model, step, "hint")
}

async function startApply(model: Model, step: Guide["steps"][number], scope: "step" | "hint"): Promise<void> {
  try {
    await vscode.workspace.saveAll(false)
    const res = await conn.call<{ sessionID: string; model: string; created: boolean }>(
      "apply",
      { stepId: step.id, scope, ...(scope === "hint" && shownHint ? { hint: { problem: shownHint.hint.problem, do: shownHint.hint.do, code: shownHint.hint.code }, places: shownHint.places } : {}) },
      loc!,
    )
    applyingScope = scope
    log(`apply ${scope} ${step.id}: ${res.model} in ${res.sessionID}${res.created ? " (new session)" : ""}`)
    // A step blocks the card until it is done; a hint only shows in the status bar.
    ui.setBusy(scope === "step" ? `The agent is writing this step (${res.model}). Watch it in OpenCode.` : `The agent is applying the hint (${res.model})…`, scope === "hint")
  } catch (e) {
    void vscode.window.showErrorMessage(`Apply failed: ${(e as Error).message ?? e}`)
  }
}

async function onApplied(e: { stepId: string; scope: "step" | "hint"; model: string; outcome: string | null; reply?: string }): Promise<void> {
  applyingScope = undefined
  ui.setBusy(undefined)
  log(`applied ${e.scope} ${e.stepId}: outcome=${e.outcome}${e.reply ? ` (${e.reply})` : ""}`)
  if (e.outcome !== "succeeded") {
    void vscode.window.showWarningMessage(`The agent's run ended ${e.outcome ?? "with an error"}${e.reply ? `: ${e.reply}` : ""}. See the OpenCode session.`)
    return
  }
  if (e.scope === "hint") {
    ui.dismissHint()
    shownHint = undefined
    void vscode.window.showInformationMessage("The agent applied the hint. Press Check when you're ready.")
    return
  }
  if (ui.activeStep()?.id === e.stepId) await gate("check")
}

async function openStep(): Promise<void> {
  const step = ui.activeStep()
  if (!step) return
  const uri = ui.uri(step.anchor.file)
  const doc = await vscode.workspace.openTextDocument(uri)
  const editor = await vscode.window.showTextDocument(doc, { preserveFocus: false })
  const r = await resolveAnchor(uri, step.anchor.symbol)
  editor.selection = new vscode.Selection(r.start, r.start)
  editor.revealRange(r, vscode.TextEditorRevealType.AtTop)
}

async function pickStep(): Promise<void> {
  const m = ui.current
  if (!m) return
  const icon: Record<string, string> = { pending: "$(circle-large-outline)", active: "$(debug-start)", mvp_done: "$(pass)", polishing: "$(tools)", polished: "$(pass-filled)" }
  const items = m.guide.steps.map((s, i) => {
    const st = m.runtime.steps[s.id]?.status ?? "pending"
    return { label: `${icon[st] ?? ""} ${i + 1}. ${s.title}`, description: st.replace("_", " "), detail: `${s.anchor.file}${s.anchor.symbol ? ` :: ${s.anchor.symbol}` : ""}`, id: s.id }
  })
  const pick = await vscode.window.showQuickPick(items, { title: `${m.guide.slug} · phase ${m.runtime.phase}`, placeHolder: "Go to step" })
  if (!pick) return
  await conn.call("goto", { stepId: pick.id }, loc!)
  await load(true)
}

async function reveal(file: string, line: number): Promise<void> {
  const m = ui.current
  if (!m) return
  const doc = await vscode.workspace.openTextDocument(ui.uri(file))
  const editor = await vscode.window.showTextDocument(doc)
  const pos = new vscode.Position(Math.max(0, line - 1), 0)
  editor.selection = new vscode.Selection(pos, pos)
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter)
}

// ---- events ----------------------------------------------------------------------------
function listen(): void {
  const resync = () => void load()
  conn.listen<StepChanged>("stepChanged", (e) => {
    if (!ownsRepo(e.data.repo)) return
    loc = e.location.directory
    void load(true)
  }, resync)
  conn.listen<StateChanged>("stateChanged", (e) => {
    const m = ui.current
    if (!m || e.data.slug !== m.guide.slug || inFlight.size) return
    m.runtime = e.data.runtime
    void ui.render(m)
  }, resync)
  conn.listen<Applied>("applied", (e) => {
    if (e.data.slug !== ui.current?.guide.slug) return
    void onApplied(e.data)
  }, resync)
  conn.listen<Feedback>("feedback", (e) => {
    const m = ui.current
    if (!m || e.data.slug !== m.guide.slug || inFlight.has(e.data.kind)) return
    // Triggered by another client (e.g. scripts/coach.mjs): show it too.
    if (e.data.kind === "hint") {
      const h = e.data.result as unknown as HintVerdict
      const step = m.guide.steps.find((s) => s.id === e.data.stepId)
      if (step) void showHint(m, h, step.anchor.file)
      return
    }
    const r = e.data.result as { passed?: boolean; advanced?: boolean; testsGreen?: boolean | null } & Record<string, unknown>
    const verdict = { passed_mvp: !!r.passed_mvp, findings: (r.findings as never) ?? [], nudge: String(r.nudge ?? "") }
    last[e.data.stepId] = { kind: e.data.kind === "advance" ? "advance" : "check", at: Date.now(), passed: !!(r.passed ?? r.advanced), testsGreen: r.testsGreen ?? null, verdict }
    ui.setFindings(e.data.stepId, verdict)
    void ui.render(m)
  }, resync)
  conn.listen<GotoEvent>("goto", (e) => {
    if (!ownsRepo(e.data.repo)) return
    void (async () => {
      let line = e.data.line ?? null
      if (!line && e.data.symbol) line = (await resolveAnchor(vscode.Uri.file(`${e.data.repo}/${e.data.file}`), e.data.symbol)).start.line + 1
      if (!ui.current) await load()
      if (ui.current) await ui.note("agent", e.data.file, line, e.data.message ?? "Look here.", true)
    })()
  }, resync)
}

// ---- activation ---------------------------------------------------------------------------
export async function activate(context: vscode.ExtensionContext): Promise<{ debugUi: () => unknown }> {
  out = vscode.window.createOutputChannel("Guided Coding")
  ui = new Ui()
  conn = new Connection(vscode.workspace.getConfiguration("guide").get<string>("serverUrl", ""), log)
  context.subscriptions.push(
    out,
    ui,
    { dispose: () => conn.dispose() },
    vscode.commands.registerCommand("guide.check", () => gate("check")),
    vscode.commands.registerCommand("guide.next", next),
    vscode.commands.registerCommand("guide.skipPolish", skip),
    vscode.commands.registerCommand("guide.finish", (review?: boolean) => finish(typeof review === "boolean" ? review : undefined)),
    vscode.commands.registerCommand("guide.hint", hint),
    vscode.workspace.registerTextDocumentContentProvider("guide-orig", { provideTextDocumentContent: (uri) => originals.get(uri.path.replace(/^\//, "")) ?? "" }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      const repo = ui.current?.repo
      if (repo && e.contentChanges.length && e.document.uri.fsPath.startsWith(`${repo}/`)) editedAt = Date.now()
    }),
    vscode.commands.registerCommand("guide.openStep", openStep),
    vscode.commands.registerCommand("guide.pickStep", pickStep),
    vscode.commands.registerCommand("guide.reveal", reveal),
    vscode.commands.registerCommand("guide.dismissHint", () => ui.dismissNotes()),
    vscode.commands.registerCommand("guide.applyStep", applyStep),
    vscode.commands.registerCommand("guide.applyHint", applyHint),
    vscode.commands.registerCommand("guide.takeMeThere", (file: string, line: number) => ui.takeMeThere(file, line)),
    // E2E only: render a given hint exactly as Hint would.
    vscode.commands.registerCommand("guide._showHint", (h: HintVerdict, main: string) => ui.current && showHint(ui.current, h, main)),
    vscode.commands.registerCommand("guide.refresh", async () => {
      await conn.connect()
      await load(true)
    }),
    vscode.commands.registerCommand("guide._debugUi", () => ({ ...ui.snapshot(), loc, active: ui.current?.runtime.active ?? null, phase: ui.current?.runtime.phase ?? null, polishActive: ui.current?.runtime.polishActive ?? null, detour: ui.current?.runtime.detour ?? null })),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void load()),
  )
  try {
    await conn.connect()
    listen()
    await load()
  } catch (e) {
    log(`startup: ${(e as Error).message}`)
  }
  return { debugUi: () => ui.snapshot() }
}

export function deactivate(): void {}
