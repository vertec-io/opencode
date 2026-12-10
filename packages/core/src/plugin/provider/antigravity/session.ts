export * as AntigravitySessionHooks from "./session.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { AntigravityRequestKind } from "./language-model/request-kind.js"
import { AntigravityProvider } from "./provider.js"
import { ProviderToolErrors } from "../tool-errors.js"

export const register = Effect.fn("AntigravitySessionHooks.register")(function* (ctx: Context) {
  yield* ctx.session.hook(
    "model.request",
    (event) =>
      Effect.sync(() => {
        event.headers[AntigravityRequestKind.HEADER] = event.kind
      }),
    { providerID: AntigravityProvider.ID },
  )
  yield* ctx.session.hook(
    "context",
    (event) =>
      Effect.sync(() => {
        delete event.options.maxTokens
        event.messages = ProviderToolErrors.flag(event.messages, AntigravityProvider.ID)
      }),
    { providerID: AntigravityProvider.ID },
  )
  // agy retries API failures itself, and a replayed turn would run its tools again.
  yield* ctx.session.hook(
    "retry",
    (event) =>
      Effect.sync(() => {
        event.decision = { retry: false }
      }),
    { providerID: AntigravityProvider.ID },
  )
})
