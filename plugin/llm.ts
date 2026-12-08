// Prompt builders and response parsing. Stable prefix first (rules, step, checklist), variable part last.
import type { Guide, Step } from "./guide.ts"
import type { Deferred, Finding } from "./state.ts"

import { summarizeFailure, type TestCode, type TestEdit, type TestResult } from "../shared/pytest.ts"
export type { TestCode, TestEdit, TestResult }

export interface EditorContext {
  file: string // relative to repo
  content: string // whole file text
  cursorLine?: number // 1-based
  diagnostics?: string
  others?: { file: string; content: string }[] // other changed files in the feature (e.g. git diff), not tests
  tests?: TestResult
  testCode?: TestCode[] // test-file functions the failing tests' tracebacks pass through (gate model only)
  nudge?: string // hint only: the "Next" sentence of the last Check
}

/** How much test output a prompt carries: one line per failure (cheap model) or tracebacks + test code (gate model). */
export type TestDetail = "summary" | "full"

export interface CheckVerdict {
  passed_mvp: boolean // polish prompts: the item is done
  findings: Finding[]
  nudge: string
  blocked_by?: string | null // id of an earlier deferred item that causes the current failure
}

/** Where to type: a line in the open file, or a function in another file (the hint can't see its lines). */
export interface HintPlace {
  file: string
  line: number | null
  symbol?: string
}

export interface HintVerdict {
  problem: string // what is wrong or missing, one plain sentence
  do: string // what to type and where, one or two short sentences
  code: string // at most 2 lines, or ""
  places: HintPlace[] // 1-3, in the order to touch them; the hint opens at the first
  file?: string // = places[0]
  line: number | null
}

export const MAX_HINT_PLACES = 3

const RULES = `You are a pair-programming coach. The developer types the code; you tell them what to do and how.
- Be concrete and instructive, never Socratic: no "think about…", "consider whether…", "ask yourself…".
  Say what is needed and how to do it: name the exact functions, arguments, model fields, data structures and
  queries to use, and where in the repo a similar pattern already exists.
- Do not write the full implementation. A hint may include at most 2 short lines of code.
- Point to exact line numbers from the numbered file. Plain, short sentences.
- Symbols not visible in the file are defined elsewhere; never report them as missing or undefined.
- TODO(human) comments are the developer's guide; leftover ones are expected, never report them.
- Tests are run by the tool and you already have their results: never tell the developer to run tests or read
  their output. Use each failing test's error to say what the code must do differently.
- Judge the MVP gate strictly but only against the listed items. Polish items may be unfinished; that is expected.`

/** Extra rules when the prompt carries tracebacks and test code (gate model). */
const FULL_TEST_RULES = `
- For each failing test, use its traceback and TEST CODE to say what the test expects, what the code does instead,
  and exactly what to change in the code.
- If a traceback ends inside the test code with an error that is not an assertion (AttributeError, TypeError,
  NameError, ImportError, a fixture error) on something the developer's code does not control, the test itself is
  probably wrong: say so plainly, name the test file line, and say what to change in the test.`

const rules = (detail: TestDetail) => (detail === "full" ? RULES + FULL_TEST_RULES : RULES)

export function stepBlock(guide: Guide, step: Step): string {
  const i = guide.steps.findIndex((s) => s.id === step.id)
  const anchor = step.anchor.symbol ? `${step.anchor.file} :: ${step.anchor.symbol}` : step.anchor.file
  const todos = step.todos.map((t) => `  ${t.n}. ${t.text}${t.how ? ` | how: ${t.how}` : ""} (why: ${t.why})`).join("\n") || "  (none)"
  const checks = step.mvp.checks.map((c, n) => `- m${n + 1}: ${c}`).join("\n") || "- (none)"
  const tests = step.mvp.tests.map((t) => `- ${t}`).join("\n") || "- (none)"
  const judged = step.polish.filter((p) => p.kind === "check")
  const tested = step.polish.filter((p) => p.kind === "test")
  const polish = judged.map((p) => `- ${p.id} [${p.severity}]: ${p.text}`).join("\n") || "- (none)"
  const later = tested.map((p) => `- ${p.id}: ${p.text}`).join("\n") || "- (none)"
  const decisions = (guide.decisions ?? []).map((d) => `- ${d.text}`).join("\n")
  return `${decisions ? `DESIGN DECISIONS (agreed with the developer; never report them as wrong):\n${decisions}\n\n` : ""}STEP ${i + 1}/${guide.steps.length} (${step.id}): ${step.title}
Why this step exists: ${step.why}
Where: ${anchor}
TODOs:
${todos}
MVP gate, items you judge:
${checks}
MVP gate, tests (judged by the tool):
${tests}
Polish backlog, items you judge (report status only; unfinished is fine):
${polish}
Polish backlog verified later by their own tests (do NOT judge or report these):
${later}`
}

/** For windowing large secondary files: the name of the def/class enclosing the first TODO(human). */
function todoFocus(content: string): string | undefined {
  const lines = content.split("\n")
  const at = lines.findIndex((l) => l.includes("TODO(human)"))
  for (let i = at; i >= 0; i--) {
    const m = /^\s*(?:async\s+)?(?:def|class|function)\s+(\w+)/.exec(lines[i])
    if (m) return m[1]
  }
  return undefined
}

export function numbered(content: string, maxChars: number, focus?: string): { text: string; partial: boolean } {
  const lines = content.split("\n")
  const all = lines.map((l, i) => `${String(i + 1).padStart(4)}  ${l}`)
  if (content.length <= maxChars) return { text: all.join("\n"), partial: false }
  // Too big: window around the focus symbol, keep the import header.
  const name = focus?.split(".").pop()
  const at = Math.max(0, name ? lines.findIndex((l) => new RegExp(`\\b(def|class|function|const|let)\\s+${name}\\b`).test(l)) : 0)
  const header = all.slice(0, 30)
  const avgLine = Math.max(1, content.length / lines.length)
  const half = Math.floor(maxChars / avgLine / 2)
  const window = all.slice(Math.max(30, at - half / 2), at + half * 1.5)
  return { text: [...header, "   …", ...window, "   …"].join("\n"), partial: true }
}

/** Test results as the prompt shows them: a one-line summary per failure, or tracebacks (and test code) in full. */
export function testsBlock(t: TestResult | undefined, detail: TestDetail, notRun: string): string {
  if (!t?.ran) return notRun
  if (detail === "summary") {
    const total = t.passed.length + t.failed.length
    const failing = t.failed.slice(0, 6).map((f) => `\n- ${summarizeFailure(f)}`).join("")
    return `${t.passed.length} of ${total} pass.${t.failed.length ? `\nFailing:${failing}` : ""}`
  }
  return `passed: ${t.passed.join(", ") || "none"}\nfailed:${t.failed.length ? "" : " none"}${t.failed
    .slice(0, 5)
    .map((f) => `\n- ${f.id}\n${f.message.slice(-1800).replace(/^/gm, "    ")}`)
    .join("")}`
}

function contextBlock(ctx: EditorContext, step: Step, maxChars: number, detail: TestDetail): string {
  const tests = testsBlock(ctx.tests, detail, "not run (judge MVP from code only; say so in the nudge)")
  const code =
    detail === "full" && ctx.testCode?.length
      ? `\nTEST CODE (functions the failing tests run through):\n${ctx.testCode.map((c) => `${c.file} :: ${c.name}\n${c.code}`).join("\n\n")}\n`
      : ""
  const file = numbered(ctx.content, maxChars, ctx.file === step.anchor.file ? step.anchor.symbol : undefined)
  const others = (ctx.others ?? [])
    .filter((o) => o.file !== ctx.file)
    .slice(0, 4)
    .map((o) => {
      const n = numbered(o.content, Math.floor(maxChars / 2), o.file === step.anchor.file ? step.anchor.symbol : todoFocus(o.content))
      return `\nOTHER FILE ${o.file}${n.partial ? " (partial)" : ""}:\n${n.text}`
    })
    .join("\n")
  return `TEST RESULTS:
${tests}
${code}DIAGNOSTICS:
${ctx.diagnostics?.trim() || "none"}
${ctx.cursorLine ? `CURSOR: line ${ctx.cursorLine} of ${ctx.file}\n` : ""}FILE ${ctx.file}${file.partial ? " (partial: large file)" : ""}:
${file.text}${others}`
}

function elsewhereBlock(items: Deferred[]): { text: string; field: string } {
  if (!items.length) return { text: "", field: "" }
  return {
    text: `\nSAVED FOR LATER IN EARLIER STEPS (not part of this step; only relevant if one of them causes a failure here):
${items.map((d) => `- ${d.id} (${d.file}${d.line ? `:${d.line}` : ""}): ${d.text}`).join("\n")}
`,
    field: `, "blocked_by": "<one of the ids above if a failing test or bug in THIS step is caused by it, else null>"`,
  }
}

export function checkPrompt(guide: Guide, step: Step, ctx: EditorContext, maxChars: number, elsewhere: Deferred[] = [], detail: TestDetail = "summary"): string {
  const e = elsewhereBlock(elsewhere)
  return `${rules(detail)}

${stepBlock(guide, step)}
${e.text}
Respond with JSON only:
{"findings": [{"item": "m1|m2|…|<polish id>|other", "file": "path of the file the line refers to", "line": number|null, "text": "one plain sentence", "status": "ok|missing|bug"}], "passed_mvp": boolean, "nudge": "one sentence: what to do next"${e.field}}
Each "text" says what is wrong or missing and how to fix it (the function, argument or field to use); "nudge" is the
concrete next action, as an instruction. Report every m-item and every polish item you judge exactly once. Write "text" first, then pick the "status" that matches it:
"ok" only when the item is fully done; if the text names anything still missing or wrong, the status is "missing" or "bug". Use "other" only for real bugs outside the lists, at most 3.

${contextBlock(ctx, step, maxChars, detail)}`
}

/** Polish phase / detour: judge one deferred item only. */
export function polishPrompt(guide: Guide, step: Step, item: Deferred, ctx: EditorContext, maxChars: number, detail: TestDetail = "summary"): string {
  const test = item.kind === "test" && item.ref ? `\nIts test ${item.ref} decides it (see TEST RESULTS); explain failures, do not re-judge.` : ""
  return `${rules(detail)}

${stepBlock(guide, step)}

POLISH ITEM to judge now (the step's MVP already works): ${item.id} [${item.severity}]: ${item.text}${test}
Judge ONLY this item. Respond with JSON only:
{"findings": [{"item": "${item.id}", "file": "path", "line": number|null, "text": "what is missing and how to fix it, or why it is done", "status": "ok|missing|bug"}], "passed_mvp": <true if the item is done>, "nudge": "the concrete next action, as an instruction"}

${contextBlock(ctx, step, maxChars, detail)}`
}

/** ~100 numbered lines around the cursor (the whole file when it is short). */
function around(content: string, line: number, radius = 50): string {
  const lines = content.split("\n")
  const from = Math.max(0, line - 1 - radius)
  const to = Math.min(lines.length, line + radius)
  const body = lines.slice(from, to).map((l, i) => `${String(from + i + 1).padStart(4)}  ${l}`)
  return [from > 0 ? "   …" : "", ...body, to < lines.length ? "   …" : ""].filter(Boolean).join("\n")
}

export function hintPrompt(guide: Guide, step: Step, ctx: EditorContext, maxChars: number, question?: string): string {
  const todos = step.todos.map((t) => `- ${t.n}. ${t.text} (how: ${t.how})`).join("\n") || "- (none)"
  const checks = step.mvp.checks.map((c) => `- ${c}`).join("\n")
  const code = ctx.cursorLine ? around(ctx.content, ctx.cursorLine) : numbered(ctx.content, Math.floor(maxChars / 2), ctx.file === step.anchor.file ? step.anchor.symbol : undefined).text
  return `You help a developer who is writing code by hand and is stuck. Talk to them like a friendly colleague at
their desk: plain everyday words, short sentences, no jargon, no test names, no lists of options.

STEP: ${step.title}
Why: ${step.why}
Its TODOs:
${todos}${checks ? `\nIt must also:\n${checks}` : ""}

The developer asks${question ? `: "${question}"` : " what to do next"}.
Pick the ONE thing that helps most right now, silently, in this order: a test failing for a real reason (not just
the NotImplementedError of code still being written); the TODO(human) at or just after the cursor; what the last
check said to do next; the next unfinished part of the step. Never mention this order, the other options or why
you picked it. Symbols not visible here exist elsewhere in the repo.

Reply with JSON only:
{"problem": "one short sentence (max 20 words): what is wrong or missing right now, in everyday words",
 "do": "one or two short sentences (max 35 words): what to type and where, naming the real function, field or argument",
 "code": "at most 2 lines the developer can adapt, or an empty string; never the whole solution",
 "places": [{"file": "${ctx.file}", "line": 123}]}
"places" says where to type, in order. Usually ONE place: the line of the FILE below where they start typing. Add a
second (at most ${MAX_HINT_PLACES} in all) only when this one fix needs typing in more than one spot. A place in the FILE below
gets its "line"; a place in another file gets "symbol" (the function or Class.method) instead of a line, because you
cannot see that file: {"file": "app/other.py", "symbol": "load_rows"}. "do" and "places" must agree.

TESTS: ${testsBlock(ctx.tests, "summary", "not run")}
${ctx.nudge ? `LAST CHECK SAID TO DO NEXT: ${ctx.nudge}\n` : ""}${ctx.diagnostics?.trim() ? `DIAGNOSTICS:\n${ctx.diagnostics.trim()}\n` : ""}${ctx.cursorLine ? `CURSOR: line ${ctx.cursorLine}\n` : ""}FILE ${ctx.file}:
${code}`
}

export interface TestFix {
  verdict: "test" | "code" // which side is wrong
  reason: string // one sentence for the developer
  edits: TestEdit[]
}

/** Gate model: decide whether failing tests are broken, and if so return minimal line edits to them. */
export function fixTestPrompt(step: Step, ctx: EditorContext, maxChars: number, previous?: string): string {
  return `You repair broken tests in a guided-coding session. The developer writes the code; the tests were written
beforehand by a planner. The failing tests below end inside test code with an error that is not an assertion.
Decide which side is wrong:
- "test": the test code itself is wrong and would fail even with correct code under test: it uses an attribute, function
  or argument a library does not have in the installed version, calls a helper or fixture wrongly, imports the wrong
  name, or builds its input wrongly.
- "code": the code under test is wrong or unfinished (returns None or the wrong type, raises, misses a field) and the
  test is right.
If "test", return the smallest edits that make the tests exercise what they were written to check:
- The repaired tests must pass against the code as it is now, unless the code is wrong (then answer "code").
- Edit only lines inside the functions shown in TEST CODE (tests, helpers, fixtures), by their line numbers. Each edit replaces lines start..end
  (inclusive) with "code" (full lines, original indentation).
- Never change, add or remove an assert line, a pytest.raises(...) line, a pytest mark or an expected value; never skip,
  xfail or delete a test. Change how the test runs, never what it checks.
- If you are not sure what the library exposes, use an approach that does not depend on its internals (patch the
  function and read its mock's calls, compare the SQL executed, …).
If "code", return no edits.
Step under test: ${step.title} (${step.anchor.file}${step.anchor.symbol ? ` :: ${step.anchor.symbol}` : ""}).
${previous ? `\nYOUR PREVIOUS FIX DID NOT WORK; the tests still fail like this:\n${previous.slice(-2500)}\n` : ""}
Respond with JSON only: {"verdict": "test|code", "reason": "one plain sentence for the developer", "edits": [{"file": "repo-relative path", "start": number, "end": number, "code": "replacement lines"}]}

${contextBlock(ctx, step, maxChars, "full")}`
}

export function normalizeFix(v: Partial<TestFix>): TestFix {
  const edits = (Array.isArray(v.edits) ? v.edits : [])
    .filter((e) => e && typeof e.file === "string" && typeof e.code === "string")
    .map((e) => ({ file: e.file, start: Number(e.start), end: Number(e.end), code: e.code }))
  return { verdict: v.verdict === "test" ? "test" : "code", reason: typeof v.reason === "string" ? v.reason : "", edits: v.verdict === "test" ? edits : [] }
}

export function parseJson<T>(text: string): T {
  const s = text.replace(/```(?:json)?/g, "")
  const a = s.indexOf("{")
  const b = s.lastIndexOf("}")
  if (a < 0 || b <= a) throw new Error("no JSON object in reply")
  return JSON.parse(s.slice(a, b + 1)) as T
}

const STATUSES = new Set(["ok", "missing", "bug"])

export function normalizeCheck(v: Partial<CheckVerdict>): CheckVerdict {
  const findings = (Array.isArray(v.findings) ? v.findings : [])
    .filter((f) => f && typeof f.text === "string")
    .map((f) => ({
      item: String(f.item ?? "other"),
      status: (STATUSES.has(f.status) ? f.status : "bug") as Finding["status"],
      line: Number.isInteger(f.line) ? (f.line as number) : null,
      text: f.text,
      ...(typeof f.file === "string" && f.file ? { file: f.file } : {}),
    }))
  const blocked = typeof v.blocked_by === "string" && v.blocked_by && v.blocked_by !== "null" ? v.blocked_by : null
  return { passed_mvp: v.passed_mvp === true, findings, nudge: typeof v.nudge === "string" ? v.nudge : "", blocked_by: blocked }
}

const lineOf = (x: unknown) => (x !== null && x !== "" && Number.isInteger(Number(x)) && Number(x) > 0 ? Number(x) : null)

export function normalizeHint(v: Partial<HintVerdict> & { hint?: string }, defaultFile?: string): HintVerdict {
  const str = (x: unknown) => (typeof x === "string" ? x.trim() : "")
  const raw: Partial<HintPlace>[] = Array.isArray(v.places) && v.places.length ? v.places : [{ file: v.file, line: v.line }]
  const places: HintPlace[] = []
  for (const p of raw) {
    const file = str(p?.file) || defaultFile || ""
    const line = lineOf(p?.line)
    const symbol = str(p?.symbol)
    if (!file || (!line && !symbol)) continue
    if (places.some((q) => q.file === file && q.line === line && (q.symbol ?? "") === symbol)) continue
    places.push({ file, line, ...(symbol && !line ? { symbol } : {}) })
    if (places.length >= MAX_HINT_PLACES) break
  }
  const first = places[0]
  return {
    problem: str(v.problem),
    do: str(v.do) || str(v.hint),
    code: dedent(str(v.code).replace(/^```\w*\n?|\n?```$/g, "")),
    places,
    ...(first ? { file: first.file } : typeof v.file === "string" && v.file ? { file: v.file } : {}),
    line: first?.line ?? null,
  }
}

/**
 * Labels for the "Go to" row of a hint with several places: line numbers when they are all in one file
 * ("L425"), file and line when they span files ("utils.py:425").
 */
export function placeLabels(places: { file: string; line: number }[]): string[] {
  const oneFile = new Set(places.map((p) => p.file)).size === 1
  return places.map((p) => (oneFile ? `L${p.line}` : `${p.file.split("/").pop()}:${p.line}`))
}

/** Removes the indentation all non-blank lines share; the first line may come unindented while the rest are. */
function dedent(code: string): string {
  const lines = code.split("\n")
  const rest = lines.slice(1).filter((l) => l.trim())
  const shared = Math.min(...rest.map((l) => /^ */.exec(l)![0].length), Infinity)
  if (!rest.length || shared === Infinity) return code.trim()
  // When the first line is flush-left and the others are indented past a block opener, keep the block's own indent.
  const first = lines[0]
  const opener = /:\s*$/.test(first) && !/^ /.test(first)
  const cut = opener ? Math.max(0, shared - 4) : /^ /.test(first) ? Math.min(shared, /^ */.exec(first)![0].length) : shared
  return [first.slice(Math.min(cut, /^ */.exec(first)![0].length)), ...lines.slice(1).map((l) => l.slice(Math.min(cut, /^ */.exec(l)![0].length)))].join("\n").trim()
}

/** Tests decide when they ran; the model decides the non-testable items. */
export function testsGreen(step: Step, t?: TestResult): boolean | null {
  if (!t?.ran || step.mvp.tests.length === 0) return step.mvp.tests.length === 0 ? true : null
  const failed = new Set(t.failed.map((f) => f.id))
  const passed = new Set(t.passed)
  return step.mvp.tests.every((id) => passed.has(id) && !failed.has(id))
}
