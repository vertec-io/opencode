export * as AntigravityUsage from "./usage.js"

import type { LanguageModelV3Usage } from "@ai-sdk/provider"
import type { PromptResponse } from "@agentclientprotocol/sdk"

export function make() {
  let context: number | undefined

  return {
    // After each model call agy reports that call's input plus output. Opening a session reports 0.
    update(used: number) {
      if (used > 0) context = used
    },
    snapshot(reported?: PromptResponse["usage"]): LanguageModelV3Usage {
      // A step that ends at a tool boundary has no response yet.
      if (!reported)
        return {
          inputTokens: { total: context, noCache: context, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: undefined, reasoning: undefined, text: undefined },
        }
      const read = reported.cachedReadTokens ?? undefined
      const write = reported.cachedWriteTokens ?? undefined
      const reasoning = reported.thoughtTokens ?? undefined
      // agy's input count leaves out what the cache covered.
      const prompt = reported.inputTokens + (read ?? 0) + (write ?? 0)
      // The response sums every model call of agy's turn. More than the context holds means there were several, so
      // the input is what the context holds besides the turn's output, split like the sum.
      const total =
        context === undefined || prompt + reported.outputTokens <= context
          ? prompt
          : Math.max(0, context - reported.outputTokens)
      const share = prompt === 0 ? 0 : total / prompt
      const cacheRead = read === undefined ? undefined : Math.floor(read * share)
      const cacheWrite = write === undefined ? undefined : Math.floor(write * share)
      return {
        inputTokens: { total, noCache: total - (cacheRead ?? 0) - (cacheWrite ?? 0), cacheRead, cacheWrite },
        outputTokens: {
          total: reported.outputTokens,
          reasoning,
          text: Math.max(0, reported.outputTokens - (reasoning ?? 0)),
        },
      }
    },
  }
}
