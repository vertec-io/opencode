import { AntigravityProvider } from "@opencode/core/plugin/provider/antigravity/provider"
import { Model } from "@opencode/core/model"
import { describe, expect, test } from "bun:test"

describe("Antigravity model catalog", () => {
  test("turns thought levels into variants and keeps unlisted models as deprecated", () => {
    const models = AntigravityProvider.merge(
      [{ id: "gemini-3-pro", name: "Gemini 3 Pro", efforts: ["low", "high"] }],
      [{ id: "gemini-2", name: "Gemini 2", efforts: [] }],
    ).map(AntigravityProvider.toModel)
    expect(models[0]?.variants).toEqual([
      { id: Model.VariantID.make("low"), settings: { effort: "low" } },
      { id: Model.VariantID.make("high"), settings: { effort: "high" } },
    ])
    expect(models.map((model) => model.status)).toEqual(["active", "deprecated"])
  })
})
