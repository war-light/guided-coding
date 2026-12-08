import { Plugin } from "@opencode/plugin"
import { type Guide as GuideFile, expandHome, loadGuide, validateGuide } from "./guide.ts"
import {
  type CheckVerdict,
  type EditorContext,
  type TestResult,
  checkPrompt,
  polishPrompt,
  hintPrompt,
  fixTestPrompt,
  normalizeFix,
  normalizeCheck,
  normalizeHint,
  parseJson,
  testsGreen,
} from "./llm.ts"
import { Guide } from "./rpc.ts"
import { type ApplyScope, applyHintPrompt, applyStepPrompt, modelName, parseModel } from "./apply.ts"
import { findLeftovers, finishSummary, requiredTests, reviewPrompt } from "./finish.ts"
import {
  type Deferred,
  type Runtime,
  activate,
  completeMvp,
  deferFromFindings,
  initRuntime,
  integrate,
  log,
  openElsewhere,
  openItems,
  recordFindings,
  settleItem,
  startDetour,
} from "./state.ts"

// "providerID/id#variant" -> Model.Ref
const modelRef = (ref: string) => {
  const [path, variant] = ref.split("#")
  const [providerID, ...rest] = path.split("/")
  return { providerID, id: rest.join("/"), ...(variant ? { variant } : {}) } as never
}

class NoGuide extends Error {}

// Identifies a guide's content, so re-running /guide with the same slug starts over instead of resuming stale state.
const fingerprint = (g: GuideFile) => {
  const text = JSON.stringify(g.steps)
  let h = 0
  for (let i = 0; i < text.length; i++) h = (Math.imul(31, h) + text.charCodeAt(i)) | 0
  return h.toString(36)
}

// The deferred item being worked on for this step (polish phase or detour), if any.
const activeItem = (rt: Runtime, stepId: string): Deferred | undefined =>
  rt.polishActive && rt.active === stepId ? rt.deferred.find((d) => d.id === rt.polishActive) : undefined

/** Test-backed item: its test decides (null = no test or tests not run). */
const itemGreen = (item: Deferred, t?: TestResult): boolean | null => {
  if (item.kind !== "test" || !item.ref || !t?.ran) return null
  return t.passed.includes(item.ref) && !t.failed.some((f) => f.id === item.ref)
}

const itemDone = (item: Deferred): CheckVerdict => ({
  passed_mvp: true,
  findings: [{ item: item.id, status: "ok", line: null, text: `${item.ref} passes.` }],
  nudge: "Press Next to close this item.",
})

// Storage and events accept JSON values only (no undefined).
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v))

export default Plugin.define({
  id: "guide",
  async setup(ctx) {
    const opts = ctx.options as { models?: { check?: string; gate?: string; applyStep?: string; applyHint?: string }; maxCodeChars?: number }
    const models = {
      check: opts.models?.check ?? "claude-agent/haiku#low",
      gate: opts.models?.gate ?? "claude-agent/sonnet#medium",
      // Apply runs in the /guide session with the model selected there; these are only for a guide without one.
      applyStep: opts.models?.applyStep ?? "claude-agent/opus#high",
      applyHint: opts.models?.applyHint ?? "claude-agent/sonnet#high",
    }
    const maxChars = opts.maxCodeChars ?? 16000
    // The cheap model gets one line per failing test; the gate model gets tracebacks and test code.
    const detail = (model: string) => (model === models.gate ? "full" : "summary") as "full" | "summary"
    const activeKey = `active/${ctx.location.directory}`

    // ---- storage ---------------------------------------------------------
    const getRuntime = async (slug?: string): Promise<Runtime> => {
      const s = slug ?? ((await ctx.storage.get(activeKey)) as string | undefined)
      const rt = s ? ((await ctx.storage.get(`rt/${s}`)) as unknown as Runtime | undefined) : undefined
      if (!rt) throw new NoGuide(s ? `no guide "${s}"` : "no active guide")
      return rt
    }
    const save = (rt: Runtime) => ctx.storage.set(`rt/${rt.slug}`, json(rt) as never)

    // Serialize read-modify-write per guide; model calls happen outside the lock.
    const locks = new Map<string, Promise<unknown>>()
    const withLock = <T>(slug: string, fn: () => Promise<T>): Promise<T> => {
      const run = (locks.get(slug) ?? Promise.resolve()).then(fn, fn)
      locks.set(slug, run.catch(() => {}))
      return run
    }
    const update = (slug: string, fn: (rt: Runtime, g: GuideFile) => Runtime) =>
      withLock(slug, async () => {
        const rt = await getRuntime(slug)
        const next = fn(rt, loadGuide(rt.guideFile))
        await save(next)
        return next
      })

    // ---- events ----------------------------------------------------------
    let emit: ((name: string, data: Record<string, unknown>) => Promise<void>) | undefined
    const emitStep = async (rt: Runtime, g: GuideFile) => {
      const index = rt.active ? g.steps.findIndex((s) => s.id === rt.active) : -1
      await emit?.("stepChanged", {
        slug: rt.slug,
        repo: expandHome(rt.repo),
        stepId: rt.active,
        phase: rt.phase,
        index,
        total: g.steps.length,
        step: index >= 0 ? g.steps[index] : null,
      })
    }
    const emitState = (rt: Runtime) => emit?.("stateChanged", { slug: rt.slug, runtime: rt })

    // ---- model -----------------------------------------------------------
    const generate = async <T>(model: string, prompt: string, parse: (v: unknown) => T): Promise<T> => {
      let text = (await ctx.experimental.generate.text({ model: modelRef(model), prompt })).text
      try {
        return parse(parseJson(text))
      } catch {
        text = (await ctx.experimental.generate.text({ model: modelRef(model), prompt: `${prompt}\n\nYour previous reply was not valid JSON. Reply with the JSON object only.` })).text
        return parse(parseJson(text))
      }
    }

    // ---- shared flows ----------------------------------------------------
    const start = async (file: string, sessionID?: string, reset = false) => {
      let guide: GuideFile
      try {
        guide = loadGuide(file)
      } catch (e) {
        return { ok: false, errors: [`cannot read ${file}: ${(e as Error).message}`], runtime: null }
      }
      const errors = validateGuide(guide, { checkFiles: true })
      if (errors.length) return { ok: false, errors, runtime: null }
      const runtime = await withLock(guide.slug, async () => {
        const existing = (await ctx.storage.get(`rt/${guide.slug}`)) as unknown as Runtime | undefined
        const sameSteps = !!existing && guide.steps.map((s) => s.id).join() === Object.keys(existing.steps).join() && existing.fingerprint === fingerprint(guide)
        const rt = existing && !reset && sameSteps ? { ...existing, guideFile: file, sessionID: sessionID ?? existing.sessionID } : initRuntime(guide, file, sessionID)
        rt.fingerprint = fingerprint(guide)
        await save(rt)
        return rt
      })
      await ctx.storage.set(activeKey, guide.slug)
      await emitStep(runtime, guide)
      await emitState(runtime)
      return { ok: true, errors: [] as string[], runtime }
    }

    const resolve = async (slug?: string, stepId?: string) => {
      const rt = await getRuntime(slug)
      const guide = loadGuide(rt.guideFile)
      const id = stepId ?? rt.active
      const step = guide.steps.find((s) => s.id === id)
      if (!step) throw new NoGuide(id ? `unknown step ${id}` : "no active step")
      return { rt, guide, step }
    }

    const applying = new Set<string>() // slugs with an Apply run in progress

    // ---- RPC -------------------------------------------------------------
    type Ctx = { error: (type: "no_guide" | "failed", message: string, data: never) => unknown }
    const guarded =
      <I, O>(fn: (input: I) => Promise<O>) =>
      async (input: unknown, context: Ctx) => {
        try {
          return json(await fn(input as I))
        } catch (e) {
          if (e instanceof NoGuide) return context.error("no_guide", e.message, {} as never) as never
          return context.error("failed", (e as Error).message, { message: (e as Error).message } as never) as never
        }
      }

    type Target = { slug?: string; stepId?: string; context: EditorContext }

    const registration = await ctx.rpc.register(Guide, {
      state: async (input: unknown) => {
        try {
          const rt = await getRuntime((input as { slug?: string }).slug)
          return json({ guide: loadGuide(rt.guideFile) as never, runtime: rt as never })
        } catch (e) {
          if (e instanceof NoGuide) return { guide: null, runtime: null }
          throw e
        }
      },

      start: async (input: unknown) => {
        const { file, reset, sessionID } = input as { file: string; reset?: boolean; sessionID?: string }
        return json(await start(file, sessionID, reset)) as never
      },

      check: guarded(async ({ slug, stepId, context }: Target) => {
        const { rt, guide, step } = await resolve(slug, stepId)
        const item = activeItem(rt, step.id)
        const t0 = Date.now()
        let verdict: CheckVerdict
        let green: boolean | null
        if (item) {
          green = itemGreen(item, context.tests)
          verdict = green === true ? itemDone(item) : await generate(models.check, polishPrompt(guide, step, item, context, maxChars, detail(models.check)), (v) => normalizeCheck(v as CheckVerdict))
        } else {
          green = testsGreen(step, context.tests)
          const elsewhere = green === false ? openElsewhere(rt, step.id) : []
          verdict = await generate(models.check, checkPrompt(guide, step, context, maxChars, elsewhere, detail(models.check)), (v) => normalizeCheck(v as CheckVerdict))
          if (verdict.blocked_by && !elsewhere.some((d) => d.id === verdict.blocked_by)) verdict.blocked_by = null
        }
        const passed = verdict.passed_mvp && green !== false
        const ms = Date.now() - t0
        const next = await update(rt.slug, (r) => recordFindings(r, step.id, "check", verdict.findings, ms))
        await emit?.("feedback", { slug: rt.slug, stepId: step.id, kind: "check", result: { passed, testsGreen: green, ...verdict } })
        await emitState(next)
        return { passed, testsGreen: green, verdict: verdict as never, ms }
      }),

      hint: guarded(async ({ slug, stepId, context, question }: Target & { question?: string }) => {
        const { rt, guide, step } = await resolve(slug, stepId)
        const t0 = Date.now()
        const hint = await generate(models.check, hintPrompt(guide, step, context, maxChars, question), (v) => normalizeHint(v as never, context.file))
        const ms = Date.now() - t0
        await update(rt.slug, (r) => recordFindings(r, step.id, "hint", null, ms))
        await emit?.("feedback", { slug: rt.slug, stepId: step.id, kind: "hint", result: hint })
        return { hint: hint as never, ms }
      }),

      fixTest: guarded(async ({ slug, stepId, context, previous }: Target & { previous?: string }) => {
        const { step } = await resolve(slug, stepId)
        const t0 = Date.now()
        const fix = await generate(models.gate, fixTestPrompt(step, context, maxChars, previous), (v) => normalizeFix(v as never))
        return { fix: fix as never, ms: Date.now() - t0 }
      }),

      testFixed: guarded(async ({ slug, stepId, file, reason }: { slug?: string; stepId?: string; file: string; reason: string }) => {
        const { rt, step } = await resolve(slug, stepId)
        const next = await update(rt.slug, (r) => log(r, "testfix", step.id, `${file}: ${reason}`))
        await emitState(next)
        return { ok: true }
      }),

      advance: guarded(async ({ slug, stepId, context, force }: Target & { force?: boolean }) => {
        const { rt, guide, step } = await resolve(slug, stepId)
        const item = activeItem(rt, step.id)
        let verdict: CheckVerdict
        let ms = 0
        const t0 = Date.now()

        if (item) {
          // Polish item (polish phase or detour): its test decides when it has one, else the gate model.
          const green = itemGreen(item, context.tests)
          verdict =
            green === true
              ? itemDone(item)
              : await generate(item.kind === "test" ? models.check : models.gate, polishPrompt(guide, step, item, context, maxChars, detail(item.kind === "test" ? models.check : models.gate)), (v) => normalizeCheck(v as CheckVerdict))
          if (item.kind === "test" && green !== true) verdict.passed_mvp = false
          ms = Date.now() - t0
          const resolved = verdict.passed_mvp || force === true
          const next = await update(rt.slug, (r, g) => {
            const recorded = recordFindings(r, step.id, "advance", verdict.findings, ms)
            return resolved ? settleItem(recorded, g, item.id, "resolved") : recorded
          })
          await emit?.("feedback", { slug: rt.slug, stepId: step.id, kind: "advance", result: { advanced: resolved, ...verdict } })
          await emitState(next)
          if (resolved) await emitStep(next, guide)
          return { advanced: resolved, verdict: verdict as never, deferred: [], next: next.active, phase: next.phase, settled: resolved ? item.id : null, detour: null }
        }

        const green = testsGreen(step, context.tests)
        const elsewhere = green === false && !force ? openElsewhere(rt, step.id) : []
        if (green === false && !force && elsewhere.length === 0) {
          // Deterministic and free: failing MVP tests block the gate without a model call.
          verdict = {
            passed_mvp: false,
            findings: (context.tests?.failed ?? []).map((f) => ({ item: f.id, status: "bug" as const, line: null, text: f.message.split("\n")[0].slice(0, 300) })),
            nudge: "Make the MVP tests pass before moving on.",
          }
        } else {
          // Tests failing with earlier items still open: the gate model also says whether one of them is the cause.
          verdict = await generate(models.gate, checkPrompt(guide, step, context, maxChars, elsewhere, detail(models.gate)), (v) => normalizeCheck(v as CheckVerdict))
          if (verdict.blocked_by && !elsewhere.some((d) => d.id === verdict.blocked_by)) verdict.blocked_by = null
          ms = Date.now() - t0
        }
        const passed = verdict.passed_mvp && green !== false
        const advanced = passed || force === true
        const detour = !advanced && verdict.blocked_by ? verdict.blocked_by : null
        const deferred = advanced ? deferFromFindings(step, verdict.findings) : []
        const next = await update(rt.slug, (r, g) => {
          const recorded = recordFindings(r, step.id, "advance", verdict.findings, ms)
          if (advanced) return completeMvp(recorded, g, step.id, deferred)
          return detour ? startDetour(recorded, detour) : recorded
        })
        await emit?.("feedback", { slug: rt.slug, stepId: step.id, kind: "advance", result: { advanced, ...verdict } })
        await emitState(next)
        if (advanced || detour) await emitStep(next, guide)
        return { advanced, verdict: verdict as never, deferred: deferred as never, next: next.active, phase: next.phase, settled: null, detour }
      }),

      integrate: guarded(async ({ slug, tests }: { slug?: string; tests: TestResult }) => {
        const rt = await getRuntime(slug)
        const guide = loadGuide(rt.guideFile)
        if (!tests?.ran) throw new Error("the tests did not run; check the test command")
        const mvp = guide.steps.flatMap((s) => s.mvp.tests)
        const failed = mvp.filter((t) => !tests.passed.includes(t) || tests.failed.some((f) => f.id === t))
        const next = await update(rt.slug, (r, g) => integrate(r, g, failed))
        await emitStep(next, guide)
        await emitState(next)
        return { phase: next.phase, active: next.active, failed, polishActive: next.polishActive ?? null }
      }),

      skip: guarded(async ({ slug, itemId }: { slug?: string; itemId?: string }) => {
        const rt = await getRuntime(slug)
        const id = itemId ?? rt.polishActive
        if (!id || !rt.deferred.some((d) => d.id === id)) throw new Error("no polish item to skip")
        const next = await update(rt.slug, (r, g) => settleItem(r, g, id, "skipped"))
        await emitStep(next, loadGuide(next.guideFile))
        await emitState(next)
        return { phase: next.phase, active: next.active, polishActive: next.polishActive ?? null }
      }),

      finish: guarded(async ({ slug, tests, review, force }: { slug?: string; tests: TestResult; review?: boolean; force?: boolean }) => {
        const rt = await getRuntime(slug)
        const guide = loadGuide(rt.guideFile)
        const { blocking, allowed } = await findLeftovers(guide, rt)
        const required = requiredTests(guide, rt)
        const failed = !tests?.ran ? ["(tests did not run)"] : required.filter((t) => !tests.passed.includes(t) || tests.failed.some((f) => f.id === t))
        const open = openItems(rt, guide).map((d) => `${d.id} [${d.severity}] ${d.text}`)
        const ok = blocking.length === 0 && failed.length === 0 && open.length === 0
        if (!ok && !force) return { ok: false, leftovers: blocking, failed, open, summary: "", review: false }

        const summary = finishSummary(rt, guide, { allowed, forced: !ok })
        let reviewed = false
        if (rt.sessionID) {
          await ctx.session.synthetic({ sessionID: rt.sessionID, text: summary, description: `guided-coding: ${guide.slug} finished`, resume: false } as never)
          if (review) {
            await ctx.session.switchAgent({ sessionID: rt.sessionID, agent: "plan" } as never)
            await ctx.session.prompt({ sessionID: rt.sessionID, text: reviewPrompt(guide) } as never)
            reviewed = true
          }
        }
        const next = await update(rt.slug, (r) => log({ ...r, phase: "done", finished: true }, "finish", null, reviewed ? "review requested" : "finished"))
        await emitState(next)
        return { ok: true, leftovers: blocking, failed, open, summary, review: reviewed }
      }),

      apply: guarded(async ({ slug, stepId, scope, hint, places }: { slug?: string; stepId?: string; scope: ApplyScope; hint?: never; places?: { file: string; line: number }[] }) => {
        const { rt, guide, step } = await resolve(slug, stepId)
        if (applying.has(rt.slug)) throw new Error("the agent is still applying the last change")
        const text = `${scope === "hint" && hint ? applyHintPrompt(guide, step, hint, places ?? []) : applyStepPrompt(guide, step)}

Repo: ${expandHome(guide.repo)}`
        // The /guide session: its selected model and the plan's context. Without one, a session of our own.
        const existing = async (id?: string) => (id ? await ctx.session.get({ sessionID: id }).catch(() => undefined) : undefined)
        let session = (await existing(rt.sessionID)) ?? (await existing(rt.applySessionID))
        let created = false
        if (!session) {
          session = await ctx.session.create({
            title: `guided-coding: ${guide.slug} (apply)`,
            agent: "build",
            model: parseModel(scope === "step" ? models.applyStep : models.applyHint),
            location: { directory: expandHome(guide.repo) },
          } as never)
          created = true
          await update(rt.slug, (r) => ({ ...r, applySessionID: session!.id }))
        }
        const sessionID = session.id
        // Apply's own session (no /guide session): the configured model for this scope, switched per run.
        const own = sessionID !== rt.sessionID
        const fallback = parseModel(scope === "step" ? models.applyStep : models.applyHint)
        if (own && !created) await ctx.session.switchModel({ sessionID, model: fallback } as never)
        const model = modelName(own ? fallback : (session.model as never))
        // Edits need the build agent; put the session's own agent back afterwards.
        const before = session.agent && session.agent !== "build" ? session.agent : undefined
        if (before) await ctx.session.switchAgent({ sessionID, agent: "build" } as never)
        const since = Date.now()
        await ctx.session.prompt({ sessionID, text, delivery: "queue", resume: true } as never)
        applying.add(rt.slug)
        const next = await update(rt.slug, (r) => log(r, "applied", step.id, `${scope === "step" ? "whole step" : `hint: ${(hint as { do?: string } | undefined)?.do ?? ""}`} (by ${model})`))
        await emitState(next)
        void (async () => {
          let outcome: string | null = null
          let reply = ""
          try {
            // Wait for the run to start (the prompt may be queued behind another), then for the session to go idle.
            for (let i = 0; i < 60; i++) {
              const s = await ctx.session.get({ sessionID })
              if ((s.time.busy ?? 0) >= since || (s.time.idle ?? 0) > since) break
              await new Promise((r) => setTimeout(r, 500))
            }
            await ctx.session.wait({ sessionID } as never)
            outcome = (await ctx.session.get({ sessionID })).outcome ?? null
          } catch (e) {
            reply = (e as Error).message
          } finally {
            applying.delete(rt.slug)
            if (before) await ctx.session.switchAgent({ sessionID, agent: before } as never).catch(() => undefined)
            await emit?.("applied", { slug: rt.slug, stepId: step.id, scope, sessionID, model, outcome, reply })
          }
        })()
        return { sessionID, model, created }
      }),

      goto: guarded(async ({ slug, stepId }: { slug?: string; stepId: string }) => {
        const rt = await getRuntime(slug)
        const next = await update(rt.slug, (r, g) => {
          if (r.phase !== "polish") return activate({ ...r, detour: null, polishActive: null }, g, stepId)
          const item = openItems(r, g).find((d) => d.stepId === stepId)
          if (!item) throw new Error(`${stepId} has nothing left to polish`)
          return { ...r, active: stepId, polishActive: item.id, detour: null }
        })
        await emitStep(next, loadGuide(next.guideFile))
        await emitState(next)
        return { runtime: next as never }
      }),
    })
    emit = (name, data) => registration.events.emit(name as never, json(data) as never)

    // ---- agent tools -----------------------------------------------------
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "guide_start",
        description:
          "Load a guided-coding guide.json, validate it against the scaffold, and open step 1 in the developer's editor. Returns validation errors to fix; call again after fixing.",
        input: { type: "object", properties: { file: { type: "string", description: "Absolute path to <slug>.guide.json" }, reset: { type: "boolean" } }, required: ["file"], additionalProperties: false },
        options: { codemode: false },
        execute: async (input, context) => {
          const { file, reset } = input as { file: string; reset?: boolean }
          const r = await start(file, context.sessionID, reset)
          if (!r.ok) return { content: `guide.json has problems; fix them and call guide_start again:\n- ${r.errors.join("\n- ")}` }
          const rt = r.runtime!
          return { content: `Guide "${rt.slug}" started. Active step: ${rt.active}. The developer's editor was sent to it.` }
        },
      })
      editor.add({
        name: "guide_goto",
        description: "Point the developer's editor at a place in the code (opens the file, reveals the symbol or line, shows your short message). Does not change the active guide step.",
        input: {
          type: "object",
          properties: { file: { type: "string", description: "Path relative to the repo" }, symbol: { type: "string" }, line: { type: "integer" }, message: { type: "string" } },
          required: ["file"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const rt = await getRuntime().catch(() => undefined)
          const i = input as { file: string; symbol?: string; line?: number; message?: string }
          await emit?.("goto", { slug: rt?.slug ?? "", repo: rt ? expandHome(rt.repo) : ctx.location.directory, ...i })
          return { content: `Editor pointed at ${i.file}${i.symbol ? ` :: ${i.symbol}` : i.line ? `:${i.line}` : ""}.` }
        },
      })
    })

    return () => registration.dispose()
  },
})
