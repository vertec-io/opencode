export * as AntigravityToolResult from "./result.js"

import type {
  LanguageModelV3FilePart,
  LanguageModelV3Prompt,
  LanguageModelV3ToolResultOutput,
  LanguageModelV3ToolResultPart,
} from "@ai-sdk/provider"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { Provider } from "@opencode/schema/provider"
import { Global } from "@opencode/util/global"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { ToolOutput } from "../../../../tool-output.js"
import { Fingerprint } from "../../claude-agent/sync/fingerprint.js"

// agy cuts the middle out of a successful MCP result whose text is over 10,240 bytes, and points the model at a copy in
// its own folder. Error results are not cut.
const MAX_BYTES = 10_000
const HEAD_BYTES = 6_000
const TAIL_BYTES = 3_500
// How OpenCode's own truncation ends a result it has already saved in full
const SAVED =
  /(?:^|\n)\[showing (?:0 lines|lines 1-\d+) of \d+(?: \(last line cut\))?; full output saved to ([^\n]+)\]$/

// Keeps a result under what agy shows whole, with the full tool output in a file OpenCode's tools can open.
// Trailing notes (steering, system updates, compaction prompt) are kept intact and never written into the saved file.
export async function bound(
  result: CallToolResult,
  options: { readonly extra?: readonly string[] } = {},
): Promise<CallToolResult> {
  const extra = (options.extra ?? []).filter((value) => value.length > 0)
  const trailing = extra.map((text) => ({ type: "text" as const, text }))
  const withExtra = (content: CallToolResult["content"]): CallToolResult => ({
    ...result,
    content: [...content, ...trailing],
  })
  if (result.isError) return trailing.length > 0 ? withExtra(result.content) : result
  const texts = result.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
  const text = texts.join("\n")
  const bytes = Buffer.from(text)
  const extraBytes = extra.length > 0 ? Buffer.byteLength(extra.join("\n")) + 1 : 0
  if (bytes.byteLength + extraBytes <= MAX_BYTES) return trailing.length > 0 ? withExtra(result.content) : result
  const file = texts.flatMap((part) => SAVED.exec(part)?.[1] ?? []).at(-1) ?? (await save(text))
  const noticeFor = (omitted: number) =>
    `[${omitted} bytes are left out here, because a result is limited to ${MAX_BYTES} bytes. ${
      file
        ? `The full output is saved to ${file}. Search that file, or read it with offset and limit, in parts under ${MAX_BYTES} bytes.`
        : "The full output could not be saved. Narrow the call to see the rest."
    }]`
  const budget = MAX_BYTES - extraBytes
  const minNotice = Buffer.byteLength(noticeFor(bytes.byteLength))
  const nonText = result.content.filter((part) => part.type !== "text")
  if (budget <= minNotice + 128) {
    return withExtra([{ type: "text", text: noticeFor(bytes.byteLength) }, ...nonText])
  }
  const keep = budget - minNotice - 4
  // A UTF-8 continuation byte is inside a character.
  const inside = (index: number) => index > 0 && index < bytes.byteLength && (bytes[index]! & 0xc0) === 0x80
  let head = Math.min(HEAD_BYTES, Math.floor((keep * 6) / 10))
  while (inside(head)) head--
  let tail = Math.max(head, bytes.byteLength - Math.min(TAIL_BYTES, keep - head))
  while (inside(tail)) tail++
  const notice = noticeFor(Math.max(0, tail - head))
  return withExtra([
    {
      type: "text",
      text: `${bytes.toString("utf8", 0, head)}\n\n${notice}\n\n${bytes.toString("utf8", tail)}`,
    },
    ...nonText,
  ])
}

// Written where OpenCode keeps truncated tool output, whose cleanup removes it by name.
async function save(text: string) {
  const directory = path.join(Global.Path.data, ToolOutput.DIRECTORY)
  const file = path.join(directory, ToolOutput.fileName())
  return mkdir(directory, { recursive: true })
    .then(() => writeFile(file, text))
    .then(
      () => file,
      () => undefined,
    )
}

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
        if (part.type === "text") {
          text(part.text)
          continue
        }
        if (part.type === "image-data" || part.type === "file-data") {
          file(part.mediaType, part.data)
          continue
        }
        if (part.type === "image-url") {
          text(part.url)
          continue
        }
        text(`[${part.type} output was left out of this result.]`)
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
