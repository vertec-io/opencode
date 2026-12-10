import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Stream } from "effect"
import { AntigravityIO } from "./agy/io.js"
import { AntigravitySessions } from "./agy/sessions.js"
import { AntigravityStatus } from "./agy/status.js"
import { AntigravityAISDK } from "./aisdk.js"
import { AntigravityInstructions } from "./instructions.js"
import { AntigravityIntegration } from "./integration.js"
import { AntigravityPermit } from "./permit.js"
import { AntigravityProvider } from "./provider.js"
import { AntigravitySessionHooks } from "./session.js"
import { Config } from "../../../config.js"
import { Environment } from "../../../environment/index.js"
import { Flag } from "../../../flag.js"
import type { PluginInternal } from "../../internal.js"

export const ID = "opencode.provider.antigravity"

// Tests pass an AntigravityIO that runs a fake `agy`. The registry lives outside setup's scope, so a reload can adopt
// its processes.
export const make = (io: AntigravityIO.Interface, registry = AntigravitySessions.registry()) =>
  define({
    id: ID,
    effect: Effect.fn("Antigravity.Plugin")(function* (ctx) {
      if (!(yield* Flag.enabled("antigravity_agent"))) return
      // Antigravity runs the local `agy` binary, so skip it where opencode cannot start local processes.
      const environment = yield* Effect.serviceOption(Environment.Service)
      if (Option.isSome(environment) && !environment.value.local) return

      const config = yield* Effect.serviceOption(Config.Service)
      const status = yield* AntigravityStatus.make(
        io,
        () => AntigravityProvider.settings(ctx, config),
        () => AntigravityProvider.saved(ctx),
      )
      const sessions = yield* registry.attach({
        io,
        status,
        storage: ctx.storage,
        directory: ctx.location.directory,
        permit: yield* AntigravityPermit.make(ctx),
      })
      yield* ctx.event
        .subscribe({
          types: [
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.deleted",
          ],
        })
        .pipe(
          Stream.runForEach((event) =>
            event.type === "session.deleted"
              ? sessions.remove(event.data.sessionID)
              : sessions.idle(event.data.sessionID),
          ),
          Effect.forkScoped({ startImmediately: true }),
        )
      // A finished subagent is rarely messaged again, so its process stops without waiting for IDLE_MS.
      yield* ctx.session.hook("experimental.idle", (event) =>
        Effect.gen(function* () {
          if (event.background.length > 0) return
          const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
          if (Option.isSome(session) && session.value.parentID) yield* sessions.retire(event.sessionID)
        }),
      )
      yield* AntigravityProvider.register(ctx, status)
      yield* AntigravityIntegration.register(ctx, status)
      yield* AntigravityAISDK.register(ctx, sessions)
      yield* AntigravitySessionHooks.register(ctx)
      yield* AntigravityInstructions.register(ctx)
    }),
  } satisfies PluginInternal.InternalPlugin)

export const AntigravityAgentPlugin = make(AntigravityIO.real)
