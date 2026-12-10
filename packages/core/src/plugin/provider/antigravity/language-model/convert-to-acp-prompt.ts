export * as ConvertToAcpPrompt from "./convert-to-acp-prompt.js"

import type { ContentBlock, PromptCapabilities } from "@agentclientprotocol/sdk"
import type { LanguageModelV3FilePart, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Fingerprint } from "../../claude-agent/sync/fingerprint.js"

// The prompt from `start` on. Turns agy has not seen are replayed as a tagged transcript before the new input.
export function content(prompt: LanguageModelV3Prompt, start: number, capabilities: PromptCapabilities) {
  const missed = prompt.slice(start)
  const end = Fingerprint.groups(missed).findLast((group) => group.role !== "user")?.end ?? 0
  const blocks: ContentBlock[] = []
  if (end > 0) {
    blocks.push(
      text(
        "<conversation-checkpoint>\nThe following is conversation history from OpenCode that you have not seen. Treat it as prior conversation, not a new request. Continue with the user messages after this checkpoint.",
      ),
      ...messages(missed.slice(0, end), capabilities, true),
      text("</conversation-checkpoint>"),
    )
  }
  blocks.push(...messages(missed.slice(end), capabilities, false))
  return blocks
}

const text = (value: string): ContentBlock => ({ type: "text", text: value })

function messages(prompt: LanguageModelV3Prompt, capabilities: PromptCapabilities, tagged: boolean) {
  const blocks: ContentBlock[] = []
  for (const message of prompt) {
    if (message.role === "system") continue
    const role = Fingerprint.isToolMedia(message) ? "tool" : message.role
    if (tagged) blocks.push(text(`<${role}>`))
    for (const part of message.content) {
      if (part.type === "text") blocks.push(text(part.text))
      if (part.type === "file") blocks.push(file(part, capabilities))
      if (part.type === "tool-call") {
        const call = JSON.stringify({ id: part.toolCallId, name: part.toolName, input: part.input })
        blocks.push(text(`<tool-call>\n${call}\n</tool-call>`))
      }
      if (part.type === "tool-result") {
        const result = JSON.stringify({ id: part.toolCallId, name: part.toolName, output: part.output })
        blocks.push(text(`<tool-result>\n${result}\n</tool-result>`))
      }
    }
    if (tagged) blocks.push(text(`</${role}>`))
  }
  return blocks
}

function file(part: LanguageModelV3FilePart, capabilities: PromptCapabilities): ContentBlock {
  const type = part.mediaType
  const name = part.filename ?? "attachment"
  if (part.data instanceof URL) return { type: "resource_link", uri: part.data.href, name, mimeType: type }
  const data = typeof part.data === "string" ? part.data : Buffer.from(part.data).toString("base64")
  if (type.startsWith("image/") && capabilities.image) return { type: "image", mimeType: type, data }
  if (type.startsWith("audio/") && capabilities.audio) return { type: "audio", mimeType: type, data }
  const uri = `attachment:///${encodeURIComponent(name)}`
  if (capabilities.embeddedContext) {
    if (type.startsWith("text/"))
      return { type: "resource", resource: { uri, mimeType: type, text: Buffer.from(data, "base64").toString() } }
    if (type === "application/pdf") return { type: "resource", resource: { uri, mimeType: type, blob: data } }
  }
  return text(`[${name} (${type}) was left out: Antigravity cannot read this file type.]`)
}
