export * as AntigravityPermit from "./permit.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Session as SessionSchema } from "@opencode/schema/session"
import { Cause, Effect } from "effect"
import { Agent } from "../../../agent.js"
import { FileAccess } from "../../../file-access.js"
import { PermissionPolicy } from "../../../permission/policy.js"
import { Session } from "../../../session.js"
import type { AntigravitySessions } from "./agy/sessions.js"
import { AntigravityPermission } from "./tools/permission.js"

// Answers agy's permission requests with OpenCode's rules, prompting the user when they say to ask.
export const make = Effect.fn("AntigravityPermit.make")(function* (ctx: Context) {
  const access = yield* FileAccess.Service
  const sessions = yield* Session.Service
  const agents = yield* Agent.Service
  const run = Effect.runPromiseWith(yield* Effect.context<never>())
  const permit: AntigravitySessions.Permit = (sessionID, call, signal) => {
    const id = SessionSchema.ID.make(sessionID)
    return run(
      Effect.gen(function* () {
        const checks = yield* AntigravityPermission.checks(call, {
          access,
          policy: Effect.gen(function* () {
            const session = yield* sessions.get(id)
            const agent = yield* agents.resolve(session.agent)
            return PermissionPolicy.fromRules(agent?.permissions ?? [], session.permissions ?? [])
          }),
        })
        yield* Effect.forEach(
          checks,
          (check) => ctx.permission.assert({ ...check, sessionID: id, metadata: { ...call.input, title: call.title } }),
          { discard: true },
        )
        return "allow" as const
      }).pipe(
        Effect.catchCause((cause) => {
          // A plain rejection arrives as a defect. It stops the turn, as it does for OpenCode's own tools.
          const error = Cause.squash(cause)
          const declined =
            typeof error === "object" && error !== null && "_tag" in error && error._tag === "Permission.DeclinedError"
          return Effect.succeed(declined ? ("stop" as const) : ("reject" as const))
        }),
      ),
      { signal },
    )
  }
  return permit
})
