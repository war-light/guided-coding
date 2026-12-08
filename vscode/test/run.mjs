// E2E: launches the installed VS Code with this extension on a temp copy of fixtures/demo-repo.
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runTests } from "@vscode/test-electron"

const root = resolve(import.meta.dirname, "../..")
const base = process.env.GUIDE_E2E_TMP ?? tmpdir()
const work = mkdtempSync(join(base, "guide-e2e-"))
const repo = join(work, "demo-repo")
cpSync(join(root, "fixtures/demo-repo"), repo, { recursive: true, filter: (p) => !p.includes("__pycache__") })
const guide = JSON.parse(readFileSync(join(root, "fixtures/demo.guide.json"), "utf8"))
guide.repo = repo
const guideFile = join(work, "demo.guide.json")
writeFileSync(guideFile, JSON.stringify(guide, null, 2))
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" })
git("init", "-q")
git("add", "-A")
git("-c", "user.name=e2e", "-c", "user.email=e2e@localhost", "commit", "-qm", "scaffold")

const resultFile = join(work, "result.json")
await runTests({
  vscodeExecutablePath: process.env.VSCODE_BIN ?? "/usr/share/code/code",
  extensionDevelopmentPath: resolve(import.meta.dirname, ".."),
  extensionTestsPath: resolve(import.meta.dirname, process.env.GUIDE_E2E_SUITE ?? "suite.cjs"),
  launchArgs: [repo, "--disable-extensions", "--skip-welcome", "--skip-release-notes", `--user-data-dir=${join(work, "user-data")}`, "--disable-workspace-trust"],
  extensionTestsEnv: { GUIDE_E2E_REPO: repo, GUIDE_E2E_GUIDE: guideFile, GUIDE_E2E_RESULT: resultFile },
})
  .then(() => console.log(`E2E PASSED (${work})`))
  .catch((e) => {
    console.error(`E2E FAILED (${work}): ${e}`)
    process.exitCode = 1
  })
try {
  console.log(readFileSync(resultFile, "utf8"))
} catch {}
