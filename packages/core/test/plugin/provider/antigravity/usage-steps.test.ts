import type { LanguageModelV3Usage } from "@ai-sdk/provider"
import type { PromptResponse } from "@agentclientprotocol/sdk"
import type { AntigravitySession } from "@opencode/core/plugin/provider/antigravity/agy/session"
import { AntigravityUsage } from "@opencode/core/plugin/provider/antigravity/language-model/usage"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { testEffect } from "../../../lib/effect"
import { PluginTestLayer } from "../../fixture"
import { TestAgy } from "./lib/fake"

const used = (value: number): AntigravitySession.Event => ({
  type: "update",
  update: { sessionUpdate: "usage_update", used: value, size: 1_048_576 },
})
const call = (key: string): AntigravitySession.Event => ({ type: "mcp", id: key, name: "lookup", input: { key } })
const boundary: AntigravitySession.Event = { type: "boundary" }
const done = (usage?: PromptResponse["usage"]): AntigravitySession.Event => ({
  type: "done",
  response: { stopReason: "end_turn", usage },
})

// Counts agy 1.5.28 reported for a turn of four model calls, one of which made two tool calls.
const live = {
  inputTokens: 14454,
  outputTokens: 259,
  cachedReadTokens: 12050,
  cachedWriteTokens: 0,
  thoughtTokens: 134,
  totalTokens: 26763,
}
const turn = [
  used(3951),
  call("one"),
  boundary,
  used(5516),
  call("two"),
  boundary,
  used(7118),
  call("three"),
  boundary,
  call("four"),
  boundary,
  used(10178),
  done(live),
]

function steps(events: AntigravitySession.Event[], tracker = AntigravityUsage.make()) {
  tracker.begin()
  return events.flatMap((event) => tracker.observe(event) ?? [])
}

const sum = (usage: LanguageModelV3Usage[], of: (usage: LanguageModelV3Usage) => number | undefined) =>
  usage.reduce((total, item) => total + (of(item) ?? 0), 0)

function consistent(usage: LanguageModelV3Usage) {
  const input = usage.inputTokens
  if (input.total === undefined) return
  expect((input.noCache ?? 0) + (input.cacheRead ?? 0) + (input.cacheWrite ?? 0)).toBe(input.total)
  expect(Math.min(input.noCache ?? 0, input.cacheRead ?? 0, usage.outputTokens.total ?? 0)).toBeGreaterThanOrEqual(0)
}

describe("Antigravity usage across the steps of a turn", () => {
  test("counts the previous step's context as cached and only the growth as new", () => {
    const usage = steps(turn)
    usage.forEach(consistent)
    expect(usage.map((item) => item.inputTokens.cacheRead)).toEqual([undefined, 3951, 5516, undefined, 7118])
    // Each step's input and its own output make up the context after its model call.
    expect([usage[0]!, usage[1]!, usage[2]!].map((item) => item.inputTokens.total! + item.outputTokens.total!)).toEqual(
      [3951, 5516, 7118],
    )
  })

  test("keeps the turn's output and reasoning sums exact", () => {
    const usage = steps(turn)
    expect(sum(usage, (item) => item.outputTokens.total)).toBe(259)
    expect(sum(usage, (item) => item.outputTokens.reasoning)).toBe(134)
  })

  test("leaves the last step's input at the context besides its own output", () => {
    const last = steps([
      used(1000),
      call("one"),
      boundary,
      used(2000),
      {
        type: "update",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(40) } },
      },
      done({ inputTokens: 1500, cachedReadTokens: 1000, outputTokens: 5000, thoughtTokens: 4000, totalTokens: 7500 }),
    ]).at(-1)!
    // The turn's output dwarfs this step's own, which shows 10 tokens.
    expect(last.inputTokens).toEqual({ total: 1990, noCache: 990, cacheRead: 1000, cacheWrite: 0 })
    consistent(last)
  })

  test("records nothing for a tool call of the same model call as the step before", () => {
    expect(steps(turn)[3]!.inputTokens.total).toBeUndefined()
    expect(steps(turn)[3]!.outputTokens.total).toBeUndefined()
  })

  test("takes the context the previous turn ended with as cached", () => {
    const tracker = AntigravityUsage.make()
    steps(turn, tracker)
    const usage = steps([used(10_400), call("five"), boundary], tracker)
    expect(usage[0]!.inputTokens.cacheRead).toBe(10178)
  })

  test("reports nothing for a step before any usage update", () => {
    const usage = steps([call("one"), boundary, used(500), done()])
    expect(usage[0]!.inputTokens.total).toBeUndefined()
    expect(usage[1]!.inputTokens.total).toBe(500)
  })

  test("never goes negative when the estimates exceed what agy reports", () => {
    const thinking: AntigravitySession.Event = {
      type: "update",
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "x".repeat(4000) } },
    }
    const usage = steps([
      used(100),
      thinking,
      call("one"),
      boundary,
      used(200),
      done({ inputTokens: 200, outputTokens: 10, thoughtTokens: 5, totalTokens: 210 }),
    ])
    usage.forEach(consistent)
    expect(usage[1]!.outputTokens.total).toBe(0)
    expect(usage[0]!.inputTokens.total).toBeGreaterThanOrEqual(0)
  })
})

const it = testEffect(PluginTestLayer)

describe("Antigravity usage from a running turn with tool calls", () => {
  it.live("carries the context from each step to the next", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({
        turns: [
          {
            events: [
              { type: "usage", used: 3951, size: 1_048_576 },
              { type: "mcp_tool", name: "lookup", arguments: { key: "one" } },
              { type: "usage", used: 5516, size: 1_048_576 },
              { type: "text", text: "done" },
            ],
            usage: { inputTokens: 5000, outputTokens: 200, cachedReadTokens: 4000, totalTokens: 9200 },
          },
        ],
      })
      yield* TestAgy.addPlugin(agy.io)
      yield* TestAgy.connect
      const model = yield* TestAgy.languageModel()
      const first = yield* TestAgy.step(model, TestAgy.prompt("go"))
      const called = first.find((part) => part.type === "tool-call")!
      const second = yield* TestAgy.step(model, [
        ...TestAgy.prompt("go"),
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: called.toolCallId, toolName: "lookup", input: { key: "one" } }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: called.toolCallId,
              toolName: "lookup",
              output: { type: "text", value: "marker" },
            },
          ],
        },
      ])
      const usage = [first, second].map((parts) => {
        const finish = parts.at(-1)!
        if (finish.type !== "finish") throw new Error("expected a finish part")
        consistent(finish.usage)
        return finish.usage
      })
      expect(usage[1]!.inputTokens.cacheRead).toBe(3951)
      expect(sum(usage, (item) => item.outputTokens.total)).toBe(200)
    }),
  )
})
