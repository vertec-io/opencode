export * as AntigravityStatus from "./status.js"

import { Effect, Semaphore, SubscriptionRef } from "effect"
import { AntigravityACP } from "./acp.js"
import { AntigravityError } from "./errors.js"
import type { AntigravityIO } from "./io.js"
import { AntigravityProbe } from "./probe.js"

export type State =
  // Nothing has looked at `agy` yet
  | { readonly type: "unknown" }
  | { readonly type: "checking" }
  | { readonly type: "missing" }
  | { readonly type: "unauthenticated" }
  | { readonly type: "failed"; readonly message: string }
  | { readonly type: "ready"; readonly probe: AntigravityProbe.Result }

export interface Interface {
  readonly state: SubscriptionRef.SubscriptionRef<State>
  readonly refresh: () => Effect.Effect<void>
  // What a chat's own process found when it started
  readonly report: (next: State) => Effect.Effect<void>
}

export const make = Effect.fn("AntigravityStatus.make")(function* (
  io: AntigravityIO.Interface,
  settings: () => Effect.Effect<AntigravityACP.Settings>,
) {
  const state = yield* SubscriptionRef.make<State>({ type: "unknown" })
  const lock = yield* Semaphore.make(1)

  // Serialized so a reconnect checks again after startup, rather than racing it with an older result.
  const refresh = Effect.fn("AntigravityStatus.refresh")(function* () {
    yield* SubscriptionRef.update(
      state,
      (current): State => (current.type === "unknown" ? { type: "checking" } : current),
    )
    const connection = AntigravityACP.connection(io, yield* settings())
    if (!connection) return yield* SubscriptionRef.set(state, { type: "missing" })
    const next = yield* Effect.tryPromise({
      try: (signal) => AntigravityProbe.run(connection, signal),
      catch: AntigravityError.from,
    }).pipe(
      Effect.map((probe): State => ({ type: "ready", probe })),
      Effect.catch((error) => {
        if (error instanceof AntigravityError.AuthRequired) return Effect.succeed<State>({ type: "unauthenticated" })
        return Effect.logWarning("Antigravity login check failed", { cause: error }).pipe(
          Effect.as<State>({ type: "failed", message: error.message }),
        )
      }),
    )
    yield* SubscriptionRef.set(state, next)
  }, lock.withPermit)

  const report = (next: State) => SubscriptionRef.set(state, next)

  return { state, refresh, report } satisfies Interface
})
