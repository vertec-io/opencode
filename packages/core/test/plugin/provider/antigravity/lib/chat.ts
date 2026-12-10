import type {
  LanguageModelV3,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3ToolChoice,
} from "@ai-sdk/provider"
import { AntigravityRequestKind } from "@opencode/core/plugin/provider/antigravity/language-model/request-kind"
import { AntigravitySystemPrompt } from "@opencode/core/plugin/provider/antigravity/language-model/system-prompt"
import { AntigravityProvider } from "@opencode/core/plugin/provider/antigravity/provider"
import { Effect } from "effect"
import { TestAgy } from "./fake"

export const lookup: LanguageModelV3FunctionTool = TestAgy.tools[0]!

// One step of a chat, with the parts of a request that decide what happens to its agy process.
export const chat =
  (model: LanguageModelV3) =>
  (
    prompt: LanguageModelV3Prompt,
    options: {
      kind?: string
      instructions?: string
      tools?: LanguageModelV3FunctionTool[]
      toolChoice?: LanguageModelV3ToolChoice
    } = {},
  ) =>
    Effect.tryPromise(async () => {
      const result = await model.doStream({
        prompt,
        tools: options.tools ?? TestAgy.tools,
        toolChoice: options.toolChoice,
        headers: {
          [AntigravityRequestKind.SESSION_HEADER]: "ses_a",
          [AntigravityRequestKind.HEADER]: options.kind ?? "primary",
        },
        providerOptions: {
          [AntigravityProvider.ID]: { [AntigravitySystemPrompt.INSTRUCTIONS_OPTION]: options.instructions ?? "" },
        },
      })
      return TestAgy.collect(result.stream)
    })

// The prompt OpenCode sends next, once it has run the tools a step called.
export function continuation(
  history: LanguageModelV3Prompt,
  step: readonly LanguageModelV3StreamPart[],
  output: string,
): LanguageModelV3Prompt {
  const calls = step.flatMap((part) => (part.type === "tool-call" ? [part] : []))
  return [
    ...history,
    {
      role: "assistant",
      content: calls.map((call) => ({
        type: "tool-call" as const,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: JSON.parse(call.input),
      })),
    },
    {
      role: "tool",
      content: calls.map((call) => ({
        type: "tool-result" as const,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: { type: "text" as const, value: output },
      })),
    },
  ]
}
