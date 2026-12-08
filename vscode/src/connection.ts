// Connection to the OpenCode service and the plugin's "guide" RPC.
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Guide as GuideRpc } from "../../plugin/rpc"
import type { Guide } from "../../plugin/guide"
import type { CheckVerdict, EditorContext, HintVerdict } from "../../plugin/llm"
import type { Deferred, Runtime } from "../../plugin/state"

export type { CheckVerdict, Deferred, EditorContext, Guide, HintVerdict, Runtime }

export interface CheckResult { passed: boolean; testsGreen: boolean | null; verdict: CheckVerdict; ms: number }
export interface AdvanceResult { advanced: boolean; verdict: CheckVerdict | null; deferred: Deferred[]; next: string | null; phase: string; settled: string | null; detour: string | null }

export interface StepChanged { slug: string; repo: string; stepId: string | null; phase: string; index: number; total: number }
export interface Feedback { slug: string; stepId: string; kind: "check" | "hint" | "advance"; result: Record<string, unknown> }
export interface GotoEvent { slug: string; repo: string; file: string; symbol?: string; line?: number; message?: string }
export interface StateChanged { slug: string; runtime: Runtime }
export interface Applied { slug: string; stepId: string; scope: "step" | "hint"; sessionID: string; model: string; outcome: string | null; reply?: string }

type Envelope<T> = { location: { directory: string }; data: T }
type Rpc = ReturnType<ReturnType<typeof OpenCode.make>["rpc"]>

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export class Connection {
  private rpc?: Rpc
  private disposed = false
  private readonly aborts: AbortController[] = []

  constructor(
    private readonly serverUrl: string,
    private readonly log: (msg: string) => void,
  ) {}

  async connect(): Promise<void> {
    if (this.serverUrl) {
      this.rpc = OpenCode.make({ baseUrl: this.serverUrl }).rpc(GuideRpc) as Rpc
      return
    }
    const ep = await Service.discover()
    if (!ep) throw new Error("OpenCode service not running (start opencode once, or set guide.serverUrl)")
    this.rpc = OpenCode.make({ baseUrl: ep.url, headers: Service.headers(ep) }).rpc(GuideRpc) as Rpc
    this.log(`connected to ${ep.url}`)
  }

  /** Calls a guide.* method at a location. Retries once on transport errors (stale keep-alive sockets). */
  async call<T>(method: string, input: Record<string, unknown>, directory: string, timeoutMs = 180_000): Promise<T> {
    if (!this.rpc) await this.connect()
    const run = () => {
      const fn = (this.rpc as unknown as Record<string, (i: unknown, o: unknown) => Promise<T>>)[method]
      return fn(input, { location: { directory }, signal: AbortSignal.timeout(timeoutMs) })
    }
    try {
      return await run()
    } catch (e) {
      if ((e as { reason?: string })?.reason !== "Transport") throw e
      this.log(`transport error on ${method}; reconnecting and retrying once`)
      await this.connect()
      return run()
    }
  }

  /** Subscribes to a plugin event across all locations; resubscribes with backoff and calls onResync after each reconnect. */
  listen<T>(name: string, handler: (e: Envelope<T>) => void, onResync: () => void): void {
    const pump = async () => {
      let backoff = 1000
      let first = true
      while (!this.disposed) {
        const ac = new AbortController()
        this.aborts.push(ac)
        try {
          if (!this.rpc) await this.connect()
          const events = (this.rpc as unknown as { events: { subscribe: (n: string, o?: unknown) => AsyncIterable<Envelope<T>> } }).events
          if (!first) onResync()
          first = false
          for await (const e of events.subscribe(name, { signal: ac.signal })) {
            backoff = 1000
            try {
              handler(e)
            } catch (err) {
              this.log(`handler ${name} failed: ${(err as Error).message}`)
            }
          }
        } catch (err) {
          if (this.disposed) return
          this.log(`event stream ${name} ended: ${(err as Error).message ?? err}`)
          this.rpc = undefined
        }
        await sleep(backoff)
        backoff = Math.min(backoff * 2, 30_000)
      }
    }
    void pump()
  }

  dispose(): void {
    this.disposed = true
    for (const a of this.aborts) a.abort()
  }
}
