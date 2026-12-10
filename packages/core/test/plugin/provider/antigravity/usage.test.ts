import type { PromptResponse } from "@agentclientprotocol/sdk"
import { ConvertAcpStream } from "@opencode/core/plugin/provider/antigravity/language-model/convert-acp-stream"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { testEffect } from "../../../lib/effect"
import { PluginTestLayer } from "../../fixture"
import { TestAgy } from "./lib/fake"

// Counts reported by agy 1.5.28. `used` is one model call's input plus output.
const single = {
  inputTokens: 10359,
  outputTokens: 206,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  thoughtTokens: 204,
  totalTokens: 10565,
}
const multi = {
  inputTokens: 14989,
  outputTokens: 410,
  cachedReadTokens: 21168,
  cachedWriteTokens: 0,
  thoughtTokens: 296,
  totalTokens: 36567,
}

function finish(used: number[], response?: PromptResponse["usage"]) {
  const convert = ConvertAcpStream.make()
  for (const value of used)
    convert({ type: "update", update: { sessionUpdate: "usage_update", used: value, size: 1_048_576 } })
  const [part] = convert({ type: "done", response: { stopReason: "end_turn", usage: response } })
  if (part?.type !== "finish") throw new Error("expected a finish part")
  return part.usage
}

describe("Antigravity usage", () => {
  test("reports one model call exactly", () => {
    expect(finish([0, 10565], single)).toEqual({
      inputTokens: { total: 10359, noCache: 10359, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 206, reasoning: 204, text: 2 },
    })
  })

  test("counts cached input on top of agy's input count", () => {
    expect(
      finish([1_000], { inputTokens: 100, cachedReadTokens: 880, outputTokens: 20, totalTokens: 1_000 }).inputTokens,
    ).toEqual({ total: 980, noCache: 100, cacheRead: 880, cacheWrite: undefined })
  })

  test("reports the context of a turn with several model calls, not their sum", () => {
    expect(finish([0, 10695, 12907, 12965], multi)).toEqual({
      inputTokens: { total: 12555, noCache: 5205, cacheRead: 7350, cacheWrite: 0 },
      outputTokens: { total: 410, reasoning: 296, text: 114 },
    })
  })

  // OpenCode's earlier steps got the earlier updates, so the last step can see only one.
  test("recognises a summed response from the latest update alone", () => {
    expect(finish([12965], multi).inputTokens.total).toBe(12965 - 410)
  })

  test("ignores the 0 a new session reports", () => {
    const convert = ConvertAcpStream.make()
    convert({ type: "update", update: { sessionUpdate: "usage_update", used: 0, size: 1_048_576 } })
    expect(convert({ type: "boundary" })).toMatchObject([{ usage: { inputTokens: { total: undefined } } }])
    expect(finish([0], single).inputTokens.total).toBe(10359)
  })
})

const it = testEffect(PluginTestLayer)

describe("Antigravity usage from a running turn", () => {
  it.live("finishes a turn of several model calls with the latest context size", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({
        turns: [
          {
            events: [
              { type: "usage", used: 10695, size: 1_048_576 },
              { type: "text", text: "done" },
              { type: "usage", used: 12965, size: 1_048_576 },
            ],
            usage: multi,
          },
        ],
      })
      yield* TestAgy.addPlugin(agy.io)
      yield* TestAgy.connect
      const parts = yield* TestAgy.step(yield* TestAgy.languageModel(), TestAgy.prompt("go"))
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        usage: { inputTokens: { total: 12555, noCache: 5205, cacheRead: 7350 }, outputTokens: { total: 410 } },
      })
    }),
  )
})
