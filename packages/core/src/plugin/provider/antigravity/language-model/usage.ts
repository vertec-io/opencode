export * as AntigravityUsage from "./usage.js"

import type { LanguageModelV3Usage } from "@ai-sdk/provider"
import type { PromptResponse } from "@agentclientprotocol/sdk"
import type { AntigravitySession } from "../agy/session.js"

const unknown: LanguageModelV3Usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, reasoning: undefined, text: undefined },
}

const estimate = (chars: number) => Math.ceil(chars / 4)

/**
 * Splits an agy turn's usage over OpenCode's steps. One tracker lives as long as the agy session, because a step's
 * cached prefix is the context of the step before it, even across turns.
 *
 * agy sends a usage_update after each model call (that call's input plus output) and the exact counts only in the
 * prompt response, summed over the turn. A step that ends at a tool boundary therefore estimates: its input is the
 * context without its own output, of which the previous step's context was cached, and its output is what it showed
 * (4 characters a token, so hidden thinking is missed). The last step gets the rest of the turn's output, which keeps
 * the turn's output and reasoning sums exact.
 */
export function make() {
  // The latest model call's input plus output
  let context: number | undefined
  // The context when the last step ended
  let previous: number | undefined
  // Model calls, shown characters and steps of the current step or turn
  let calls = 0
  let thought = 0
  let shown = 0
  let steps = 0
  let spent = { output: 0, reasoning: 0 }

  function next() {
    previous = context
    calls = 0
    thought = 0
    shown = 0
  }

  // A step that ends at a tool boundary has no response yet.
  function boundary(): LanguageModelV3Usage {
    // agy ran this tool call in the same model call as the previous step's, which already has its usage.
    if (context === undefined || calls === 0) return unknown
    const reasoning = estimate(thought)
    // The context grew by at least this call's output.
    const output = Math.min(reasoning + estimate(shown), context - (previous ?? 0))
    const total = context - output
    const read = previous === undefined ? undefined : Math.min(previous, total)
    steps++
    spent = { output: spent.output + output, reasoning: spent.reasoning + Math.min(reasoning, output) }
    next()
    return {
      inputTokens: {
        total,
        noCache: total - (read ?? 0),
        cacheRead: read,
        cacheWrite: read === undefined ? undefined : 0,
      },
      outputTokens: {
        total: output,
        reasoning: Math.min(reasoning, output),
        text: output - Math.min(reasoning, output),
      },
    }
  }

  function done(reported: PromptResponse["usage"]): LanguageModelV3Usage {
    // Without counts, all that is known is the context.
    if (!reported) {
      const read = steps > 0 && context !== undefined ? Math.min(previous ?? 0, context) : undefined
      const result = {
        inputTokens: {
          total: context,
          noCache: context === undefined ? undefined : context - (read ?? 0),
          cacheRead: read,
          cacheWrite: read === undefined ? undefined : 0,
        },
        outputTokens: unknown.outputTokens,
      }
      next()
      return result
    }
    const read = reported.cachedReadTokens ?? undefined
    const write = reported.cachedWriteTokens ?? undefined
    const thoughts = reported.thoughtTokens ?? undefined
    const output = Math.max(0, reported.outputTokens - spent.output)
    const reasoning = thoughts === undefined ? undefined : Math.min(output, Math.max(0, thoughts - spent.reasoning))
    const result = {
      inputTokens: input(reported),
      outputTokens: { total: output, reasoning, text: output - (reasoning ?? 0) },
    }
    next()
    return result

    function input(reported: NonNullable<PromptResponse["usage"]>) {
      // agy's input count leaves out what the cache covered.
      const prompt = reported.inputTokens + (read ?? 0) + (write ?? 0)
      // Earlier steps took their share of the response, so what is left is this step's own call.
      if (steps > 0 && context !== undefined) {
        const total = Math.max(0, context - Math.min(output, estimate(thought) + estimate(shown)))
        const cached = Math.min(previous ?? 0, total)
        return { total, noCache: total - cached, cacheRead: cached, cacheWrite: 0 }
      }
      // The response sums every model call of agy's turn. More than the context holds means there were several, so
      // the input is what the context holds besides the turn's output, split like the sum.
      const total =
        context === undefined || (calls <= 1 && prompt + reported.outputTokens <= context)
          ? prompt
          : Math.max(0, context - reported.outputTokens)
      const share = prompt === 0 ? 0 : total / prompt
      const cacheRead = read === undefined ? undefined : Math.floor(read * share)
      const cacheWrite = write === undefined ? undefined : Math.floor(write * share)
      return { total, noCache: total - (cacheRead ?? 0) - (cacheWrite ?? 0), cacheRead, cacheWrite }
    }
  }

  return {
    // A new agy turn. The context carries over.
    begin() {
      steps = 0
      spent = { output: 0, reasoning: 0 }
      calls = 0
      thought = 0
      shown = 0
    },
    // Takes every event of the turn in order, and returns the usage of the step it ends.
    observe(event: AntigravitySession.Event): LanguageModelV3Usage | undefined {
      if (event.type === "boundary") return boundary()
      if (event.type === "done") return done(event.response.usage)
      if (event.type === "mcp") {
        shown += event.name.length + JSON.stringify(event.input).length
        return
      }
      if (event.type !== "update") return
      const update = event.update
      // Opening a session reports 0.
      if (update.sessionUpdate === "usage_update" && update.used > 0) {
        context = update.used
        calls++
      }
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
        shown += update.content.text.length
      if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text")
        thought += update.content.text.length
    },
  }
}
