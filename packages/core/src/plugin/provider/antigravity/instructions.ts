export * as AntigravityInstructions from "./instructions.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { ClaudeInstructions } from "../claude-agent/instructions.js"
import { AntigravitySystemPrompt } from "./language-model/system-prompt.js"
import { AntigravityProvider } from "./provider.js"

const KINDS = ["context", "generate", "compaction"] as const

export const register = Effect.fn("AntigravityInstructions.register")(function* (ctx: Context) {
  yield* Effect.forEach(
    KINDS,
    (kind) =>
      ctx.session.hook(
        kind,
        (event) =>
          Effect.gen(function* () {
            const agent = yield* ctx.agent.get({ agentID: event.agent }).pipe(Effect.orDie)
            event.options[AntigravitySystemPrompt.AGENT_OPTION] = agent.data.system ?? ""
            event.options[AntigravitySystemPrompt.INSTRUCTIONS_OPTION] = ClaudeInstructions.instructions(event.system)
          }),
        { providerID: AntigravityProvider.ID },
      ),
    { discard: true },
  )
})
