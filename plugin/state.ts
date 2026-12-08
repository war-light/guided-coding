// Runtime state: pure transitions, persisted by index.ts in plugin storage.
import type { Guide, Step } from "./guide.ts"

export type StepStatus = "pending" | "active" | "mvp_done" | "polishing" | "polished"
export type Phase = "mvp" | "integrate" | "polish" | "done"

export interface Finding {
  item: string // m1.., p-id, or "other"
  status: "ok" | "missing" | "bug"
  line: number | null
  text: string
  file?: string // repo-relative; default = step anchor file
}

export type DeferredStatus = "open" | "resolved" | "skipped"

export interface Deferred {
  id: string // polish id, or "x:<step>:<n>" for issues the coach found outside the list
  stepId: string
  text: string
  severity: "must" | "should" | "nit"
  line: number | null
  file: string
  kind?: "test" | "check" // default "check"
  ref?: string // test node id when kind = "test"
  status?: DeferredStatus // default "open"
}

export interface StepState {
  status: StepStatus
  checks: number
  hints: number
  lastFindings: Finding[]
}

export interface Runtime {
  slug: string
  guideFile: string
  repo: string
  sessionID?: string // Plan session that ran /guide: final review goes there; Apply runs there too
  applySessionID?: string // session Apply created when there was no /guide session
  fingerprint?: string // hash of the guide's steps when the runtime was created
  phase: Phase
  active: string | null
  steps: Record<string, StepState>
  deferred: Deferred[]
  polishActive?: string | null // deferred item being worked on (polish phase or detour)
  detour?: { from: string; item: string } | null // MVP step to return to after fixing an earlier item
  finished?: boolean
  usage: { check: number; hint: number; advance: number; ms: number }
  history: { t: number; kind: string; stepId: string | null; text: string }[]
}

const HISTORY_CAP = 200

export function initRuntime(guide: Guide, guideFile: string, sessionID?: string): Runtime {
  const rt: Runtime = {
    slug: guide.slug,
    guideFile,
    repo: guide.repo,
    sessionID,
    phase: "mvp",
    active: null,
    steps: Object.fromEntries(guide.steps.map((s) => [s.id, { status: "pending", checks: 0, hints: 0, lastFindings: [] }])),
    deferred: [],
    polishActive: null,
    detour: null,
    usage: { check: 0, hint: 0, advance: 0, ms: 0 },
    history: [],
  }
  return activate(rt, guide, nextStep(rt, guide)?.id ?? null)
}

const done = (s: StepStatus) => s === "mvp_done" || s === "polishing" || s === "polished"

/** First pending step whose dependencies have reached MVP; falls back to the first pending (cycles, bad deps). */
export function nextStep(rt: Runtime, guide: Guide): Step | undefined {
  const pending = guide.steps.filter((s) => rt.steps[s.id]?.status === "pending")
  return pending.find((s) => s.depends_on.every((d) => done(rt.steps[d]?.status ?? "pending"))) ?? pending[0]
}

export function log(rt: Runtime, kind: string, stepId: string | null, text: string): Runtime {
  const history = [...rt.history, { t: Date.now(), kind, stepId, text }].slice(-HISTORY_CAP)
  return { ...rt, history }
}

/** Make stepId the active step (null = none). The previously active step goes back to pending if unfinished. */
export function activate(rt: Runtime, guide: Guide, stepId: string | null): Runtime {
  const steps = { ...rt.steps }
  if (rt.active && steps[rt.active]?.status === "active") steps[rt.active] = { ...steps[rt.active], status: "pending" }
  if (stepId) {
    if (!steps[stepId]) throw new Error(`unknown step ${stepId}`)
    if (steps[stepId].status === "pending") steps[stepId] = { ...steps[stepId], status: "active" }
  }
  const phase: Phase = rt.phase === "mvp" && !stepId && guide.steps.every((s) => done(steps[s.id].status)) ? "integrate" : rt.phase
  return log({ ...rt, steps, active: stepId, phase }, "activate", stepId, stepId ? `step ${stepId}` : `phase ${phase}`)
}

export function recordFindings(rt: Runtime, stepId: string, kind: "check" | "hint" | "advance", findings: Finding[] | null, ms: number): Runtime {
  const s = rt.steps[stepId]
  const steps = {
    ...rt.steps,
    [stepId]: {
      ...s,
      checks: s.checks + (kind === "hint" ? 0 : 1),
      hints: s.hints + (kind === "hint" ? 1 : 0),
      lastFindings: findings ?? s.lastFindings,
    },
  }
  const usage = { ...rt.usage, [kind]: rt.usage[kind] + 1, ms: rt.usage.ms + ms }
  return { ...rt, steps, usage }
}

/** Polish items still open after the gate, plus "other" issues the coach found, become deferred items. */
export function deferFromFindings(step: Step, findings: Finding[]): Deferred[] {
  const byItem = new Map(findings.map((f) => [f.item, f]))
  // Test-backed items are always deferred: their skipped test decides them in the polish phase.
  // Model-judged items are deferred unless the model reported them ok.
  const fromList = step.polish
    .filter((p) => p.kind === "test" || byItem.get(p.id)?.status !== "ok")
    .map((p) => {
      const f = p.kind === "check" ? byItem.get(p.id) : undefined
      return {
        id: p.id,
        stepId: step.id,
        text: f?.text ?? p.text,
        severity: p.severity,
        line: f?.line ?? null,
        file: f?.file ?? step.anchor.file,
        kind: p.kind,
        ...(p.kind === "test" ? { ref: p.ref } : {}),
        status: "open" as const,
      }
    })
  const extra = findings
    .filter((f) => f.item === "other" && f.status !== "ok")
    .map((f, n) => ({ id: `x:${step.id}:${n + 1}`, stepId: step.id, text: f.text, severity: "should" as const, line: f.line, file: f.file ?? step.anchor.file, kind: "check" as const, status: "open" as const }))
  return [...fromList, ...extra]
}

/** Mark the step MVP-done, store its deferred items, move to the next step. */
export function completeMvp(rt: Runtime, guide: Guide, stepId: string, deferred: Deferred[]): Runtime {
  const steps = { ...rt.steps, [stepId]: { ...rt.steps[stepId], status: "mvp_done" as const } }
  const next: Runtime = {
    ...rt,
    steps,
    active: rt.active === stepId ? null : rt.active,
    // A reopened step keeps what was already resolved or skipped; only its open items are replaced.
    deferred: (() => {
      const settled = rt.deferred.filter((d) => d.stepId === stepId && (d.status ?? "open") !== "open")
      const settledIds = new Set(settled.map((d) => d.id))
      return [...rt.deferred.filter((d) => d.stepId !== stepId), ...settled, ...deferred.filter((d) => !settledIds.has(d.id))]
    })(),
  }
  const logged = log(next, "mvp_done", stepId, `${deferred.length} deferred`)
  return next.active ? logged : activate(logged, guide, nextStep(logged, guide)?.id ?? null)
}

// ---- integrate, polish, detours -------------------------------------------------------------

const SEVERITY = { must: 0, should: 1, nit: 2 } as const
const isOpen = (d: Deferred) => (d.status ?? "open") === "open"

/** Open deferred items in work order: severity, then step order, then the order they were found. */
export function openItems(rt: Runtime, guide: Guide): Deferred[] {
  const order = new Map(guide.steps.map((s, i) => [s.id, i]))
  return rt.deferred
    .map((d, i) => ({ d, i }))
    .filter(({ d }) => isOpen(d))
    .sort((a, b) => SEVERITY[a.d.severity] - SEVERITY[b.d.severity] || (order.get(a.d.stepId) ?? 0) - (order.get(b.d.stepId) ?? 0) || a.i - b.i)
    .map(({ d }) => d)
}

/** Open items saved for later in steps other than stepId (candidates for "this is blocking you"). */
export function openElsewhere(rt: Runtime, stepId: string): Deferred[] {
  return rt.deferred.filter((d) => isOpen(d) && d.stepId !== stepId)
}

/** Step whose MVP tests include testId. */
export function stepOfTest(guide: Guide, testId: string): string | undefined {
  return guide.steps.find((s) => s.mvp.tests.includes(testId))?.id
}

/** Send the developer back to an MVP step (a failing integration test it owns). */
export function reopen(rt: Runtime, stepId: string, why: string): Runtime {
  const steps = { ...rt.steps, [stepId]: { ...rt.steps[stepId], status: "active" as const } }
  return log({ ...rt, steps, active: stepId, phase: "mvp", polishActive: null, detour: null }, "reopen", stepId, why)
}

/** Integration result: reopen the first step with a failing MVP test, else start polishing. */
export function integrate(rt: Runtime, guide: Guide, failedTests: string[]): Runtime {
  const failing = guide.steps.find((s) => s.mvp.tests.some((t) => failedTests.includes(t)))
  if (failing) return reopen(rt, failing.id, `integration: ${failedTests.filter((t) => failing.mvp.tests.includes(t)).join(", ")}`)
  return nextPolish(log({ ...rt, phase: "polish" }, "integrate", null, "all MVP tests green together"), guide)
}

/** Point at the next open item (polish phase), or finish the walk. */
export function nextPolish(rt: Runtime, guide: Guide): Runtime {
  const steps = { ...rt.steps }
  // Steps with nothing left open are polished.
  for (const s of guide.steps) {
    const st = steps[s.id]
    if (done(st.status) && !rt.deferred.some((d) => d.stepId === s.id && isOpen(d))) steps[s.id] = { ...st, status: "polished" }
  }
  const next = openItems({ ...rt, steps }, guide)[0]
  if (!next) return log({ ...rt, steps, phase: "done", active: null, polishActive: null }, "polish_done", null, "nothing left open")
  steps[next.stepId] = { ...steps[next.stepId], status: "polishing" }
  return log({ ...rt, steps, phase: "polish", active: next.stepId, polishActive: next.id }, "polish", next.stepId, next.id)
}

/** Earlier item blocks the current MVP step: go fix it, then come back. */
export function startDetour(rt: Runtime, itemId: string): Runtime {
  const item = rt.deferred.find((d) => d.id === itemId && isOpen(d))
  if (!item || !rt.active || item.stepId === rt.active) return rt
  return log({ ...rt, detour: { from: rt.active, item: itemId }, polishActive: itemId, active: item.stepId }, "detour", item.stepId, `${itemId} blocks ${rt.active}`)
}

/** Close the active item (resolved or skipped) and move on: back from a detour, or to the next polish item. */
export function settleItem(rt: Runtime, guide: Guide, itemId: string, status: "resolved" | "skipped"): Runtime {
  const deferred = rt.deferred.map((d) => (d.id === itemId ? { ...d, status } : d))
  const settled = log({ ...rt, deferred }, status, rt.deferred.find((d) => d.id === itemId)?.stepId ?? null, itemId)
  if (rt.detour?.item === itemId) {
    return log({ ...settled, active: rt.detour.from, polishActive: null, detour: null }, "detour_back", rt.detour.from, itemId)
  }
  return rt.phase === "polish" ? nextPolish(settled, guide) : { ...settled, polishActive: rt.polishActive === itemId ? null : rt.polishActive }
}

/** Every test the guide knows about: MVP tests plus test-backed polish refs. */
export function allTests(guide: Guide): string[] {
  return [...new Set(guide.steps.flatMap((s) => [...s.mvp.tests, ...s.polish.filter((p) => p.kind === "test").map((p) => p.ref!)]))]
}
