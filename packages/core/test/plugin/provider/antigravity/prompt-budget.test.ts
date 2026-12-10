import type { ContentBlock } from "@agentclientprotocol/sdk"
import type { LanguageModelV3Message, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { ConvertToAcpPrompt } from "@opencode/core/plugin/provider/antigravity/language-model/convert-to-acp-prompt"
import { AntigravitySystemPrompt } from "@opencode/core/plugin/provider/antigravity/language-model/system-prompt"
import { describe, expect, test } from "bun:test"

const user = (value: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text: value }] })
const reply = (value: string): LanguageModelV3Message => ({
  role: "assistant",
  content: [{ type: "text", text: value }],
})
const run = (id: string, output: string): LanguageModelV3Message[] => [
  { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "read", input: { path: id } }] },
  {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: id, toolName: "read", output: { type: "text", value: output } }],
  },
]

// What agy reads: it joins the text blocks with nothing in between.
const joined = (blocks: ContentBlock[]) => blocks.map((block) => (block.type === "text" ? block.text : "")).join("")
const convert = (prompt: LanguageModelV3Prompt, options?: ConvertToAcpPrompt.Options) =>
  joined(ConvertToAcpPrompt.content(prompt, 0, { image: true, embeddedContext: true }, options))
const bytes = (value: string) => Buffer.byteLength(value)

describe("Antigravity prompt budget", () => {
  test("never glues neighbouring blocks together", () => {
    const two: LanguageModelV3Message = {
      role: "assistant",
      content: [
        { type: "text", text: "two" },
        { type: "text", text: "more" },
      ],
    }
    expect(convert([user("one"), two, user("three"), user("four")])).toEndWith(
      "<user>\none</user>\n<assistant>\ntwo\nmore</assistant>\n</conversation-checkpoint>\nthree\nfour",
    )
  })

  test("leaves a history that fits as it is", () => {
    const output = "x".repeat(2_000)
    const sent = convert([user("go"), ...run("a", output), user("next")], { limit: 5_000 })
    expect(sent).toContain(output)
    expect(sent).not.toContain("Shortened")
  })

  test("shortens bulky tool payloads and texts, keeping their start and end", () => {
    const sent = convert(
      [user("go"), ...run("a", "FIRST" + "é".repeat(4_000) + "LAST"), reply("r".repeat(4_000)), user("next")],
      { limit: 6_400 },
    )
    expect(bytes(sent)).toBeLessThanOrEqual(6_400)
    expect(sent).toContain("FIRST")
    expect(sent).toContain('LAST"}')
    expect(sent).toContain("bytes left out")
    expect(sent).not.toContain("\ufffd")
    expect(sent).toContain("<user>\ngo</user>")
    expect(sent).toEndWith("</conversation-checkpoint>\nnext")
  })

  test("keeps the newest history and says that older messages are gone", () => {
    const history = Array.from({ length: 40 }, (_, index) => [user(`ask-${index}.`), reply("é".repeat(50))]).flat()
    const sent = convert([...history, user("the question")], { limit: 2_000 })
    expect(bytes(sent)).toBeLessThanOrEqual(2_000)
    expect(bytes(sent)).toBeGreaterThan(1_800)
    expect(sent).toContain("older messages are left out")
    expect(sent).toContain("ask-39.")
    expect(sent).not.toContain("ask-0.")
    expect(sent).toEndWith("</conversation-checkpoint>\nthe question")
  })

  test("drops history rather than any of an oversized new input", () => {
    const question = "q".repeat(3_000) + "END"
    const sent = convert([user("old"), reply("older answer"), user(question)], { limit: 1_000 })
    expect(sent).toEndWith(`</conversation-checkpoint>\n${question}`)
    expect(sent).not.toContain("older answer")
    expect(sent).toContain("2 older messages are left out")
  })

  test("counts the instructions against the limit", () => {
    const history = Array.from({ length: 20 }, () => [user("u".repeat(50)), reply("a".repeat(50))]).flat()
    const sent = convert([...history, user("q")], { limit: 2_000, instructions: "i".repeat(1_000) })
    expect(sent).toStartWith(`<instructions>\n${"i".repeat(1_000)}\n</instructions>\n<conversation-checkpoint>`)
    expect(bytes(sent)).toBeLessThanOrEqual(2_000)
  })

  test("keeps the request of an unfinished turn when its tool output fills the budget", () => {
    const steps = Array.from({ length: 30 }, (_, index) => run(`call-${index}.`, "o".repeat(500))).flat()
    const sent = convert([user("fix the bug"), ...steps], { limit: 3_200 })
    expect(bytes(sent)).toBeLessThanOrEqual(3_200)
    expect(sent).toContain("<user>\nfix the bug</user>")
    expect(sent).toContain("call-29.")
    expect(sent).not.toContain("call-0.")
    expect(sent).toContain("Continue the unfinished work")
  })

  test("keeps all of a long request of an unfinished turn", () => {
    // Longer than the share a single text gets in a shortened history
    const request = "START" + "r".repeat(2_000) + "MIDDLE" + "r".repeat(2_000) + "END"
    const steps = Array.from({ length: 30 }, (_, index) => run(`call-${index}.`, "o".repeat(500))).flat()
    const sent = convert([user(request), ...steps], { limit: 8_000 })
    expect(bytes(sent)).toBeLessThanOrEqual(8_000)
    expect(sent).toContain(`<user>\n${request}</user>`)
    expect(sent).toContain("call-29.")
    expect(sent).not.toContain("call-0.")
  })

  test("keeps an unfinished turn's request even when it exceeds the limit", () => {
    const parts = ["first".repeat(300), "second".repeat(300)]
    const request: LanguageModelV3Message = { role: "user", content: parts.map((text) => ({ type: "text", text })) }
    const sent = convert([user("old"), reply("older answer"), request, ...run("a", "output")], { limit: 1_000 })
    expect(sent).toContain(`<user>\n${parts.join("\n")}</user>`)
    expect(sent).not.toContain("older answer")
    expect(sent).toContain("older messages are left out")
    expect(sent).toEndWith("</conversation-checkpoint>\n")
  })

  test("stays under what agy accepts by default", () => {
    const steps = Array.from({ length: 60 }, (_, index) => run(`${index}`, "x".repeat(8_000))).flat()
    const sent = convert([user("go"), ...steps, user("the question")])
    expect(bytes(sent)).toBeLessThanOrEqual(ConvertToAcpPrompt.LIMIT)
    expect(sent).toEndWith("the question")
  })
})

describe("Antigravity utility system prompt", () => {
  test("falls back when OpenCode sends none", () => {
    expect(AntigravitySystemPrompt.utility([user("title this")])).toContain("text generation helper")
    expect(AntigravitySystemPrompt.utility([{ role: "system", content: "Write a title." }])).toBe("Write a title.")
  })
})
