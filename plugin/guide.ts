// guide.json: written once by /guide (Opus), never rewritten by code.
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"

export interface Anchor {
  file: string // relative to repo
  symbol?: string // function / class / Class.method; omitted = file-level
}

export interface Todo {
  n: number
  text: string // what
  how: string // concrete approach: functions, arguments, fields, data structures, where a similar pattern lives
  why: string
}

export interface PolishItem {
  id: string // unique across the guide, e.g. "p3"
  kind: "test" | "check"
  ref?: string // test node id when kind = "test"
  text: string
  severity: "must" | "should" | "nit"
}

/** A design choice the code must follow: from the agreed plan, or confirmed by the developer while planning. */
export interface Decision {
  text: string // the choice, with its value ("retry delay 6 h, cap 5 failures")
  why: string
  source: "plan" | "user"
}

export interface Step {
  id: string
  title: string
  anchor: Anchor
  why: string
  depends_on: string[]
  todos: Todo[]
  mvp: { tests: string[]; checks: string[] }
  polish: PolishItem[]
}

export interface Guide {
  version: 1
  slug: string
  plan_file?: string
  repo: string
  test_cmd?: string // "{targets}" is replaced with space-separated test ids
  lint_cmd?: string // "{files}" is replaced with space-separated files
  decisions: Decision[]
  steps: Step[]
}

export const MAX_MVP_CHECKS = 3
export const MAX_MUST_POLISH = 2

export const expandHome = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p)

/** A relative `repo` is relative to the guide file (portable fixtures); `/guide` writes absolute ones. */
export function loadGuide(file: string): Guide {
  const g = JSON.parse(readFileSync(expandHome(file), "utf8")) as Guide
  if (typeof g?.repo === "string" && g.repo && !isAbsolute(expandHome(g.repo))) g.repo = resolve(dirname(expandHome(file)), g.repo)
  return g
}

/** Returns human-readable problems; empty = valid. Checks files exist so /guide can fix its scaffold. */
export function validateGuide(g: Guide, opts: { checkFiles?: boolean } = {}): string[] {
  const errs: string[] = []
  const str = (v: unknown) => typeof v === "string" && v.trim() !== ""
  if (g?.version !== 1) errs.push("version must be 1")
  if (!str(g?.slug) || !/^[a-z0-9][a-z0-9-]*$/.test(g.slug)) errs.push("slug must be kebab-case")
  if (!str(g?.repo) || !isAbsolute(expandHome(g.repo))) errs.push("repo must be an absolute path")
  if (!Array.isArray(g?.decisions) || g.decisions.length === 0) {
    errs.push("decisions must be a non-empty array: the design choices from the agreed plan (no plan = run Plan first)")
  } else {
    for (const [i, d] of g.decisions.entries()) {
      if (!str(d?.text) || !str(d?.why)) errs.push(`decisions[${i}]: needs text and why`)
      if (d?.source !== "plan" && d?.source !== "user") errs.push(`decisions[${i}]: source must be plan|user (a choice nobody agreed to goes to the developer first)`)
    }
  }
  if (!Array.isArray(g?.steps) || g.steps.length === 0) return [...errs, "steps must be a non-empty array"]

  const stepIds = new Set<string>()
  const polishIds = new Set<string>()
  const repo = expandHome(g.repo)
  const fileHas = (rel: string, needle?: string) => {
    const abs = join(repo, rel)
    if (!existsSync(abs)) return false
    return !needle || readFileSync(abs, "utf8").includes(needle)
  }

  for (const [i, s] of g.steps.entries()) {
    const at = `steps[${i}]${str(s?.id) ? ` (${s.id})` : ""}`
    if (!str(s?.id)) errs.push(`${at}: id required`)
    else if (stepIds.has(s.id)) errs.push(`${at}: duplicate step id`)
    else stepIds.add(s.id)
    for (const k of ["title", "why"] as const) if (!str(s?.[k])) errs.push(`${at}: ${k} required`)
    if (!str(s?.anchor?.file)) errs.push(`${at}: anchor.file required`)
    if (!Array.isArray(s?.depends_on)) errs.push(`${at}: depends_on must be an array`)
    if (!Array.isArray(s?.todos)) errs.push(`${at}: todos must be an array`)
    for (const t of Array.isArray(s?.todos) ? s.todos : []) {
      if (!Number.isInteger(t?.n) || !str(t?.text) || !str(t?.how) || !str(t?.why)) errs.push(`${at}: todo ${t?.n ?? "?"} needs n, text, how and why`)
    }
    if (!Array.isArray(s?.mvp?.tests) || !Array.isArray(s?.mvp?.checks)) errs.push(`${at}: mvp.tests and mvp.checks must be arrays`)
    else if (s.mvp.tests.length + s.mvp.checks.length === 0) errs.push(`${at}: mvp gate is empty`)
    else if (s.mvp.checks.length > MAX_MVP_CHECKS) errs.push(`${at}: at most ${MAX_MVP_CHECKS} mvp.checks (turn the rest into tests or polish)`)
    const musts = (Array.isArray(s?.polish) ? s.polish : []).filter((p) => p?.severity === "must")
    if (musts.length > MAX_MUST_POLISH)
      errs.push(`${at}: ${musts.length} must polish items (${musts.map((p) => p.id).join(", ")}); at most ${MAX_MUST_POLISH}: a bug if shipped belongs in mvp.tests/mvp.checks`)
    if (!Array.isArray(s?.polish)) errs.push(`${at}: polish must be an array`)
    for (const p of s?.polish ?? []) {
      if (!str(p?.id)) errs.push(`${at}: polish item without id`)
      else if (polishIds.has(p.id)) errs.push(`${at}: duplicate polish id ${p.id}`)
      else polishIds.add(p.id)
      if (p?.kind !== "test" && p?.kind !== "check") errs.push(`${at}: polish ${p?.id} kind must be test|check`)
      if (p?.kind === "test" && !str(p.ref)) errs.push(`${at}: polish ${p.id} kind=test needs ref`)
      if (!["must", "should", "nit"].includes(p?.severity)) errs.push(`${at}: polish ${p?.id} severity must be must|should|nit`)
    }

    if (opts.checkFiles && str(s?.anchor?.file)) {
      const name = s.anchor.symbol?.split(".").pop()
      if (!fileHas(s.anchor.file)) errs.push(`${at}: anchor file ${s.anchor.file} does not exist`)
      else if (name && !fileHas(s.anchor.file, name)) errs.push(`${at}: symbol ${name} not found in ${s.anchor.file}`)
      const testRefs = [...(s.mvp?.tests ?? []), ...(s.polish ?? []).filter((p) => p.kind === "test").map((p) => p.ref!)]
      for (const t of testRefs) {
        const [file, ...rest] = t.split("::")
        if (!fileHas(file, rest.at(-1))) errs.push(`${at}: test ${t} not found`)
      }
    }
  }
  for (const s of g.steps) for (const d of s?.depends_on ?? []) if (!stepIds.has(d)) errs.push(`${s.id}: depends_on unknown step ${d}`)
  return errs
}
