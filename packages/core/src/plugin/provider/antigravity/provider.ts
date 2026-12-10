export * as AntigravityProvider from "./provider.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Clock, Duration, Effect, Option, Schema, Stream, SubscriptionRef } from "effect"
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
  contextWindow: Schema.optionalKey(Schema.Number),
  hidden: Schema.optionalKey(Schema.Boolean),
})
type CatalogModel = typeof CatalogModel.Type
const Catalog = Schema.Struct({
  models: Schema.Array(CatalogModel),
  // The agy version that listed them, and when it was last asked about every one
  version: Schema.optionalKey(Schema.String),
  checkedAt: Schema.optionalKey(Schema.Number),
})
type Catalog = typeof Catalog.Type
const CATALOG_KEY = "models"
// agy can gain models without an update, so a saved list is only trusted this long.
const CATALOG_TTL = Duration.hours(24)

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
        // Another project folder may have saved models since this one loaded
        const stored = Schema.decodeUnknownOption(Catalog)(yield* ctx.storage.get(CATALOG_KEY))
        const next: Catalog = {
          models: merge(state.probe.models, Option.getOrElse(stored, () => current.catalog).models),
          ...(state.probe.version === undefined ? {} : { version: state.probe.version }),
          ...(state.probe.checkedAt === undefined ? {} : { checkedAt: state.probe.checkedAt }),
        }
        if (JSON.stringify(next) === JSON.stringify(current.catalog)) return
        const changed = JSON.stringify(next.models) !== JSON.stringify(current.catalog.models)
        current.catalog = next
        yield* ctx.storage.set(CATALOG_KEY, current.catalog)
        if (changed) yield* ctx.provider.reload()
      }),
    ),
    Effect.forkScoped,
  )

  // Without a saved list there is no model to pick, so the first message that would fill it can never be sent. A list
  // saved without context windows is checked again for them.
  if (incomplete(current.catalog) && (yield* ctx.integration.connection.active(ID))) {
    yield* status.refresh().pipe(Effect.forkScoped)
  }
})

const incomplete = (catalog: Catalog) =>
  catalog.models.length === 0 || catalog.models.some((model) => !model.hidden && model.contextWindow === undefined)

// The saved list as a check's result, while it is complete and recent enough to stand in for one.
export const saved = Effect.fn("AntigravityProvider.saved")(function* (ctx: Context) {
  const stored = Schema.decodeUnknownOption(Catalog)(yield* ctx.storage.get(CATALOG_KEY))
  if (Option.isNone(stored)) return
  const catalog = stored.value
  if (catalog.checkedAt === undefined || incomplete(catalog)) return
  if ((yield* Clock.currentTimeMillis) - catalog.checkedAt > Duration.toMillis(CATALOG_TTL)) return
  return {
    version: catalog.version,
    checkedAt: catalog.checkedAt,
    models: catalog.models.filter((model) => !model.hidden),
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
  const listed = models.map((model) => {
    const contextWindow = model.contextWindow ?? saved.find((item) => item.id === model.id)?.contextWindow
    return {
      id: model.id,
      name: model.name,
      efforts: model.efforts,
      ...(contextWindow === undefined ? {} : { contextWindow }),
    }
  })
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
    // agy reports context windows before a prompt, but not output limits. 0 means unknown in OpenCode.
    limit: { context: model.contextWindow ?? defaults.limit.context, output: 0 },
    // OpenCode picks the title model by family (Model.small).
    family: family(model.id),
    capabilities: { tools: true, input: ["text", "image", "audio", "pdf"], output: ["text"] },
    variants: model.efforts.map((effort) => ({ id: Model.VariantID.make(effort), settings: { effort } })),
    // The Google account's plan covers usage.
    cost: [],
    status: model.hidden ? "deprecated" : defaults.status,
  }
}

function family(id: string) {
  // Carbon is agy's lightest model, so it names sessions.
  if (id.includes("flash-lite") || id.includes("carbon")) return Model.Family.make("gemini-flash-lite")
  if (id.includes("flash")) return Model.Family.make("gemini-flash")
  if (id.includes("haiku")) return Model.Family.make("claude-haiku")
  return undefined
}
