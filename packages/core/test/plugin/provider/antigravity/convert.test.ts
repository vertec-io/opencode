import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { SessionUpdate } from "@agentclientprotocol/sdk"
import { AIError } from "@opencode/ai/effect"
import { ConvertAcpStream } from "@opencode/core/plugin/provider/antigravity/language-model/convert-acp-stream"
import { ConvertToAcpPrompt } from "@opencode/core/plugin/provider/antigravity/language-model/convert-to-acp-prompt"
import { AntigravityHistory } from "@opencode/core/plugin/provider/antigravity/sync/history"
import { AntigravityNativeTools } from "@opencode/core/plugin/provider/antigravity/tools/native"
import { describe, expect, test } from "bun:test"

const tools = [{ type: "function" as const, name: "read", inputSchema: { type: "object" as const } }]
const call = (update: Parameters<typeof AntigravityNativeTools.merge>[1]) =>
  AntigravityNativeTools.merge(undefined, update, tools)
const text = (value: string): SessionUpdate => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text: value },
})

describe("Antigravity stream conversion", () => {
  test("streams reasoning, text and agy's own tools as provider-executed calls", () => {
    const convert = ConvertAcpStream.make()
    const parts = [
      ...convert({
        type: "update",
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hm" } },
      }),
      ...convert({ type: "update", update: text("a") }),
      ...convert({
        type: "tool",
        call: call({ toolCallId: "n1", title: "Run command", kind: "execute", rawInput: { CommandLine: "ls" } }),
      }),
      ...convert({ type: "done", response: { stopReason: "max_tokens" } }),
    ]
    expect(parts.map((part) => part.type)).toEqual([
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "text-start",
      "text-delta",
      "text-end",
      "tool-call",
      "tool-result",
      "finish",
    ])
    expect(parts[6]).toMatchObject({ toolName: "antigravity_execute", providerExecuted: true })
    expect(parts[8]).toMatchObject({ finishReason: { unified: "length", raw: "max_tokens" } })
  })

  test("ends a step with tool-calls for OpenCode's tools", () => {
    const convert = ConvertAcpStream.make()
    expect(convert({ type: "mcp", id: "c1", name: "read", input: { path: "a" } })).toEqual([
      { type: "tool-call", toolCallId: "c1", toolName: "read", input: '{"path":"a"}' },
    ])
    expect(convert({ type: "boundary" })).toMatchObject([{ type: "finish", finishReason: { unified: "tool-calls" } }])
  })

  test("reports a refusal as spent quota", () => {
    const [part] = ConvertAcpStream.make()({ type: "done", response: { stopReason: "refusal" } })
    expect(part?.type).toBe("error")
    if (part?.type !== "error") return
    expect(part.error).toBeInstanceOf(AIError)
    expect(String(part.error)).toContain("quota")
  })
})

describe("Antigravity tool detection", () => {
  test("recognises OpenCode's MCP calls and leaves agy's own tools", () => {
    const detected = (title: string, rawInput?: Record<string, unknown>) =>
      call({ toolCallId: "t", title, kind: "other", rawInput }).opencode
    expect(detected("Run mcp_opencode_read?")).toBe(true)
    expect(detected("MCP Tool read", { ServerName: "opencode", ToolName: "read" })).toBe(true)
    expect(detected("MCP Tool read", { ServerName: "other", ToolName: "read" })).toBe(false)
    expect(detected("Running view_file")).toBe(false)
    expect(detected("Running read")).toBe(true)
  })

  test("allows without asking only calls that name OpenCode's server", () => {
    const trusted = (title: string, rawInput: Record<string, unknown> = {}) =>
      AntigravityNativeTools.isTrusted(title, rawInput, tools)
    expect(trusted("Run mcp_opencode_read?")).toBe(true)
    expect(trusted("MCP Tool read", { ServerName: "opencode", ToolName: "read" })).toBe(true)
    // None of these name OpenCode's server, so a same-named tool of another server looks identical.
    expect(trusted("Running read")).toBe(false)
    expect(trusted("Run read")).toBe(false)
    expect(trusted("mcp: read")).toBe(false)
    expect(trusted("MCP Tool read")).toBe(false)
    expect(trusted("MCP Tool read", { ServerName: "other", ToolName: "read" })).toBe(false)
    expect(trusted("Run mcp_github_read", { ServerName: "opencode", ToolName: "read" })).toBe(false)
    expect(trusted("Run mcp_opencode_unknown")).toBe(false)
    expect(trusted("Run mcp_opencode_read", { CommandLine: "rm -rf ." })).toBe(false)
  })
})

const user = (value: string) => ({ role: "user" as const, content: [{ type: "text" as const, text: value }] })
const reply = (value: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text: value }] })

describe("Antigravity history", () => {
  const first: LanguageModelV3Prompt = [user("one")]
  const saved = AntigravityHistory.hashes(first)

  test("sends only what follows agy's own reply", () => {
    expect(AntigravityHistory.unseen([...first, reply("a"), user("two")], saved)?.start).toBe(2)
    expect(AntigravityHistory.unseen([user("edited")], saved)).toBeUndefined()
  })

  test("replays turns agy has not seen as a transcript", () => {
    const prompt = [...first, reply("a"), user("two"), reply("b"), user("three")]
    const blocks = ConvertToAcpPrompt.content(prompt, AntigravityHistory.unseen(prompt, saved)!.start!, {})
    expect(blocks.map((block) => (block.type === "text" ? block.text.split("\n")[0] : block.type))).toEqual([
      "<conversation-checkpoint>",
      "<user>",
      "two",
      "</user>",
      "<assistant>",
      "b",
      "</assistant>",
      "</conversation-checkpoint>",
      "three",
    ])
  })
})
