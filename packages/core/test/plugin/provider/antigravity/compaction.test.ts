import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { testEffect } from "../../../lib/effect"
import { PluginTestLayer } from "../../fixture"
import type { Scenario } from "./fixtures/fake-agy"
import { chat, continuation } from "./lib/chat"
import { TestAgy } from "./lib/fake"

const it = testEffect(PluginTestLayer)

const history = TestAgy.prompt("one")
const ask = { role: "user" as const, content: [{ type: "text" as const, text: "Summarize the conversation." }] }
const answered: LanguageModelV3Prompt = [...history, { role: "assistant", content: [{ type: "text", text: "answer" }] }]
// What OpenCode sends after compacting: its checkpoint in place of the history.
const compacted: LanguageModelV3Prompt = [
  history[0]!,
  { role: "user", content: [{ type: "text", text: "<conversation-checkpoint>summary</conversation-checkpoint>" }] },
  { role: "user", content: [{ type: "text", text: "next" }] },
]

const setup = Effect.fn(function* (scenario: Scenario) {
  const agy = yield* TestAgy.fake(scenario)
  yield* TestAgy.addPlugin(agy.io)
  return { agy, run: chat(yield* TestAgy.languageModel()) }
})

const answer: Scenario = {
  turns: [
    { events: [{ type: "text", text: "answer" }] },
    {
      events: [
        { type: "mcp_tool", name: "lookup", arguments: { key: "a" } },
        { type: "text", text: "the summary" },
      ],
    },
  ],
}

describe("Antigravity compaction", () => {
  it.live("runs in the chat's agy session with tools refused, then the chat moves to a new one", () =>
    Effect.gen(function* () {
      const test = yield* setup(answer)
      yield* test.run(history)
      const parts = yield* test.run([...answered, ask], { kind: "compaction" })

      expect(TestAgy.text(parts)).toBe("the summary")
      expect(parts.some((part) => part.type === "tool-call")).toBe(false)
      expect(yield* test.agy.requests("session/new")).toHaveLength(1)
      expect((yield* test.agy.requests("session/prompt")).at(-1)!.prompt).toEqual([
        { type: "text", text: "Summarize the conversation." },
      ])
      const call = (yield* test.agy.entries).find((entry) => entry.event === "mcp_tool")
      expect(call.result).toMatchObject({ isError: true })

      yield* test.run(compacted)
      const sessions = yield* test.agy.requests("session/new")
      expect(sessions).toHaveLength(2)
      expect(JSON.stringify((yield* test.agy.requests("session/prompt")).at(-1)!.prompt)).toContain(
        "<conversation-checkpoint>",
      )
    }),
  )

  it.live("takes the results of a waiting turn with the request, without cancelling it", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        turns: [
          {
            events: [
              { type: "mcp_tool", name: "lookup", arguments: { key: "a" } },
              { type: "text", text: "the summary" },
            ],
          },
        ],
      })
      const called = yield* test.run(history)
      const parts = yield* test.run([...continuation(history, called, "value"), ask], { kind: "compaction" })

      expect(TestAgy.text(parts)).toBe("the summary")
      expect(yield* test.agy.requests("session/cancel")).toEqual([])
      expect(yield* test.agy.requests("session/prompt")).toHaveLength(1)
      const call = (yield* test.agy.entries).find((entry) => entry.event === "mcp_tool")
      expect(call.result.content.map((part: { text: string }) => part.text)).toEqual([
        "value",
        expect.stringContaining("Summarize the conversation."),
      ])

      yield* test.run(compacted)
      expect(yield* test.agy.requests("session/new")).toHaveLength(2)
    }),
  )

  it.live("summarizes an older part of the chat in its own process, leaving the chat's session alone", () =>
    Effect.gen(function* () {
      const test = yield* setup(answer)
      yield* test.run(history)
      // A background summary stops before the reply to what agy last received.
      yield* test.run([...history, ask], { kind: "compaction" })
      expect(yield* test.agy.requests("session/new")).toHaveLength(2)

      yield* test.run([...answered, { role: "user", content: [{ type: "text", text: "next" }] }])
      expect(yield* test.agy.requests("session/new")).toHaveLength(2)
      expect((yield* test.agy.requests("session/prompt")).at(-1)!.prompt).toEqual([{ type: "text", text: "next" }])
    }),
  )

  it.live("marks the session stale after a between-turns compaction even if the old history continues", () =>
    Effect.gen(function* () {
      const test = yield* setup(answer)
      yield* test.run(history)
      yield* test.run([...answered, ask], { kind: "compaction" })

      // Even if compaction was cancelled or not committed, the chat must not reuse the session with the summary turn.
      yield* test.run([...answered, { role: "user", content: [{ type: "text", text: "still here" }] }])
      expect(yield* test.agy.requests("session/new")).toHaveLength(2)
      expect(yield* test.agy.requests("session/resume")).toEqual([])
    }),
  )

  it.live("summarizes in its own process when the chat has no agy session", () =>
    Effect.gen(function* () {
      const test = yield* setup({ turns: [{ events: [{ type: "text", text: "the summary" }] }] })
      const parts = yield* test.run([...answered, ask], { kind: "compaction" })
      expect(TestAgy.text(parts)).toBe("the summary")
      expect(yield* test.agy.requests("session/new")).toHaveLength(1)
      // Side calls list no tools.
      expect((yield* test.agy.requests("session/new"))[0]!.mcpServers).toEqual([])
    }),
  )
})
