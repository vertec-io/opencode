export * as AntigravityACP from "./acp.js"

import type {
  Client,
  InitializeResponse,
  McpServer,
  SessionConfigOption,
  SessionModeState,
} from "@agentclientprotocol/sdk"
import { AntigravityHarness } from "../tools/harness.js"
import { AntigravityError } from "./errors.js"
import { AntigravityIO } from "./io.js"

const START_TIMEOUT_MS = 60_000
// With a saved sign-in `authenticate` returns at once. Without one it waits for a browser that never opens.
const AUTHENTICATE_TIMEOUT_MS = 15_000
const EXIT_WAIT_MS = 1_000
// The oldest agy verified to run the harness agent
const MINIMUM_VERSION = "1.5.28"

const outdated = (found: string, cause?: unknown) =>
  new Error(
    `OpenCode needs Antigravity CLI (agy) ${MINIMUM_VERSION} or newer, but ${found}. Update agy, then try again.`,
    { cause },
  )

export interface Connection {
  readonly command: readonly string[]
  readonly env: Record<string, string | undefined>
  readonly authMethod: string
}

export interface Settings {
  readonly binary?: string
  readonly apiKey?: string
  readonly authMethod?: string
}

export function settings(value: Readonly<Record<string, unknown>> | undefined): Settings {
  return {
    binary: typeof value?.binary === "string" ? value.binary : undefined,
    apiKey: typeof value?.apiKey === "string" ? value.apiKey : undefined,
    authMethod: typeof value?.authMethod === "string" ? value.authMethod : undefined,
  }
}

// Undefined when Antigravity is not installed.
export function connection(io: AntigravityIO.Interface, value: Settings): Connection | undefined {
  const command = io.command(value.binary)
  if (!command) return
  return {
    command,
    env: {
      ...io.env(),
      ...(value.apiKey ? { GEMINI_API_KEY: value.apiKey } : {}),
      // agy opens a browser to sign in. Background processes must never do that; `agy login` is the user's step.
      BROWSER: "true",
    },
    authMethod: value.authMethod ?? (value.apiKey ? "gemini-api-key" : "oauth-personal"),
  }
}

export async function within<A>(promise: Promise<A>, ms: number, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

export type Process = Awaited<ReturnType<typeof connect>>

export async function connect(input: {
  readonly connection: Connection
  readonly cwd: string
  readonly client: Client
  readonly signal?: AbortSignal
}) {
  // Loaded on first use, so opencode starts without loading the ACP SDK.
  const { ClientSideConnection, ndJsonStream } = await import("@agentclientprotocol/sdk")
  const agy = await AntigravityIO.start({
    command: input.connection.command,
    args: ["acp", ...(await AntigravityHarness.args())],
    cwd: input.cwd,
    env: input.connection.env,
  })
  // Killing the process fails every request still waiting for it.
  input.signal?.addEventListener("abort", () => void agy.kill(), { once: true })
  if (input.signal?.aborted) {
    await agy.kill()
    input.signal.throwIfAborted()
  }
  const agent = new ClientSideConnection(() => input.client, ndJsonStream(agy.stdin, agy.stdout))
  const exited = agy.exited.then((status) => {
    const detail = agy.stderr().trim()
    return new Error(`Antigravity CLI stopped (${status})${detail ? `: ${detail}` : ""}`)
  })
  // Requests to a process that is gone never get an answer.
  const alive = <A>(request: Promise<A>) =>
    Promise.race([
      // The broken pipe can fail the request before the exit is seen, and its error says nothing about why.
      request.catch(async (error: unknown) => {
        if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "number")
          throw error
        throw await within(exited, EXIT_WAIT_MS, "").catch(() => error)
      }),
      exited.then((error) => {
        throw error
      }),
    ])
  const init: InitializeResponse = await within(
    alive(
      agent.initialize({
        protocolVersion: 1,
        clientInfo: { name: "opencode", title: "OpenCode", version: "1" },
        // agy reads and writes files itself, and asks permission through session/request_permission.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }),
    ),
    START_TIMEOUT_MS,
    "Antigravity CLI did not start within 60 seconds",
  ).catch(async (error: unknown) => {
    await agy.kill()
    // An agy too old to know the harness agent's flags stops before it can name its version.
    if (/flag provided but not defined|unknown (?:flag|argument|option)/i.test(agy.stderr()))
      throw outdated("this one does not accept the flags OpenCode starts it with", error)
    throw AntigravityError.from(error)
  })
  const version = init.agentInfo?.version
  if (version && version.localeCompare(MINIMUM_VERSION, undefined, { numeric: true }) < 0) {
    await agy.kill()
    throw outdated(`version ${version} is installed`)
  }
  return { agent, init, alive, exited, kill: agy.kill }
}

export interface SessionState {
  readonly sessionID: string
  readonly resumed: boolean
  configOptions: readonly SessionConfigOption[]
  readonly modes?: SessionModeState
  // The unstable `models` field, which some agents send instead of a `model` config option
  models?: {
    readonly currentModelId: string
    readonly availableModels: readonly { readonly modelId: string; readonly name?: string }[]
  }
}

type Opened = Partial<Pick<SessionState, "modes" | "models">> & {
  readonly configOptions?: readonly SessionConfigOption[] | null
}

// A session id to continue, the MCP servers to offer, and text to append to agy's system prompt.
export async function open(
  agy: Process,
  input: {
    readonly cwd: string
    readonly authMethod: string
    readonly mcpServers: McpServer[]
    readonly system?: string
    readonly resume?: string
  },
): Promise<SessionState> {
  const antigravity = {
    ...(input.system && appendsSystemPrompt(agy.init) ? { systemPrompt: { append: input.system } } : {}),
    // Otherwise agy saves MCP tool schemas to files and expects its own file tool, which it lacks, to read them.
    ...(input.mcpServers.length > 0 ? { eagerMcpServers: input.mcpServers.map((server) => server.name) } : {}),
  }
  const params = {
    cwd: input.cwd,
    mcpServers: input.mcpServers,
    ...(Object.keys(antigravity).length > 0 ? { _meta: { antigravity } } : {}),
  }
  const state = (sessionID: string, resumed: boolean, opened: Opened): SessionState => ({
    sessionID,
    resumed,
    configOptions: opened.configOptions ?? [],
    modes: opened.modes,
    models: opened.models,
  })
  const request = async () => {
    const resume = input.resume
    const capabilities = agy.init.agentCapabilities
    if (resume !== undefined && (capabilities?.sessionCapabilities?.resume || capabilities?.loadSession)) {
      const load = capabilities.sessionCapabilities?.resume
        ? agy.agent.resumeSession({ ...params, sessionId: resume })
        : agy.agent.loadSession({ ...params, sessionId: resume })
      const resumed = await agy.alive(load).then(
        (opened) => state(resume, true, (opened ?? {}) as Opened),
        (error: unknown) => {
          if (AntigravityError.isAuthRequired(error)) throw error
          // agy no longer has the session, so the caller replays the history into a new one.
          return undefined
        },
      )
      if (resumed) return resumed
    }
    const created = await agy.alive(agy.agent.newSession(params))
    return state(created.sessionId, false, created as Opened)
  }
  return within(
    request().catch(async (error: unknown) => {
      if (!AntigravityError.isAuthRequired(error)) throw error
      // agy may need to be told to use its saved sign-in.
      await within(
        agy.alive(agy.agent.authenticate({ methodId: input.authMethod })),
        AUTHENTICATE_TIMEOUT_MS,
        "Antigravity sign-in timed out",
      ).catch((cause: unknown) => {
        throw new AntigravityError.AuthRequired({ cause })
      })
      return request()
    }),
    START_TIMEOUT_MS,
    "Antigravity CLI did not open a session within 60 seconds",
  ).catch((error: unknown) => {
    throw AntigravityError.opening(error)
  })
}

export function appendsSystemPrompt(init: InitializeResponse) {
  const extension = init.agentCapabilities?._meta?.antigravity
  if (typeof extension !== "object" || extension === null || !("systemPrompt" in extension)) return false
  const prompt = extension.systemPrompt
  return typeof prompt === "object" && prompt !== null && "append" in prompt && prompt.append === true
}

export function select(state: SessionState, category: "model" | "mode" | "thought_level") {
  const option = state.configOptions.find((item) => item.category === category || configID(item) === category)
  if (option?.type !== "select") return
  return {
    id: configID(option),
    current: option.currentValue,
    options: option.options.flatMap((item) => ("value" in item ? [item] : item.options)),
  }
}

// The spec names the field `id`; some agents send `configId`.
function configID(option: SessionConfigOption) {
  return "configId" in option && typeof option.configId === "string" ? option.configId : option.id
}

async function setOption(agy: Process, state: SessionState, configId: string, value: string) {
  const result = await agy.alive(agy.agent.setSessionConfigOption({ sessionId: state.sessionID, configId, value }))
  if (result.configOptions) state.configOptions = result.configOptions
}

export async function setModel(agy: Process, state: SessionState, model: string) {
  const option = select(state, "model")
  if (option) {
    if (option.current !== model) await setOption(agy, state, option.id, model)
    return
  }
  if (!state.models || state.models.currentModelId === model) return
  // The SDK has no typed method for the unstable API.
  await agy.alive(agy.agent.extMethod("session/set_model", { sessionId: state.sessionID, modelId: model }))
  state.models = { ...state.models, currentModelId: model }
}

// Thought levels depend on the model, so set the model first. A level the model lacks is left at its default.
export async function setEffort(agy: Process, state: SessionState, effort: string) {
  const option = select(state, "thought_level")
  if (!option || option.current === effort || !option.options.some((item) => item.value === effort)) return
  await setOption(agy, state, option.id, effort)
}

// Keep agy asking before it acts, so OpenCode's permission rules decide.
export async function askForPermission(agy: Process, state: SessionState) {
  const option = select(state, "mode")
  if (option) {
    if (option.current !== "default" && option.options.some((item) => item.value === "default"))
      await setOption(agy, state, option.id, "default")
    return
  }
  if (!state.modes || state.modes.currentModeId === "default") return
  if (!state.modes.availableModes.some((mode) => mode.id === "default")) return
  await agy.alive(agy.agent.setSessionMode({ sessionId: state.sessionID, modeId: "default" }))
}
