export * as ConvertAcpStream from "./convert-acp-stream.js"

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AIError, QuotaExceededError } from "@opencode/ai/effect"
import type { AntigravitySession } from "../agy/session.js"
import { AntigravityNativeTools } from "../tools/native.js"
import { AntigravityUsage } from "./usage.js"

// Turns one step of an agy turn into stream parts. agy's own tools are already run, so they are provider-executed.
export function make() {
  const prefix = crypto.randomUUID()
  let blocks = 0
  let block: { type: "text" | "reasoning"; id: string; message: string | undefined } | undefined
  const usage = AntigravityUsage.make()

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

  return (event: AntigravitySession.Event): LanguageModelV3StreamPart[] => {
    // The session's tracker has seen the earlier steps; the local one only knows this one.
    const observed = usage.observe(event)
    if (event.type === "update") {
      const update = event.update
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
      return [
        ...close(),
        { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage: event.usage ?? observed! },
      ]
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
        usage: event.usage ?? observed!,
      },
    ]
  }
}
