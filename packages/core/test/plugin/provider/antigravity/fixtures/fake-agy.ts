#!/usr/bin/env bun
/**
 * Fake `agy acp` for tests: `bun fake-agy.ts acp [flags]`.
 *
 * FAKE_AGY_SCRIPT names a JSON `Scenario` file; omitted fields keep the defaults below.
 * FAKE_AGY_LOG names a JSONL file that receives `{argv, pid}` once per process, `{method, params}` per received
 * request or notification, `{sent: "session/update", params}` per sent update, and `{event, ...}` for the results
 * of permission requests, MCP tool calls and file reads, and `{event: "session"}` for each new session. session/load replays history from this log, so it survives
 * a process restart. Turns are counted per process.
 */
import { AgentSideConnection, ndJsonStream, RequestError } from "@agentclientprotocol/sdk"
import type {
  McpServer,
  PlanEntry,
  PromptResponse,
  SessionConfigOption,
  SessionUpdate,
  StopReason,
  ToolKind,
} from "@agentclientprotocol/sdk"
import { appendFileSync, existsSync, readFileSync } from "fs"

export type Event =
  | { type: "text"; text: string }
  | { type: "thought"; text: string }
  | {
      type: "native_tool"
      id: string
      title: string
      kind: ToolKind
      rawInput?: Record<string, unknown>
      output?: string
      status?: "completed" | "failed"
      permission?: boolean
      /** false leaves the tool running until a `finish_tool` event. */
      finish?: boolean
    }
  | { type: "finish_tool"; id: string; output?: string; status?: "completed" | "failed" }
  | { type: "mcp_tool"; server?: string; name: string; arguments?: Record<string, unknown> }
  | { type: "read_file"; path: string }
  | { type: "wait_for_cancel" }
  | { type: "sleep"; ms: number }
  | { type: "plan"; entries: PlanEntry[] }
  | { type: "usage"; used: number; size: number }

export type Scenario = {
  auth?: "ok" | "required" | "harness_unreachable"
  /** A model's `contextWindow` is sent in a usage_update, as agy does, when it is selected and differs from before. */
  models?: { id: string; name: string; thoughtLevels?: string[]; contextWindow?: number }[]
  defaultModel?: string
  /** The version agy reports */
  version?: string
  /** How long after its response a usage_update with a context window is sent */
  usageDelayMs?: number
  /** true holds the new session's context window back until the first model switch. */
  lateFirstUsage?: boolean
  /** true sends the unstable `models` field as well as the model config option; "only" sends it instead. */
  useModelsField?: boolean | "only"
  /** false omits the session/resume capability, leaving session/load. */
  resume?: boolean
  turns?: {
    events?: Event[]
    stopReason?: StopReason
    /** The token counts of the prompt response, which agy sums over the turn's model calls. */
    usage?: PromptResponse["usage"]
    error?: { code: number; message: string; data?: unknown }
  }[]
}

type Session = {
  cwd: string
  mcpServers: McpServer[]
  model: string
  mode: string
  thoughtLevel: string
  history: SessionUpdate[]
  prompt?: AbortController
}

const modes = [
  { value: "default", name: "Default" },
  { value: "auto_edit", name: "Auto edit" },
  { value: "yolo", name: "YOLO" },
]

function log(entry: Record<string, unknown>) {
  if (process.env.FAKE_AGY_LOG) appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(entry) + "\n")
}

async function main() {
  if (process.argv[2] !== "acp") {
    process.stderr.write("fake-agy only implements `acp`\n")
    process.exit(2)
  }
  log({ argv: process.argv.slice(2), pid: process.pid })

  const scenario: Scenario = process.env.FAKE_AGY_SCRIPT ? await Bun.file(process.env.FAKE_AGY_SCRIPT).json() : {}
  const models = scenario.models ?? [
    { id: "gemini-3-pro", name: "Gemini 3 Pro", thoughtLevels: ["low", "high"] },
    { id: "gemini-3-flash", name: "Gemini 3 Flash", thoughtLevels: ["low", "medium", "high"] },
  ]
  const turns = scenario.turns ?? [{ events: [{ type: "text" as const, text: "Hello from fake agy" }] }]
  const sessions = new Map<string, Session>()
  let prompts = 0
  let mcpCalls = 0
  let held: (() => Promise<void>) | undefined

  const stream = ndJsonStream(
    new WritableStream<Uint8Array>({
      write: (chunk) =>
        new Promise<void>((resolve, reject) => {
          process.stdout.write(chunk, (error) => (error ? reject(error) : resolve()))
        }),
    }),
    Bun.stdin.stream(),
  )

  const connection = new AgentSideConnection(
    (client) => {
      async function send(sessionId: string, update: SessionUpdate, replay?: boolean) {
        const params = { sessionId, update }
        log({ sent: "session/update", params, ...(replay ? { replay } : {}) })
        await client.sessionUpdate(params)
      }

      function requireSession(sessionId: string) {
        const session = sessions.get(sessionId)
        if (!session) throw RequestError.invalidParams(undefined, `Unknown session: ${sessionId}`)
        return session
      }

      function requireAuth() {
        if (scenario.auth === "required") throw RequestError.authRequired()
        if (scenario.auth === "harness_unreachable")
          throw new RequestError(-32603, "Internal error", {
            details: "Failed to connect to the local harness at 127.0.0.1: connection refused",
          })
      }

      // After the response, as agy does.
      function reportWindow(sessionId: string, session: Session, previous?: number) {
        const size = models.find((item) => item.id === session.model)?.contextWindow
        if (size === undefined || size === previous) return
        const report = () => send(sessionId, { sessionUpdate: "usage_update", used: 0, size })
        if (scenario.lateFirstUsage && previous === undefined) return void (held = report)
        setTimeout(() => void report(), scenario.usageDelayMs ?? 5)
      }

      function openSession(sessionId: string, params: { cwd: string; mcpServers?: McpServer[] }) {
        const model = scenario.defaultModel ?? models[0]!.id
        const session: Session = sessions.get(sessionId) ?? {
          cwd: params.cwd,
          mcpServers: [],
          model,
          mode: "default",
          thoughtLevel: "high",
          history: [],
        }
        session.cwd = params.cwd
        session.mcpServers = params.mcpServers ?? []
        setModel(session, session.model)
        sessions.set(sessionId, session)
        return session
      }

      function setModel(session: Session, id: string) {
        const model = models.find((item) => item.id === id)
        if (!model) throw RequestError.invalidParams(undefined, `Unknown model: ${id}`)
        session.model = id
        const levels = model.thoughtLevels ?? []
        if (levels.includes(session.thoughtLevel)) return
        session.thoughtLevel = levels.includes("high") ? "high" : (levels[0] ?? "high")
      }

      function configOptions(session: Session): SessionConfigOption[] {
        const levels = models.find((item) => item.id === session.model)?.thoughtLevels ?? []
        return [
          ...(scenario.useModelsField === "only"
            ? []
            : [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select" as const,
                  currentValue: session.model,
                  options: models.map((model) => ({ value: model.id, name: model.name })),
                },
              ]),
          { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: session.mode, options: modes },
          ...(levels.length === 0
            ? []
            : [
                {
                  id: "thought_level",
                  name: "Thinking Level",
                  category: "thought_level",
                  type: "select" as const,
                  currentValue: session.thoughtLevel,
                  options: levels.map((level) => ({ value: level, name: level[0]!.toUpperCase() + level.slice(1) })),
                },
              ]),
        ]
      }

      function sessionState(session: Session) {
        return {
          configOptions: configOptions(session),
          ...(scenario.useModelsField
            ? {
                models: {
                  currentModelId: session.model,
                  availableModels: models.map((model) => ({ modelId: model.id, name: model.name })),
                },
              }
            : {}),
        }
      }

      function history(sessionId: string, session: Session) {
        const file = process.env.FAKE_AGY_LOG
        if (!file || !existsSync(file)) return session.history
        return readFileSync(file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter((entry) => entry.params?.sessionId === sessionId && !entry.replay)
          .flatMap((entry): SessionUpdate[] => {
            if (entry.method === "session/prompt") return userChunks(entry.params.prompt)
            if (entry.params.update?.sessionUpdate === "agent_message_chunk") return [entry.params.update]
            return []
          })
      }

      function userChunks(prompt: Extract<SessionUpdate, { sessionUpdate: "user_message_chunk" }>["content"][]) {
        return prompt.map((content) => ({ sessionUpdate: "user_message_chunk" as const, content }))
      }

      async function nativeTool(sessionId: string, event: Extract<Event, { type: "native_tool" }>) {
        const call = {
          toolCallId: event.id,
          title: event.title,
          kind: event.kind,
          status: "pending" as const,
          rawInput: event.rawInput ?? {},
        }
        await send(sessionId, { sessionUpdate: "tool_call", ...call })
        // Like agy, never ask when started with --dangerously-skip-permissions.
        const outcome =
          event.permission && !process.argv.includes("--dangerously-skip-permissions")
            ? (
                await client.requestPermission({
                  sessionId,
                  toolCall: call,
                  options: [
                    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                    { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
                    { optionId: "reject_once", name: "Reject", kind: "reject_once" },
                  ],
                })
              ).outcome
            : undefined
        if (outcome) log({ event: "permission", id: event.id, outcome })
        const rejected = outcome && !(outcome.outcome === "selected" && outcome.optionId.startsWith("allow_"))
        if (event.finish === false) return
        await finishTool(
          sessionId,
          event.id,
          rejected ? "Permission denied" : (event.output ?? ""),
          rejected ? "failed" : (event.status ?? "completed"),
        )
      }

      function finishTool(sessionId: string, toolCallId: string, output: string, status: "completed" | "failed") {
        return send(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status,
          content: [{ type: "content", content: { type: "text", text: output } }],
          rawOutput: output,
        })
      }

      async function mcpTool(sessionId: string, event: Extract<Event, { type: "mcp_tool" }>, signal: AbortSignal) {
        const toolCallId = `mcp-${++mcpCalls}`
        const server = event.server ?? requireSession(sessionId).mcpServers[0]?.name
        await send(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId,
          title: `Run mcp_${server}_${event.name}`,
          kind: "other",
          status: "pending",
          rawInput: event.arguments ?? {},
        })
        const result = await callMcp(requireSession(sessionId).mcpServers, event, signal).catch((error) => ({
          isError: true,
          content: [{ type: "text" as const, text: String(error) }],
        }))
        const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        log({ event: "mcp_tool", server: event.server, name: event.name, result })
        await send(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: result.isError ? "failed" : "completed",
          content: [{ type: "content", content: { type: "text", text } }],
          rawOutput: text,
        })
      }

      async function callMcp(servers: McpServer[], event: Extract<Event, { type: "mcp_tool" }>, signal: AbortSignal) {
        const server = event.server ? servers.find((item) => item.name === event.server) : servers[0]
        if (!server || !("type" in server) || server.type !== "http")
          throw new Error(`No HTTP MCP server${event.server ? ` named ${event.server}` : ""} in this session`)
        // Imported here because it is slow to load, and most fake processes never call a tool.
        const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client")
        const mcp = new Client({ name: "fake-agy", version: "1.0.0" })
        await mcp.connect(
          new StreamableHTTPClientTransport(new URL(server.url), {
            requestInit: { headers: Object.fromEntries(server.headers.map((header) => [header.name, header.value])) },
          }),
        )
        return mcp
          .callTool({ name: event.name, arguments: event.arguments ?? {} }, { signal })
          .finally(() => mcp.close())
      }

      async function play(sessionId: string, event: Event, signal: AbortSignal) {
        if (event.type === "text" || event.type === "thought") {
          const update: SessionUpdate = {
            sessionUpdate: event.type === "text" ? "agent_message_chunk" : "agent_thought_chunk",
            content: { type: "text", text: event.text },
          }
          if (event.type === "text") requireSession(sessionId).history.push(update)
          return send(sessionId, update)
        }
        if (event.type === "native_tool") return nativeTool(sessionId, event)
        if (event.type === "mcp_tool") return mcpTool(sessionId, event, signal)
        if (event.type === "finish_tool")
          return finishTool(sessionId, event.id, event.output ?? "", event.status ?? "completed")
        if (event.type === "read_file")
          return client.readTextFile({ sessionId, path: event.path }).then(
            (response) => log({ event: "read_file", path: event.path, content: response.content }),
            (error) => log({ event: "read_file", path: event.path, error }),
          )
        if (event.type === "wait_for_cancel") return aborted(signal)
        if (event.type === "sleep") return Promise.race([Bun.sleep(event.ms), aborted(signal)])
        if (event.type === "plan") return send(sessionId, { sessionUpdate: "plan", entries: event.entries })
        return send(sessionId, { sessionUpdate: "usage_update", used: event.used, size: event.size })
      }

      return {
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: true, embeddedContext: true },
            sessionCapabilities: {
              ...(scenario.resume === false ? {} : { resume: {} }),
              close: {},
              load: {},
              list: {},
              additionalDirectories: {},
              fork: {},
            },
            mcpCapabilities: { http: true },
            _meta: { antigravity: { tier: "free", systemPrompt: { append: true }, autoReview: true } },
          },
          agentInfo: { name: "Antigravity ACP Server", version: scenario.version ?? "1.5.28" },
          authMethods: [
            { id: "oauth-personal", name: "Log in with Google" },
            { id: "oauth-business", name: "Log in with Google Cloud" },
            { id: "gemini-api-key", name: "Use Gemini API key" },
            { id: "agent-platform", name: "Agent Platform" },
          ],
        }),
        authenticate: () => ({}),
        newSession: (params) => {
          requireAuth()
          const sessionId = `fake-session-${crypto.randomUUID()}`
          log({ event: "session", sessionId, cwd: params.cwd })
          const session = openSession(sessionId, params)
          reportWindow(sessionId, session)
          return { sessionId, ...sessionState(session) }
        },
        loadSession: async (params) => {
          requireAuth()
          const session = openSession(params.sessionId, params)
          for (const update of history(params.sessionId, session)) await send(params.sessionId, update, true)
          return sessionState(session)
        },
        listSessions: () => {
          requireAuth()
          return { sessions: [] }
        },
        resumeSession: (params) => {
          requireAuth()
          return sessionState(openSession(params.sessionId, params))
        },
        setSessionConfigOption: async (params) => {
          if (params.configId === "model") {
            await held?.()
            held = undefined
          }
          const session = requireSession(params.sessionId)
          const option = configOptions(session).find((item) => item.id === params.configId)
          if (params.configId === "model") {
            const previous = models.find((item) => item.id === session.model)?.contextWindow
            setModel(session, String(params.value))
            reportWindow(params.sessionId, session, previous)
          }
          if (params.configId !== "model") {
            if (
              option?.type !== "select" ||
              !option.options.some((item) => "value" in item && item.value === params.value)
            )
              throw RequestError.invalidParams(undefined, `Invalid ${params.configId}: ${params.value}`)
            if (params.configId === "mode") session.mode = String(params.value)
            if (params.configId === "thought_level") session.thoughtLevel = String(params.value)
          }
          return { configOptions: configOptions(session) }
        },
        extMethod: async (method, params) => {
          if (method !== "session/set_model") throw RequestError.methodNotFound(method)
          setModel(requireSession(String(params.sessionId)), String(params.modelId))
          return {}
        },
        prompt: async (params) => {
          const session = requireSession(params.sessionId)
          const controller = new AbortController()
          session.prompt = controller
          session.history.push(...userChunks(params.prompt))
          const turn = turns[Math.min(prompts++, turns.length - 1)]
          for (const event of turn?.events ?? []) {
            if (controller.signal.aborted) break
            await play(params.sessionId, event, controller.signal)
          }
          if (controller.signal.aborted) return { stopReason: "cancelled" }
          if (turn?.error) throw new RequestError(turn.error.code, turn.error.message, turn.error.data)
          return { stopReason: turn?.stopReason ?? "end_turn", ...(turn?.usage ? { usage: turn.usage } : {}) }
        },
        cancel: (params) => sessions.get(params.sessionId)?.prompt?.abort(),
        closeSession: (params) => {
          sessions.get(params.sessionId)?.prompt?.abort()
          sessions.delete(params.sessionId)
          return {}
        },
      }
    },
    {
      writable: stream.writable,
      // Log from the wire so params are recorded before the SDK's schema parsing drops unknown fields.
      readable: stream.readable.pipeThrough(
        new TransformStream({
          transform(message, controller) {
            if ("method" in message) log({ method: message.method, params: message.params })
            controller.enqueue(message)
          },
        }),
      ),
    },
  )

  await connection.closed
  process.exit(0)
}

function aborted(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    signal.addEventListener("abort", () => resolve(), { once: true })
  })
}

if (import.meta.main) await main()
