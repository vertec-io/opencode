export * as AntigravitySession from "./session.js"

import type {
  ContentBlock,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SessionUpdate,
} from "@agentclientprotocol/sdk"
import type { LanguageModelV3FunctionTool, LanguageModelV3Usage } from "@ai-sdk/provider"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { AntigravityUsage } from "../language-model/usage.js"
import { AntigravityNativeTools } from "../tools/native.js"
import { AntigravityPermission } from "../tools/permission.js"
import { AntigravityToolServer } from "../tools/server.js"
import { AntigravityACP } from "./acp.js"
import { AntigravityError } from "./errors.js"

// A step ends once no further MCP call arrives. agy runs the calls of one response one at a time, each after the result
// of the one before, so waiting longer would not join them.
const BOUNDARY_MS = 100
const CANCEL_TIMEOUT_MS = 10_000

export type Event =
  | { readonly type: "update"; readonly update: SessionUpdate }
  // One of agy's own tools, once it has run
  | { readonly type: "tool"; readonly call: AntigravityNativeTools.Call }
  | { readonly type: "mcp"; readonly id: string; readonly name: string; readonly input: unknown }
  // The step ends here, while agy's turn waits for OpenCode's tool results.
  | { readonly type: "boundary"; readonly usage?: LanguageModelV3Usage }
  | { readonly type: "done"; readonly response: PromptResponse; readonly usage?: LanguageModelV3Usage }

export type Permit = (call: AntigravityNativeTools.Call, signal: AbortSignal) => Promise<AntigravityPermission.Decision>

interface Turn {
  readonly events: Event[]
  readonly abort: AbortController
  readonly drained: PromiseWithResolvers<void>
  // Tool calls of this turn are refused instead of run.
  noTools: boolean
  wake?: () => void
  failure?: Error
  finished: boolean
}

export type Interface = Awaited<ReturnType<typeof start>>

export async function start(input: {
  readonly connection: AntigravityACP.Connection
  readonly cwd: string
  readonly system: string
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly resume?: string
  // Absent for side calls, where agy's own tools are always refused.
  readonly permit?: Permit
  // Stops agy while it is still starting
  readonly signal?: AbortSignal
}) {
  let turn: Turn | undefined
  const usage = AntigravityUsage.make()
  let ended = false
  let stopping: Promise<void> | undefined
  const waiting = new Map<string, PromiseWithResolvers<CallToolResult>>()
  const calls = new Map<string, AntigravityNativeTools.Call>()
  // agy's own tools of this turn that are not reported yet. They are reported once finished, because a step can end
  // while one runs, and a later step could not add its result to the call.
  const open = new Set<string>()
  // Set once agy used a tool of its own. It runs without OpenCode's harness agent, so it takes no more turns.
  let ignored: Error | undefined

  function push(event: Event) {
    if (!turn || turn.finished || turn.failure) return
    turn.events.push(event)
    turn.wake?.()
  }

  function sessionUpdate(notification: SessionNotification) {
    const update = notification.update
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")
      return push({ type: "update", update })
    const previous = calls.get(update.toolCallId)
    const call = AntigravityNativeTools.merge(previous, update, input.tools)
    calls.set(call.id, call)
    if (!previous) open.add(call.id)
    // Only during a turn: a loaded session replays calls from before OpenCode used the harness agent.
    if (turn && !turn.finished && update.sessionUpdate === "tool_call" && AntigravityNativeTools.isOwnTool(call))
      return abandon(turn, call.title)
    if (call.opencode) return void open.delete(call.id)
    if (AntigravityNativeTools.isDone(call)) report(call)
  }

  // agy shows no other sign of which agent it runs, so the call that gives it away has already started.
  function abandon(active: Turn, title: string) {
    if (ignored) return
    ignored = new Error(
      `Antigravity ignored OpenCode's harness agent and ran one of its own tools (${title}), so the turn was stopped. Update the Antigravity CLI (agy) and try again.`,
    )
    active.failure = ignored
    active.wake?.()
    void cancel().catch(() => {})
  }

  function report(call: AntigravityNativeTools.Call) {
    if (open.delete(call.id)) push({ type: "tool", call })
  }

  async function requestPermission(request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const active = turn
    // agy's own questions share this method, but their options are answers rather than approvals.
    if (!active || active.finished || active.failure || request.toolCall.toolCallId.startsWith("interaction_"))
      return { outcome: { outcome: "cancelled" } }
    const call = AntigravityNativeTools.merge(calls.get(request.toolCall.toolCallId), request.toolCall, input.tools)
    // OpenCode's tools check permission themselves when they run.
    if (AntigravityNativeTools.isTrusted(call.title, call.input, input.tools))
      return AntigravityPermission.response(request, "allow")
    if (!input.permit || active.noTools) return AntigravityPermission.response(request, "reject")
    const decision = await input.permit(call, active.abort.signal).catch((): AntigravityPermission.Decision => "reject")
    if (active.abort.signal.aborted) return { outcome: { outcome: "cancelled" } }
    // Cancel after agy has the answer.
    if (decision === "stop") setTimeout(() => void cancel().catch(() => {}), 0)
    return AntigravityPermission.response(request, decision)
  }

  function call(name: string, args: unknown): Promise<CallToolResult> {
    if (!turn || turn.finished || turn.abort.signal.aborted)
      return Promise.resolve({
        isError: true,
        content: [{ type: "text", text: "OpenCode is not running a turn, so this tool call was not run." }],
      })
    if (turn.noTools)
      return Promise.resolve({
        isError: true,
        content: [
          {
            type: "text",
            text: "OpenCode has disabled tools for this turn, so this call was not run. Reply with text only.",
          },
        ],
      })
    const id = `antigravity_${crypto.randomUUID()}`
    const result = Promise.withResolvers<CallToolResult>()
    waiting.set(id, result)
    push({ type: "mcp", id, name, input: args })
    return result.promise
  }

  input.signal?.throwIfAborted()
  const server = input.tools.length > 0 ? await AntigravityToolServer.start(input.tools, call) : undefined
  const opened = await (async () => {
    const agy = await AntigravityACP.connect({
      connection: input.connection,
      cwd: input.cwd,
      client: { sessionUpdate, requestPermission },
      signal: input.signal,
    })
    try {
      const state = await AntigravityACP.open(agy, {
        cwd: input.cwd,
        authMethod: input.connection.authMethod,
        mcpServers: server ? [server.config] : [],
        system: input.system,
        resume: input.resume,
      })
      await AntigravityACP.askForPermission(agy, state)
      input.signal?.throwIfAborted()
      return { agy, state }
    } catch (error) {
      await agy.kill()
      throw AntigravityError.from(error)
    }
  })().catch(async (error: unknown) => {
    await server?.close()
    throw error
  })
  const agy = opened.agy
  const state = opened.state
  // The level agy chose itself, kept while a variant overrides it
  let level: { readonly model: string; readonly initial: string } | undefined
  void agy.exited.then(() => {
    ended = true
  })

  function begin(prompt: ContentBlock[], options: { readonly noTools?: boolean } = {}) {
    if (ignored) throw ignored
    if (ended || stopping) throw new Error("The Antigravity session has stopped")
    if (turn && !turn.finished) throw new Error("Antigravity is still finishing the previous turn")
    const active: Turn = {
      events: [],
      abort: new AbortController(),
      drained: Promise.withResolvers<void>(),
      finished: false,
      noTools: options.noTools ?? false,
    }
    turn = active
    open.clear()
    usage.begin()
    const settle = () => {
      active.finished = true
      active.drained.resolve()
      active.wake?.()
    }
    // Updates sent before the response can still be waiting to be dispatched, hence the timer above `done`.
    agy.alive(agy.agent.prompt({ sessionId: state.sessionID, prompt })).then(
      (response) =>
        setTimeout(() => {
          // A tool still running when the turn ends gets what it has reported so far.
          for (const id of open) report(calls.get(id)!)
          push({ type: "done", response })
          settle()
        }, 0),
      (error: unknown) => {
        active.failure ??= AntigravityError.from(error)
        settle()
      },
    )
  }

  // Resolves false when nothing arrived within `ms`.
  function wait(active: Turn, ms?: number) {
    return new Promise<boolean>((resolve) => {
      const timer = ms === undefined ? undefined : setTimeout(() => resolve(false), ms)
      active.wake = () => {
        clearTimeout(timer)
        resolve(true)
      }
    })
  }

  // Reads until agy needs OpenCode to run tools, returning their call ids, or until its turn ends.
  async function readStep(emit: (event: Event) => void): Promise<string[]> {
    const active = turn
    if (!active) throw new Error("No Antigravity turn to read")
    const called: string[] = []
    while (true) {
      const event = active.events.shift()
      if (event) {
        const observed = usage.observe(event)
        emit(event.type === "done" ? { ...event, usage: observed } : event)
        if (event.type === "mcp") called.push(event.id)
        if (event.type === "done") return []
        continue
      }
      if (active.failure) throw active.failure
      if (active.finished) return []
      if (called.length === 0) {
        await wait(active)
        continue
      }
      if (await wait(active, BOUNDARY_MS)) continue
      emit({ type: "boundary", usage: usage.observe({ type: "boundary" }) })
      return called
    }
  }

  function resolve(id: string, result: CallToolResult) {
    waiting.get(id)?.resolve(result)
    waiting.delete(id)
  }

  async function cancel() {
    const active = turn
    if (!active || active.finished || ended) return
    active.abort.abort()
    await agy.agent.cancel({ sessionId: state.sessionID })
    // Only after the cancel, so a result cannot start another model call.
    for (const id of waiting.keys()) {
      resolve(id, { isError: true, content: [{ type: "text", text: "Cancelled by user." }] })
    }
    await AntigravityACP.within(active.drained.promise, CANCEL_TIMEOUT_MS, "Antigravity did not cancel").catch(() =>
      stop(),
    )
  }

  async function shutdown() {
    turn?.abort.abort()
    await agy.kill()
    waiting.clear()
    await server?.close()
  }

  function stop() {
    if (!stopping) stopping = shutdown()
    return stopping
  }

  input.signal?.addEventListener("abort", () => void stop(), { once: true })

  return {
    id: state.sessionID,
    resumed: state.resumed,
    // Without the extension, the caller puts the system prompt in the first message.
    appendsSystemPrompt: AntigravityACP.appendsSystemPrompt(agy.init),
    capabilities: agy.init.agentCapabilities?.promptCapabilities ?? {},
    get ended() {
      return ended
    },
    get running() {
      return !!turn && !turn.finished
    },
    async configure(model: string, effort: string | undefined) {
      // Back to agy's own level before the variant goes away or another model is selected.
      if (level && (level.model !== model || effort === undefined)) {
        await AntigravityACP.setEffort(agy, state, level.initial)
        level = undefined
      }
      await AntigravityACP.setModel(agy, state, model)
      if (effort === undefined) return
      const initial = level?.initial ?? AntigravityACP.select(state, "thought_level")?.current
      if (typeof initial === "string") level = { model, initial }
      await AntigravityACP.setEffort(agy, state, effort)
    },
    begin,
    // For a turn already running, whose waiting calls are about to get their results
    disableTools() {
      if (turn) turn.noTools = true
    },
    readStep,
    resolve,
    cancel,
    stop,
  }
}
