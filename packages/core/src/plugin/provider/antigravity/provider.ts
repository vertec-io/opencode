export * as AntigravityProvider from "./provider.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema, Stream, SubscriptionRef } from "effect"
import type { Config } from "../../../config.js"
import { Model } from "../../../model.js"
import { Provider } from "../../../provider.js"
import { foldSettings } from "../configured.js"
import { AntigravityACP } from "./agy/acp.js"
import type { AntigravityProbe } from "./agy/probe.js"
import type { AntigravityStatus } from "./agy/status.js"

export const ID = Provider.ID.antigravity
export const PACKAGE = "@opencode/antigravity-agent"

// The model list we keep between starts, so opencode can list models without running `agy`
const CatalogModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  efforts: Schema.Array(Schema.String),
  hidden: Schema.optionalKey(Schema.Boolean),
})
type CatalogModel = typeof CatalogModel.Type
const Catalog = Schema.Struct({ models: Schema.Array(CatalogModel) })
type Catalog = typeof Catalog.Type
const CATALOG_KEY = "models"

export const register = Effect.fn("AntigravityProvider.register")(function* (
  ctx: Context,
  status: AntigravityStatus.Interface,
) {
  const saved = Schema.decodeUnknownOption(Catalog)(yield* ctx.storage.get(CATALOG_KEY))
  const current = { catalog: Option.getOrElse(saved, (): Catalog => ({ models: [] })) }

  yield* ctx.provider.transform((editor) => {
    editor.add({
      info: { id: ID, name: "Antigravity Agent", activation: "auto", package: Provider.aisdk(PACKAGE) },
      models: current.catalog.models.map(toModel),
    })
  })

  yield* SubscriptionRef.changes(status.state).pipe(
    Stream.runForEach((state) =>
      Effect.gen(function* () {
        if (state.type !== "ready") return
        const next = { models: merge(state.probe.models, current.catalog.models) }
        if (JSON.stringify(next) === JSON.stringify(current.catalog)) return
        current.catalog = next
        yield* ctx.storage.set(CATALOG_KEY, current.catalog)
        yield* ctx.provider.reload()
      }),
    ),
    Effect.forkScoped,
  )

  // Without a saved list there is no model to pick, so the first message that would fill it can never be sent.
  if (current.catalog.models.length === 0 && (yield* ctx.integration.connection.active(ID))) {
    yield* status.refresh().pipe(Effect.forkScoped)
  }
})

// Config's own plugin puts `settings` on the provider only after this one starts, and the first login check must not
// run another `agy` than the configured one, so they also come from config directly.
export const settings = Effect.fn("AntigravityProvider.settings")(function* (
  ctx: Context,
  config: Option.Option<Config.Interface>,
) {
  const provider = yield* ctx.provider.get({ providerID: ID }).pipe(Effect.option)
  const entries = Option.isSome(config) ? yield* config.value.entries() : []
  return AntigravityACP.settings(foldSettings(entries, ID, Option.getOrUndefined(provider)?.data.settings))
})

// A chat may hold a model agy no longer lists, so none is dropped.
export function merge(models: readonly AntigravityProbe.Model[], saved: readonly CatalogModel[]): CatalogModel[] {
  const listed = models.map((model) => ({ id: model.id, name: model.name, efforts: model.efforts }))
  return [
    ...listed,
    ...saved
      .filter((model) => !listed.some((item) => item.id === model.id))
      .map((model) => ({ ...model, hidden: true })),
  ]
}

export function toModel(model: CatalogModel): Model.Info {
  const defaults = Model.Info.default(ID, Model.ID.make(model.id))
  return {
    ...defaults,
    name: model.name,
    // agy does not report limits before a prompt. 0 means unknown in OpenCode.
    limit: { context: defaults.limit.context, output: 0 },
    // OpenCode picks the title model by family (Model.small).
    family: model.id.includes("flash") ? Model.Family.make("gemini-flash") : undefined,
    capabilities: { tools: true, input: ["text", "image", "audio", "pdf"], output: ["text"] },
    variants: model.efforts.map((effort) => ({ id: Model.VariantID.make(effort), settings: { effort } })),
    // The Google account's plan covers usage.
    cost: [],
    status: model.hidden ? "deprecated" : defaults.status,
  }
}
