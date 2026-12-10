export * as AntigravityLanguageModel from "./antigravity-language-model.js"

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider"
import { Provider } from "@opencode/schema/provider"
import type { AntigravityACP } from "../agy/acp.js"
import type { AntigravitySessions } from "../agy/sessions.js"
import { MAX_STEPS_PROMPT } from "../../../../session/runner/max-steps.js"
import { ConvertAcpStream } from "./convert-acp-stream.js"
import { AntigravityRequestKind } from "./request-kind.js"
import { AntigravitySystemPrompt } from "./system-prompt.js"

export interface Dependencies {
  readonly run: (request: AntigravitySessions.Request, signal: AbortSignal) => Promise<void>
}

export class Model implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = Provider.ID.antigravity
  readonly supportedUrls = {}

  constructor(
    readonly modelId: string,
    readonly dependencies: Dependencies,
    readonly settings: AntigravityACP.Settings = {},
  ) {}

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error("Antigravity models only support streaming")
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const headers = options.headers ?? {}
    const kind = headers[AntigravityRequestKind.HEADER]
    const primary = kind === "primary"
    const values = options.providerOptions?.[Provider.ID.antigravity]
    const role = values?.[AntigravitySystemPrompt.AGENT_OPTION]
    const instructions = values?.[AntigravitySystemPrompt.INSTRUCTIONS_OPTION]
    const effort = values?.effort
    // Only the chat itself runs tools. A compaction may run as a turn of the chat's agy session, which keeps them listed
    // so its prompt cache stays warm, and refuses calls.
    const tools =
      primary || kind === "compaction"
        ? (options.tools ?? []).filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function")
        : []
    // OpenCode's last allowed step asks for text only, with a note it appends as the assistant's and does not keep.
    const last = options.prompt.at(-1)
    const limit =
      last?.role === "assistant" &&
      last.content.length === 1 &&
      last.content[0]?.type === "text" &&
      last.content[0].text === MAX_STEPS_PROMPT
    const prompt = limit ? options.prompt.slice(0, -1) : options.prompt
    const system =
      primary || kind === "compaction" || kind === "generate"
        ? AntigravitySystemPrompt.make(
            typeof role === "string" ? role : undefined,
            typeof instructions === "string" ? instructions : undefined,
          )
        : AntigravitySystemPrompt.utility(prompt)
    const convert = ConvertAcpStream.make()
    let cancelled = false
    let task: Promise<void>
    const stream = new ReadableStream({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        task = this.dependencies
          .run(
            {
              sessionID: primary ? headers[AntigravityRequestKind.SESSION_HEADER] : undefined,
              compaction: kind === "compaction" ? headers[AntigravityRequestKind.SESSION_HEADER] : undefined,
              role: typeof role === "string" ? role : undefined,
              noTools:
                primary && options.toolChoice?.type === "none"
                  ? limit
                    ? MAX_STEPS_PROMPT
                    : "Tools are disabled for this turn. Reply with text only."
                  : undefined,
              model: this.modelId,
              effort: typeof effort === "string" ? effort : undefined,
              settings: this.settings,
              system,
              prompt,
              tools,
              emit: (event) => {
                if (cancelled) return
                for (const part of convert(event)) controller.enqueue(part)
              },
            },
            signal,
          )
          .then(
            () => {
              if (!cancelled) controller.close()
            },
            (error) => {
              if (!cancelled) controller.error(error)
            },
          )
      },
      cancel: () => {
        cancelled = true
        abort.abort()
        return task
      },
    })
    return { stream }
  }
}
