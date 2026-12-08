// Drive an OpenCode session headlessly (trial runs of /guide).
//   node scripts/drive.mjs new <dir> <agent> <title>      -> prints sessionID
//   node scripts/drive.mjs prompt <dir> <sid> <file>       -> sends file text as a user prompt, waits
//   node scripts/drive.mjs command <dir> <sid> <name> <file> -> runs /<name> with file text as arguments, waits
//   node scripts/drive.mjs wait <dir> <sid>                -> waits (exit 3 = permission pending)
//   node scripts/drive.mjs last <dir> <sid>                -> prints the last assistant message text
import { readFileSync } from "node:fs"
import { Service } from "@opencode/client/service"

const [cmd, dir, ...rest] = process.argv.slice(2)
const ep = await Service.discover()
if (!ep) throw new Error("no OpenCode service")
const headers = { "content-type": "application/json", ...Service.headers(ep) }
const loc = `location[directory]=${encodeURIComponent(dir)}`
const api = async (method, path, body) => {
  const r = await fetch(`${ep.url}${path}${path.includes("?") ? "&" : "?"}${loc}`, { method, headers, body: body ? JSON.stringify(body) : undefined })
  const t = await r.text()
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${t.slice(0, 500)}`)
  return t ? JSON.parse(t) : {}
}
const data = (j) => j.data ?? j
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function wait(sid, maxMin = 40) {
  const t0 = Date.now()
  await sleep(3000)
  while (Date.now() - t0 < maxMin * 60_000) {
    const perms = data(await api("GET", `/api/session/${sid}/permission`))
    const pending = (Array.isArray(perms) ? perms : perms.items ?? []).filter((p) => !p.reply && p.status !== "replied")
    if (pending.length) {
      console.log(JSON.stringify(pending, null, 2))
      process.exit(3)
    }
    const s = data(await api("GET", `/api/session/${sid}`))
    const busy = (s.time?.busy ?? 0) > (s.time?.idle ?? 0)
    if (!busy) {
      console.error(`idle after ${Math.round((Date.now() - t0) / 1000)} s, outcome=${s.outcome} tokens=${JSON.stringify(s.tokens)}`)
      return
    }
    await sleep(10_000)
  }
  console.error("timeout"); process.exit(4)
}

async function last(sid) {
  const msgs = data(await api("GET", `/api/session/${sid}/message`))
  const list = Array.isArray(msgs) ? msgs : msgs.items ?? []
  const a = list.find((m) => m.type === "assistant" && m.content?.some((p) => p.type === "text")) // newest first
  const parts = a?.content ?? []
  const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n")
  console.log(text || JSON.stringify(a ?? list.at(-1), null, 2).slice(0, 4000))
}

if (cmd === "new") {
  const [agent, title] = rest
  const s = data(await api("POST", "/api/session", { title, agent, location: { directory: dir } }))
  if (s.location?.directory && s.location.directory !== dir) throw new Error(`session landed in ${s.location.directory}`)
  console.log(s.id)
} else if (cmd === "prompt") {
  const [sid, file] = rest
  await api("POST", `/api/session/${sid}/prompt`, { text: readFileSync(file, "utf8") })
  await wait(sid); await last(sid)
} else if (cmd === "command") {
  const [sid, name, file] = rest
  await api("POST", `/api/session/${sid}/command`, { name, text: file ? readFileSync(file, "utf8") : "" })
  await wait(sid); await last(sid)
} else if (cmd === "wait") {
  await wait(rest[0]); await last(rest[0])
} else if (cmd === "last") {
  await last(rest[0])
} else throw new Error(`unknown ${cmd}`)
process.exit(0)
