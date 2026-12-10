import type { LanguageModelV3FunctionTool, LanguageModelV3Message, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { AntigravityDrift } from "@opencode/core/plugin/provider/antigravity/sync/drift"
import { MAX_STEPS_PROMPT } from "@opencode/core/session/runner/max-steps"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { testEffect } from "../../../lib/effect"
import { PluginTestLayer } from "../../fixture"
import { chat, continuation, lookup } from "./lib/chat"
import { TestAgy } from "./lib/fake"

const it = testEffect(PluginTestLayer)

const base = {
  settings: {},
  directory: "/work",
  role: "",
  model: "gemini-3-pro",
  system: "runtime\n\ninstructions",
  tools: [lookup],
}
const other: LanguageModelV3FunctionTool = { ...lookup, name: "other" }
const decide = (next: Partial<typeof base>, told: Partial<typeof base> = {}) => {
  const launch = (change: Partial<typeof base>) => AntigravityDrift.launch({ ...base, ...change })
  return AntigravityDrift.changes(launch({}), launch(told), launch(next))
}

describe("AntigravityDrift", () => {
  test("keeps the process when nothing changed", () => {
    expect(decide({})).toEqual({ restart: [], toolsAdded: [], toolsRemoved: [], toolsChanged: [] })
  })

  test.each([
    ["settings", { settings: { apiKey: "key" } }],
    ["directory", { directory: "/elsewhere" }],
    ["agent", { role: "plan" }],
    ["tools-added", { tools: [lookup, other] }],
    ["tools-removed", { tools: [] }],
    ["tool-schema", { tools: [{ ...lookup, inputSchema: { type: "object" as const } }] }],
    ["system", { system: "runtime\n\n" + "x".repeat(9_000) }],
  ])("restarts for a %s change", (reason, change) => {
    expect(decide(change).restart).toEqual([reason])
  })

  test("restarts when the model changes along with the instructions that name it", () => {
    expect(decide({ model: "gemini-3-flash", system: "runtime\n\nother" }).restart).toEqual(["model"])
    expect(decide({ model: "gemini-3-flash" }).restart).toEqual([])
  })

  test("sends small instruction and description changes as a note, once", () => {
    const change = {
      system: "runtime\n\nnew rules",
      tools: [{ ...lookup, description: "Look up anything." }],
    }
    const first = decide(change)
    expect(first.restart).toEqual([])
    expect(first.note).toContain("Now in effect:\n\nnew rules")
    expect(first.note).toContain("No longer in effect:\n\ninstructions")
    expect(first.note).toContain("`lookup` is now:\nLook up anything.")
    expect(decide(change, change).note).toBeUndefined()
  })
})

const results = (entries: readonly { event?: string; result?: { content: { text?: string }[] } }[]) =>
  entries.flatMap((entry) => (entry.event === "mcp_tool" ? [entry.result!.content.map((part) => part.text)] : []))

const toolTurn = {
  turns: [
    {
      events: [
        { type: "mcp_tool" as const, name: "lookup", arguments: { key: "a" } },
        { type: "text" as const, text: "done" },
      ],
    },
  ],
}

describe("Antigravity process lifecycle", () => {
  it.live("keeps the process when the instructions drift, and tells agy once", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake()
      yield* TestAgy.addPlugin(agy.io)
      const run = chat(yield* TestAgy.languageModel())
      const history = TestAgy.prompt("one")
      yield* run(history, { instructions: "rules A" })
      const second = [...history, ...reply("two")]
      yield* run(second, { instructions: "rules B" })
      yield* run([...second, ...reply("three")], { instructions: "rules B" })

      expect(yield* agy.requests("session/new")).toHaveLength(1)
      expect(yield* agy.requests("session/resume")).toEqual([])
      const prompts = (yield* agy.requests("session/prompt")).map((params) => JSON.stringify(params.prompt))
      expect(prompts[1]).toContain("rules B")
      expect(prompts[1]).toContain("<system-update>")
      expect(prompts[2]).not.toContain("<system-update>")
    }),
  )

  it.live("restarts and resumes when a tool is added", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake()
      yield* TestAgy.addPlugin(agy.io)
      const run = chat(yield* TestAgy.languageModel())
      const history = TestAgy.prompt("one")
      yield* run(history)
      yield* run([...history, ...reply("two")], { tools: [lookup, other] })

      expect(yield* agy.requests("session/new")).toHaveLength(1)
      expect(yield* agy.requests("session/resume")).toHaveLength(1)
    }),
  )

  it.live("keeps the process and its tools at the step limit, and refuses calls", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({ turns: [{ events: [{ type: "text", text: "ok" }] }, ...toolTurn.turns] })
      yield* TestAgy.addPlugin(agy.io)
      const run = chat(yield* TestAgy.languageModel())
      const history = TestAgy.prompt("one")
      yield* run(history)
      const first = yield* run(
        [...history, ...reply("two"), { role: "assistant", content: [{ type: "text", text: MAX_STEPS_PROMPT }] }],
        { toolChoice: { type: "none" } },
      )

      expect(first.some((part) => part.type === "tool-call")).toBe(false)
      expect(yield* agy.requests("session/new")).toHaveLength(1)
      expect(yield* agy.requests("session/resume")).toEqual([])
      const prompt = JSON.stringify((yield* agy.requests("session/prompt")).at(-1)!.prompt)
      expect(prompt).toContain("MAXIMUM STEPS REACHED")
      expect(results(yield* agy.entries).at(-1)).toEqual([expect.stringContaining("disabled tools")])
    }),
  )

  it.live("puts the step limit note on the results of a waiting turn", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake(toolTurn)
      yield* TestAgy.addPlugin(agy.io)
      const run = chat(yield* TestAgy.languageModel())
      const history = TestAgy.prompt("one")
      const called = yield* run(history)
      yield* run(
        [
          ...continuation(history, called, "value"),
          { role: "assistant", content: [{ type: "text", text: MAX_STEPS_PROMPT }] },
        ],
        { toolChoice: { type: "none" } },
      )

      expect(yield* agy.requests("session/prompt")).toHaveLength(1)
      expect(results(yield* agy.entries)).toEqual([["value", expect.stringContaining("MAXIMUM STEPS REACHED")]])
    }),
  )

  it.live("labels what arrived while a tool ran by where it came from", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake(toolTurn)
      yield* TestAgy.addPlugin(agy.io)
      const run = chat(yield* TestAgy.languageModel())
      const history = TestAgy.prompt("one")
      const called = yield* run(history)
      yield* run([
        ...continuation(history, called, "value"),
        user("<system-update>\nskills changed\n</system-update>"),
        user("Instructions from: /work/sub/AGENTS.md\nbe brief"),
        user("also check b"),
      ])

      expect(results(yield* agy.entries)[0]![1]).toBe(
        [
          "OpenCode sent this system update while the tool ran:\n<system-update>\nskills changed\n</system-update>",
          "OpenCode loaded these instructions while the tool ran:\nInstructions from: /work/sub/AGENTS.md\nbe brief",
          "The user sent this while the tool ran:\nalso check b",
        ].join("\n"),
      )
    }),
  )
})

const user = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

// agy's reply to the last prompt, then the next message.
const reply = (next: string): LanguageModelV3Prompt => [
  { role: "assistant", content: [{ type: "text", text: "Hello from fake agy" }] },
  user(next),
]
