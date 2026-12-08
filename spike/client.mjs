// Phase 0 spike #2: what the VS Code extension will do.
// Discover the shared service, call the plugin RPC, receive its event.
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"

const directory = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const endpoint = await Service.discover()
if (!endpoint) throw new Error("no OpenCode service running")

const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
const { Guide } = await import("../plugin/rpc.ts")
const guide = client.rpc(Guide)
const opts = { location: { directory } }

console.log("ping:", await guide.ping({}, opts))

let got
const unsubscribe = guide.events.on("feedback", (e) => {
  got = e
  console.log("event feedback:", e.location.directory, JSON.stringify(e.data.text).slice(0, 80))
})

const r = await guide.check({ prompt: "Reply with exactly: coach-ok" }, opts)
console.log("check:", r)
await new Promise((res) => setTimeout(res, 500))
unsubscribe()
console.log(got ? "EVENT OK" : "NO EVENT")
process.exit(0)
