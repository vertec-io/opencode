import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { AntigravityToolResult } from "@opencode/core/plugin/provider/antigravity/tools/result"
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { AntigravityRequestKind } from "@opencode/core/plugin/provider/antigravity/language-model/request-kind"
import { AntigravitySystemPrompt } from "@opencode/core/plugin/provider/antigravity/language-model/system-prompt"
import { testEffect } from "../../../lib/effect"
import { PluginTestLayer } from "../../fixture"
import { TestAgy } from "./lib/fake"

const it = testEffect(PluginTestLayer)

// The agent each `agy` process was started with.
const agents = (entries: readonly { argv?: string[] }[]) =>
  entries.flatMap((entry) => {
    if (!entry.argv) return []
    const flag = (name: string) => entry.argv![entry.argv!.indexOf(name) + 1]!
    return [{ agent: flag("--agent"), directory: flag("--add-dir") }]
  })

describe("Antigravity built-in tools", () => {
  // agy has no file tool of its own, so what OpenCode's read returns is all the model gets.
  it.effect("passes a PDF a tool returned on to agy", () =>
    Effect.sync(() => {
      const result = AntigravityToolResult.convert({
        type: "content",
        value: [{ type: "file-data", mediaType: "application/pdf", data: "JVBERi0=" }],
      })
      expect(result.content).toEqual([
        {
          type: "resource",
          resource: { uri: "file:///attachment.pdf", mimeType: "application/pdf", blob: "JVBERi0=" },
        },
      ])
    }),
  )

  it.live("runs agy as an agent without tools of its own, with OpenCode's declared directly", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake()
      yield* TestAgy.addPlugin(agy.io)
      yield* TestAgy.step(yield* TestAgy.languageModel(), TestAgy.prompt("hi"))

      const started = agents(yield* agy.entries)[0]!
      const definition = yield* Effect.promise(() =>
        Bun.file(path.join(started.directory, ".agents", "agents", started.agent, "agent.md")).text(),
      )
      const frontmatter = definition.split("---")[1]!.trim().split("\n")
      expect(frontmatter).toContain(`name: ${started.agent}`)
      expect(frontmatter).toContain("tools: []")
      expect(frontmatter).toContain("inheritMcp: true")
      const [created] = yield* agy.requests("session/new")
      expect(created._meta.antigravity.eagerMcpServers).toEqual(["opencode"])
    }),
  )

  it.live("restarts agy when a stopped turn is followed by different tools", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({
        turns: [{ events: [{ type: "mcp_tool", name: "lookup", arguments: { key: "a" } }] }],
      })
      yield* TestAgy.addPlugin(agy.io)
      const model = yield* TestAgy.languageModel()
      const prompt = TestAgy.prompt("look it up")
      const call = (yield* TestAgy.step(model, prompt)).find((part) => part.type === "tool-call")
      if (call?.type !== "tool-call") throw new Error("Expected a tool call")

      yield* agy.write({})
      const next: LanguageModelV3Prompt = [
        ...prompt,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "lookup", input: { key: "a" } }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: call.toolCallId,
              toolName: "lookup",
              output: { type: "error-text", value: "Aborted" },
              providerOptions: { antigravity: { toolAborted: true } },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "never mind" }] },
      ]
      // Another agent means another system prompt, which only a new process can take.
      const parts = yield* Effect.tryPromise(async () => {
        const result = await model.doStream({
          prompt: next,
          tools: TestAgy.tools,
          headers: {
            [AntigravityRequestKind.SESSION_HEADER]: "ses_a",
            [AntigravityRequestKind.HEADER]: "primary",
          },
          providerOptions: { antigravity: { [AntigravitySystemPrompt.AGENT_OPTION]: "You are a reviewer." } },
        })
        return TestAgy.collect(result.stream)
      })
      expect(TestAgy.text(parts)).toBe("Hello from fake agy")

      const opened = [...(yield* agy.requests("session/new")), ...(yield* agy.requests("session/resume"))]
      const chats = opened.filter((params) => params.mcpServers.length > 0)
      expect(chats.map((params) => params._meta.antigravity.systemPrompt.append.includes("reviewer"))).toEqual([
        false,
        true,
      ])
    }),
  )
})
