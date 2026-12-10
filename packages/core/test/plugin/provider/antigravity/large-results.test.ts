import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { AntigravityToolResult } from "@opencode/core/plugin/provider/antigravity/tools/result"
import { AntigravityToolServer } from "@opencode/core/plugin/provider/antigravity/tools/server"
import { afterEach, describe, expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { tools } from "./lib/fake"

// What agy receives when OpenCode answers a tool call with `result`.
async function receive(result: CallToolResult) {
  const server = await AntigravityToolServer.start(tools, async () => result)
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.config.url), {
      requestInit: { headers: Object.fromEntries(server.config.headers.map((header) => [header.name, header.value])) },
    }),
  )
  try {
    return await client.callTool({ name: "lookup", arguments: { key: "a" } })
  } finally {
    await client.close()
    await server.close()
  }
}

const text = (value: string) => ({ type: "text" as const, text: value })
const textOf = (result: { content: CallToolResult["content"] }) =>
  result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
const savedTo = (value: string) => /saved to (\S+)\. Search/.exec(value)?.[1]
// agy cuts a successful result over this many bytes.
const AGY_LIMIT = 10_240

const created: string[] = []
afterEach(async () => {
  for (const file of created.splice(0)) await rm(file, { force: true })
})

describe("antigravity large tool results", () => {
  test("a result agy shows whole is sent unchanged", async () => {
    const value = "x".repeat(10_000)
    expect((await receive({ content: [text(value)] })).content).toEqual([text(value)])
  })

  test("a longer result keeps its start and end and saves the whole", async () => {
    const value = `FIRST\n${"x".repeat(40_000)}\nLAST`
    const image = { type: "image" as const, mimeType: "image/png", data: "AAAA" }
    const result = await receive({ content: [text(value), image] })
    const shown = textOf(result)
    const file = savedTo(shown)!
    created.push(file)

    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(AGY_LIMIT)
    expect(shown).toStartWith("FIRST\n")
    expect(shown).toEndWith("\nLAST")
    expect(result.content[1]).toEqual(image)
    expect(await Bun.file(file).text()).toBe(value)
  })

  test("several text parts count together, and characters are not split", async () => {
    const parts = ["é".repeat(3_000), "€".repeat(2_000)]
    const shown = textOf(await receive({ content: parts.map(text) }))
    const file = savedTo(shown)!
    created.push(file)

    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(AGY_LIMIT)
    expect(shown).not.toContain("\uFFFD")
    expect(await Bun.file(file).text()).toBe(parts.join("\n"))
  })

  test("keeps appended steering or compaction notes intact and out of the saved tool output", async () => {
    const value = `START\n${"y".repeat(8_000)}\nEND`
    const note = `COMPACTION-HEADER\n${"z".repeat(3_600)}\nCOMPACTION-TAIL`
    const bounded = await AntigravityToolResult.bound({ content: [text(value)] }, { extra: [note] })
    const result = await receive(bounded)
    const shown = textOf(result)
    const file = savedTo(shown)!
    created.push(file)

    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(AGY_LIMIT)
    expect(shown).toContain(note)
    expect(await Bun.file(file).text()).toBe(value)
  })

  test("a result OpenCode already truncated points at the file it saved", async () => {
    const marker = "[showing lines 1-2000 of 9000; full output saved to /data/tool-output/tool_0123456789abAAAA]"
    const shown = textOf(await receive({ content: [text("x".repeat(40_000)), text(marker)] }))

    expect(savedTo(shown)).toBe("/data/tool-output/tool_0123456789abAAAA")
    expect(shown).toEndWith(marker)
  })

  test("an error is sent unchanged, as agy does not cut it", async () => {
    const value = "x".repeat(20_000)
    expect((await receive({ isError: true, content: [text(value)] })).content).toEqual([text(value)])
  })
})
