export * as AntigravityIntegration from "./integration.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Stream, SubscriptionRef } from "effect"
import type { IntegrationConnection } from "../../../integration/connection.js"
import { ProviderRefresh } from "../refresh.js"
import { AntigravityError } from "./agy/errors.js"
import type { AntigravityStatus } from "./agy/status.js"
import { AntigravityProvider } from "./provider.js"

export const METHOD_ID = "antigravity-login"

// The login method only records that the user chose Antigravity. The login itself belongs to `agy`, and the plugin
// never sees a token.
export const register = Effect.fn("AntigravityIntegration.register")(function* (
  ctx: Context,
  status: AntigravityStatus.Interface,
) {
  yield* ctx.integration.transform((editor) => {
    editor.update(AntigravityProvider.ID, (integration) => {
      integration.name = "Antigravity Agent"
    })
    editor.method.update({
      integrationID: AntigravityProvider.ID,
      method: { id: METHOD_ID, type: "external", label: "Antigravity CLI login (agy login)" },
    })
  })

  yield* SubscriptionRef.changes(status.state).pipe(
    Stream.runForEach((state) =>
      Effect.gen(function* () {
        if (state.type === "unknown" || state.type === "checking") return
        const connection = yield* ctx.integration.connection.active(AntigravityProvider.ID)
        if (!connection) return
        yield* ctx.integration.connection.status({
          integrationID: AntigravityProvider.ID,
          connection,
          status: problem(state),
        })
      }),
    ),
    Effect.forkScoped,
  )

  // Check again when the user connects, since they may have just run `agy login`.
  yield* ProviderRefresh.onSwitch(AntigravityProvider.ID, status.refresh({ force: true }))
})

function problem(state: AntigravityStatus.State): IntegrationConnection.Status | undefined {
  if (state.type === "missing")
    return { status: "needs_auth", message: AntigravityError.MISSING, url: "https://antigravity.google" }
  if (state.type === "unauthenticated") return { status: "needs_auth", message: AntigravityError.SIGN_IN }
  if (state.type === "failed") return { status: "needs_auth", message: state.message }
  return undefined
}
