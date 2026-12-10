export * as AntigravityToolResult from "./result.js"

import type {
  LanguageModelV3FilePart,
  LanguageModelV3Prompt,
  LanguageModelV3ToolResultOutput,
  LanguageModelV3ToolResultPart,
} from "@ai-sdk/provider"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { Provider } from "@opencode/schema/provider"
import { Fingerprint } from "../../claude-agent/sync/fingerprint.js"

export function convert(
  output: LanguageModelV3ToolResultOutput,
  files: readonly LanguageModelV3FilePart[] = [],
  failed = false,
): CallToolResult {
  const content: CallToolResult["content"] = []
  const text = (value: string) => content.push({ type: "text", text: value })
  const file = (mediaType: string, data: LanguageModelV3FilePart["data"]) => {
    if (data instanceof URL) return text(data.href)
    const base64 = () => (typeof data === "string" ? data : Buffer.from(data).toString("base64"))
    if (mediaType.startsWith("image/")) return content.push({ type: "image", mimeType: mediaType, data: base64() })
    // agy passes an embedded PDF to the model.
    if (mediaType === "application/pdf")
      return content.push({
        type: "resource",
        resource: { uri: "file:///attachment.pdf", mimeType: mediaType, blob: base64() },
      })
    return text(`[A ${mediaType} attachment was left out of this result.]`)
  }
  switch (output.type) {
    case "text":
    case "error-text":
      text(output.value)
      break
    case "json":
    case "error-json":
      text(JSON.stringify(output.value))
      break
    case "execution-denied":
      text(output.reason ?? "Tool execution was denied by the user.")
      break
    case "content":
      for (const part of output.value) {
        if (part.type === "text") text(part.text)
        else if (part.type === "image-data" || part.type === "file-data") file(part.mediaType, part.data)
        else if (part.type === "image-url") text(part.url)
        else text(`[${part.type} output was left out of this result.]`)
      }
      break
  }
  for (const part of files) file(part.mediaType, part.data)
  const isError =
    failed || output.type === "error-text" || output.type === "error-json" || output.type === "execution-denied"
  return { content, isError }
}

// The tool results that follow `start`, with the media OpenCode moved into a user message after them.
export function collect(prompt: LanguageModelV3Prompt, start: number) {
  const results = new Map<string, CallToolResult>()
  let aborted = false
  const tools: LanguageModelV3ToolResultPart[] = []
  const files: LanguageModelV3FilePart[] = []
  for (const message of prompt.slice(start)) {
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type === "tool-result") tools.push(part)
      }
      continue
    }
    if (!Fingerprint.isToolMedia(message) || message.role !== "user") continue
    for (const part of message.content) {
      if (part.type === "file") files.push(part)
    }
  }
  for (const [index, tool] of tools.entries()) {
    const flags = tool.providerOptions?.[Provider.ID.antigravity]
    if (flags?.toolAborted === true) aborted = true
    results.set(
      tool.toolCallId,
      convert(tool.output, index === tools.length - 1 ? files : [], flags?.toolError === true),
    )
  }
  return { results, aborted }
}
