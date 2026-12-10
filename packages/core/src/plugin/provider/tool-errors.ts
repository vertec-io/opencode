export * as ProviderToolErrors from "./tool-errors.js"

import { AssistantMessage, ToolMessage } from "@opencode/ai/effect"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import { Schema } from "effect"

// OpenCode records stopped tools (including a plain permission rejection) with this structured error.
const isAborted = Schema.is(Schema.Struct({ error: Schema.Struct({ type: Schema.Literal("aborted") }) }))

// Hooks see provider metadata as `providerMetadata`.
type ToolResultPart = Extract<SessionRequestMessage["content"][number], { readonly type: "tool-result" }>

// Preserves tool error status before the AI SDK bridge flattens error results to plain text.
export function flag(messages: readonly SessionRequestMessage[], providerID: string): SessionRequestMessage[] {
  const flagPart = (part: ToolResultPart): ToolResultPart => {
    if (part.result.type !== "error") return part
    const flags = {
      ...part.providerMetadata?.[providerID],
      toolError: true,
      toolAborted: isAborted(part.result.value),
    }
    return { ...part, providerMetadata: { ...part.providerMetadata, [providerID]: flags } }
  }
  return messages.map((message) => {
    if (message.role === "tool") return new ToolMessage({ ...message, content: message.content.map(flagPart) })
    if (message.role !== "assistant") return message
    const content = message.content.map((part) => (part.type === "tool-result" ? flagPart(part) : part))
    return new AssistantMessage({ ...message, content })
  })
}
