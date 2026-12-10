export * as ConvertAcpStream from "./convert-acp-stream.js"

import type { LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider"
import type { PromptResponse } from "@agentclientprotocol/sdk"
import { AIError, QuotaExceededError } from "@opencode/ai/effect"
import type { AntigravitySession } from "../agy/session.js"
import { AntigravityNativeTools } from "../tools/native.js"

// Turns one step of an agy turn into stream parts. agy's own tools are already run, so they are provider-executed.
export function make() {
  const prefix = crypto.randomUUID()
  let blocks = 0
  let block: { type: "text" | "reasoning"; id: string; message: string | undefined } | undefined
  let context: number | undefined

  function close(): LanguageModelV3StreamPart[] {
    if (!block) return []
    const ended = block
    block = undefined
    return [{ type: `${ended.type}-end`, id: ended.id }]
  }

  function chunk(type: "text" | "reasoning", delta: string, message: string | undefined) {
    if (!delta) return []
    const parts: LanguageModelV3StreamPart[] = []
    if (block && (block.type !== type || block.message !== message)) parts.push(...close())
    if (!block) {
      block = { type, id: `${prefix}:${blocks++}`, message }
      parts.push({ type: `${type}-start`, id: block.id })
    }
    parts.push({ type: `${type}-delta`, id: block.id, delta })
    return parts
  }

  function usage(response?: PromptResponse): LanguageModelV3Usage {
    const reported = response?.usage
    const input = reported?.inputTokens ?? context
    const cached = reported?.cachedReadTokens ?? undefined
    const reasoning = reported?.thoughtTokens ?? undefined
    return {
      inputTokens: {
        total: input,
        noCache: input === undefined ? undefined : Math.max(0, input - (cached ?? 0)),
        cacheRead: cached,
        cacheWrite: reported?.cachedWriteTokens ?? undefined,
      },
      outputTokens: {
        total: reported?.outputTokens,
        reasoning,
        text: reported ? Math.max(0, reported.outputTokens - (reasoning ?? 0)) : undefined,
      },
    }
  }

  return (event: AntigravitySession.Event): LanguageModelV3StreamPart[] => {
    if (event.type === "update") {
      const update = event.update
      if (update.sessionUpdate === "usage_update") context = update.used
      if (update.sessionUpdate !== "agent_message_chunk" && update.sessionUpdate !== "agent_thought_chunk") return []
      if (update.content.type !== "text") return []
      const type = update.sessionUpdate === "agent_message_chunk" ? "text" : "reasoning"
      return chunk(type, update.content.text, update.messageId ?? undefined)
    }
    if (event.type === "tool") {
      const call = event.call
      const toolName = AntigravityNativeTools.name(call)
      return [
        ...close(),
        {
          type: "tool-call",
          toolCallId: call.id,
          toolName,
          input: JSON.stringify({ title: call.title, ...call.input }),
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: call.id,
          toolName,
          result: AntigravityNativeTools.result(call),
          isError: call.status === "failed",
        },
      ]
    }
    if (event.type === "mcp")
      return [
        ...close(),
        { type: "tool-call", toolCallId: event.id, toolName: event.name, input: JSON.stringify(event.input) },
      ]
    if (event.type === "boundary")
      return [...close(), { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage: usage() }]
    const reason = event.response.stopReason
    // agy refuses only when the account's quota is spent.
    if (reason === "refusal")
      return [
        ...close(),
        {
          type: "error",
          error: new AIError({
            reason: new QuotaExceededError({ message: "You have reached your Antigravity quota for this period." }),
          }),
        },
      ]
    return [
      ...close(),
      {
        type: "finish",
        finishReason: {
          unified: reason === "max_tokens" || reason === "max_turn_requests" ? "length" : "stop",
          raw: reason,
        },
        usage: usage(event.response),
      },
    ]
  }
}
