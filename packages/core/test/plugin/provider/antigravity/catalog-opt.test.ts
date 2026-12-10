import { KV } from "@opencode/core/kv"
import { Model } from "@opencode/core/model"
import { PluginHost } from "@opencode/core/plugin/host"
import { AntigravityStatus } from "@opencode/core/plugin/provider/antigravity/agy/status"
import { ID } from "@opencode/core/plugin/provider/antigravity/index"
import { AntigravityProvider } from "@opencode/core/plugin/provider/antigravity/provider"
import { describe, expect } from "bun:test"
import { Effect, SubscriptionRef } from "effect"
import { eventually } from "../../../lib/eventually"
import { testEffect } from "../../../lib/effect"
import { PluginTestLayer } from "../../fixture"
import type { Scenario } from "./fixtures/fake-agy"
import { TestAgy } from "./lib/fake"

const it = testEffect(PluginTestLayer)

const known = {
  version: "1.5.28",
  checkedAt: 1,
  models: [{ id: "gemini-3-pro", name: "Gemini 3 Pro", efforts: ["low", "high"], contextWindow: 1_048_576 }],
}

const storage = Effect.gen(function* () {
  return PluginHost.storage(yield* KV.Service, ID)
})

// One check against a fake agy, with what agy was asked.
const check = Effect.fn(function* (scenario: Scenario, options?: { force?: boolean }) {
  const agy = yield* TestAgy.fake(scenario)
  const status = yield* AntigravityStatus.make(
    agy.io,
    () => Effect.succeed({}),
    () => Effect.succeed(known),
  )
  yield* status.refresh(options)
  const entries = yield* agy.entries
  return {
    state: yield* SubscriptionRef.get(status.state),
    sessions: entries.filter((entry) => entry.event === "session").length,
  }
})

describe("Antigravity saved model list", () => {
  it.live("confirms a recent list without opening a session", () =>
    Effect.gen(function* () {
      const result = yield* check({})
      expect(result.state).toEqual({ type: "ready", probe: known })
      expect(result.sessions).toBe(0)
    }),
  )

  it.live("looks at every model again after an agy update, or when forced", () =>
    Effect.gen(function* () {
      const updated = yield* check({ version: "1.6.0" })
      expect(updated.state).toMatchObject({ type: "ready", probe: { version: "1.6.0" } })
      expect(updated.sessions).toBe(1)
      expect((yield* check({}, { force: true })).sessions).toBe(1)
    }),
  )

  it.live("still notices a signed out agy", () =>
    Effect.gen(function* () {
      expect((yield* check({ auth: "required" })).state).toEqual({ type: "unauthenticated" })
    }),
  )

  it.live("a chat after a restart opens no extra session while the list is recent", () =>
    Effect.gen(function* () {
      const checkedAt = Date.now()
      yield* (yield* storage).set("models", { ...known, checkedAt })
      const agy = yield* TestAgy.fake()
      yield* TestAgy.addPlugin(agy.io)
      yield* TestAgy.step(yield* TestAgy.languageModel(), TestAgy.prompt("hi"))
      const entries = yield* eventually(agy.entries, (entries) =>
        entries.some((entry) => entry.method === "session/list"),
      )
      // Only the chat's own session
      expect(entries.filter((entry) => entry.event === "session")).toHaveLength(1)
      expect(yield* (yield* storage).get("models")).toMatchObject({ checkedAt })
    }),
  )

  it.live("an old list is read again and dated", () =>
    Effect.gen(function* () {
      const checkedAt = Date.now() - 25 * 60 * 60 * 1000
      yield* (yield* storage).set("models", { ...known, checkedAt })
      yield* TestAgy.connect
      const agy = yield* TestAgy.fake({
        models: [{ id: "gemini-3-pro", name: "Renamed", contextWindow: 1_048_576 }],
      })
      yield* TestAgy.addPlugin(agy.io)
      yield* TestAgy.step(yield* TestAgy.languageModel(), TestAgy.prompt("hi"))
      yield* eventually(TestAgy.models, (models) => models[0]?.name === "Renamed")
      const stored = yield* (yield* storage).get("models")
      expect(stored).toMatchObject({ version: "1.5.28" })
      expect((stored as { checkedAt: number }).checkedAt).toBeGreaterThan(checkedAt)
    }),
  )
})

describe("Antigravity small model and effort", () => {
  it.live("names sessions with carbon, which has a low variant", () =>
    Effect.gen(function* () {
      yield* TestAgy.connect
      const agy = yield* TestAgy.fake({
        models: ["neon", "carbon", "hydrogen"].map((name) => ({
          id: `gemini-4-${name}`,
          name,
          thoughtLevels: ["low", "medium", "high"],
          contextWindow: 1_048_576,
        })),
      })
      yield* TestAgy.addPlugin(agy.io)
      yield* eventually(TestAgy.models, (models) => models.length === 3)
      const small = yield* (yield* Model.Service).small(AntigravityProvider.ID)
      expect(String(small?.id)).toBe("gemini-4-carbon")
      expect(small?.variants.map((variant) => String(variant.id))).toContain("low")
    }),
  )

  it.effect("leaves the default thought level to agy", () =>
    Effect.sync(() => {
      const model = AntigravityProvider.toModel({ id: "gemini-4-neon", name: "Neon", efforts: ["low", "high"] })
      expect(model.settings?.effort).toBeUndefined()
    }),
  )
})
