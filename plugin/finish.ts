// Finish: leftover markers, summary for the Plan session, final review prompt.
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { promisify } from "node:util"
import { type Guide, expandHome } from "./guide.ts"
import type { Runtime } from "./state.ts"

const exec = promisify(execFile)

export interface Leftover {
  file: string
  line: number
  text: string
  item?: string // polish id for skip markers
}

const MARKER = /TODO\(human\)|guide:polish\s+([\w:.-]+)/

/** TODO(human) comments and guide:polish skip markers left in the feature's files. Markers of skipped items are allowed. */
export async function findLeftovers(guide: Guide, rt: Runtime): Promise<{ blocking: Leftover[]; allowed: Leftover[] }> {
  const repo = expandHome(guide.repo)
  const files = new Set<string>()
  for (const s of guide.steps) {
    files.add(s.anchor.file)
    for (const t of [...s.mvp.tests, ...s.polish.filter((p) => p.kind === "test").map((p) => p.ref!)]) files.add(t.split("::")[0])
  }
  try {
    const [diff, untracked] = await Promise.all([
      exec("git", ["-C", repo, "diff", "--name-only", "HEAD"]),
      exec("git", ["-C", repo, "ls-files", "--others", "--exclude-standard"]),
    ])
    for (const f of `${diff.stdout}\n${untracked.stdout}`.split("\n")) if (f.trim()) files.add(f.trim())
  } catch {
    // not a git repo: anchors and test files only
  }
  const skipped = new Set(rt.deferred.filter((d) => d.status === "skipped").map((d) => d.id))
  const blocking: Leftover[] = []
  const allowed: Leftover[] = []
  for (const file of files) {
    const text = await readFile(`${repo}/${file}`, "utf8").catch(() => "")
    text.split("\n").forEach((l, i) => {
      const m = MARKER.exec(l)
      if (!m) return
      const left = { file, line: i + 1, text: l.trim().slice(0, 200), ...(m[1] ? { item: m[1] } : {}) }
      if (m[1] && skipped.has(m[1])) allowed.push(left)
      else blocking.push(left)
    })
  }
  return { blocking, allowed }
}

/** Tests that must pass at the end: MVP tests plus polish tests of items that were not skipped. */
export function requiredTests(guide: Guide, rt: Runtime): string[] {
  const skipped = new Set(rt.deferred.filter((d) => d.status === "skipped").map((d) => d.id))
  return [
    ...new Set(guide.steps.flatMap((s) => [...s.mvp.tests, ...s.polish.filter((p) => p.kind === "test" && !skipped.has(p.id)).map((p) => p.ref!)])),
  ]
}

export function finishSummary(rt: Runtime, guide: Guide, extra: { allowed: Leftover[]; forced: boolean }): string {
  const lines = [`Guided-coding summary for "${guide.slug}" (the developer wrote the code; this is the coach's record).`, ""]
  lines.push("Steps:")
  for (const [i, s] of guide.steps.entries()) {
    const st = rt.steps[s.id]
    lines.push(`- ${i + 1}. ${s.title} (${s.anchor.file}${s.anchor.symbol ? ` :: ${s.anchor.symbol}` : ""}): ${st?.status ?? "?"}, ${st?.checks ?? 0} checks, ${st?.hints ?? 0} hints`)
  }
  const by = (status: string) => rt.deferred.filter((d) => (d.status ?? "open") === status)
  const fmt = (d: Runtime["deferred"][number]) => `- ${d.id} [${d.severity}] ${d.file}${d.line ? `:${d.line}` : ""}: ${d.text}`
  for (const [title, status] of [["Polished", "resolved"], ["Skipped by the developer", "skipped"], ["Still open", "open"]] as const) {
    const items = by(status)
    if (items.length) lines.push("", `${title}:`, ...items.map(fmt))
  }
  const applied = rt.history.filter((h) => h.kind === "applied")
  if (applied.length) lines.push("", "Written by the agent (Apply), not by the developer:", ...applied.map((h) => `- ${h.stepId}: ${h.text}`))
  const fixes = rt.history.filter((h) => h.kind === "testfix")
  if (fixes.length) lines.push("", "Tests the coach repaired (check they still test the right thing):", ...fixes.map((h) => `- ${h.stepId}: ${h.text}`))
  if (extra.allowed.length) lines.push("", "Skip markers kept for skipped items:", ...extra.allowed.map((l) => `- ${l.file}:${l.line} ${l.text}`))
  if (extra.forced) lines.push("", "Finished early: some checks were not green (see above).")
  lines.push("", `Coach usage: ${rt.usage.check} checks, ${rt.usage.hint} hints, ${rt.usage.advance} gates.`)
  return lines.join("\n")
}

export function reviewPrompt(guide: Guide): string {
  const decisions = (guide.decisions ?? []).map((d) => `- ${d.text} (why: ${d.why})`).join("\n")
  return `Final review of "${guide.slug}". I implemented it by hand following the guide; the summary above lists what was polished and what I skipped.
Review the whole change in ${expandHome(guide.repo)} (git diff against HEAD plus untracked files) against the plan in this session${guide.plan_file ? ` (${guide.plan_file})` : ""}:
correctness, edge cases, consistency with the repo's conventions, and anything the polish list missed. Pay extra attention to skipped items,
and to any test the coach repaired: it must still check what the plan asked for. Code the agent wrote (Apply) gets the
same scrutiny as the rest.
Check the code follows each design decision, and say if one now looks wrong given the finished code:
${decisions || "- (none recorded)"}
Do not edit files. List findings in severity order with file:line, then say whether it is ready for a PR.`
}
