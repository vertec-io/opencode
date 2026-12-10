import { KV } from "@opencode/core/kv"
import { PluginHost } from "@opencode/core/plugin/host"
import { AntigravityACP } from "@opencode/core/plugin/provider/antigravity/agy/acp"
import { AntigravityProbe } from "@opencode/core/plugin/provider/antigravity/agy/probe"
import { ID } from "@opencode/core/plugin/provider/antigravity/index"
import { AntigravityProvider } from "@opencode/core/plugin/provider/antigravity/provider"
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { eventually } from "../../../lib/eventually"
import { testEffect } from "../../../lib/effect"
import { PluginTestLayer } from "../../fixture"
import type { Scenario } from "./fixtures/fake-agy"
import { TestAgy } from "./lib/fake"

const it = testEffect(PluginTestLayer)

const probe = Effect.fn(function* (scenario: Scenario, usageWaitMs: number) {
  const agy = yield* TestAgy.fake(scenario)
  const connection = AntigravityACP.connection(agy.io, {})!
  return yield* Effect.promise((signal) => AntigravityProbe.run(connection, signal, { usageWaitMs }))
})

describe("Antigravity context windows", () => {
  it.live("reads each model's window, keeping the previous one when agy reports no change", () =>
    Effect.gen(function* () {
      const scenario: Scenario = {
        // Sent at once, so the wait below leaves a wide margin on a loaded machine.
        usageDelayMs: 0,
        // The session opens on a model that is not first in the list.
        defaultModel: "b",
        models: [
          { id: "a", name: "A", contextWindow: 1_000_000 },
          { id: "b", name: "B", contextWindow: 1_048_576 },
          { id: "c", name: "C", contextWindow: 1_048_576 },
          { id: "d", name: "D", contextWindow: 1_000_000 },
          { id: "e", name: "E", contextWindow: 1_000_000 },
        ],
      }
      const result = yield* probe(scenario, 200)
      expect(result.models.map((model) => model.contextWindow)).toEqual([
        1_000_000, 1_048_576, 1_048_576, 1_000_000, 1_000_000,
      ])
    }),
  )

  it.live("leaves the window unknown for an agent that reports none", () =>
    Effect.gen(function* () {
      const result = yield* probe({}, 20)
      expect(result.models.map((model) => model.contextWindow)).toEqual([undefined, undefined])
    }),
  )

  it.live("gives no model a window that arrived after the wait for it", () =>
    Effect.gen(function* () {
      const result = yield* probe(
        {
          lateFirstUsage: true,
          models: [
            { id: "a", name: "A", contextWindow: 1_048_576 },
            { id: "b", name: "B", contextWindow: 1_000_000 },
          ],
        },
        20,
      )
      expect(result.models.map((model) => model.contextWindow)).toEqual([undefined, undefined])
    }),
  )

  it.effect("uses the reported window, and keeps the saved one when a check reports none", () =>
    Effect.sync(() => {
      const saved = [{ id: "a", name: "A", efforts: [], contextWindow: 1_048_576 }]
      const kept = AntigravityProvider.merge([{ id: "a", name: "A", efforts: [] }], saved)
      expect(kept.map(AntigravityProvider.toModel)[0]?.limit.context).toBe(1_048_576)
      const changed = AntigravityProvider.merge([{ id: "a", name: "A", efforts: [], contextWindow: 1_000_000 }], saved)
      expect(changed[0]?.contextWindow).toBe(1_000_000)
      expect(AntigravityProvider.toModel({ id: "b", name: "B", efforts: [] }).limit.context).toBe(200_000)
    }),
  )

  it.live("checks a list saved without context windows again at startup", () =>
    Effect.gen(function* () {
      const storage = PluginHost.storage(yield* KV.Service, ID)
      yield* storage.set("models", { models: [{ id: "gemini-3-pro", name: "Gemini 3 Pro", efforts: [] }] })
      yield* TestAgy.connect
      const agy = yield* TestAgy.fake({
        models: [{ id: "gemini-3-pro", name: "Gemini 3 Pro", contextWindow: 1_048_576 }],
      })
      yield* TestAgy.addPlugin(agy.io)
      const models = yield* eventually(TestAgy.models, (models) => models[0]?.limit.context === 1_048_576)
      expect(models).toHaveLength(1)
      expect(yield* storage.get("models")).toHaveProperty("models.0.contextWindow", 1_048_576)
    }),
  )
})
