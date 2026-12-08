import { Rpc } from "@opencode/plugin/rpc"

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object" as const,
  properties,
  required,
  additionalProperties: false,
})
const any = { type: "object" as const } // nested shapes are typed in TS (guide.ts / state.ts / llm.ts)
const str = { type: "string" }
const nstr = { type: ["string", "null"] }
const bool = { type: "boolean" }

const context = obj(
  {
    file: str,
    content: str,
    cursorLine: { type: "integer" },
    diagnostics: str,
    others: { type: "array", items: obj({ file: str, content: str }, ["file", "content"]) },
    tests: obj(
      {
        ran: bool,
        passed: { type: "array", items: str },
        failed: { type: "array", items: obj({ id: str, message: str }, ["id", "message"]) },
      },
      ["ran", "passed", "failed"],
    ),
    testCode: { type: "array", items: obj({ file: str, name: str, code: str, start: { type: "integer" }, end: { type: "integer" } }, ["file", "name", "code"]) },
    nudge: str,
  },
  ["file", "content"],
)

const target = { slug: str, stepId: str } // both optional: default = active guide / active step

export const Guide = Rpc.define({
  id: "guide",
  methods: {
    state: {
      input: obj({ slug: str }),
      output: obj({ guide: { type: ["object", "null"] }, runtime: { type: ["object", "null"] } }, ["guide", "runtime"]),
    },
    start: {
      input: obj({ file: str, reset: bool, sessionID: str }, ["file"]),
      output: obj({ ok: bool, errors: { type: "array", items: str }, runtime: { type: ["object", "null"] } }, ["ok", "errors", "runtime"]),
    },
    check: {
      input: obj({ ...target, context }, ["context"]),
      output: obj({ passed: bool, testsGreen: { type: ["boolean", "null"] }, verdict: any, ms: { type: "number" } }, ["passed", "testsGreen", "verdict", "ms"]),
      errors: { no_guide: obj({}), failed: obj({ message: str }, ["message"]) },
    },
    hint: {
      input: obj({ ...target, context, question: str }, ["context"]),
      output: obj({ hint: any, ms: { type: "number" } }, ["hint", "ms"]),
      errors: { no_guide: obj({}), failed: obj({ message: str }, ["message"]) },
    },
    fixTest: {
      input: obj({ ...target, context, previous: str }, ["context"]),
      output: obj({ fix: any, ms: { type: "number" } }, ["fix", "ms"]),
      errors: { no_guide: obj({}), failed: obj({ message: str }, ["message"]) },
    },
    testFixed: {
      input: obj({ ...target, file: str, reason: str }, ["file", "reason"]),
      output: obj({ ok: bool }, ["ok"]),
      errors: { no_guide: obj({}), failed: obj({ message: str }, ["message"]) },
    },
    advance: {
      input: obj({ ...target, context, force: bool }, ["context"]),
      output: obj(
        { advanced: bool, verdict: { type: ["object", "null"] }, deferred: { type: "array", items: any }, next: nstr, phase: str, settled: nstr, detour: nstr },
        ["advanced", "verdict", "deferred", "next", "phase"],
      ),
      errors: { no_guide: obj({}), failed: obj({ message: str }, ["message"]) },
    },
    integrate: {
      input: obj({ slug: str, tests: any }, ["tests"]),
      output: obj({ phase: str, active: nstr, failed: { type: "array", items: str }, polishActive: nstr }, ["phase", "active", "failed", "polishActive"]),
      errors: { no_guide: obj({}), failed: obj({ message: str }, ["message"]) },
    },
    skip: {
      input: obj({ slug: str, itemId: str }),
      output: obj({ phase: str, active: nstr, polishActive: nstr }, ["phase", "active", "polishActive"]),
      errors: { no_guide: obj({}), failed: obj({ message: str }, ["message"]) },
    },
    finish: {
      input: obj({ slug: str, tests: any, review: bool, force: bool }, ["tests"]),
      output: obj(
        { ok: bool, leftovers: { type: "array", items: any }, failed: { type: "array", items: str }, open: { type: "array", items: str }, summary: str, review: bool },
        ["ok", "leftovers", "failed", "open", "summary", "review"],
      ),
      errors: { no_guide: obj({}), failed: obj({ message: str }, ["message"]) },
    },
    // The OpenCode agent writes the step (or one hint's change); `applied` is emitted when its run ends.
    apply: {
      input: obj({ ...target, scope: str, hint: any, places: { type: "array", items: any } }, ["scope"]),
      output: obj({ sessionID: str, model: str, created: bool }, ["sessionID", "model", "created"]),
      errors: { no_guide: obj({}), failed: obj({ message: str }, ["message"]) },
    },
    goto: {
      input: obj({ slug: str, stepId: str }, ["stepId"]),
      output: obj({ runtime: any }, ["runtime"]),
      errors: { no_guide: obj({}), failed: obj({ message: str }, ["message"]) },
    },
  },
  events: {
    // Editor should open step.anchor and show the step card.
    stepChanged: { schema: obj({ slug: str, repo: str, stepId: nstr, phase: str, index: { type: "integer" }, total: { type: "integer" }, step: { type: ["object", "null"] } }, ["slug", "repo", "stepId", "phase", "index", "total", "step"]) },
    // Result of check / hint / advance, for the card on the active step.
    feedback: { schema: obj({ slug: str, stepId: str, kind: str, result: any }, ["slug", "stepId", "kind", "result"]) },
    // "Look here": sent by the guide_goto tool; does not change the active step.
    goto: { schema: obj({ slug: str, repo: str, file: str, symbol: str, line: { type: "integer" }, message: str }, ["slug", "repo", "file"]) },
    // An Apply run ended (outcome: succeeded | failed | interrupted).
    applied: { schema: obj({ slug: str, stepId: str, scope: str, sessionID: str, model: str, outcome: nstr, reply: str }, ["slug", "stepId", "scope", "sessionID", "model", "outcome"]) },
    // Statuses, deferred items, usage changed (diagnostics, CodeLens, status bar).
    stateChanged: { schema: obj({ slug: str, runtime: any }, ["slug", "runtime"]) },
  },
})
