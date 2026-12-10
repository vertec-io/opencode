export * as ConvertToAcpPrompt from "./convert-to-acp-prompt.js"

import type { ContentBlock, PromptCapabilities } from "@agentclientprotocol/sdk"
import type { LanguageModelV3FilePart, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Fingerprint } from "../../claude-agent/sync/fingerprint.js"

// agy silently cuts off the end of a prompt whose text passes about 192 KB.
export const LIMIT = 140_000

export interface Options {
  // UTF-8 bytes of text to send in one prompt. The new input is kept whole even when it is larger.
  readonly limit?: number
  // The system prompt, for an agy that cannot append it to its own
  readonly instructions?: string
}

// Longest tool payload and text part of a history that has to be shortened
interface Caps {
  readonly tool: number
  readonly text: number
}

type Turn = ReturnType<typeof turns>[number]

// The prompt from `start` on. Turns agy has not seen are replayed as a tagged transcript before the new input.
export function content(
  prompt: LanguageModelV3Prompt,
  start: number,
  capabilities: PromptCapabilities,
  options: Options = {},
) {
  const missed = prompt.slice(start)
  const end = Fingerprint.groups(missed).findLast((group) => group.role !== "user")?.end ?? 0
  const head = options.instructions ? [text(`<instructions>\n${options.instructions}\n</instructions>\n`)] : []
  const input = lines(turns(missed.slice(end), capabilities).flatMap((turn) => turn.blocks))
  if (end === 0) return [...head, ...input]
  const limit = options.limit ?? LIMIT
  const history = checkpoint(missed.slice(0, end), capabilities, {
    limit,
    budget: limit - size([...head, ...input]),
    unfinished: input.length === 0,
  })
  return [...head, ...history, ...input]
}

const text = (value: string): ContentBlock => ({ type: "text", text: value })

// agy joins neighbouring text blocks with nothing in between, so each starts on a new line. Tags end their own line.
function lines(blocks: ContentBlock[]) {
  return blocks.map((block, index) => (index > 0 && block.type === "text" ? text(`\n${block.text}`) : block))
}

// Bytes of text. Images and other binary data don't count.
function size(blocks: ContentBlock[]) {
  return blocks.reduce((total, block) => {
    if (block.type === "text") return total + Buffer.byteLength(block.text)
    if (block.type === "resource_link") return total + Buffer.byteLength(block.uri)
    if (block.type === "resource" && "text" in block.resource) return total + Buffer.byteLength(block.resource.text)
    return total
  }, 0)
}

function checkpoint(
  prompt: LanguageModelV3Prompt,
  capabilities: PromptCapabilities,
  input: { readonly limit: number; readonly budget: number; readonly unfinished: boolean },
) {
  const next = input.unfinished
    ? "Continue the unfinished work from where it stopped."
    : "Continue with the user messages after this checkpoint."
  const open = text(
    `<conversation-checkpoint>\nThe following is conversation history from OpenCode that you have not seen. Treat it as prior conversation, not a new request. ${next}\n`,
  )
  const close = text("</conversation-checkpoint>\n")
  const all = turns(prompt, capabilities, true)
  const full = [open, ...all.flatMap(tagged), close]
  if (size(full) <= input.budget) return full

  // Without new input, the request being worked on takes its place, so it is not shortened either.
  const request = input.unfinished ? all.findLastIndex((turn) => turn.role === "user") : -1
  const short = turns(prompt, capabilities, true, {
    tool: Math.floor(input.limit / 32),
    text: Math.floor(input.limit / 8),
  }).map((turn, index) => (index === request ? all[index]! : turn))
  const note = (omitted: number) =>
    text(
      `[Shortened to fit Antigravity's input limit: long texts and tool payloads are cut${omitted > 0 ? `, and ${omitted} older messages are left out or incomplete` : ""}.]\n`,
    )
  const kept = newest(short, input.budget - size([open, note(short.length), close]), request)
  const omitted = short.filter((turn, index) => kept[index]!.blocks.length < turn.blocks.length).length
  return [open, note(omitted), ...kept.filter((turn) => turn.blocks.length > 0).flatMap(tagged), close]
}

// The newest parts that fit, and all of the pinned turn however old or large it is.
function newest(history: Turn[], budget: number, pinned: number) {
  const tags = (turn: Turn) => size(tagged({ role: turn.role, blocks: [] }))
  const kept = history.map((turn, index) => ({ role: turn.role, blocks: index === pinned ? turn.blocks : [] }))
  let left = budget - (pinned < 0 ? 0 : size(tagged(history[pinned]!)))
  for (let index = history.length - 1; index >= 0; index--) {
    if (index === pinned) continue
    const turn = history[index]!
    for (let part = turn.blocks.length - 1; part >= 0; part--) {
      const block = turn.blocks[part]!
      // One more byte for the line break between parts
      left -= size([block]) + 1 + (kept[index]!.blocks.length === 0 ? tags(turn) : 0)
      if (left < 0) return kept
      kept[index]!.blocks.unshift(block)
    }
  }
  return kept
}

function tagged(turn: Turn) {
  return [text(`<${turn.role}>\n`), ...lines(turn.blocks), text(`</${turn.role}>\n`)]
}

function turns(prompt: LanguageModelV3Prompt, capabilities: PromptCapabilities, past = false, caps?: Caps) {
  const tool = (tag: string, value: unknown) => {
    const json = JSON.stringify(value)
    return text(`<${tag}>\n${caps ? clip(json, caps.tool) : json}\n</${tag}>`)
  }
  return prompt.flatMap((message) => {
    if (message.role === "system") return []
    const blocks = message.content.flatMap((part): ContentBlock[] => {
      if (part.type === "text") return [text(caps ? clip(part.text, caps.text) : part.text)]
      if (part.type === "file") {
        const block = file(part, capabilities)
        // An image has no field for a name.
        if (block.type === "image" && part.filename)
          return [text(`${past ? "Image" : "Attached image"}: ${part.filename}`), block]
        if (caps && block.type === "resource" && "text" in block.resource)
          return [{ ...block, resource: { ...block.resource, text: clip(block.resource.text, caps.text) } }]
        return [block]
      }
      if (part.type === "tool-call")
        return [tool("tool-call", { id: part.toolCallId, name: part.toolName, input: part.input })]
      if (part.type === "tool-result")
        return [tool("tool-result", { id: part.toolCallId, name: part.toolName, output: part.output })]
      return []
    })
    return [{ role: Fingerprint.isToolMedia(message) ? "tool" : message.role, blocks }]
  })
}

// Keeps the start and the end, cut between characters.
function clip(value: string, max: number) {
  const bytes = Buffer.from(value)
  if (bytes.length <= max) return value
  const continues = (index: number) => (bytes[index]! & 0xc0) === 0x80
  let head = Math.floor((max * 2) / 3)
  let tail = bytes.length - (max - head)
  while (head > 0 && continues(head)) head--
  while (tail < bytes.length && continues(tail)) tail++
  return `${bytes.toString("utf8", 0, head)}\n[… ${tail - head} bytes left out …]\n${bytes.toString("utf8", tail)}`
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
