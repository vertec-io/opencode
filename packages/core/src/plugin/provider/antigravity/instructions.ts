export * as AntigravityInstructions from "./instructions.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { SystemPart } from "@opencode/ai/effect"
import { Effect, Option, Schema } from "effect"
import { AntigravitySystemPrompt } from "./language-model/system-prompt.js"
import { AntigravityProvider } from "./provider.js"

const KINDS = ["context", "generate", "compaction"] as const

const InstructionsMetadata = Schema.Struct({
  experimental: Schema.Struct({
    instructions: Schema.Array(Schema.Struct({ key: Schema.String, text: Schema.String })),
  }),
})

export const register = Effect.fn("AntigravityInstructions.register")(function* (ctx: Context) {
  yield* Effect.forEach(
    KINDS,
    (kind) =>
      ctx.session.hook(
        kind,
        (event) =>
          Effect.gen(function* () {
            const agent = yield* ctx.agent.get({ agentID: event.agent }).pipe(Effect.orDie)
            const role = agent.data.system ?? ""
            event.options[AntigravitySystemPrompt.AGENT_OPTION] = role
            // With excludeDefaultComponents on the harness agent, agy drops its built-in coding prompt. Keep
            // OpenCode's base prompt (system[0]) for the default agent, and skip it when the custom role already
            // supplies system[0] through AGENT_OPTION.
            event.options[AntigravitySystemPrompt.INSTRUCTIONS_OPTION] = instructions(
              role ? event.system.slice(1) : event.system,
            )
          }),
        { providerID: AntigravityProvider.ID },
      ),
    { discard: true },
  )
})

// agy adds the current time to each message, so OpenCode's date is left out. The harness agent drops agy's user and
// workspace info, so OpenCode's environment and base prompt stay.
function instructions(system: ReadonlyArray<SystemPart>) {
  const texts: string[] = []
  for (const part of system) {
    const metadata = Schema.decodeUnknownOption(InstructionsMetadata)(part.metadata)
    if (Option.isNone(metadata)) {
      texts.push(part.text)
      continue
    }
    for (const source of metadata.value.experimental.instructions) {
      if (source.key === "core/date") continue
      texts.push(source.text)
    }
  }
  return texts.join("\n\n")
}
