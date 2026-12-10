export * as AntigravityHistory from "./history.js"

import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Fingerprint } from "../../claude-agent/sync/fingerprint.js"

// agy's own tool calls already live in its session, and OpenCode may keep them in different shapes. Messages stay in
// place, so positions in the result are positions in the prompt.
function withoutNative(prompt: LanguageModelV3Prompt): LanguageModelV3Prompt {
  const native = new Set(
    prompt.flatMap((message) =>
      message.role === "assistant"
        ? message.content.flatMap((part) =>
            part.type === "tool-call" && part.providerExecuted ? [part.toolCallId] : [],
          )
        : [],
    ),
  )
  if (native.size === 0) return prompt
  return prompt.map((message) => {
    if (message.role === "assistant")
      return {
        ...message,
        content: message.content.filter(
          (part) => (part.type !== "tool-call" && part.type !== "tool-result") || !native.has(part.toolCallId),
        ),
      }
    if (message.role === "tool")
      return {
        ...message,
        content: message.content.filter((part) => part.type !== "tool-result" || !native.has(part.toolCallId)),
      }
    return message
  })
}

const groups = (prompt: LanguageModelV3Prompt, saved: readonly string[] = []) =>
  Fingerprint.groups(
    withoutNative(prompt),
    saved.map((hash) => ({ hash })),
  )

export const hashes = (prompt: LanguageModelV3Prompt, saved?: readonly string[]) =>
  groups(prompt, saved).map((group) => group.hash)

// Where the part of the prompt agy has not received starts. Undefined when agy's session no longer matches.
export function unseen(prompt: LanguageModelV3Prompt, saved: readonly string[]) {
  const all = groups(prompt, saved)
  if (saved.length === 0 || saved.some((hash, index) => all[index]?.hash !== hash)) return
  const rest = all.slice(saved.length)
  return {
    // Includes agy's own reply and any tool results, for a turn still waiting for them
    after: all[saved.length - 1]!.end,
    // agy wrote the reply that directly follows what it received.
    start: rest.find((group) => group.role === "user")?.start,
  }
}
