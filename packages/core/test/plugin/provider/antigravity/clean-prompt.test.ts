import { Agent } from "@opencode/core/agent"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { AntigravitySystemPrompt } from "@opencode/core/plugin/provider/antigravity/language-model/system-prompt"
import { AntigravityProvider } from "@opencode/core/plugin/provider/antigravity/provider"
import { AntigravityHarness } from "@opencode/core/plugin/provider/antigravity/tools/harness"
import { Session } from "@opencode/core/session"
import { Message, SystemPart } from "@opencode/ai/effect"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../../fixture/tmpdir"
import { testEffect } from "../../../lib/effect"
import { PluginTestLayer } from "../../fixture"
import { TestAgy } from "./lib/fake"

const it = testEffect(PluginTestLayer)

describe("Antigravity clean prompt", () => {
  test("replaces an older harness agent with one that drops agy's own prompt sections", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, ".agents", "agents", AntigravityHarness.AGENT, "agent.md")
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, "---\nname: opencode-harness\ntools: []\n---\n")
    await AntigravityHarness.args({ root: tmp.path })
    const [, frontmatter, body] = (await readFile(file, "utf8")).split("---\n")
    expect(frontmatter).toContain("excludeDefaultComponents: true\n")
    expect(frontmatter).toContain("tools: []\n")
    expect(body).toContain("tools of the opencode MCP server")
  })

  it.live(
    "keeps OpenCode's base prompt and environment for the default agent, drops date, and avoids duplicating custom roles",
    () =>
      Effect.gen(function* () {
        const agy = yield* TestAgy.fake()
        yield* TestAgy.addPlugin(agy.io)
        yield* (yield* Agent.Service).transform((editor) => {
          editor.update(Agent.ID.make("build"), () => {})
          editor.update(Agent.ID.make("plan"), (draft) => {
            draft.system = "CUSTOM-ROLE"
          })
        })
        const location = yield* Location.Service
        const session = yield* (yield* Session.Service).create({ location: { directory: location.directory } })
        const hooks = yield* PluginHooks.Service
        const parts = (first: string) => [
          SystemPart.make(first),
          {
            ...SystemPart.make("JOINED-INSTRUCTIONS"),
            metadata: {
              experimental: {
                instructions: [
                  { key: "core/date", text: "DATE" },
                  { key: "core/environment", text: "ENVIRONMENT" },
                  { key: "core/skill-guidance", text: "SKILLS" },
                ],
              },
            },
          },
          SystemPart.make("PLUGIN-PART"),
        ]
        for (const kind of ["context", "generate", "compaction"] as const) {
          const built = yield* hooks.trigger("session", kind, {
            sessionID: session.id,
            agent: Agent.ID.make("build"),
            model: Model.Ref.make({ providerID: AntigravityProvider.ID, id: Model.ID.make("gemini-3-pro") }),
            system: parts("OPENCODE-PROMPT"),
            messages: [] as Message[],
            options: {} as Record<string, unknown>,
            tools: {},
          })
          expect(built.options[AntigravitySystemPrompt.AGENT_OPTION]).toBe("")
          expect(built.options[AntigravitySystemPrompt.INSTRUCTIONS_OPTION]).toBe(
            "OPENCODE-PROMPT\n\nENVIRONMENT\n\nSKILLS\n\nPLUGIN-PART",
          )

          const custom = yield* hooks.trigger("session", kind, {
            sessionID: session.id,
            agent: Agent.ID.make("plan"),
            model: Model.Ref.make({ providerID: AntigravityProvider.ID, id: Model.ID.make("gemini-3-pro") }),
            system: parts("CUSTOM-ROLE"),
            messages: [] as Message[],
            options: {} as Record<string, unknown>,
            tools: {},
          })
          expect(custom.options[AntigravitySystemPrompt.AGENT_OPTION]).toBe("CUSTOM-ROLE")
          expect(custom.options[AntigravitySystemPrompt.INSTRUCTIONS_OPTION]).toBe(
            "ENVIRONMENT\n\nSKILLS\n\nPLUGIN-PART",
          )
        }
      }),
  )
})
