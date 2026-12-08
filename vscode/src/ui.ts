// Everything the developer sees: step card (comment thread), notes (hint / agent), CodeLens, diagnostics, status bar.
import * as vscode from "vscode"
import { resolveAnchor } from "./anchors"
import { placeLabels } from "../../plugin/llm"
import type { CheckVerdict, Deferred, Guide, HintVerdict, Runtime } from "./connection"

type Step = Guide["steps"][number]

export interface LastResult {
  kind: "check" | "advance"
  at: number
  passed: boolean
  testsGreen: boolean | null
  testsSummary?: string
  verdict: CheckVerdict | null
}

export interface Model {
  repo: string
  guide: Guide
  runtime: Runtime
  busy?: string // "Running MVP tests…" etc.
  busyQuiet?: boolean // hint: show busy in the header and status bar only, keep the card's findings and Next
  last: Record<string, LastResult | undefined> // by step id
  error?: string
}

/** Snapshot for the e2e test (guide._debugUi). */
export interface Snapshot {
  card?: { file: string; line: number; label: string; status: string; body: string }
  notes: { kind: string; file: string; line: number; body: string }[]
  diagnostics: { file: string; line: number; severity: string; message: string }[]
  status: string
}

const md = (s: string) => {
  const m = new vscode.MarkdownString(s, true)
  m.isTrusted = { enabledCommands: ["guide.check", "guide.hint", "guide.next", "guide.reveal", "guide.dismissHint", "guide.pickStep", "guide.takeMeThere"] }
  m.supportHtml = false
  return m
}
// Keep model-written inline code and emphasis; only neutralise links and HTML.
const esc = (s: string) => s.replace(/([[\]<>])/g, "\\$1")
const ago = (t: number) => {
  const s = Math.round((Date.now() - t) / 1000)
  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`
}
const cmdLink = (label: string, cmd: string, args?: unknown) =>
  `[${label}](command:${cmd}${args === undefined ? "" : `?${encodeURIComponent(JSON.stringify(args))}`})`

export class Ui implements vscode.Disposable {
  private readonly comments = vscode.comments.createCommentController("guide", "Guided coding")
  private readonly diagnostics = vscode.languages.createDiagnosticCollection("guide")
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50)
  private readonly lensEmitter = new vscode.EventEmitter<void>()
  private card?: vscode.CommentThread
  private readonly notes = new Map<string, vscode.CommentThread>() // "hint" | "agent"
  private findings: { stepId: string; verdict: CheckVerdict } | undefined
  private model?: Model
  private readonly snap: Snapshot = { notes: [], diagnostics: [], status: "" }
  private readonly disposables: vscode.Disposable[] = []

  constructor() {
    this.comments.options = { prompt: "", placeHolder: "" }
    this.status.command = "guide.pickStep"
    this.disposables.push(
      vscode.languages.registerCodeLensProvider({ scheme: "file" }, {
        onDidChangeCodeLenses: this.lensEmitter.event,
        provideCodeLenses: (doc) => this.lenses(doc),
      }),
      // Re-anchor the card while the developer types above it.
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (this.card && e.document.uri.toString() === this.card.uri.toString()) this.reanchorSoon()
      }),
    )
  }

  // ---- model ---------------------------------------------------------------
  activeStep(): Step | undefined {
    const m = this.model
    return m?.guide.steps.find((s) => s.id === m.runtime.active)
  }
  /** The deferred item being worked on (polish phase or detour), if any. */
  activeItem(): Deferred | undefined {
    const m = this.model
    return m?.runtime.polishActive ? (m.runtime.deferred as Deferred[]).find((d) => d.id === m.runtime.polishActive) : undefined
  }
  uri(file: string): vscode.Uri {
    return vscode.Uri.file(`${this.model!.repo}/${file}`)
  }
  get current(): Model | undefined {
    return this.model
  }

  async render(model: Model | undefined): Promise<void> {
    this.model = model
    await vscode.commands.executeCommand("setContext", "guide.active", !!model?.runtime.active)
    await vscode.commands.executeCommand("setContext", "guide.loaded", !!model)
    if (!model) {
      this.clear()
      return
    }
    if (this.findings && this.findings.stepId !== model.runtime.active) this.findings = undefined
    await this.renderCard()
    await this.renderDiagnostics()
    this.renderStatus()
    this.lensEmitter.fire()
  }

  private leftovers: { file: string; line: number; text: string }[] = []
  setLeftovers(l: { file: string; line: number; text: string }[]): void {
    this.leftovers = l
  }

  setFindings(stepId: string, verdict: CheckVerdict | null): void {
    this.findings = verdict ? { stepId, verdict } : undefined
  }

  clear(): void {
    this.card?.dispose()
    this.card = undefined
    for (const n of this.notes.values()) n.dispose()
    this.notes.clear()
    this.diagnostics.clear()
    this.status.hide()
    this.snap.card = undefined
    this.snap.notes = []
    this.snap.diagnostics = []
    this.lensEmitter.fire()
  }

  // ---- step card -------------------------------------------------------------
  /** Shown in the comment's author slot: the step's current state, in a few words. */
  private cardStatus(m: Model, step: Step): string {
    if (m.busy) return m.busy
    if (m.error) return "Something went wrong"
    const item = this.activeItem()
    const last = item ? m.last[`${step.id}/${item.id}`] : m.last[step.id]
    if (item) {
      const left = (m.runtime.deferred as Deferred[]).filter((d) => (d.status ?? "open") === "open").length
      const state = !last ? "Not checked yet" : last.passed ? "Done, press Next" : "Not done yet"
      return `${item.severity} · ${state}${m.runtime.detour ? "" : ` · ${left} left`}`
    }
    if (!last) return "Not checked yet"
    const tests = last.testsSummary ? ` · ${last.testsSummary}` : ""
    if (last.kind === "advance") return `${last.passed ? "Gate passed" : "Not ready to move on"}${tests}`
    return `${last.passed ? "Ready to move on" : "Not there yet"}${tests}`
  }

  private cardBody(m: Model, step: Step): string {
    const item = this.activeItem()
    const last = item ? m.last[`${step.id}/${item.id}`] : m.last[step.id]
    const lines: string[] = []
    if (item) {
      if (m.runtime.detour) {
        const from = m.guide.steps.find((s) => s.id === m.runtime.detour?.from)
        lines.push(`_This is what blocks "${esc(from?.title ?? m.runtime.detour.from)}". Fix it and Next takes you back._`, "")
      }
      lines.push(esc(item.text))
      if (item.kind === "test" && item.ref) lines.push("", `Its test \`${item.ref.split("::").pop()}\` is enabled now: make it pass.`)
    } else lines.push(`_${esc(step.why)}_`)
    if (m.busy && !m.busyQuiet) lines.push("", `$(sync~spin) ${esc(m.busy)}`)
    else if (m.error) lines.push("", `$(error) ${esc(m.error)}`)
    else if (last) {
      const open = last.verdict?.findings.filter((f) => f.status !== "ok" && (item ? true : !/^p\d|^x:/.test(f.item))) ?? []
      if (open.length) lines.push("")
      for (const f of open) {
        const where = f.line ? cmdLink(`${f.file ? `${f.file.split("/").pop()}:` : ""}L${f.line}`, "guide.reveal", [f.file ?? step.anchor.file, f.line]) : ""
        lines.push(`- ${where} ${esc(f.text)}`)
      }
      if (last.verdict?.nudge) lines.push("", `**Next:** ${esc(last.verdict.nudge)}`)
    }
    return lines.join("\n")
  }

  private async renderCard(): Promise<void> {
    const m = this.model!
    const step = this.activeStep()
    if (!step) {
      this.card?.dispose()
      this.card = undefined
      this.snap.card = undefined
      return
    }
    const item = this.activeItem()
    const file = item?.file ?? step.anchor.file
    const uri = this.uri(file)
    const anchorLine = item?.line ? item.line - 1 : (await resolveAnchor(uri, file === step.anchor.file ? step.anchor.symbol : undefined)).start.line
    const line = new vscode.Range(anchorLine, 0, anchorLine, 0)
    const body = this.cardBody(m, step)
    const status = this.cardStatus(m, step)
    const comment: vscode.Comment = { body: md(body), mode: vscode.CommentMode.Preview, author: { name: status }, contextValue: item ? "guide-polish" : "guide-step" }
    if (!this.card || this.card.uri.toString() !== uri.toString()) {
      this.card?.dispose()
      this.card = this.comments.createCommentThread(uri, line, [comment])
      this.card.canReply = false
    } else {
      this.card.range = line
      this.card.comments = [comment]
    }
    this.card.contextValue = item ? "guide-polish" : "guide-step"
    const label = item
      ? `${m.runtime.detour ? "Detour" : "Polish"} · ${item.id} · ${step.title}`
      : `Step ${m.guide.steps.indexOf(step) + 1}/${m.guide.steps.length} · ${step.title}`
    this.card.label = label
    this.card.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded
    this.snap.card = { file, line: line.start.line + 1, label, status, body }
  }

  private reanchorTimer?: NodeJS.Timeout
  private reanchorSoon(): void {
    clearTimeout(this.reanchorTimer)
    this.reanchorTimer = setTimeout(async () => {
      const step = this.activeStep()
      if (!step || !this.card || this.activeItem()) return
      const r = await resolveAnchor(this.card.uri, step.anchor.symbol)
      if (r.start.line !== this.card.range?.start.line) this.card.range = new vscode.Range(r.start.line, 0, r.start.line, 0)
    }, 600)
  }

  // ---- notes: hint / agent pointer --------------------------------------------
  async note(kind: "hint" | "agent", file: string, line: number | null, body: string, reveal: boolean): Promise<void> {
    this.notes.get(kind)?.dispose()
    const uri = this.uri(file)
    const doc = await vscode.workspace.openTextDocument(uri)
    const l = Math.min(Math.max((line ?? 1) - 1, 0), Math.max(doc.lineCount - 1, 0))
    const thread = this.comments.createCommentThread(uri, new vscode.Range(l, 0, l, 0), [
      { body: md(body), mode: vscode.CommentMode.Preview, author: { name: kind === "hint" ? "Hint" : "OpenCode" }, contextValue: kind === "hint" ? "guide-hint" : "guide-note" },
    ])
    thread.canReply = false
    thread.contextValue = kind === "hint" ? "guide-hint" : "guide-note"
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded
    this.notes.set(kind, thread)
    this.snap.notes = [...this.snap.notes.filter((n) => n.kind !== kind), { kind, file, line: l + 1, body }]
    if (reveal) {
      const editor = await vscode.window.showTextDocument(doc, { preserveFocus: false })
      editor.revealRange(new vscode.Range(l, 0, l, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport)
    }
  }

  /**
   * "What's wrong" / "Do this" / an optional snippet. With several places, a "Go to" row on top: one link per place,
   * "L425" when all are in one file, "utils.py:425" when they span files. Model Markdown is kept; its command links
   * are neutralised.
   */
  hintBody(h: HintVerdict, places: { file: string; line: number }[]): string {
    const safe = (t: string) => t.replace(/\]\(command:/gi, "](#")
    const lang = /\.py$/.test(h.file ?? "") ? "python" : ""
    const labels = placeLabels(places)
    return [
      places.length > 1 ? `Go to: ${places.map((p, i) => cmdLink(labels[i], "guide.takeMeThere", [p.file, p.line])).join(" · ")}` : "",
      h.problem ? `**What's wrong:** ${safe(h.problem)}` : "",
      h.do ? `**Do this:** ${safe(h.do)}` : "",
      h.code ? `\`\`\`${lang}\n${h.code.replace(/\`\`\`/g, "")}\n\`\`\`` : "",
    ]
      .filter(Boolean)
      .join("\n\n")
  }

  /** Cursor to the first character of `line` in `file` (scrolled into view), and the hint with it. */
  async takeMeThere(file: string, line: number): Promise<void> {
    if (typeof file !== "string" || !line) return
    const uri = this.uri(file)
    const doc = await vscode.workspace.openTextDocument(uri)
    const at = doc.lineAt(Math.min(Math.max(line - 1, 0), doc.lineCount - 1))
    const pos = new vscode.Position(at.lineNumber, at.isEmptyOrWhitespace ? at.text.length : at.firstNonWhitespaceCharacterIndex)
    const editor = await vscode.window.showTextDocument(doc, { preserveFocus: false })
    editor.selection = new vscode.Selection(pos, pos)
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport)
    // Keep the hint next to the cursor (its "Go to" row comes along, so you can jump back).
    const hint = this.notes.get("hint")
    const body = this.snap.notes.find((n) => n.kind === "hint")?.body
    if (hint && body && (hint.uri.toString() !== uri.toString() || hint.range?.start.line !== at.lineNumber)) {
      await this.note("hint", file, at.lineNumber + 1, body, false)
    }
  }

  dismissHint(): void {
    this.notes.get("hint")?.dispose()
    this.notes.delete("hint")
    this.snap.notes = this.snap.notes.filter((n) => n.kind !== "hint")
  }

  dismissNotes(): void {
    for (const n of this.notes.values()) n.dispose()
    this.notes.clear()
    this.snap.notes = []
  }

  // ---- diagnostics -------------------------------------------------------------
  private async renderDiagnostics(): Promise<void> {
    const m = this.model!
    const byFile = new Map<string, vscode.Diagnostic[]>()
    const anchorLine = new Map<string, number>()
    const lineFor = async (stepId: string, file: string, line: number | null) => {
      if (line) return line - 1
      const step = m.guide.steps.find((s) => s.id === stepId)
      const key = `${stepId}:${file}`
      if (!anchorLine.has(key)) {
        const sym = step && step.anchor.file === file ? step.anchor.symbol : undefined
        anchorLine.set(key, (await resolveAnchor(this.uri(file), sym).catch(() => new vscode.Range(0, 0, 0, 0))).start.line)
      }
      return anchorLine.get(key)!
    }
    const add = async (file: string, line: number, sev: vscode.DiagnosticSeverity, message: string, code: string) => {
      const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, 999), message, sev)
      d.source = "guide"
      d.code = code
      byFile.set(file, [...(byFile.get(file) ?? []), d])
    }

    // Deferred polish: quiet until the polish phase.
    const polishSev = m.runtime.phase === "polish" ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information
    for (const d of m.runtime.deferred as Deferred[]) {
      if ((d.status ?? "open") !== "open" || d.id === m.runtime.polishActive) continue
      await add(d.file, await lineFor(d.stepId, d.file, d.line), polishSev, `Polish later [${d.severity}] ${d.text}`, d.id)
    }
    for (const l of this.leftovers) await add(l.file, l.line - 1, vscode.DiagnosticSeverity.Warning, `Left over before finishing: ${l.text}`, "leftover")
    // Latest check findings on the active step.
    const step = this.activeStep()
    if (step && this.findings?.stepId === step.id) {
      for (const f of this.findings.verdict.findings) {
        if (f.status === "ok" || (!this.activeItem() && /^p\d/.test(f.item))) continue
        const file = f.file ?? step.anchor.file
        await add(file, await lineFor(step.id, file, f.line), vscode.DiagnosticSeverity.Warning, f.text, f.item)
      }
    }

    this.diagnostics.clear()
    this.snap.diagnostics = []
    for (const [file, ds] of byFile) {
      this.diagnostics.set(this.uri(file), ds)
      for (const d of ds) this.snap.diagnostics.push({ file, line: d.range.start.line + 1, severity: vscode.DiagnosticSeverity[d.severity], message: d.message })
    }
  }

  // ---- CodeLens ------------------------------------------------------------------
  private async lenses(doc: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    const m = this.model
    if (!m || !doc.uri.fsPath.startsWith(`${m.repo}/`)) return []
    const rel = doc.uri.fsPath.slice(m.repo.length + 1)
    const out: vscode.CodeLens[] = []
    for (const [i, s] of m.guide.steps.entries()) {
      if (s.anchor.file !== rel) continue
      const r = await resolveAnchor(doc.uri, s.anchor.symbol)
      const at = new vscode.Range(r.start.line, 0, r.start.line, 0)
      const st = m.runtime.steps[s.id]?.status ?? "pending"
      if (s.id === m.runtime.active) {
        const last = m.last[s.id]
        out.push(
          new vscode.CodeLens(at, { title: `$(mortar-board) Step ${i + 1}/${m.guide.steps.length} · ${last?.testsSummary ?? `${s.mvp.tests.length} MVP tests`}`, command: "guide.openStep" }),
          new vscode.CodeLens(at, { title: "$(pass) Check", command: "guide.check" }),
          new vscode.CodeLens(at, { title: "$(lightbulb) Hint", command: "guide.hint" }),
          new vscode.CodeLens(at, { title: "$(arrow-right) Next", command: "guide.next" }),
        )
      } else {
        out.push(new vscode.CodeLens(at, { title: `Step ${i + 1} · ${st.replace("_", " ")}: ${s.title}`, command: "guide.pickStep" }))
      }
    }
    return out
  }

  // ---- status bar ----------------------------------------------------------------
  renderStatus(): void {
    const m = this.model
    if (!m) return this.status.hide()
    const step = this.activeStep()
    const idx = step ? m.guide.steps.indexOf(step) + 1 : 0
    const deferred = (m.runtime.deferred as Deferred[]).filter((d) => (d.status ?? "open") === "open").length
    const open = (m.runtime.deferred as Deferred[]).filter((d) => (d.status ?? "open") === "open").length
    const text = m.busy
      ? `$(sync~spin) guide: ${m.busy}`
      : m.runtime.detour
        ? `$(debug-step-back) detour ${m.runtime.polishActive} → back to ${m.runtime.detour.from}`
        : m.runtime.phase === "polish"
          ? `$(tools) polish · ${open} left`
          : m.runtime.phase === "integrate"
            ? "$(beaker) integrate: run all tests (Next)"
            : m.runtime.phase === "done"
              ? `$(check-all) ${m.runtime.finished ? "finished" : "ready to finish (Next)"}`
              : step
        ? `$(mortar-board) ${step.id} ${idx}/${m.guide.steps.length} · ${m.runtime.phase}${deferred ? ` · ${deferred} polish` : ""}`
        : `$(mortar-board) guide · ${m.runtime.phase}${deferred ? ` · ${deferred} polish` : ""}`
    this.status.text = text
    this.status.tooltip = `${m.guide.slug} — ${m.runtime.usage.check} checks, ${m.runtime.usage.hint} hints, ${m.runtime.usage.advance} gates`
    this.status.show()
    this.snap.status = text
  }

  setBusy(busy: string | undefined, quiet = false): void {
    if (!this.model) return
    this.model.busy = busy
    this.model.busyQuiet = quiet
    this.model.error = undefined
    void this.renderCard()
    this.renderStatus()
  }

  snapshot(): Snapshot {
    return structuredClone(this.snap)
  }

  dispose(): void {
    this.clear()
    for (const d of this.disposables) d.dispose()
    this.comments.dispose()
    this.diagnostics.dispose()
    this.status.dispose()
    this.lensEmitter.dispose()
  }
}
