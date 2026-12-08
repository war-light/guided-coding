// "Apply": the OpenCode agent writes a step (or one hint's change) instead of the developer.
import type { Guide, Step } from "./guide.ts"
import type { HintVerdict } from "./llm.ts"

export type ApplyScope = "step" | "hint"

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

/** "claude-agent/opus#high" -> { providerID: "claude-agent", id: "opus", variant: "high" } */
export function parseModel(ref: string): ModelRef {
  const [path, variant] = ref.split("#")
  const slash = path.indexOf("/")
  return { providerID: path.slice(0, slash), id: path.slice(slash + 1), ...(variant ? { variant } : {}) }
}

export const modelName = (m?: Partial<ModelRef> | null) => (m?.providerID && m.id ? `${m.providerID}/${m.id}${m.variant ? `#${m.variant}` : ""}` : "the model selected in OpenCode")

const testCommand = (guide: Guide, ids: string[]) =>
  guide.test_cmd && ids.length ? guide.test_cmd.replace("{targets}", ids.join(" ")) : undefined

/** The whole step: its TODO(human) blocks, nothing else. */
export function applyStepPrompt(guide: Guide, step: Step): string {
  const i = guide.steps.findIndex((s) => s.id === step.id)
  const where = step.anchor.symbol ? `${step.anchor.file} :: ${step.anchor.symbol}` : step.anchor.file
  const todos = step.todos.map((t) => `${t.n}. ${t.text}\n   How: ${t.how}\n   Why: ${t.why}`).join("\n")
  const checks = step.mvp.checks.map((c) => `- ${c}`).join("\n")
  const decisions = (guide.decisions ?? []).map((d) => `- ${d.text}`).join("\n")
  const later = guide.steps
    .slice(i + 1)
    .map((s) => s.title)
    .join("; ")
  const cmd = testCommand(guide, step.mvp.tests)
  return `[guided-coding] Apply step ${i + 1}/${guide.steps.length} of "${guide.slug}" for me: ${step.title}.

Write the code for this step's TODO(human) blocks, which start at ${where}:
${todos}
${checks ? `\nIt must also:\n${checks}\n` : ""}${decisions ? `\nDesign decisions to follow:\n${decisions}\n` : ""}
Rules:
- Replace each of this step's TODO(human) blocks (the comment lines) with the code, and remove the step's
  \`raise NotImplementedError\`. Follow the repo's conventions.
- Only this step. Leave other steps' TODO(human) blocks${later ? ` (${later})` : ""}, the tests and the polish items alone.
${cmd ? `- Then run the step's MVP tests and fix the code until they pass: \`${cmd}\`\n` : ""}- Do not commit. When done, reply in at most 3 lines: what you changed${cmd ? " and the test result" : ""}.`
}

/** One hint's change only. */
export function applyHintPrompt(guide: Guide, step: Step, hint: Pick<HintVerdict, "problem" | "do" | "code">, places: { file: string; line: number }[]): string {
  const where = places.map((p) => `${p.file}:${p.line}`).join(", ")
  return `[guided-coding] Apply this one change for me (step "${step.title}" of "${guide.slug}"):
${hint.problem ? `What's wrong: ${hint.problem}\n` : ""}Do this: ${hint.do}
${hint.code ? `Code to adapt:\n\`\`\`\n${hint.code}\n\`\`\`\n` : ""}${where ? `Where: ${where}\n` : ""}
Rules:
- Make only this change, the smallest edit that does it. Nothing else in the step, no other TODOs, no tests.
- If this change finishes a TODO(human) block, delete that block's comment lines. Remove a
  \`raise NotImplementedError\` only when the change above says so.
- Do not run tests and do not commit. Reply in one line: what you changed.`
}
