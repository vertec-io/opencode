export * as AntigravityAISDK from "./aisdk.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { AntigravityACP } from "./agy/acp.js"
import type { AntigravitySessions } from "./agy/sessions.js"
import { AntigravityLanguageModel } from "./language-model/antigravity-language-model.js"
import { AntigravityProvider } from "./provider.js"

export const register = Effect.fn("AntigravityAISDK.register")(function* (
  ctx: Context,
  sessions: AntigravitySessions.Interface,
) {
  const context = yield* Effect.context<never>()
  const run = Effect.runPromiseWith(context)
  yield* ctx.aisdk.hook(
    "sdk",
    (evt) =>
      Effect.sync(() => {
        if (evt.package !== AntigravityProvider.PACKAGE) return
        // opencode spreads the model's settings into options
        const settings = AntigravityACP.settings(evt.options)
        const dependencies: AntigravityLanguageModel.Dependencies = {
          run: (request, signal) => run(sessions.run(request), { signal }),
        }
        evt.sdk = {
          languageModel: (modelID: string) => new AntigravityLanguageModel.Model(modelID, dependencies, settings),
        }
      }),
    { providerID: AntigravityProvider.ID },
  )
})
