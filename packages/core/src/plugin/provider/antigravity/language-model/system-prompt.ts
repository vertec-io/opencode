export * as AntigravitySystemPrompt from "./system-prompt.js"

import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

export const AGENT_OPTION = "antigravityAgent"
export const INSTRUCTIONS_OPTION = "antigravityInstructions"

const RUNTIME =
  "<runtime_info>You are running in OpenCode through the Antigravity harness. Mention this only when asked.</runtime_info>"

// Appended to agy's own system prompt.
export function make(role?: string, instructions?: string) {
  const blocks = [RUNTIME]
  if (role) blocks.push("# Agent role (from OpenCode)\n" + role)
  if (instructions) blocks.push(instructions)
  return blocks.join("\n\n")
}

// Titles and other standalone tasks use OpenCode's own system prompt.
export function utility(prompt: LanguageModelV3Prompt) {
  const blocks = prompt.flatMap((message) => (message.role === "system" ? [message.content] : []))
  return blocks.join("\n\n") || "You are a text generation helper. Return only the requested output."
}
