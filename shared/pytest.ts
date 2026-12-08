// Shared by the VS Code extension and scripts/coach.mjs: build the step's test command, parse pytest output.
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

export interface TestResult {
  ran: boolean
  passed: string[]
  failed: { id: string; message: string }[] // message: the test's short traceback (assertion, E lines), else the summary message
  output?: string
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** test_cmd with {targets} replaced; asks pytest for one PASSED/FAILED line per test (-rA) and short tracebacks. */
export function buildTestCommand(testCmd: string, ids: string[]): string {
  const targets = `${ids.map(quote).join(" ")} -rA --tb=short`
  return testCmd.includes("{targets}") ? testCmd.replace("{targets}", targets) : `${testCmd} ${targets}`
}

const MAX_TRACEBACK = 1800

/**
 * The FAILURES / ERRORS sections, keyed by their "____ Class.test_name ____" header. The short summary line
 * is no help: pytest trims its message to the terminal width (80 columns under `kubectl exec`), and drops
 * it entirely when the test id alone is longer than that.
 */
function tracebacks(out: string): Map<string, string> {
  const blocks = new Map<string, string>()
  const section = /^=+ (?:FAILURES|ERRORS) =+$([\s\S]*?)(?=^=+ [^=]+ =+$|(?![\s\S]))/gm
  for (const sec of out.matchAll(section)) {
    const parts = sec[1].split(/^_+ (.+?) _+$/m) // [before, header1, body1, header2, body2, …]
    for (let i = 1; i < parts.length; i += 2) blocks.set(parts[i].trim(), parts[i + 1].replace(/^-+ Captured [\s\S]*$/m, "").trim())
  }
  return blocks
}

/** "path::Class::test[p]" -> the header pytest prints for it ("Class.test[p]"), with or without "ERROR at setup of". */
function blockFor(id: string, blocks: Map<string, string>): string | undefined {
  const head = id.split("::").slice(1).join(".")
  for (const [header, body] of blocks) if (header === head || header.endsWith(` of ${head}`) || header.endsWith(` of ${head.split(".").pop()}`)) return body
  return undefined
}

export function parsePytest(out: string): TestResult {
  const passed = [...out.matchAll(/^PASSED (\S+)/gm)].map((m) => m[1])
  const blocks = tracebacks(out)
  const failed = [...out.matchAll(/^(?:FAILED|ERROR) (\S+)(?: - (.*))?$/gm)].map((m) => {
    const tb = blockFor(m[1], blocks)
    const message = tb ? (tb.length > MAX_TRACEBACK ? `…${tb.slice(-MAX_TRACEBACK)}` : tb) : (m[2] ?? "failed (no traceback in the output)")
    return { id: m[1], message }
  })
  return { ran: passed.length + failed.length > 0, passed, failed }
}

/**
 * One line for a failing test, for the cheap coach model: name, where it failed, the error. Example:
 * `test_rollback (test_orders.py:24): AssertionError: assert ['a', 'b'] == ['a', 'b', 'c']`
 */
export function summarizeFailure(f: { id: string; message: string }): string {
  const name = f.id.split("::").pop() ?? f.id
  const frames = [...f.message.matchAll(/^(\S+\.py):(\d+): in \w+$/gm)]
  const last = frames.at(-1)
  const where = last ? ` (${last[1].split("/").pop()}:${last[2]})` : ""
  const errLines = [...f.message.matchAll(/^E\s+(.*)$/gm)].map((m) => m[1].trim()).filter(Boolean)
  const error = (errLines.length ? errLines.slice(0, 2).join(" ") : f.message.split("\n").pop() ?? "").replace(/\s+/g, " ")
  return `${name}${where}: ${error.length > 220 ? `${error.slice(0, 220)}…` : error}`
}

export interface TestCode {
  file: string // repo-relative
  name: string
  code: string // numbered with the file's line numbers
  start: number // 1-based, inclusive (decorators included)
  end: number
}

const TEST_FILE = /(^|\/)test_[^/]*\.py$|_test\.py$|(^|\/)conftest\.py$/

/**
 * Source of the test-file functions a failing test's traceback passes through (the test itself, helpers,
 * fixtures), read from the local checkout. Lets the coach say what a test expects and spot a broken test.
 */
export function testCode(repo: string, failed: TestResult["failed"], max = { functions: 6, chars: 2500 }): TestCode[] {
  const found: TestCode[] = []
  const seen = new Set<string>()
  const local = (path: string) => {
    // pytest prints paths relative to its rootdir, or absolute ones inside a container: find the repo-relative tail.
    const parts = path.split("/").filter(Boolean)
    for (let i = 0; i < parts.length; i++) {
      const rel = parts.slice(i).join("/")
      if (existsSync(join(repo, rel))) return rel
    }
    return undefined
  }
  for (const f of failed) {
    const frames = [...f.message.matchAll(/^(\S+\.py):\d+: in (\w+)$/gm)].map((m) => ({ path: m[1], name: m[2] }))
    const own = f.id.split("::").pop()?.replace(/\[.*$/, "")
    if (own) frames.unshift({ path: f.id.split("::")[0], name: own })
    for (let i = 0; i < frames.length; i++) {
      const fr = frames[i]
      if (!TEST_FILE.test(fr.path) || found.length >= max.functions) continue
      const file = local(fr.path)
      const key = `${file}::${fr.name}`
      if (!file || seen.has(key)) continue
      seen.add(key)
      const content = readFileSync(join(repo, file), "utf8")
      const fn = functionSource(content, fr.name)
      if (!fn) continue
      found.push({ file, name: fr.name, ...fn, code: fn.code.length > max.chars ? `${fn.code.slice(0, max.chars)}\n…` : fn.code })
      // The test's own fixtures from the same file: a repair may need to change how the test is set up.
      if (fr.name === own) for (const p of fixtureParams(fn.code)) if (functionSource(content, p)) frames.push({ path: fr.path, name: p })
    }
  }
  return found
}

/** Parameter names of the first def in a numbered function source, minus self/cls. */
function fixtureParams(code: string): string[] {
  const sig = /def\s+\w+\s*\(([^)]*)\)/.exec(code)?.[1] ?? ""
  return sig
    .split(",")
    .map((p) => p.trim().split(/[:=\s]/)[0])
    .filter((p) => p && p !== "self" && p !== "cls" && !p.startsWith("*"))
}

/** A Python def (with its decorators) by name, numbered with the file's line numbers. */
export function functionSource(content: string, name: string): { code: string; start: number; end: number } | undefined {
  const lines = content.split("\n")
  const at = lines.findIndex((l) => new RegExp(`^\\s*(async\\s+)?def\\s+${name}\\s*\\(`).test(l))
  if (at < 0) return undefined
  const indent = /^\s*/.exec(lines[at])![0].length
  let start = at
  while (start > 0 && /^\s*@/.test(lines[start - 1])) start--
  let end = at + 1
  while (end < lines.length && (!lines[end].trim() || /^\s*/.exec(lines[end])![0].length > indent)) end++
  while (end > at + 1 && !lines[end - 1].trim()) end--
  const code = lines
    .slice(start, end)
    .map((l, i) => `${String(start + i + 1).padStart(4)}  ${l}`)
    .join("\n")
  return { code, start: start + 1, end }
}

const NOT_A_TEST_BUG = new Set(["AssertionError", "NotImplementedError", "Failed", "XFailed", "Skipped", "Exit"])

/**
 * A failure that looks like a bug in the test, not in the code under test: its traceback ends in a test file
 * (test function, helper or fixture) with an error that is not an assertion, `pytest.raises` miss
 * ("Failed: DID NOT RAISE") or a stub's NotImplementedError. Only a trigger: the fixer model still decides.
 */
export function brokenTest(f: { message: string }): boolean {
  const frames = [...f.message.matchAll(/^(\S+\.py):\d+: in \w+$/gm)]
  const error = /^E\s+([\w.]+)(?::|$)/m.exec(f.message)?.[1]
  if (!frames.length || !error) return false
  return TEST_FILE.test(frames.at(-1)![1]) && !NOT_A_TEST_BUG.has(error.split(".").pop()!)
}

export interface TestEdit {
  file: string // repo-relative
  start: number // 1-based, inclusive
  end: number
  code: string // replacement lines
}

/** Lines a test fix must leave exactly as they are: what the test checks. */
const GUARDED = /^\s*assert\b|pytest\.raises\(|pytest\.mark\.|pytest\.(skip|xfail|fail)\(/
const guarded = (text: string) =>
  text
    .split("\n")
    .filter((l) => GUARDED.test(l))
    .map((l) => l.trim())

/**
 * Applies a model's test fix to one file's content, or says why not: edits must sit inside the functions the
 * failing tracebacks went through, must not overlap, and must leave every assert / pytest.raises / mark line
 * untouched (a fix may repair how a test runs, never what it checks).
 */
export function applyTestEdits(content: string, file: string, edits: TestEdit[], allowed: TestCode[]): { ok: true; content: string } | { ok: false; error: string } {
  const mine = edits.filter((e) => e.file === file).sort((a, b) => b.start - a.start)
  if (!mine.length) return { ok: false, error: `no edits for ${file}` }
  const ranges = allowed.filter((a) => a.file === file)
  for (const [i, e] of mine.entries()) {
    if (!Number.isInteger(e.start) || !Number.isInteger(e.end) || e.end < e.start) return { ok: false, error: `bad line range ${e.start}-${e.end}` }
    if (!ranges.some((r) => e.start >= r.start && e.end <= r.end)) return { ok: false, error: `lines ${e.start}-${e.end} are outside the failing tests' functions` }
    if (i > 0 && e.end >= mine[i - 1].start) return { ok: false, error: "edits overlap" }
  }
  const lines = content.split("\n")
  for (const e of mine) lines.splice(e.start - 1, e.end - e.start + 1, ...e.code.replace(/\n$/, "").split("\n"))
  const next = lines.join("\n")
  if (guarded(next).join("\n") !== guarded(content).join("\n")) return { ok: false, error: "the fix changes an assert, pytest.raises or pytest mark" }
  return { ok: true, content: next }
}

/** Runs the command asynchronously (never blocks the caller's event loop). */
export function runTests(testCmd: string, ids: string[], cwd: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<TestResult> {
  if (!ids.length) return Promise.resolve({ ran: false, passed: [], failed: [] })
  return new Promise((resolve) => {
    const child = spawn(buildTestCommand(testCmd, ids), { cwd, shell: "/bin/bash", signal: opts.signal })
    let out = ""
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (out += d))
    const timer = setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs ?? 300_000)
    const done = () => {
      clearTimeout(timer)
      resolve({ ...parsePytest(out), output: out.slice(-20_000) })
    }
    child.on("close", done)
    child.on("error", (e) => {
      out += `\n${e.message}`
      done()
    })
  })
}
